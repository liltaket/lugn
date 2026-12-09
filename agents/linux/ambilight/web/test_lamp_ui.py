"""Tests for lamp discovery, the follow (auto) mode and per-preset settings.

    python3 -B -m unittest discover -s web -v

No lamp and no Lugn are needed: discovery runs against a responder on 127.0.0.1,
the client process is replaced by a stand-in.
"""
import json
import os
import socket
import struct
import sys
import tempfile
import threading
import unittest

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import follow  # noqa: E402
import lamp_ui  # noqa: E402
import lampnet  # noqa: E402


def reply(seq, length=30, fw=(0, 3, 2), flags=0b100101):
    d = bytearray(length)
    d[0:4] = bytes((0x4C, 1, 0x84, seq))
    d[5] = flags
    struct.pack_into("<HHHH", d, 6, 500, 480, 4000, 3900)
    d[14:20] = bytes((1, 2, 3, 4, 5, 6))
    struct.pack_into("<I", d, 20, 1234)
    d[24] = (-61) & 0xFF
    d[25:28] = bytes(fw)
    if length >= 30:
        d[28], d[29] = 1, 16
    return bytes(d)


class Discovery(unittest.TestCase):
    def test_request_bytes(self):
        self.assertEqual(lampnet.status_request(7), bytes((0x4C, 0x01, 0x04, 0x07)))
        with self.assertRaises(ValueError):
            lampnet.status_request(0)

    def test_parse_reply(self):
        st = lampnet.parse_status(reply(9), 9)
        self.assertEqual(st["fw"], "0.3.2")
        self.assertEqual(st["uptime_s"], 1234)
        self.assertEqual(st["rssi"], -61)
        self.assertTrue(st["front_on"] and st["stream_live"] and st["confirmed"])
        self.assertFalse(st["rear_lit"])
        self.assertEqual(st["rear_target"], [1, 2, 3])
        self.assertEqual(st["profile"], "quality")
        self.assertTrue(st["stream_drgb16"])
        # Firmware 0.2.0: 28 bytes, no profile byte.
        old = lampnet.parse_status(reply(9, length=28), 9)
        self.assertEqual(old["front_target_pm"], 500)
        self.assertNotIn("profile", old)

    def test_rejects_other_packets(self):
        good = reply(5)
        self.assertIsNone(lampnet.parse_status(good, 6))  # answers another request
        self.assertIsNone(lampnet.parse_status(good[:27]))  # too short
        self.assertIsNone(lampnet.parse_status(b"\x4D" + good[1:]))  # magic
        self.assertIsNone(lampnet.parse_status(good[:2] + b"\x04" + good[3:]))  # a request
        self.assertIsNone(lampnet.parse_status(b""))
        self.assertIsNone(lampnet.parse_status(None))

    def _responder(self, answer=True):
        srv = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        srv.bind(("127.0.0.1", 0))
        srv.settimeout(3)
        seen = []

        def run():
            try:
                d, addr = srv.recvfrom(64)
            except OSError:
                return
            seen.append(d)
            if answer:
                srv.sendto(b"junk", addr)  # ignored
                srv.sendto(reply(d[3]), addr)
        th = threading.Thread(target=run, daemon=True)
        th.start()
        return srv, th, seen

    def test_discover_over_loopback(self):
        srv, th, seen = self._responder()
        port = srv.getsockname()[1]
        try:
            found = lampnet.discover(timeout=1.0, broadcast="127.0.0.1", port=port, seq=42)
        finally:
            th.join(2)
            srv.close()
        self.assertEqual(found[0], "127.0.0.1")
        self.assertEqual(found[1]["fw"], "0.3.2")
        self.assertEqual(seen[0], bytes((0x4C, 1, 4, 42)))

    def test_hint_is_asked_first_then_broadcast(self):
        class FakeSock:
            def __init__(self):
                self.sent = []
                self.replies = []

            def sendto(self, d, addr):
                self.sent.append(addr)
                if addr[0] == "255.255.255.255":
                    self.replies.append((reply(d[3]), ("10.0.0.9", addr[1])))

            def settimeout(self, t):
                pass

            def recvfrom(self, n):
                if not self.replies:
                    raise socket.timeout()
                return self.replies.pop(0)
        sock = FakeSock()
        found = lampnet.discover(hint="10.0.0.5", timeout=0.3, sock=sock)
        self.assertEqual([a[0] for a in sock.sent], ["10.0.0.5", "255.255.255.255"])
        self.assertEqual(found[0], "10.0.0.9")

    def test_nothing_answers(self):
        srv, th, _ = self._responder(answer=False)
        try:
            found = lampnet.discover(timeout=0.3, broadcast="127.0.0.1", port=srv.getsockname()[1])
        finally:
            th.join(2)
            srv.close()
        self.assertIsNone(found)


class FollowLogic(unittest.TestCase):
    def test_answers(self):
        self.assertEqual(follow.parse_answer(b'{"ambilight":"gaming","reason":"Steam"}'), ("gaming", "Steam"))
        self.assertEqual(follow.parse_answer('{"ambilight":"off"}'), ("off", ""))
        for bad in (b"", b"[]", b'{"ambilight":"subtle"}', b"<html>", b'{"reason":"x"}'):
            with self.assertRaises(ValueError):
                follow.parse_answer(bad)

    def test_under_field(self):
        self.assertEqual(follow.parse_full(b'{"ambilight":"cinema"}')[2], follow.UNSAID)
        self.assertIsNone(follow.parse_full(b'{"ambilight":"cinema","under":null}')[2])
        self.assertEqual(
            follow.parse_full(b'{"ambilight":"cinema","under":{"mode":"bottom","host":"192.0.2.7"}}')[2],
            ("bottom", "192.0.2.7"))
        for bad in (b'{"ambilight":"cinema","under":{"mode":"side","host":"192.0.2.7"}}',
                    b'{"ambilight":"cinema","under":{"mode":"bottom","host":"lamp"}}',
                    b'{"ambilight":"cinema","under":"bottom"}'):
            with self.assertRaises(ValueError):
                follow.parse_full(bad)

    def test_state_machine(self):
        f = follow.FollowState(stale_s=20)
        self.assertIsNone(f.wanted(0)[0])  # nothing heard yet: off
        f.on_answer(1, "cinema", "film")
        self.assertEqual(f.wanted(2), ("cinema", "cinema (Lugn: film)"))
        f.on_error(3, "Lugn unreachable (timeout)")
        self.assertEqual(f.wanted(15)[0], "cinema")  # a short outage changes nothing
        self.assertGreater(f.delay(), follow.POLL_S)
        preset, why = f.wanted(21.5)
        self.assertIsNone(preset)
        self.assertIn("not answering", why)
        f.on_answer(22, "off", "music")
        self.assertEqual(f.wanted(22), (None, "off (Lugn: music)"))
        self.assertEqual(f.delay(), follow.POLL_S)
        f.on_no_config(23, "no follow.json")
        self.assertEqual(f.wanted(23)[0], None)

    def test_backoff_is_bounded(self):
        f = follow.FollowState()
        for i in range(20):
            f.on_error(i, "x")
        self.assertEqual(f.delay(), follow.MAX_BACKOFF_S)

    def test_decide(self):
        d = follow.decide
        self.assertEqual(d(None, None), "keep")
        self.assertEqual(d(("cinema", "1.2.3.4"), None), "stop")
        self.assertEqual(d(None, ("cinema", "1.2.3.4")), "start")
        self.assertEqual(d(("cinema", "1.2.3.4"), ("cinema", "1.2.3.4")), "keep")
        self.assertEqual(d(("cinema", "1.2.3.4"), ("gaming", "1.2.3.4")), "restart")
        self.assertEqual(d(("cinema", "1.2.3.4"), ("cinema", "1.2.3.5")), "restart")
        self.assertEqual(d(("cinema", "1.2.3.4"), ("cinema", None)), "stop")

    def test_config_file(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = os.path.join(tmp, "follow.json")
            with self.assertRaises(follow.ConfigError):
                follow.read_config(path)
            with open(path, "w") as fh:
                json.dump({"url": "http://lugn.local:8080/", "token": "secret"}, fh)
            os.chmod(path, 0o600)
            self.assertEqual(follow.read_config(path), ("http://lugn.local:8080", "secret", None))
            os.chmod(path, 0o644)
            url, token, warning = follow.read_config(path)
            self.assertIn("readable by other users", warning)
            self.assertNotIn("secret", warning)
            with open(path, "w") as fh:
                json.dump({"url": "lugn.local", "token": "secret"}, fh)
            with self.assertRaises(follow.ConfigError) as e:
                follow.read_config(path)
            self.assertNotIn("secret", str(e.exception))


class FakeLamp:
    def __init__(self, ip="10.0.0.5"):
        self.ip = ip
        self.sent = []
        self.last_error = ""

    def rear_off(self, ms=300, end_stream=True):
        self.sent.append(("off",))

    def rear_solid(self, r, g, b, ms=300):
        self.sent.append(("solid", r, g, b))

    def drgb(self, rgb, timeout=2):
        self.sent.append(("drgb",))

    def status(self):
        return None

    def http(self, path, method="GET"):
        self.sent.append(("http", path))
        return {"ok": True}


class FakeProc:
    def __init__(self):
        self.code = None

    def poll(self):
        return self.code

    def terminate(self):
        self.code = 0

    def wait(self, t=None):
        return 0


class AppTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.old_settings = lamp_ui.SETTINGS_FILE
        lamp_ui.SETTINGS_FILE = os.path.join(self.tmp.name, "ui.json")
        self.lamp = FakeLamp()
        self.app = lamp_ui.App(self.lamp, "/nonexistent/lugn-ambilight", self.tmp.name)
        self.app._known = set(lamp_ui.OVERRIDABLE)
        self.app.caps = lambda: True
        self.starts = []
        self.unders = []

        def start(preset, under=None):
            self.starts.append((preset, self.app.lamp.ip))
            self.unders.append(under)
            self.app.proc = FakeProc()
            self.app.running = (preset, self.app.lamp.ip, under)
            self.app.started_t = lamp_ui.time.monotonic()
        self.app._start_ambilight = start

    def tearDown(self):
        lamp_ui.SETTINGS_FILE = self.old_settings
        self.tmp.cleanup()

    def answer(self, a, reason="r", under=lamp_ui.follow.UNSAID):
        self.app.follow.on_answer(lamp_ui.time.monotonic(), a, reason, under)
        self.app.auto_tick()

    def test_auto_follows_lugn(self):
        app = self.app
        self.assertEqual(app.mode, "auto")
        app.auto_tick()
        self.assertEqual(self.starts, [])  # nothing heard: off
        self.answer("cinema")
        self.answer("cinema")
        self.assertEqual(self.starts, [("cinema", "10.0.0.5")])  # no restart for the same answer
        self.answer("gaming")
        self.assertEqual(self.starts[-1], ("gaming", "10.0.0.5"))
        app.lamp_found("10.0.0.7")  # the lamp got a new address
        self.assertEqual(self.starts[-1], ("gaming", "10.0.0.7"))
        self.assertEqual(len(self.starts), 3)
        self.answer("off")
        self.assertIsNone(app.proc)
        self.assertEqual(self.lamp.sent, [])  # off sends nothing: the lamp shows Lugn's light

    def test_stale_lugn_means_off(self):
        self.answer("cinema")
        self.app.follow.ok_t -= 25
        self.app.auto_tick()
        self.assertIsNone(self.app.proc)
        self.assertIn("not answering", self.app.follow_why)

    def test_manual_mode_overrides_until_auto(self):
        self.answer("cinema")
        self.app.set_rear("solid", 1, 2, 3)
        self.assertIsNone(self.app.proc)
        self.answer("gaming")
        self.assertEqual(len(self.starts), 1)  # Lugn ignored while manual
        self.app.set_rear("auto")
        self.assertEqual(self.starts[-1][0], "gaming")
        # The chosen mode is saved and comes back after a restart.
        self.app.set_rear("off")
        again = lamp_ui.App(FakeLamp(), "/x", self.tmp.name)
        self.assertEqual(again.restore, "off")

    def test_overrides_stay_with_their_preset(self):
        app = self.app
        app.apply_preset("cinema")
        app.save_settings({"sat": 1.7, "depth": ""})
        app.apply_preset("gaming")
        self.assertEqual(app.view()["sat"], "")
        app.save_settings({"contrast": 0.5})
        self.assertIn("sat=1.7", app.ambi_cmd("cinema"))
        self.assertNotIn("sat=1.7", app.ambi_cmd("gaming"))
        self.assertIn("contrast=0.5", app.ambi_cmd("gaming"))
        self.assertNotIn("contrast=0.5", app.ambi_cmd("cinema"))
        for cmd in (app.ambi_cmd("cinema"), app.ambi_cmd("gaming")):
            self.assertIn(os.path.join(self.tmp.name, "profile.json"), cmd)  # one calibration
        # Saved per preset and read back.
        with open(lamp_ui.SETTINGS_FILE) as fh:
            settings, overrides, _, _ = lamp_ui.load_settings(json.load(fh))
        self.assertEqual(overrides["cinema"], {"sat": 1.7})
        self.assertEqual(overrides["gaming"], {"contrast": 0.5})

    def test_under_desk_strip_is_passed_only_when_set(self):
        app = self.app
        app.mode = "ambilight"  # manual: the UI's own setting
        self.assertNotIn("--under-ip", app.ambi_cmd("cinema"))
        app.save_settings({"under_ip": "10.0.0.9", "under": "average", "under_level": 0.4})
        app._known.add("under")
        cmd = app.ambi_cmd("gaming")
        self.assertEqual(cmd[cmd.index("--under-ip") + 1], "10.0.0.9")
        self.assertIn("under=average", cmd)
        self.assertIn("under_level=0.4", cmd)
        # An older client without the option gets none of it.
        app._known.discard("under")
        self.assertNotIn("--under-ip", app.ambi_cmd("gaming"))
        for bad in ("10.0.0", "300.1.1.1", "host", 5):
            with self.assertRaises(lamp_ui.BadInput):
                app.save_settings({"under_ip": bad})
        with self.assertRaises(lamp_ui.BadInput):
            app.save_settings({"under": "sideways"})
        app.save_settings({"under_ip": ""})
        app._known.add("under")
        self.assertNotIn("--under-ip", app.ambi_cmd("gaming"))

    def test_auto_mode_takes_the_under_desk_strip_from_lugn(self):
        app = self.app
        app.save_settings({"under_ip": "10.0.0.9", "under": "top"})
        # An older Lugn says nothing: the UI's own setting.
        self.answer("cinema")
        self.assertEqual(self.unders[-1], ("top", "10.0.0.9"))
        # Lugn decides: its mode and address win, and a change restarts the client.
        self.answer("cinema", under=("bottom", "10.0.0.20"))
        self.assertEqual(self.unders[-1], ("bottom", "10.0.0.20"))
        n = len(self.starts)
        self.answer("cinema", under=("bottom", "10.0.0.20"))
        self.assertEqual(len(self.starts), n)  # same answer: no restart
        self.answer("cinema", under=None)
        self.assertIsNone(self.unders[-1])
        self.assertEqual(len(self.starts), n + 1)

    def test_old_settings_migrate_to_their_preset(self):
        settings, overrides, rear, _ = lamp_ui.load_settings(
            {"version": 3, "preset": "gaming", "sat": 1.4, "depth": "", "hz": 30, "rear": "lugn"})
        self.assertEqual(overrides["gaming"], {"sat": 1.4})
        self.assertEqual(overrides["cinema"], {})
        self.assertEqual(settings["hz"], 30)
        self.assertEqual(rear, "auto")


if __name__ == "__main__":
    unittest.main()
