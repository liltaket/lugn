#!/usr/bin/env python3
"""Receive a phone camera over RTMP for light bar calibration.

    camera.py start            # receiver, plus the settings file for the phone app
    camera.py status           # is the phone streaming, and what
    camera.py snapshot x.png   # save the newest picture (needs the venv, see README)
    camera.py stop

The receiver listens only on one address (the Tailscale address by default), and
runs as transient systemd user units, so a reboot removes it.
"""

import argparse
import http.server
import json
import os
import subprocess
import sys
import urllib.request

HOME_DIR = os.path.expanduser("~/.local/share/lugn-ambilight/calibration")
MEDIAMTX = os.path.join(HOME_DIR, "mediamtx", "mediamtx")
CONFIG = os.path.join(HOME_DIR, "mediamtx.yml")
PHONE_FILE = "lugn-calibration.xml"
UNITS = ("lugn-calib-rtmp", "lugn-calib-file")
RTMP_PORT = 1935
FILE_PORT = 8097
RTSP = "rtsp://127.0.0.1:8554/"
API = "http://127.0.0.1:9997/v3/paths/list"


def mediamtx_config(address):
    return f"""logLevel: info
api: true
apiAddress: 127.0.0.1:9997
rtmp: true
rtmpAddress: {address}:{RTMP_PORT}
rtsp: true
rtspAddress: 127.0.0.1:8554
rtspTransports: [tcp]
hls: false
webrtc: false
srt: false
moq: false
metrics: false
pprof: false
playback: false
paths:
  all_others:
"""


def phone_settings(address):
    """The custom streaming service file that Blackmagic Camera imports."""
    configs = "".join(
        f"""
        <config resolution="HD" fps="{fps}">
          <bitrate>{bitrate}</bitrate>
          <audio-bitrate>128000</audio-bitrate>
          <keyframe-interval>1</keyframe-interval>
        </config>"""
        for fps, bitrate in ((30, 12000000), (60, 16000000))
    )
    return f"""<?xml version="1.0" encoding="UTF-8" ?>
<streaming>
  <service>
    <name>Lugn calibration</name>
    <servers>
      <server>
        <name>Computer</name>
        <url>rtmp://{address}:{RTMP_PORT}/live</url>
      </server>
    </servers>
    <profiles>
      <profile>
        <name>Streaming High</name>{configs}
      </profile>
    </profiles>
  </service>
</streaming>
"""


def tailscale_address():
    out = subprocess.run(["tailscale", "ip", "-4"], capture_output=True, text=True, check=True)
    return out.stdout.split()[0]


def active_paths():
    with urllib.request.urlopen(API, timeout=3) as response:
        return [item for item in json.load(response)["items"] if item.get("ready")]


class PhoneFile(http.server.BaseHTTPRequestHandler):
    body = b""

    def do_GET(self):
        if self.path not in ("/", "/" + PHONE_FILE):
            self.send_error(404)
            return
        self.send_response(200)
        self.send_header("Content-Type", "application/xml")
        self.send_header("Content-Disposition", f'attachment; filename="{PHONE_FILE}"')
        self.send_header("Content-Length", str(len(self.body)))
        self.end_headers()
        self.wfile.write(self.body)


def start(address):
    if not os.path.exists(MEDIAMTX):
        sys.exit(f"MediaMTX is missing at {MEDIAMTX}, see README.md")
    os.makedirs(HOME_DIR, exist_ok=True)
    with open(CONFIG, "w") as out:
        out.write(mediamtx_config(address))
    stop()
    here = os.path.abspath(__file__)
    for unit, command in zip(
        UNITS,
        ([MEDIAMTX, CONFIG], [sys.executable, "-I", here, "--address", address, "serve-file"]),
    ):
        subprocess.run(
            ["systemd-run", "--user", "--collect", "--quiet", f"--unit={unit}", *command], check=True
        )
    print(f"phone settings file: http://{address}:{FILE_PORT}/")
    print(f"receiving on:        rtmp://{address}:{RTMP_PORT}/live")


def stop():
    for unit in UNITS:
        subprocess.run(["systemctl", "--user", "stop", unit], capture_output=True)


def status():
    try:
        paths = active_paths()
    except OSError:
        sys.exit("receiver is not running")
    if not paths:
        print("receiver is running, no camera is streaming")
    for item in paths:
        print(f"streaming: {item['name']}  tracks={item.get('tracks')}")


def snapshot(target):
    import av

    paths = active_paths()
    if not paths:
        sys.exit("no camera is streaming")
    with av.open(RTSP + paths[0]["name"], options={"rtsp_transport": "tcp"}, timeout=15) as source:
        stream = source.streams.video[0]
        # The first decoded picture can be from a partial group; take a later one.
        for index, frame in enumerate(source.decode(stream)):
            if index >= 10:
                frame.to_image().save(target)
                print(f"{target}: {frame.width}x{frame.height}")
                return
    sys.exit("the stream ended before a picture arrived")


def main():
    parser = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    parser.add_argument("--address", help="address to listen on (default: this machine's Tailscale IPv4)")
    parser.add_argument("action", choices=["start", "stop", "status", "snapshot", "serve-file"])
    parser.add_argument("target", nargs="?")
    args = parser.parse_args()
    if args.action == "stop":
        stop()
    elif args.action == "status":
        status()
    elif args.action == "snapshot":
        snapshot(args.target or "snapshot.png")
    else:
        address = args.address or tailscale_address()
        if args.action == "start":
            start(address)
        else:
            PhoneFile.body = phone_settings(address).encode()
            http.server.ThreadingHTTPServer((address, FILE_PORT), PhoneFile).serve_forever()


if __name__ == "__main__":
    main()
