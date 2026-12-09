#!/usr/bin/env python3
"""End-to-end check and throwaway rig for the browser context path.

  python3 tests/browser_e2e.py --self-test [--measure-seconds 10]
  python3 tests/browser_e2e.py --serve        # for loading the real extension

Both start a private MQTT broker (a small in-process one unless --broker names
a real mosquitto), a throwaway agent with browser_enabled and no desktop
connection (no D-Bus, Wayland or PipeWire), under a private runtime directory.
Nothing touches the user's agent service, broker, profile or home.

--self-test drives the real lugn-browser-host binary over its stdin/stdout the
way a browser would and checks what the agent publishes (every published state
is also validated against protocol/state.schema.json).

--serve prints the socket path and the environment variable to start the
browser with, then prints one JSON line per published state until interrupted:

  LUGN_BROWSER_SOCKET=<printed path> zen ...
"""

import argparse
import json
import os
from pathlib import Path
import shutil
import signal
import socket
import struct
import subprocess
import sys
import tempfile
import threading
import time

sys.path.insert(0, str(Path(__file__).resolve().parent))
import mqtt_integration as base  # noqa: E402  (shared contract checker and subscriber)

AGENT_DIR = base.AGENT_DIR
require = base.require


class MiniBroker:
    """A tiny MQTT 3.1.1 broker: QoS 0/1, retained messages, # and + filters."""

    def __init__(self, port):
        self.port = port
        self.server = socket.socket()
        self.server.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        self.server.bind(("127.0.0.1", port))
        self.server.listen(16)
        self.lock = threading.Lock()
        self.retained = {}
        self.clients = []
        self.closed = False
        threading.Thread(target=self.accept, daemon=True).start()

    def accept(self):
        while not self.closed:
            try:
                connection, _ = self.server.accept()
            except OSError:
                return
            threading.Thread(target=self.serve, args=(connection,), daemon=True).start()

    @staticmethod
    def matches(pattern, topic):
        pattern, topic = pattern.split("/"), topic.split("/")
        for index, part in enumerate(pattern):
            if part == "#":
                return True
            if index >= len(topic) or (part != "+" and part != topic[index]):
                return False
        return len(pattern) == len(topic)

    @staticmethod
    def read_packet(connection):
        def exact(count):
            data = b""
            while len(data) < count:
                chunk = connection.recv(count - len(data))
                if not chunk:
                    raise ConnectionError
                data += chunk
            return data

        header = exact(1)[0]
        length, shift = 0, 0
        while True:
            digit = exact(1)[0]
            length |= (digit & 127) << shift
            shift += 7
            if not digit & 128:
                break
        return header, exact(length)

    @staticmethod
    def packet(header, body):
        length, encoded = len(body), bytearray([header])
        while True:
            digit, length = length % 128, length // 128
            encoded.append(digit | (0x80 if length else 0))
            if not length:
                break
        return bytes(encoded) + body

    def deliver(self, client, topic, payload, qos, retain):
        connection, send_lock, counter = client["connection"], client["lock"], client["counter"]
        data = struct.pack("!H", len(topic.encode())) + topic.encode()
        if qos:
            counter[0] = counter[0] % 65535 + 1
            data += struct.pack("!H", counter[0])
        header = 0x30 | (qos << 1) | (1 if retain else 0)
        with send_lock:
            connection.sendall(self.packet(header, data + payload))

    def serve(self, connection):
        client = {"connection": connection, "lock": threading.Lock(), "subs": [], "counter": [0]}
        try:
            while True:
                header, body = self.read_packet(connection)
                kind = header >> 4
                if kind == 1:
                    with client["lock"]:
                        connection.sendall(b"\x20\x02\x00\x00")
                    with self.lock:
                        self.clients.append(client)
                elif kind == 3:
                    qos = (header >> 1) & 3
                    size = struct.unpack("!H", body[:2])[0]
                    topic = body[2:2 + size].decode()
                    offset = 2 + size
                    if qos:
                        with client["lock"]:
                            connection.sendall(b"\x40\x02" + body[offset:offset + 2])
                        offset += 2
                    payload = body[offset:]
                    with self.lock:
                        if header & 1:
                            if payload:
                                self.retained[topic] = (payload, qos)
                            else:
                                self.retained.pop(topic, None)
                        targets = [(c, q) for c in self.clients for f, q in c["subs"]
                                   if self.matches(f, topic)]
                    for target, granted in targets:
                        try:
                            self.deliver(target, topic, payload, min(qos, granted), False)
                        except OSError:
                            pass
                elif kind == 8:
                    pid = body[:2]
                    offset, granted, filters = 2, b"", []
                    while offset < len(body):
                        size = struct.unpack("!H", body[offset:offset + 2])[0]
                        pattern = body[offset + 2:offset + 2 + size].decode()
                        qos = min(body[offset + 2 + size], 1)
                        offset += 3 + size
                        filters.append((pattern, qos))
                        granted += bytes([qos])
                    with client["lock"]:
                        connection.sendall(self.packet(0x90, pid + granted))
                    with self.lock:
                        client["subs"].extend(filters)
                        retained = list(self.retained.items())
                    for topic, (payload, qos) in retained:
                        for pattern, granted_qos in filters:
                            if self.matches(pattern, topic):
                                self.deliver(client, topic, payload, min(qos, granted_qos), True)
                                break
                elif kind == 12:
                    with client["lock"]:
                        connection.sendall(b"\xd0\x00")
                elif kind == 14:
                    return
        except (ConnectionError, OSError):
            pass
        finally:
            with self.lock:
                if client in self.clients:
                    self.clients.remove(client)
            connection.close()

    def close(self):
        self.closed = True
        self.server.close()


class Rig(base.Fixture):
    """The shared fixture, with the small broker and browser support."""

    def __init__(self, root, agent_path, broker_path=None):
        super().__init__(root, broker_path, agent_path)
        config = root / "config.toml"
        # The throwaway agent must never look for or switch real hardware.
        config.write_text(config.read_text() + "browser_enabled = true\n"
                          "optical_switch_enabled = false\n")
        self.broker_path = broker_path
        self.mini = None
        self.socket_path = root / "runtime" / "lugn-linux-agent" / "browser.sock"

    def start_broker(self):
        if self.broker_path:
            return super().start_broker()
        self.mini = MiniBroker(self.port)

    def close(self):
        super().close()
        if self.mini:
            self.mini.close()


def frame(payload):
    data = payload if isinstance(payload, bytes) else json.dumps(payload, separators=(",", ":")).encode()
    return struct.pack("=I", len(data)) + data


class Host:
    """The real native messaging host, driven like a browser would."""

    def __init__(self, path, socket_path):
        env = dict(os.environ, LUGN_BROWSER_SOCKET=str(socket_path))
        self.process = subprocess.Popen([path], stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                        env=env)

    def send(self, payload):
        self.process.stdin.write(frame(payload))
        self.process.stdin.flush()

    def receive(self, timeout=5):
        deadline = time.monotonic() + timeout
        import select
        head = b""
        while len(head) < 4:
            ready, _, _ = select.select([self.process.stdout], [], [], max(0.0, deadline - time.monotonic()))
            require(ready, "timed out waiting for a frame from the host")
            chunk = os.read(self.process.stdout.fileno(), 4 - len(head))
            require(chunk, "host closed its output")
            head += chunk
        size = struct.unpack("=I", head)[0]
        body = b""
        while len(body) < size:
            body += os.read(self.process.stdout.fileno(), size - len(body))
        return json.loads(body)

    def close(self):
        try:
            self.process.stdin.close()
        except OSError:
            pass
        try:
            self.process.wait(timeout=3)
        except subprocess.TimeoutExpired:
            self.process.kill()
            self.process.wait()


NOW = lambda: int(time.time() * 1000)  # noqa: E731


def snapshot(seq, state="playing", fullscreen=True, at=None, interaction_ago=1000):
    at = at or NOW()
    return {
        "type": "snapshot", "protocol": 1, "seq": seq, "at_ms": at, "focused": True,
        "windows": [{
            "focused": True, "focused_at_ms": at - 10_000, "state": "fullscreen",
            "tab": {
                "category": "video", "site": "youtube", "page": "watch",
                "page_at_ms": at - 100_000, "activated_at_ms": at - 200_000,
                "audible": state == "playing", "visible": True,
                "media": {"state": state, "state_at_ms": at - 5_000,
                          "changed_at_ms": at - 100_000, "fullscreen": fullscreen,
                          "ad": False, "live": False,
                          "interaction_at_ms": at - interaction_ago},
            },
        }],
        "background": [],
    }


def browser_of(message):
    return message.data["observations"].get("browser")


def cpu_seconds(pid):
    fields = Path(f"/proc/{pid}/stat").read_text().rsplit(")", 1)[1].split()
    return (int(fields[11]) + int(fields[12])) / os.sysconf("SC_CLK_TCK")


def rss_kib(pid):
    for line in Path(f"/proc/{pid}/status").read_text().splitlines():
        if line.startswith("VmRSS:"):
            return int(line.split()[1])
    return 0


def self_test(rig, host_path, measure_seconds):
    rig.start_broker()
    client = rig.subscribe()
    rig.start_agent()
    client.wait(lambda m: base.state(m, "startup"), "agent startup")
    for _ in range(100):
        if rig.socket_path.exists():
            break
        time.sleep(0.05)
    require(rig.socket_path.exists(), "browser socket was not created")
    require(oct(rig.socket_path.stat().st_mode & 0o777) == "0o600", "socket is not mode 0600")
    require(oct(rig.socket_path.parent.stat().st_mode & 0o777) == "0o700", "socket directory is not mode 0700")

    host = Host(host_path, rig.socket_path)
    try:
        host.send({"type": "hello", "protocol": 1, "extension_version": "0.1.0", "browser": "zen"})
        require(host.receive() == {"type": "welcome", "protocol": 1}, "no welcome")
        host.send(snapshot(1))
        published = client.wait(lambda m: base.state(m, "change") and browser_of(m), "browser observation")
        browser = browser_of(published)
        require(browser["name"] == "zen" and browser["windows"][0]["tab"]["site"] == "youtube",
                "unexpected browser observation")
        media = browser["windows"][0]["tab"]["media"]
        require(media["state"] == "playing" and media["fullscreen"], "media state lost")
        require(abs(browser["updated_ms"] - published.data["timestamp_ms"]) < 2_000, "updated_ms is not fresh")
        print("PASS snapshot through the real host appears in the MQTT state, schema-valid")

        # Keepalives carrying the same state publish no change within the refresh window.
        for seq in range(2, 8):
            host.send(snapshot(seq))
            time.sleep(0.2)
        new = [m for m in client.collect(1.0) if base.state(m, "change")]
        require(not new, f"keepalive snapshots produced {len(new)} change publications")
        print("PASS repeated identical snapshots do not cause change publications")

        host.send(snapshot(8, state="paused"))
        paused = client.wait(lambda m: base.state(m, "change") and browser_of(m), "paused change")
        require(browser_of(paused)["windows"][0]["tab"]["media"]["state"] == "paused", "pause not published")
        print("PASS a pause is a change publication")

        host.send({"type": "snapshot", "protocol": 1, "seq": 9, "at_ms": NOW(), "focused": True,
                   "title": "private"})
        error = host.receive()
        require(error == {"type": "error", "reason": "malformed"}, f"unexpected error {error}")
        cleared = client.wait(lambda m: base.state(m, "change") and browser_of(m) is None, "cleared after malformed")
        require(cleared is not None, "malformed frame did not clear the browser")
        print("PASS a malformed frame gets a fixed error and clears the browser observation")

        # The host reconnects by itself and replays hello and its latest snapshot.
        host.send(snapshot(10, state="playing"))
        client.wait(lambda m: base.state(m, "change") and browser_of(m), "recovery after reconnect")
        print("PASS the host reconnected and the feed recovered")

        if measure_seconds:
            agent_pid, host_pid = rig.agent.pid, host.process.pid
            time.sleep(1)
            cpu0, t0 = (cpu_seconds(agent_pid), cpu_seconds(host_pid)), time.monotonic()
            # Keepalive every 15 s as the extension would, none inside a short sample.
            time.sleep(measure_seconds)
            elapsed = time.monotonic() - t0
            agent_cpu = (cpu_seconds(agent_pid) - cpu0[0]) / elapsed * 100
            host_cpu = (cpu_seconds(host_pid) - cpu0[1]) / elapsed * 100
            print(f"MEASURE idle {elapsed:.1f}s: agent CPU {agent_cpu:.2f}% RSS {rss_kib(agent_pid)} KiB; "
                  f"host CPU {host_cpu:.3f}% RSS {rss_kib(host_pid)} KiB")
            count = 400
            busy0 = (cpu_seconds(agent_pid), cpu_seconds(host_pid))
            started = time.monotonic()
            for seq in range(100, 100 + count):
                host.send(snapshot(seq))  # keepalive-like: no semantic change
                time.sleep(0.055)  # below the 20 frames/s limit
            elapsed = time.monotonic() - started
            print(f"MEASURE {count} frames in {elapsed:.1f}s ({count / elapsed:.1f}/s): agent CPU "
                  f"{(cpu_seconds(agent_pid) - busy0[0]) / elapsed * 100:.2f}%, host CPU "
                  f"{(cpu_seconds(host_pid) - busy0[1]) / elapsed * 100:.2f}%")
            require(host.process.poll() is None, "host died under load")
            print("MEASURE no rate limiting or errors at ~18 frames/s")
    finally:
        host.close()
    # Closing the host (the browser went away) makes the observation unknown.
    client.wait(lambda m: base.state(m, "change") and browser_of(m) is None, "cleared after host exit", timeout=20)
    print("PASS closing the host makes the browser unknown")


def serve(rig):
    rig.start_broker()
    client = rig.subscribe()
    rig.start_agent()
    print(f"READY LUGN_BROWSER_SOCKET={rig.socket_path}", flush=True)
    print(f"READY MQTT 127.0.0.1:{rig.port} topic lugn-integration/computers/{base.DEVICE}/#",
          flush=True)
    try:
        while True:
            try:
                message = client.next(1.0)
            except TimeoutError:
                continue
            if message.leaf == "state":
                print(json.dumps({
                    "sequence": message.data["sequence"], "reason": message.data["reason"],
                    "browser": message.data["observations"].get("browser"),
                    "visible_applications": message.data["observations"].get("visible_applications"),
                }), flush=True)
    except KeyboardInterrupt:
        pass


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    mode = parser.add_mutually_exclusive_group(required=True)
    mode.add_argument("--self-test", action="store_true")
    mode.add_argument("--serve", action="store_true")
    parser.add_argument("--broker", help="use this mosquitto instead of the built-in broker")
    parser.add_argument("--agent", default=str(AGENT_DIR / "target/debug/lugn-linux-agent"))
    parser.add_argument("--host", default=str(AGENT_DIR / "target/debug/lugn-browser-host"))
    parser.add_argument("--measure-seconds", type=float, default=0)
    args = parser.parse_args()

    def interrupt(*_):
        raise KeyboardInterrupt

    signal.signal(signal.SIGTERM, interrupt)  # clean up the throwaway rig on `kill`
    agent = shutil.which(args.agent)
    host = shutil.which(args.host)
    broker = shutil.which(args.broker) if args.broker else None
    if not agent or not host:
        parser.error("build the agent and host first (cargo build)")
    # Unix socket paths are limited to ~100 bytes, so stay under the runtime directory.
    parent = os.environ.get("XDG_RUNTIME_DIR") or tempfile.gettempdir()
    with tempfile.TemporaryDirectory(prefix="lugn-e2e-", dir=parent) as directory:
        rig = Rig(Path(directory), agent, broker)
        try:
            if args.self_test:
                self_test(rig, host, args.measure_seconds)
            else:
                serve(rig)
        except BaseException:
            rig.diagnostics()
            raise
        finally:
            rig.close()


if __name__ == "__main__":
    main()
