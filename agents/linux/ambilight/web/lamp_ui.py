#!/usr/bin/env python3
"""Minimal web UI for the lamp15 custom firmware (runs on the PC, not on the lamp).

    python3 lamp_ui.py --port 8099            # finds the lamp by UDP broadcast
    python3 lamp_ui.py --lamp <ip> --port 8099  # tries that address first

Standard library only. Open http://127.0.0.1:8099 . No authentication: it binds to
127.0.0.1 unless --bind says otherwise. Finds the lamp on the LAN (lampnet.py) and
finds it again when its address changes. Auto mode (the default) follows Lugn
(follow.py): ambilight with the preset Lugn asks for, or nothing so the lamp shows
Lugn's own light. Manual modes switch the rear light between off, a solid
colour, a few test effects and screen ambilight (starts/stops ~/.local/bin/lugn-ambilight),
controls the front white, shows lamp status and diagnostics, and calibrates the
ambilight against the screen: reference patches on the screen's top edge
(calib_patch.py), live profile sliders, before/after, named profiles. "What the
ambilight sees" shows the client's preview (a small local image of the detected
picture box, the sampled band and the LED colours), written only while that panel
is open, to $XDG_RUNTIME_DIR/lugn-ambilight.
"""
import argparse, colorsys, json, math, os, re, signal, socket, struct, subprocess, sys, threading, time
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

LEDS = 40
HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)  # python3 -I leaves the script's folder out of the path
import follow  # noqa: E402
import lampnet  # noqa: E402
SETTINGS_FILE = os.path.expanduser("~/.config/lugn-ambilight-ui.json")
AMBI_BIN = os.path.expanduser("~/.local/bin/lugn-ambilight")
CONFIG_DIR = os.path.expanduser("~/.config/lugn-ambilight")
REAR_MODES = ("auto", "off", "solid", "ambilight")
PRESETS = ["cinema", "gaming", "subtle"]
UNDER_MODES = ["bottom", "average", "weighted", "top"]
PATTERNS = ["white", "grey75", "grey50", "grey25", "greys", "red", "green", "blue", "cyan",
            "magenta", "yellow", "primaries", "skin", "split", "marker", "sweep", "ramp", "black",
            "rgb_thirds", "warm"]

# Ambilight settings: name -> (kind, lo, hi). Kinds: int, float, bool, or a list of choices.
# "preset" picks the style; the other style keys are only passed when set ("" = preset value).
SETTINGS_SPEC = {
    "preset": (PRESETS,), "proto": (["drgb8", "drgb16"],), "quality": (["full", "fast"],),
    "mode": (["zones", "solid"],), "hz": ("int", 10, 120), "max_bright": ("int", 1, 100),
    "off_after": ("float", 0, 60), "box": (["auto", "full"],), "probe_hz": ("float", 0, 5),
    "probe_slow_s": ("float", 0.5, 600),
    # Style overrides (empty = preset value)
    "depth": ("float", 0.02, 0.9), "lower_weight": ("float", 0, 3), "sat": ("float", 0, 3), "contrast": ("float", 0, 2),
    "attack_ms": ("float", 0, 5000), "release_ms": ("float", 0, 10000),
    "slow_ms": ("float", 0, 20000), "smooth_ms": ("float", 0, 2000), "noise": ("float", 0.001, 0.5),
    "cut": ("float", 0.01, 2), "cut_ms": ("float", 0, 2000), "highlight_cap": ("float", 0, 100),
    "chroma_preserve": ("float", 0, 1), "chroma_mult": ("float", 0.1, 10),
    "spread": ("float", 0, 1), "dark_enter": ("float", 0, 1), "dark_exit": ("float", 0, 1),
    "spark_gain": ("float", 0, 400), "spark_share": ("float", 0, 0.9), "spark_dark": ("float", 0, 1),
    "vibrance": ("float", 0, 3), "pastel_dim": ("float", 0, 1),
    # The one-zone strip under the desk (LB100): same capture, one colour.
    "under_ip": ("ipv4",), "under": (UNDER_MODES,), "under_band": ("float", 0.02, 1),
    "under_level": ("float", 0, 1), "under_sat": ("float", 0, 3), "under_slow": ("float", 0.1, 20),
    "under_step": ("float", 0, 1),
}
UNDER_KEYS = ["under", "under_band", "under_level", "under_sat", "under_slow", "under_step"]
OVERRIDABLE = ["depth", "lower_weight", "sat", "contrast", "attack_ms", "release_ms", "slow_ms", "smooth_ms", "noise",
               "cut", "cut_ms", "highlight_cap", "chroma_preserve", "chroma_mult", "spread",
               "dark_enter", "dark_exit", "spark_gain", "spark_share", "spark_dark", "vibrance", "pastel_dim"]
# Settings shared by all presets. The style overrides are kept per preset (`overrides`),
# so what is set for cinema never leaks into gaming; the calibration profile applies to all.
DEFAULTS = {"preset": "cinema", "proto": "drgb16", "quality": "full", "mode": "zones", "hz": 60,
            "max_bright": 100, "off_after": 1.5, "box": "auto", "probe_hz": 1, "probe_slow_s": 8,
            "under_ip": "", "under": "bottom", "under_band": 0.25, "under_level": 0.6, "under_sat": 1.15,
            "under_slow": 2, "under_step": 0.135}
SETTINGS_VERSION = 4

# Calibration profile: key -> (kind, lo, hi). Mirrors src/config.rs Profile::from_json.
PSF_MAX = 6  # wider wall spread smears the whole bar into one colour (src/config.rs PSF_MAX)
PROFILE_SPEC = {
    "white": ("rgb", 0, 2), "transfer": ("rgb", 0.2, 5), "gain": ("float", 0, 4),
    "saturation": ("float", 0, 3), "chroma_boost": ("float", 0, 2), "psf_width": ("float", 0, PSF_MAX),
    "local_boost": ("float", 1, 3), "balance": ("float", -0.5, 0.5),
    "flip": ("bool",), "crop_left": ("float", 0, 0.45), "crop_right": ("float", 0, 0.45),
    "skip_top": ("int", 0, 400), "black_level": ("float", 0, 0.5), "matrix": ("matrix", -2, 2),
    "bypass": ("bool",), "screen_mm": ("pair", 50, 5000), "bar_span_mm": ("float", 50, 3000),
    "bar_gap_mm": ("float", 0, 500), "bar_offset_mm": ("float", -1000, 1000),
    "mapping": (["auto", "physical", "fit"],), "window_overlap": ("float", 0, 3),
}
PROFILE_DEFAULTS = {"white": [1, 1, 1], "transfer": [1, 1, 1], "gain": 1, "saturation": 1,
                    "chroma_boost": 0.5, "psf_width": 1.5, "local_boost": 1, "balance": 0, "flip": True, "crop_left": 0, "crop_right": 0,
                    "skip_top": 0, "black_level": 0, "matrix": [[1, 0, 0], [0, 1, 0], [0, 0, 1]],
                    "bypass": False, "screen_mm": [1193, 336], "bar_span_mm": 496, "bar_gap_mm": 80,
                    "bar_offset_mm": 0, "mapping": "auto", "window_overlap": 0.5}
# Kept by "reset (keep white point and saturation)": a real calibration result.
PROFILE_KEEP = ["white", "saturation"]
PREVIEW_DIR = os.path.join(os.environ["XDG_RUNTIME_DIR"], "lugn-ambilight") if os.environ.get("XDG_RUNTIME_DIR") else None
LOCK = threading.Lock()
PROFILE_LOCK = threading.Lock()


class BadInput(ValueError):
    pass


def num(v, kind, lo, hi, name):
    try:
        x = float(v)
    except (TypeError, ValueError):
        raise BadInput("%s must be a number" % name)
    if not math.isfinite(x) or not lo <= x <= hi:
        raise BadInput("%s must be %g..%g" % (name, lo, hi))
    return int(round(x)) if kind == "int" else x


def check(spec, name, v):
    """Validated value for one field of SETTINGS_SPEC / PROFILE_SPEC."""
    if name not in spec:
        raise BadInput("unknown field %s" % name)
    s = spec[name]
    kind = s[0]
    if isinstance(kind, list):
        if v not in kind:
            raise BadInput("%s must be one of %s" % (name, ", ".join(kind)))
        return v
    if kind == "ipv4":
        if v == "":
            return v
        if not isinstance(v, str) or not re.fullmatch(r"(\d{1,3})(\.\d{1,3}){3}", v) \
                or any(int(x) > 255 for x in v.split(".")):
            raise BadInput("%s must be an IPv4 address or empty" % name)
        return v
    if kind == "bool":
        if not isinstance(v, bool):
            raise BadInput("%s must be true or false" % name)
        return v
    if kind == "rgb":
        if not isinstance(v, list) or len(v) != 3:
            raise BadInput("%s must be [r, g, b]" % name)
        return [num(x, "float", s[1], s[2], name) for x in v]
    if kind == "pair":
        if not isinstance(v, list) or len(v) != 2:
            raise BadInput("%s must be [width, height]" % name)
        return [num(x, "float", s[1], s[2], name) for x in v]
    if kind == "matrix":
        if not isinstance(v, list) or len(v) != 3 or any(not isinstance(r, list) or len(r) != 3 for r in v):
            raise BadInput("matrix must be 3 rows of 3 numbers")
        return [[num(x, "float", s[1], s[2], name) for x in r] for r in v]
    return num(v, kind, s[1], s[2], name)


def clamp_old(key, v):
    """Old profiles had a wall spread up to 20 LEDs: clamp instead of dropping it."""
    if key == "psf_width" and isinstance(v, (int, float)) and not isinstance(v, bool) and v > PSF_MAX:
        return PSF_MAX
    return v


def write_json_atomic(path, data):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    tmp = path + ".tmp"
    with open(tmp, "w") as f:
        json.dump(data, f, indent=1)
    os.replace(tmp, path)


class Lamp:
    """UDP to the lamp. Sends never raise: a full send buffer (TimeoutError), an
    unreachable network or a missing route is logged in `last_error` and the datagram
    is dropped, like any lost UDP datagram (this used to kill the effect thread)."""

    def __init__(self, ip=None):
        self.ip = ip  # None until the lamp is found
        self.sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        self.sock.settimeout(0.4)
        # Stream frames get their own socket, so they never wait behind a status reply.
        self.stream = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        self.stream.settimeout(0.1)
        self.seq = 0
        self.io = threading.Lock()
        self.last_error = ""

    def _send(self, sock, data, port):
        if not self.ip:
            self.last_error = "lamp not found yet"
            return False
        try:
            sock.sendto(data, (self.ip, port))
            return True
        except OSError as e:  # includes TimeoutError / socket.timeout
            self.last_error = "%s to port %d: %s" % (type(e).__name__, port, e)
            return False

    def drgb(self, rgb_list, timeout=2):
        pkt = bytearray([2, timeout])
        for r, g, b in rgb_list:
            pkt += bytes((r, g, b))
        return self._send(self.stream, bytes(pkt), 21324)

    def ctrl(self, cmd, body=b"", want_reply=False):
        with self.io:
            self.seq = (self.seq % 255) + 1 if want_reply else 0
            if not self._send(self.sock, bytes((0x4C, 1, cmd, self.seq)) + body, 21325):
                return None
            if not want_reply:
                return None
            try:
                d, _ = self.sock.recvfrom(64)
            except (socket.timeout, OSError):
                return None
            return d

    def front(self, on, bright=None, ct=None, ms=300):
        flags = int(bool(on)) | (2 if bright is not None else 0) | (4 if ct is not None else 0)
        self.ctrl(0x01, struct.pack("<BHHH", flags, bright or 0, ct or 0, ms))

    def rear_solid(self, r, g, b, ms=300):
        self.ctrl(0x02, struct.pack("<BBBH", r, g, b, ms))

    def rear_off(self, ms=300, end_stream=True):
        self.ctrl(0x03, struct.pack("<BH", 1 if end_stream else 0, ms))

    def status(self):
        try:
            d = self.ctrl(0x04, b"", want_reply=True)
        except OSError:
            return None
        return lampnet.parse_status(d)

    def http(self, path, method="GET"):
        if not self.ip:
            raise BadInput("lamp not found yet")
        req = urllib.request.Request("http://%s%s" % (self.ip, path), method=method,
                                     data=b"" if method == "POST" else None)
        with urllib.request.urlopen(req, timeout=3) as r:
            return json.loads(r.read().decode())


def load_settings(saved):
    """(settings, overrides per preset, rear mode, solid colour) from a settings file's
    JSON, migrating older versions: their style overrides were one set for all presets
    and now belong to the preset that was selected then."""
    settings = dict(DEFAULTS)
    overrides = {p: {} for p in PRESETS}
    if not isinstance(saved, dict):
        saved = {}
    version = saved.get("version")
    if version not in (2, 3, SETTINGS_VERSION):
        # Settings of the first prototype: its style values (sat 1.25, spread 0.7,
        # attack 60 ms ...) were tuned for that pipeline, so the preset takes over.
        saved = {k: v for k, v in saved.items() if k in ("hz", "max_bright", "off_after", "mode")}
    for k, v in saved.items():
        if k in DEFAULTS:
            try:
                settings[k] = check(SETTINGS_SPEC, k, v)
            except BadInput:
                pass
    if version in (2, 3):
        # Version 2 had strip, zones and flip: dropped (the profile owns flip now).
        for k in OVERRIDABLE:
            if saved.get(k) not in ("", None):
                try:
                    overrides[settings["preset"]][k] = check(SETTINGS_SPEC, k, saved[k])
                except BadInput:
                    pass
    else:
        for p, ov in (saved.get("overrides") or {}).items() if isinstance(saved.get("overrides"), dict) else []:
            if p in overrides and isinstance(ov, dict):
                for k, v in ov.items():
                    if k in OVERRIDABLE and v not in ("", None):
                        try:
                            overrides[p][k] = check(SETTINGS_SPEC, k, v)
                        except BadInput:
                            pass
    rear = saved.get("rear", "auto")
    if rear == "lugn":
        rear = "auto"
    if rear not in REAR_MODES and not (isinstance(rear, str) and rear.startswith("effect:")
                                       and rear[7:] in EFFECTS):
        rear = "auto"
    solid = saved.get("solid")
    if not (isinstance(solid, list) and len(solid) == 3
            and all(isinstance(c, int) and 0 <= c <= 255 for c in solid)):
        solid = [255, 120, 40]
    return settings, overrides, rear, tuple(solid)


class App:
    def __init__(self, lamp, ambi_bin, config_dir):
        self.lamp = lamp
        self.ambi_bin = ambi_bin
        self.config_dir = config_dir
        self.profile_file = os.path.join(config_dir, "profile.json")
        self.profiles_dir = os.path.join(config_dir, "profiles")
        self.patch_file = os.path.join(config_dir, "patch.json")
        self.follow_file = os.path.join(config_dir, "follow.json")
        # auto | off | solid | ambilight | effect:<name> | unknown
        self.mode = "auto"
        self.proc = None
        self.proc_line = ""
        self.proc_exit = ""
        self.fx_stop = None
        self.patch_proc = None
        self.patch = {"pattern": "white", "height": 650}
        self.proc_cmd = []
        self.running = None  # (preset, lamp ip) of the client started last
        self.started_t = -1e9
        self._caps = None
        self._slow_probe = False
        self._known = set()
        self.follow = follow.FollowState()
        self.follow_why = "off: no answer from Lugn yet"
        self.follow_warning = ""
        self.lamp_note = "looking for the lamp" if not lamp.ip else ""
        self.prefer_note = ""
        try:
            with open(SETTINGS_FILE) as f:
                saved = json.load(f)
        except (OSError, ValueError):
            saved = {}
        self.settings, self.overrides, rear, self.solid = load_settings(saved)
        self.profile = self._read_profile()
        self.restore = rear

    def _save(self):
        data = dict(self.settings, version=SETTINGS_VERSION, overrides=self.overrides,
                    rear=self.mode if self.mode != "unknown" else "auto", solid=list(self.solid))
        write_json_atomic(SETTINGS_FILE, data)

    def view(self):
        """Settings as the UI edits them: the shared ones plus the overrides of the
        selected preset ("" = preset value)."""
        v = dict(self.settings)
        for k in OVERRIDABLE:
            v[k] = self.overrides[self.settings["preset"]].get(k, "")
        return v

    # ---- stopping whatever drives the rear light now
    def _stop_sources(self):
        if self.fx_stop:
            self.fx_stop.set()
            self.fx_stop = None
        if self.proc and self.proc.poll() is None:
            self.proc.terminate()
            try:
                self.proc.wait(2)
            except subprocess.TimeoutExpired:
                self.proc.kill()
        self.proc = None
        self.running = None

    def set_rear(self, mode, r=0, g=0, b=0, ms=300):
        if mode == "lugn":
            mode = "auto"
        with LOCK:
            was_stream = self.mode == "ambilight" or self.mode.startswith("effect") or self.running
            if mode not in REAR_MODES and mode not in EFFECTS:
                raise BadInput("unknown mode")
            self._stop_sources()
            if mode == "auto":
                self.mode = "auto"
                self._auto_locked(time.monotonic())
            elif mode == "off":
                self.lamp.rear_off(ms)
            elif mode == "solid":
                self.solid = (r, g, b)
                self.lamp.rear_solid(r, g, b, ms)
                if was_stream:  # hand the stream over to the solid colour without a flash
                    self.lamp.drgb([(r, g, b)] * LEDS, timeout=1)
            elif mode == "ambilight":
                self._start_ambilight(self.settings["preset"])
            else:
                self._start_effect(mode)
            self.mode = mode if mode in REAR_MODES else "effect:" + mode
            try:
                self._save()
            except OSError:
                pass

    # ---- auto mode (follows Lugn) and the lamp's address
    def _auto_locked(self, t):
        """Starts, restarts or stops the client for what Lugn wants (auto mode only)."""
        preset, self.follow_why = self.follow.wanted(t)
        if self.mode != "auto":
            return
        alive = bool(self.proc and self.proc.poll() is None)
        if self.proc and not alive and t - self.started_t < 10:
            return  # the client just died: no restart loop, try again in a few seconds
        under = self.under_wanted(True)
        wanted = (preset, self.lamp.ip, under) if preset else None
        act = follow.decide(self.running if alive else None, wanted)
        if act == "stop" or (act == "keep" and not alive and self.proc):
            self._stop_sources()  # off: nothing is sent, the lamp shows Lugn's light
        elif act in ("start", "restart"):
            self._stop_sources()
            self._start_ambilight(preset, under)

    def auto_tick(self):
        with LOCK:
            self._auto_locked(time.monotonic())

    def lamp_found(self, ip):
        """The lamp answers at `ip` (maybe a new address): a running client follows."""
        with LOCK:
            moved = ip != self.lamp.ip
            self.lamp.ip = ip
            self.lamp_note = ""
            if self.mode == "auto":
                self._auto_locked(time.monotonic())
            elif self.mode == "ambilight" and (moved or not (self.proc and self.proc.poll() is None)):
                self._stop_sources()
                self._start_ambilight(self.settings["preset"])
        return moved

    def caps(self):
        """Whether the installed client knows the picture box and preview (0.3)."""
        if self._caps is None:
            try:
                out = subprocess.run([self.ambi_bin, "--dump-config", "--no-profile"],
                                     capture_output=True, text=True, timeout=3)
                params = json.loads(out.stdout).get("params", {}) if out.returncode == 0 else {}
                self._caps = "depth" in params
                self._slow_probe = "probe_slow_s" in params
                self._known = set(params)
            except Exception:
                self._caps = False
        return self._caps

    def patch_shown(self):
        return bool(self.patch_proc and self.patch_proc.poll() is None)

    def under_wanted(self, auto):
        """(mode, host) for the strip under the desk, or None. Auto mode follows
        Lugn's answer; an older Lugn that says nothing about it, and manual
        ambilight, use this UI's own setting."""
        if auto and self.follow.under is not follow.UNSAID:
            return self.follow.under
        s = self.settings
        return (s["under"], s["under_ip"]) if s.get("under_ip") else None

    def ambi_cmd(self, preset=None, under=None):
        s = self.settings
        preset = preset or s["preset"]
        ov = self.overrides.get(preset, {})
        cmd = [self.ambi_bin, "--target", "wled", "--ip", self.lamp.ip or "0.0.0.0", "--leds", str(LEDS),
               "--preset", preset, "--proto", s["proto"], "--quality", s["quality"],
               "--mode", s["mode"], "--hz", str(s["hz"]), "--max-bright", str(s["max_bright"]),
               "--off-after", str(s["off_after"]),
               "--profile", self.profile_file, "--secs", "86400"]
        if self.caps():
            # A calibration patch covers the top of the whole screen: no box detection then.
            cmd += ["--box", "full" if self.patch_shown() else s["box"], "--probe-hz", str(s["probe_hz"])]
            if self._slow_probe:
                cmd += ["--probe-slow-s", str(s["probe_slow_s"])]
            if PREVIEW_DIR:
                cmd += ["--preview", PREVIEW_DIR]
            # Only what this binary knows (an older one has no lower_weight).
            overrides = [k for k in OVERRIDABLE if k in self._known]
        else:
            overrides = [k for k in OVERRIDABLE if k not in ("depth", "lower_weight")]
        for k in overrides:
            if ov.get(k, "") != "":
                cmd += ["--set", "%s=%s" % (k, ov[k])]
        if under is None and self.mode != "auto":
            under = self.under_wanted(False)
        if under and "under" in self._known:
            cmd += ["--under-ip", under[1], "--set", "under=%s" % under[0]]
            cmd += [x for k in UNDER_KEYS if k != "under" for x in ("--set", "%s=%s" % (k, s[k]))]
        return cmd

    # ---- "what the ambilight sees"
    def preview_file(self, name):
        """Asks the client for a preview (touches DIR/want) and returns the file's bytes."""
        if not PREVIEW_DIR:
            raise BadInput("no XDG_RUNTIME_DIR: preview unavailable")
        try:
            os.makedirs(PREVIEW_DIR, mode=0o700, exist_ok=True)
            with open(os.path.join(PREVIEW_DIR, "want"), "a"):
                pass
            os.utime(os.path.join(PREVIEW_DIR, "want"))
        except OSError as e:
            raise BadInput("preview dir: %s" % e)
        try:
            with open(os.path.join(PREVIEW_DIR, name), "rb") as f:
                return f.read()
        except OSError:
            return None

    def _start_ambilight(self, preset, under=None):
        self.started_t = time.monotonic()
        if not self.lamp.ip:
            self.proc_exit = "waiting for the lamp to be found"
            return
        self.proc_exit = ""
        self._caps = None  # the binary may have been updated
        if under is None:
            under = self.under_wanted(self.mode == "auto")
        self.proc_cmd = self.ambi_cmd(preset, under)
        self.proc = subprocess.Popen(self.proc_cmd, stderr=subprocess.PIPE, stdout=subprocess.DEVNULL, text=True)
        self.running = (preset, self.lamp.ip, under)
        print("ambilight %s -> %s" % (preset, self.lamp.ip), flush=True)
        threading.Thread(target=self._read_proc, args=(self.proc,), daemon=True).start()
        threading.Thread(target=self._prefer_me, args=(self.lamp.ip,), daemon=True).start()

    def _prefer_me(self, ip):
        """Tells the lamp to let this PC's stream take over (POST /back?prefer=)."""
        me = lampnet.local_ip_towards(ip)
        if not me:
            self.prefer_note = "no route to the lamp"
            return
        try:
            r = self.lamp.http("/back?prefer=%s" % me, "POST")
            self.prefer_note = "" if r.get("ok", True) else "lamp refused prefer=%s" % me
        except Exception as e:
            self.prefer_note = "prefer=%s not sent: %s" % (me, type(e).__name__)

    def _read_proc(self, p):
        for line in p.stderr:
            self.proc_line = line.strip()[:300]
        p.wait()
        self.proc_exit = "exited with %s: %s" % (p.returncode, self.proc_line)

    def _start_effect(self, name):
        stop = threading.Event()
        self.fx_stop = stop
        threading.Thread(target=run_effect, args=(self.lamp, name, stop), daemon=True).start()

    def save_settings(self, new):
        """Shared settings, and style overrides for the selected preset only."""
        if not isinstance(new, dict):
            raise BadInput("settings must be a JSON object")
        clean, ov = {}, {}
        for k, v in new.items():
            if k in ("version", "preset"):
                continue
            if k in OVERRIDABLE:
                if v not in ("", None):
                    ov[k] = check(SETTINGS_SPEC, k, v)
            else:
                clean[k] = check(SETTINGS_SPEC, k, v)
        with LOCK:
            self.settings.update(clean)
            preset = self.settings["preset"]
            self.overrides[preset] = {k: v for k, v in self.overrides[preset].items()
                                      if k not in new}
            self.overrides[preset].update(ov)
            self._save()
            self._restart_client_locked()

    def _restart_client_locked(self):
        """A running client picks up new settings (same preset, same lamp)."""
        if self.running and self.proc and self.proc.poll() is None:
            preset = self.running[0]
            self._stop_sources()
            self._start_ambilight(preset)

    def apply_preset(self, name):
        """Selects the preset that manual ambilight runs and the UI edits. Each preset
        keeps its own overrides; auto mode uses the preset Lugn asks for."""
        check(SETTINGS_SPEC, "preset", name)
        with LOCK:
            self.settings["preset"] = name
            self._save()
            if self.mode == "ambilight":
                self._stop_sources()
                self._start_ambilight(name)

    def clear_overrides(self):
        with LOCK:
            self.overrides[self.settings["preset"]] = {}
            self._save()
            self._restart_client_locked()

    def preset_values(self):
        """Effective style values of the current preset (asks the binary)."""
        try:
            out = subprocess.run([self.ambi_bin, "--dump-config", "--no-profile", "--preset", self.settings["preset"]],
                                 capture_output=True, text=True, timeout=3)
            if out.returncode != 0:
                return {"error": "the installed lugn-ambilight is too old for presets (%s)" % out.stderr.strip()[:120]}
            return json.loads(out.stdout).get("params", {})
        except Exception as e:
            return {"error": str(e)}

    # ---- calibration profile
    def _read_profile(self):
        p = json.loads(json.dumps(PROFILE_DEFAULTS))
        try:
            with open(self.profile_file) as f:
                saved = json.load(f)
            for k, v in (saved.items() if isinstance(saved, dict) else []):
                try:
                    p[k] = check(PROFILE_SPEC, k, clamp_old(k, v))
                except BadInput:
                    pass
        except (OSError, ValueError):
            pass
        return p

    def _write_profile(self):
        write_json_atomic(self.profile_file, self.profile)
        # The client also notices the file change; SIGHUP makes it immediate.
        if self.proc and self.proc.poll() is None:
            try:
                self.proc.send_signal(signal.SIGHUP)
            except OSError:
                pass

    def update_profile(self, changes):
        if not isinstance(changes, dict):
            raise BadInput("profile changes must be a JSON object")
        with PROFILE_LOCK:
            new = dict(self.profile)
            for k, v in changes.items():
                new[k] = check(PROFILE_SPEC, k, v)
            if new["bar_gap_mm"] >= new["bar_span_mm"]:
                raise BadInput("the gap must be smaller than the LED span")
            self.profile = new
            self._write_profile()
        return self.profile

    def reset_profile(self, keep=()):
        """Defaults, but the keys in `keep` (white point, saturation) stay."""
        with PROFILE_LOCK:
            fresh = json.loads(json.dumps(PROFILE_DEFAULTS))
            for k in keep:
                if k in PROFILE_KEEP:
                    fresh[k] = self.profile[k]
            self.profile = fresh
            self._write_profile()

    def _named(self, name):
        if not isinstance(name, str) or not re.fullmatch(r"[A-Za-z0-9_\-]{1,40}", name):
            raise BadInput("profile names: letters, digits, - and _, up to 40")
        return os.path.join(self.profiles_dir, name + ".json")

    def save_named(self, name):
        with PROFILE_LOCK:
            data = dict(self.profile)
            data["bypass"] = False
            write_json_atomic(self._named(name), data)

    def load_named(self, name):
        path = self._named(name)
        try:
            with open(path) as f:
                data = json.load(f)
        except (OSError, ValueError) as e:
            raise BadInput("cannot load %s: %s" % (name, e))
        if not isinstance(data, dict):
            raise BadInput("not a profile")
        clean = json.loads(json.dumps(PROFILE_DEFAULTS))
        for k, v in data.items():
            if k in PROFILE_SPEC:
                clean[k] = check(PROFILE_SPEC, k, clamp_old(k, v))
        with PROFILE_LOCK:
            self.profile = clean
            self._write_profile()

    def list_named(self):
        try:
            return sorted(f[:-5] for f in os.listdir(self.profiles_dir) if f.endswith(".json"))
        except OSError:
            return []

    # ---- calibration patch window
    def show_patch(self, pattern, height):
        if pattern not in PATTERNS:
            raise BadInput("unknown pattern")
        height = num(height, "int", 8, 1440, "height")
        self.patch = {"pattern": pattern, "height": height, "show": True}
        write_json_atomic(self.patch_file, self.patch)
        if not self.patch_shown():
            self.patch_proc = subprocess.Popen([sys.executable, "-I", os.path.join(HERE, "calib_patch.py"),
                                                "--state", self.patch_file],
                                               stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        # (Re)start so the client samples the whole screen width under the patch.
        if self.mode != "ambilight" or self.proc_cmd != self.ambi_cmd():
            self.set_rear("ambilight")

    def hide_patch(self):
        try:
            write_json_atomic(self.patch_file, {"show": False})
        except OSError:
            pass
        if self.patch_proc and self.patch_proc.poll() is None:
            self.patch_proc.terminate()
            try:
                self.patch_proc.wait(2)
            except subprocess.TimeoutExpired:
                self.patch_proc.kill()
        self.patch_proc = None
        # Back to picture detection.
        if self.mode == "ambilight" and self.proc_cmd != self.ambi_cmd():
            try:
                self.set_rear("ambilight")
            except Exception:
                pass

    def state(self):
        running = bool(self.proc and self.proc.poll() is None)
        try:
            lamp = self.lamp.status()
        except Exception:
            lamp = None
        f = self.follow
        return {"mode": self.mode, "ambi_running": running, "ambi_line": self.proc_line,
                "ambi_exit": self.proc_exit, "running_preset": self.running[0] if running and self.running else None,
                "follow": {"answer": f.answer, "reason": f.reason, "error": f.error, "why": self.follow_why,
                           "warning": self.follow_warning,
                           "under": None if f.under is follow.UNSAID else f.under,
                           "age_s": round(time.monotonic() - f.ok_t, 1) if f.ok_t is not None else None},
                "lamp_ip": self.lamp.ip, "lamp_note": self.lamp_note, "prefer_note": self.prefer_note,
                "settings": self.view(), "solid": self.solid,
                "lamp": lamp, "lamp_error": self.lamp.last_error, "profile": self.profile,
                "profiles": self.list_named(), "patch": self.patch, "patch_shown": self.patch_shown(),
                "presets": PRESETS, "patterns": PATTERNS, "preview": bool(PREVIEW_DIR) and self.caps()}


def lamp_watch(app, hint, stop, sleep=time.sleep, broadcast=lampnet.BROADCAST):
    """Checks the lamp every few seconds; after 3 missed status replies (or at start
    without an address) asks the LAN by broadcast, with backoff while nothing answers."""
    misses, backoff = 0, 2.0
    while not stop.is_set():
        ip = app.lamp.ip
        if ip and app.lamp.status():
            misses, backoff = 0, 2.0
            app.lamp_note = ""
            sleep(5)
            continue
        misses += 1
        if ip and misses < 3:
            sleep(2)
            continue
        try:
            found = lampnet.discover(hint=ip or hint, timeout=1.5, broadcast=broadcast)
        except OSError as e:
            found = None
            app.lamp_note = "discovery failed: %s" % e
        if found:
            if app.lamp_found(found[0]):
                print("lamp at %s (fw %s)" % (found[0], found[1].get("fw")), flush=True)
            misses, backoff = 0, 2.0
            sleep(5)
        else:
            app.lamp_note = "lamp not found (no reply to a UDP %d broadcast); retrying in %.0f s" % (
                lampnet.CTRL_PORT, backoff)
            sleep(backoff)
            backoff = min(backoff * 2, 60.0)


def follow_loop(app, stop, sleep=time.sleep):
    """Polls Lugn about once a second (backing off on errors) and applies the answer in
    auto mode. The token is never printed."""
    last_key, warned = None, None
    while not stop.is_set():
        t = time.monotonic()
        try:
            url, token, warning = follow.read_config(app.follow_file)
            app.follow_warning = warning or ""
            if warning and warning != warned:
                print("warning: " + warning, flush=True)
                warned = warning
            try:
                answer, reason, under = follow.fetch(url, token)
                app.follow.on_answer(t, answer, reason, under)
            except ValueError as e:
                app.follow.on_error(t, str(e))
            delay = app.follow.delay()
        except follow.ConfigError as e:
            app.follow.on_no_config(t, str(e))
            delay = 5.0  # the file may appear later
        try:
            app.auto_tick()
        except Exception as e:  # never let the loop die
            app.proc_exit = "auto: %s: %s" % (type(e).__name__, e)
        # Logged when what the light should do changes (not every new reason text).
        key = (app.follow.wanted(time.monotonic())[0], app.follow.error)
        if key != last_key:
            print("auto: " + app.follow_why, flush=True)
            last_key = key
        sleep(delay)


def _rainbow(i, t):
    return tuple(int(c * 255) for c in colorsys.hsv_to_rgb((i / LEDS + t * 0.5) % 1, 1, 1))

def _scanner(i, t):
    pos = abs((t * 40) % 78 - 39); d = abs(i - pos)
    if d < 1.5: return (255, 60, 0)
    if d < 4: v = int(255 * (1 - (d - 1.5) / 2.5)); return (v, 0, v // 2)
    return (0, 0, 25)

def _thirds(i, t):
    return (255, 0, 0) if i < 13 else (0, 255, 0) if i < 27 else (0, 0, 255)

def _pulse(i, t):
    v = int(255 * (0.5 + 0.5 * math.sin(t * 4 + i * 0.3))); return (v, v // 3, 255 - v)

EFFECTS = {"rainbow": _rainbow, "scanner": _scanner, "thirds": _thirds, "pulse": _pulse}

def run_effect(lamp, name, stop, hz=60):
    fn = EFFECTS[name]; t0 = time.monotonic(); n = 0
    while not stop.is_set():
        t = time.monotonic() - t0
        try:
            lamp.drgb([fn(i, t) for i in range(LEDS)], timeout=2)
        except Exception as e:  # never let the effect thread die
            lamp.last_error = "effect %s: %s: %s" % (name, type(e).__name__, e)
        n += 1
        d = t0 + n / hz - time.monotonic()
        if d > 0: time.sleep(d)


PAGE = r"""<!doctype html><meta charset=utf-8><meta name=viewport content="width=device-width,initial-scale=1">
<title>lamp15</title>
<style>body{font:15px system-ui;max-width:820px;margin:1em auto;padding:0 1em;background:#111;color:#ddd}
h2{margin:1.2em 0 .3em;border-bottom:1px solid #333}h3{margin:.8em 0 .2em;font-size:15px;color:#aaa}button{padding:.5em .9em;margin:2px;background:#2a2a2a;color:#eee;border:1px solid #555;border-radius:4px;cursor:pointer}
button.on{background:#2d6a2d}label{display:inline-block;min-width:11em}input[type=range]{width:45%;vertical-align:middle}input[type=number]{width:6em}
pre{background:#1b1b1b;padding:.6em;overflow:auto;font-size:12px}.row{margin:.35em 0}.val{display:inline-block;min-width:4.5em;text-align:right}
.hint{color:#888;font-size:13px}#err{color:#e66;min-height:1.2em}.mx input{width:4.5em}</style>
<h1>lamp15</h1><div id=st class=row>...</div><div id=err></div>
<h2>Rear light</h2>
<div id=modes></div>
<div class=row>Solid colour <input type=color id=col value="#ff7828"> brightness <input type=range id=cbr min=0 max=100 value=100 style="width:25%"> <button onclick=solid()>Apply</button></div>
<h2>Ambilight</h2>
<div id=auto class=row></div>
<div class=row>Preset <span id=presets></span> <span class=hint>(the one manual Ambilight runs and the overrides below belong to; in Auto, Lugn picks cinema or gaming)</span></div>
<div id=set></div>
<div class=row>Under the desk (LB100) <span id=unders></span> <span class=hint>(one colour for the whole strip, from the same screen capture; set its address below)</span></div>
<h3>Style overrides for <span id=ovp></span> <span class=hint>(empty = preset value, shown greyed; each preset keeps its own; the calibration below applies to all)</span></h3><div id=ovr></div>
<button onclick=saveSet()>Save and restart ambilight</button> <button onclick="if(confirm('Clear the overrides of this preset?'))api('/api/overrides/clear',{}).then(()=>{first=true;poll()})">Clear overrides of this preset</button>
<h2>What the ambilight sees</h2>
<details id=pvd ontoggle="pvTick()"><summary>Show the detected picture, the sampled band and the LED colours (only while open)</summary>
<div class=hint>Yellow frame: the picture it found (black bars and browser chrome left out). Dashed: the band it reads under the picture's top edge. Grey bars: each LED's sample area. Bottom row: the colours sent, at the LEDs' real positions with the gap in the middle.</div>
<img id=pvimg alt="no preview yet" style="width:100%;image-rendering:pixelated;background:#000;margin-top:.4em"><pre id=pvtxt></pre></details>
<h2>Calibration</h2>
<div class=hint>1. Start a patch: it covers the top edge of the screen and the ambilight (started if needed) shows what it makes of it.
2. Compare the wall with the screen and move the sliders; changes apply live. 3. Before/after toggles the colour calibration. 4. Save under a name.</div>
<div class=row>Patch <select id=pat></select> height <input type=number id=path min=8 max=1440 value=650> <button onclick=showPatch()>Show patch</button><button onclick=hidePatch()>Hide patch</button> <span id=patst></span></div>
<div class=hint>While a patch is shown the ambilight reads the whole screen width (no picture detection).</div>
<div class=row><button id=ba onclick=toggleBypass()>Showing: after (calibrated)</button> <button onclick="if(confirm('Reset to defaults, keeping your white point and saturation?'))api('/api/profile/reset',{keep:['white','saturation']}).then(()=>{first=true;poll()})">Reset to defaults (keep white point and saturation)</button> <button onclick="if(confirm('Reset everything, including the white point?'))api('/api/profile/reset',{}).then(()=>{first=true;poll()})">Reset everything</button></div>
<div id=prof></div>
<h3>LED mixing matrix <span class=hint>(rows: output R, G, B; columns: input R, G, B)</span></h3><div id=mx class=mx></div>
<div class=row>Profile name <input id=pname size=16> <button onclick=saveNamed()>Save as</button> <select id=plist></select> <button onclick=loadNamed()>Load</button></div>
<h2>Front white</h2>
<div class=row><button onclick="front(1)">On</button><button onclick="front(0)">Off</button></div>
<div class=row><label>Brightness (permille)</label><input type=range id=fb min=1 max=1000 value=500 oninput="fv.textContent=this.value" onchange=front(1)><span class=val id=fv>500</span></div>
<div class=row><label>Colour temperature (K)</label><input type=range id=fc min=2700 max=6500 step=50 value=4000 oninput="cv.textContent=this.value" onchange=front(1)><span class=val id=cv>4000</span></div>
<div class=row><label>Fade (ms)</label><input type=range id=fm min=0 max=3000 step=50 value=300 oninput="mv.textContent=this.value"><span class=val id=mv>300</span></div>
<h2>Lamp</h2>
<button onclick="lampAct('diag_on')">Diagnostics on</button><button onclick="lampAct('diag_off')">Diagnostics off</button><button onclick="lampAct('diag_reset')">Reset counters</button><button onclick="lampAct('keepalive')">Keepalive</button><button onclick="if(confirm('Reboot into stock firmware?'))lampAct('revert')">Revert to stock</button>
<pre id=diag></pre>
<script>
const MODES=[['auto','Auto (follows Lugn)'],['off','Off'],['solid','Solid'],['ambilight','Ambilight'],['rainbow','Rainbow'],['scanner','Scanner'],['thirds','R/G/B thirds'],['pulse','Pulse wave']];
const SET=[['proto','select','drgb8,drgb16','drgb16 needs firmware 0.3.0'],['quality','select','full,fast'],['mode','select','zones,solid'],['hz','n',10,120],['max_bright','n',1,100],['off_after','n',0,60,0.1],
 ['box','select','auto,full','auto finds the picture (black bars, a video window in a browser); full always reads the whole screen'],['probe_hz','n',0,5,0.25,'checks per second for the picture while it is being found or the band sees it change (black bars appearing, the edges going dark or lit)'],['probe_slow_s','n',0.5,600,0.5,'seconds between checks while the picture holds still'],
 ['under_ip','txt','','LB100 under the desk: its address (empty = off). It gets one colour for the whole picture.'],['under','select','bottom,average,weighted,top','bottom: the lowest part of the picture; average: the whole picture; weighted: the whole picture, more towards the bottom; top: the same as the bar'],
 ['under_band','n',0.02,1,0.01,'bottom: share of the picture height it reads'],['under_level','n',0,1,0.05,'its brightness for a fully bright picture'],['under_sat','n',0,3,0.05,'colour strength (1 = as on screen)'],
 ['under_slow','n',0.1,20,0.1,'how much calmer than the bar it follows changes (2 = half as fast)'],['under_step','n',0,1,0.005,'power-supply guard: summed level where the strip\'s supply steps up (0 = off)']];
const UNDER=['bottom','average','weighted','top'];
const OVR=[['depth',0.02,0.9,0.01,'how far down the picture the light looks, as a share of its height (0.82 = down to just above where subtitles start). The top always counts most.'],['lower_weight',0,3,0.05,'how much the picture lower down counts. Where the top is dark (night sky, black ceiling) a fire or lamp further down still colours the light there, a bit dimmer; where the top is lit it barely matters. 0 = top only.'],['sat',0,3,0.05],['contrast',0,2,0.05],['attack_ms',0,5000,5],['release_ms',0,10000,10],['slow_ms',0,20000,50],['smooth_ms',0,2000,5],['noise',0.001,0.5,0.005],['cut',0.01,2,0.01],['cut_ms',0,2000,5],['highlight_cap',0,100,0.5],['chroma_preserve',0,1,0.05],['chroma_mult',0.1,10,0.1],['spread',0,1,0.05],['dark_enter',0,1,0.01],['dark_exit',0,1,0.01],['spark_gain',0,400,1,'how much a small coloured light in a dark scene (a lamp, a fire, a lit window) counts. Grey and white things never count extra. 0 = off.'],['spark_share',0,0.9,0.05,'the largest part of the light of one spot such small lights may take (0.2 = a fifth).'],['spark_dark',0,1,0.002,'how dark the surroundings must be before small lights count extra (smaller = only in really dark scenes).'],['vibrance',0,3,0.05,'more colour for pale, light colours (haze, pastel sky), so the wall shows the tint and not white. Grey and white stay as they are. 0 = off.'],['pastel_dim',0,1,0.05,'dims light, pale colours a little so a pale sky does not light the wall like a white lamp. 0 = off.']];
const PROF=[['white.0','White gain R',0,2,0.01,'Red share of white. Lower it if a white screen looks pink or orange on the wall.'],
 ['white.1','White gain G',0,2,0.01,'Green share of white. Lower it if white looks greenish.'],
 ['white.2','White gain B',0,2,0.01,'Blue share of white. Raise it if white looks yellow, lower it if it looks blue.'],
 ['gain','Overall gain',0,4,0.01,'Brightness of everything (the brightness cap still applies).'],
 ['transfer.0','Transfer R (exp.)',0.2,5,0.01,'Curve for red: above 1 dims the dim reds more. Leave at 1 unless dim greys look tinted.'],
 ['transfer.1','Transfer G (exp.)',0.2,5,0.01,'The same for green.'],
 ['transfer.2','Transfer B (exp.)',0.2,5,0.01,'The same for blue.'],
 ['saturation','Saturation',0,3,0.01,'How colourful the light is; 1 = as on screen. Part of your calibration.'],
 ['chroma_boost','Colour rescue',0,2,0.01,'How much colour is put back where neighbouring LEDs blend on the wall (0 = none).'],
 ['psf_width','Wall spread (LED spacings)',0,6,0.1,'How far one LED lights the wall, in LED spacings; corrects for blending. 0 = off. Above 3 the colours run together.'],
 ['local_boost','Keep sides apart',1,3,0.05,'The wall blends the whole bar together. Above 1 each LED is pushed away from the average colour, so left and right stay apart. 1 = off.'],
 ['balance','Left/right balance',-0.5,0.5,0.01,'If one side of the wall looks darker (a picture hanging there): above 0 dims towards the left end, below 0 towards the right end.'],
 ['black_level','Shadow cut-off',0,0.5,0.005,'How dark the screen must be to give no light. Keep near 0; raise it only if dark scenes glow. (Works gently: 0.2 now is a quarter of the old effect.)'],
 ['bar_span_mm','LED span (mm)',50,3000,1,'From the centre of the first LED to the centre of the last one.'],
 ['bar_gap_mm','Middle gap (mm)',0,500,1,'Centre to centre across the mount, between the left and right halves of the LEDs. 0 = evenly spaced.'],
 ['bar_offset_mm','Bar offset (mm)',-1000,1000,1,'How far the middle of the bar is right of the middle of the screen (negative = left).'],
 ['window_overlap','Sample overlap',0,3,0.05,'How much each LED looks into its neighbours\' part of the picture. 0 = sharp, 1 = soft.'],
 ['screen_mm.0','Screen width (mm)',50,5000,1,'Visible width of the screen (xrandr says 1193 mm).'],
 ['screen_mm.1','Screen height (mm)',50,5000,1,'Visible height (336 mm).'],
 ['crop_left','Crop left',0,0.45,0.005,'Part of the screen at the left edge never to use (a dock or panel), as a fraction of the width.'],
 ['crop_right','Crop right',0,0.45,0.005,'The same at the right edge.'],
 ['skip_top','Skip top rows (px)',0,400,1,'Pixel rows at the very top never to use (a top panel).']];
let cur={},first=true,prof=null;
const $=id=>document.getElementById(id);
function err(e){$('err').textContent=e||''}
async function api(p,b){const r=await fetch(p,{method:b?'POST':'GET',body:b?JSON.stringify(b):undefined});const j=await r.json();if(!r.ok){err(j.error||r.status);throw new Error(j.error)}err('');return j}
function hex(c){return [1,3,5].map(i=>parseInt(c.substr(i,2),16))}
async function setRear(m,extra){await api('/api/rear',Object.assign({mode:m,ms:+$('fm').value},extra||{}));poll()}
function solid(){const [r,g,b]=hex($('col').value),k=$('cbr').value/100;setRear('solid',{r:Math.round(r*k),g:Math.round(g*k),b:Math.round(b*k)})}
async function front(on){await api('/api/front',{on:!!on,bright:+$('fb').value,ct:+$('fc').value,ms:+$('fm').value});poll()}
async function lampAct(a){const r=await api('/api/lamp',{action:a});if(a=='revert')alert(JSON.stringify(r));pollDiag()}
async function saveSet(){const o={};for(const s of SET){const e=$('s_'+s[0]);o[s[0]]=s[1]=='chk'?e.checked:(s[1]=='select'||s[1]=='txt'?e.value.trim():+e.value)}
 for(const s of OVR){const v=$('o_'+s[0]).value.trim();o[s[0]]=v===''?'':+v}await api('/api/settings',o);poll()}
async function preset(p){await api('/api/preset',{preset:p});first=true;poll()}
function autoLine(s){const f=s.follow;let t=`Auto: ${f.why}`;if(f.answer)t+=` | Lugn says ${f.answer}${f.reason?' ('+f.reason+')':''}${f.age_s!==null?`, ${f.age_s} s ago`:''}`;
 if(f.under)t+=` | under the desk: ${f.under[0]}`;if(f.error)t+=` | ${f.error}`;if(f.warning)t+=` | ${f.warning}`;if(s.mode!='auto')t+=' | not in use: a manual mode is on (press Auto to follow Lugn again)';return t}
$('modes').innerHTML=MODES.map(m=>`<button id="m_${m[0]}" onclick="setRear('${m[0]}')">${m[1]}</button>`).join('');
$('presets').innerHTML=['cinema','gaming','subtle'].map(p=>`<button id="p_${p}" onclick="preset('${p}')">${p}</button>`).join('');
async function under(m){await api('/api/settings',{under:m});first=true;poll()}
$('unders').innerHTML=UNDER.map(m=>`<button id="u_${m}" onclick="under('${m}')">${m}</button>`).join('');
$('set').innerHTML=SET.map(s=>{let i;if(s[1]=='chk')i=`<input type=checkbox id=s_${s[0]}>`;else if(s[1]=='txt')i=`<input id=s_${s[0]} size=16 placeholder="off">`;else if(s[1]=='select')i=`<select id=s_${s[0]}>${s[2].split(',').map(o=>`<option>${o}</option>`).join('')}</select>`;else i=`<input type=number id=s_${s[0]} min=${s[2]} max=${s[3]} step=${s[4]||1}>`;return `<div class=row><label>${s[0]}</label>${i} <span class=hint>${s[1]=='select'||s[1]=='txt'?(s[3]||''):(s[5]||'')}</span></div>`}).join('');
$('ovr').innerHTML=OVR.map(s=>`<div class=row><label>${s[0]}</label><input type=number id=o_${s[0]} min=${s[1]} max=${s[2]} step=${s[3]}> <span class=hint>${s[4]||''}</span></div>`).join('');
$('prof').innerHTML=PROF.map(s=>`<div class=row><label>${s[1]}</label><input type=range id=pr_${s[0].replace('.','_')} min=${s[2]} max=${s[3]} step=${s[4]} oninput="profIn('${s[0]}',this.value)"><input type=number id=pn_${s[0].replace('.','_')} min=${s[2]} max=${s[3]} step=${s[4]} onchange="profIn('${s[0]}',this.value)"><div class=hint>${s[5]}</div></div>`).join('')
 +`<div class=row><label>Flip LEDs</label><input type=checkbox id=pr_flip onchange="profSend({flip:this.checked})"><div class=hint>The bar receives its LEDs right to left: on for this bar. Turn it off if left and right are swapped on the wall.</div></div>`
 +`<div class=row><label>Mapping</label><select id=pr_mapping onchange="profSend({mapping:this.value})"><option>auto</option><option>physical</option><option>fit</option></select><div class=hint>physical: each LED shows the part of the picture right above it (the outer LEDs also take in the picture beyond the bar's ends). fit: the whole picture is squeezed onto the bar. auto: physical for a 16:9 picture over the bar, fit for full 32:9 or a small window.</div></div>`;
$('mx').innerHTML=[0,1,2].map(r=>`<div class=row>${['R','G','B'][r]} = `+[0,1,2].map(c=>`<input type=number id=mx_${r}${c} min=-2 max=2 step=0.01 onchange=sendMatrix()>`).join(' ')+`</div>`).join('');
let pend={},timer=null;
function profIn(k,v){const id=k.replace('.','_');$('pr_'+id).value=v;$('pn_'+id).value=v;v=+v;
 const [key,idx]=k.split('.');if(idx!==undefined){const arr=(pend[key]||prof[key]).slice();arr[+idx]=v;pend[key]=arr}else pend[key]=v;
 clearTimeout(timer);timer=setTimeout(()=>{const p=pend;pend={};profSend(p)},120)}
async function profSend(p){try{const r=await api('/api/profile',p);prof=r.profile}catch(e){}}
function sendMatrix(){const m=[0,1,2].map(r=>[0,1,2].map(c=>+$('mx_'+r+c).value));profSend({matrix:m})}
async function toggleBypass(){await profSend({bypass:!prof.bypass});showProf()}
async function showPatch(){await api('/api/patch',{show:true,pattern:$('pat').value,height:+$('path').value});poll()}
async function hidePatch(){await api('/api/patch',{show:false});poll()}
async function saveNamed(){await api('/api/profile/save',{name:$('pname').value});poll()}
async function loadNamed(){if(!$('plist').value)return;await api('/api/profile/load',{name:$('plist').value});first=true;poll()}
function showProf(){if(!prof)return;for(const s of PROF){const [k,i]=s[0].split('.');const v=i===undefined?prof[k]:prof[k][+i];const id=s[0].replace('.','_');
 if(document.activeElement!==$('pr_'+id)&&document.activeElement!==$('pn_'+id)){$('pr_'+id).value=v;$('pn_'+id).value=v}}
 $('pr_flip').checked=prof.flip;if(document.activeElement!==$('pr_mapping'))$('pr_mapping').value=prof.mapping;for(let r=0;r<3;r++)for(let c=0;c<3;c++)if(document.activeElement!==$('mx_'+r+c))$('mx_'+r+c).value=prof.matrix[r][c];
 $('ba').textContent=prof.bypass?'Showing: BEFORE (uncalibrated) - click for after':'Showing: after (calibrated) - click for before';$('ba').className=prof.bypass?'on':''}
async function fillPreset(){try{const v=await api('/api/preset_values');for(const s of OVR){const e=$('o_'+s[0]);e.placeholder=v.error?'preset':(v[s[0]]===undefined?'':v[s[0]])}if(v.error)err(v.error)}catch(e){}}
$('pat').innerHTML=['white','grey75','grey50','grey25','greys','red','green','blue','cyan','magenta','yellow','primaries','skin','warm','split','marker','sweep','ramp','rgb_thirds','black'].map(p=>`<option>${p}</option>`).join('');
async function poll(){try{const s=await api('/api/state');cur=s;
for(const m of MODES){const k=s.mode=='effect:'+m[0]||s.mode==m[0];$('m_'+m[0]).className=k?'on':''}
for(const p of s.presets)$('p_'+p).className=s.settings.preset==p?'on':'';
for(const m of UNDER)$('u_'+m).className=s.settings.under_ip&&s.settings.under==m?'on':'';
$('ovp').textContent=s.settings.preset;$('auto').textContent=autoLine(s);
if(first||$('ovp').dataset.p!==s.settings.preset){$('ovp').dataset.p=s.settings.preset;for(const k in s.settings){const e=$('s_'+k)||$('o_'+k);if(!e)continue;if(e.type=='checkbox')e.checked=s.settings[k];else e.value=s.settings[k]}
 prof=s.profile;showProf();$('plist').innerHTML=s.profiles.map(p=>`<option>${p}</option>`).join('');fillPreset();first=false}
else{const names=s.profiles.join(',');if($('plist').dataset.n!==names){$('plist').innerHTML=s.profiles.map(p=>`<option>${p}</option>`).join('');$('plist').dataset.n=names}
 if(!Object.keys(pend).length){prof=s.profile;showProf()}}
$('patst').textContent=s.patch_shown?('showing '+s.patch.pattern):'';
const l=s.lamp;$('st').textContent=(s.lamp_ip?`lamp ${s.lamp_ip} | `:'')+(s.lamp_note?`${s.lamp_note} | `:'')+(l?`fw ${l.fw} | up ${l.uptime_s}s | rssi ${l.rssi} | rail ${l.rail?'on':'off'} | stream ${l.stream_live?'live':'-'} | front ${l.front_cur_pm}/${l.front_target_pm}‰ ${l.ct_cur}K | rear ${l.rear_cur} | ${l.confirmed?'CONFIRMED':'unconfirmed'}`:'lamp not answering on UDP 21325')+(s.ambi_running?` | ambilight (${s.running_preset}): ${s.ambi_line}`:(s.ambi_exit?` | ambilight ${s.ambi_exit}`:''))+(s.lamp_error?` | last send error: ${s.lamp_error}`:'')+(s.prefer_note?` | ${s.prefer_note}`:'')}catch(e){$('st').textContent='ui server not reachable'}}
async function pvTick(){if(!$('pvd').open)return;
 try{const r=await fetch('/api/preview.json');const j=await r.json();
  if(!r.ok){$('pvtxt').textContent=j.error||r.status}else{
  const b=j.box,d=j.band,q=j.rates;$('pvimg').src='/api/preview.png?'+Date.now();
  $('pvtxt').textContent=`picture ${b.w}x${b.h} at ${b.x},${b.y} (aspect ${b.aspect}, ${j.box_reason}) of ${j.screen[0]}x${j.screen[1]}\n`+
   `band ${d.w}x${d.h} at ${d.x},${d.y}`+(j.deep?` | lower part ${j.deep.w}x${j.deep.h} at ${j.deep.x},${j.deep.y} (pink, ${j.deep.slices} slices per round)`:' | top band only')+` | mapping ${j.mapping} | ${j.dark}${j.flipped?' | flipped on the wire':''}\n`+
   `${q.out_fps} fps out, ${q.captures_s} captures/s, grab ${q.grab_ms} ms (max ${q.grab_max_ms}, during probe ${q.grab_during_probe_ms}${q.deep_s===undefined?'':`, during deep ${q.grab_during_deep_ms}`}), analyse ${q.analyse_us} us |${q.deep_s===undefined?'':` deep ${q.deep_grab_ms} ms + ${q.deep_us} us, ${q.deep_s}/s |`} probe ${q.probe_grab_ms} ms + ${q.probe_us} us, ${q.probes_s}/s | client CPU ${q.cpu_percent} %`}}
 catch(e){$('pvtxt').textContent='preview unavailable: '+e}
 setTimeout(pvTick,1000)}
async function pollDiag(){try{$('diag').textContent=JSON.stringify(await api('/api/diag'),null,1)}catch(e){$('diag').textContent='diag unavailable: '+e}}
poll();pollDiag();setInterval(poll,1000);setInterval(pollDiag,3000);
</script>"""


def make_handler(app):
    class H(BaseHTTPRequestHandler):
        def log_message(self, *a):
            pass

        def _send(self, code, body, ctype="application/json"):
            data = body if isinstance(body, bytes) else json.dumps(body).encode()
            try:
                self.send_response(code); self.send_header("Content-Type", ctype)
                self.send_header("Content-Length", str(len(data))); self.end_headers(); self.wfile.write(data)
            except OSError:
                pass  # client went away

        def do_GET(self):
            try:
                if self.path == "/":
                    self._send(200, PAGE.encode(), "text/html; charset=utf-8")
                elif self.path == "/api/state":
                    self._send(200, app.state())
                elif self.path == "/api/diag":
                    self._send(200, app.lamp.http("/diag"))
                elif self.path == "/api/preset_values":
                    self._send(200, app.preset_values())
                elif self.path == "/api/profile":
                    self._send(200, app.profile)
                elif self.path.split("?")[0] in ("/api/preview.png", "/api/preview.json"):
                    name = self.path.split("?")[0][len("/api/"):]
                    data = app.preview_file(name)
                    if data is None:
                        self._send(404, {"error": "no preview yet (ambilight running with a 0.3 client?)"})
                    else:
                        self._send(200, data, "image/png" if name.endswith(".png") else "application/json")
                else:
                    self._send(404, {"error": "not found"})
            except BadInput as e:
                self._send(400, {"error": str(e)})
            except Exception as e:
                self._send(502, {"error": str(e)})

        def do_POST(self):
            try:
                try:
                    n = int(self.headers.get("Content-Length") or 0)
                except ValueError:
                    raise BadInput("bad Content-Length")
                if n > 65536:
                    raise BadInput("request too large")
                try:
                    b = json.loads(self.rfile.read(n) or b"{}")
                except ValueError:
                    raise BadInput("body is not JSON")
                if not isinstance(b, dict):
                    raise BadInput("body must be a JSON object")
                lamp = app.lamp
                reply = {"ok": True}
                if self.path == "/api/rear":
                    c = lambda k, d=0: num(b.get(k, d), "int", 0, 255, k)
                    app.set_rear(b.get("mode"), c("r"), c("g"), c("b"), num(b.get("ms", 300), "int", 0, 60000, "ms"))
                elif self.path == "/api/front":
                    lamp.front(bool(b.get("on", True)), num(b.get("bright"), "int", 0, 1000, "bright"),
                               num(b.get("ct"), "int", 2700, 6500, "ct"), num(b.get("ms", 300), "int", 0, 60000, "ms"))
                elif self.path == "/api/settings":
                    app.save_settings(b)
                elif self.path == "/api/preset":
                    app.apply_preset(b.get("preset"))
                elif self.path == "/api/overrides/clear":
                    app.clear_overrides()
                elif self.path == "/api/profile":
                    reply = {"ok": True, "profile": app.update_profile(b)}
                elif self.path == "/api/profile/reset":
                    keep = b.get("keep", [])
                    if not isinstance(keep, list) or any(k not in PROFILE_KEEP for k in keep):
                        raise BadInput("keep: a list of %s" % ", ".join(PROFILE_KEEP))
                    app.reset_profile(keep)
                elif self.path == "/api/profile/save":
                    app.save_named(b.get("name"))
                elif self.path == "/api/profile/load":
                    app.load_named(b.get("name"))
                elif self.path == "/api/patch":
                    if b.get("show"):
                        app.show_patch(b.get("pattern", "white"), b.get("height", 650))
                    else:
                        app.hide_patch()
                elif self.path == "/api/lamp":
                    a = b.get("action")
                    if a == "diag_on": lamp.http("/diag?on=1", "POST")
                    elif a == "diag_off": lamp.http("/diag?on=0", "POST")
                    elif a == "diag_reset": lamp.http("/diag?reset=1", "POST")
                    elif a == "keepalive": lamp.http("/keepalive", "POST")
                    elif a == "revert":
                        with LOCK: app._stop_sources()
                        self._send(200, lamp.http("/revert", "POST")); return
                    else: raise BadInput("unknown action")
                else:
                    self._send(404, {"error": "not found"}); return
                self._send(200, reply)
            except BadInput as e:
                self._send(400, {"error": str(e)})
            except Exception as e:
                self._send(502, {"error": "%s: %s" % (type(e).__name__, e)})
    return H


def main():
    global SETTINGS_FILE
    ap = argparse.ArgumentParser()
    ap.add_argument("--lamp", default="auto",
                    help="lamp address, or auto (default): found by UDP broadcast; an address is "
                         "tried first and the lamp is looked for again when it stops answering")
    ap.add_argument("--broadcast", default=lampnet.BROADCAST,
                    help="where discovery asks (default %(default)s; a subnet broadcast also works)")
    ap.add_argument("--port", type=int, default=8099)
    ap.add_argument("--bind", default="127.0.0.1")
    ap.add_argument("--ambi-bin", default=AMBI_BIN, help="lugn-ambilight binary (default %(default)s)")
    ap.add_argument("--config-dir", default=CONFIG_DIR, help="profile and patch state (default %(default)s)")
    ap.add_argument("--settings", default=SETTINGS_FILE, help="UI settings file (default %(default)s)")
    a = ap.parse_args()
    SETTINGS_FILE = os.path.expanduser(a.settings)
    hint = None if a.lamp == "auto" else a.lamp
    app = App(Lamp(hint), os.path.expanduser(a.ambi_bin), os.path.expanduser(a.config_dir))
    srv = ThreadingHTTPServer((a.bind, a.port), make_handler(app))
    stop = threading.Event()
    # The mode in use before the last stop comes back (auto by default).
    if app.restore.startswith("effect:"):
        app.set_rear(app.restore[7:])
    elif app.restore == "ambilight":
        app.set_rear("ambilight")  # starts once the lamp is found
    elif app.restore in ("off", "solid"):
        app.mode = app.restore  # the lamp keeps what it shows; nothing is sent
    threading.Thread(target=lamp_watch, args=(app, hint, stop),
                     kwargs={"broadcast": a.broadcast}, daemon=True).start()
    threading.Thread(target=follow_loop, args=(app, stop), daemon=True).start()
    def bye(*_):
        app.hide_patch(); app._stop_sources(); os._exit(0)
    signal.signal(signal.SIGTERM, bye)
    print("lamp UI on http://%s:%d  (lamp %s, mode %s)" % (a.bind, a.port, a.lamp, app.mode), flush=True)
    try:
        srv.serve_forever()
    except KeyboardInterrupt:
        app.hide_patch()
        app._stop_sources()


if __name__ == "__main__":
    main()
