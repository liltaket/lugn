#!/usr/bin/env python3
"""Calibration patch for lugn-ambilight: a borderless, always-on-top strip along the
top edge of the screen showing a reference pattern, so the screen capture sees it and
the bar shows what the pipeline makes of it. Standard library (tkinter) only.

    python3 calib_patch.py --state ~/.config/lugn-ambilight/patch.json [--width 5120]

The state file is JSON {"pattern": "white", "height": 120} and is re-read every
200 ms (the web UI writes it). The window closes when the file disappears, when it
says {"show": false}, or when the parent process is gone. Pattern names and colours
match src/patterns.rs.
"""
import argparse, json, os, subprocess, sys, time

NAMES = ["white", "grey75", "grey50", "grey25", "greys", "red", "green", "blue", "cyan",
         "magenta", "yellow", "primaries", "skin", "split", "marker", "sweep", "ramp", "black",
         "rgb_thirds", "warm"]


def colour(name, u, t):
    def block(cols):
        return cols[min(int(u * len(cols)), len(cols) - 1)]
    fixed = {"white": (255, 255, 255), "grey75": (191,) * 3, "grey50": (128,) * 3,
             "grey25": (64,) * 3, "red": (255, 0, 0), "green": (0, 255, 0), "blue": (0, 0, 255),
             "cyan": (0, 255, 255), "magenta": (255, 0, 255), "yellow": (255, 255, 0),
             "skin": (224, 172, 105), "warm": (255, 147, 41), "black": (0, 0, 0)}
    if name in fixed:
        return fixed[name]
    if name == "greys":
        return block([(32,) * 3, (64,) * 3, (128,) * 3, (191,) * 3, (255,) * 3])
    if name == "primaries":
        return block([(255, 0, 0), (255, 255, 0), (0, 255, 0), (0, 255, 255), (0, 0, 255), (255, 0, 255)])
    if name == "rgb_thirds":
        return block([(255, 0, 0), (0, 255, 0), (0, 0, 255)])
    if name == "split":
        return block([(255, 0, 0), (0, 0, 255)])
    if name == "marker":
        if abs(u - 0.25) < 0.01:
            return (255, 255, 255)
        if abs(u - 0.75) < 0.01:
            return (255, 0, 0)
        return (40, 40, 40)
    if name == "sweep":
        pos = (t / 8.0) % 1.0
        return (255, 255, 255) if abs(u - pos) < 0.015 else (40, 40, 40)
    if name == "ramp":
        v = int(round(u * 255))
        return (v, v, v)
    return None


def screen_width():
    try:
        out = subprocess.run(["xrandr", "--current"], capture_output=True, text=True, timeout=3).stdout
        for line in out.splitlines():
            if " connected primary " in line:
                return int(line.split(" connected primary ")[1].split("x")[0])
    except Exception:
        pass
    return 5120


def read_state(path):
    try:
        with open(path) as f:
            s = json.load(f)
        return s if isinstance(s, dict) else None
    except (OSError, ValueError):
        return None


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--state", default=os.path.expanduser("~/.config/lugn-ambilight/patch.json"))
    ap.add_argument("--width", type=int, default=0)
    a = ap.parse_args()
    import tkinter as tk
    width = a.width or screen_width()
    parent = os.getppid()
    slices = 512  # vertical slices; 10 px each at 5120
    root = tk.Tk()
    root.overrideredirect(True)
    root.attributes("-topmost", True)
    root.configure(bg="black")
    canvas = tk.Canvas(root, width=width, height=120, bg="black", highlightthickness=0)
    canvas.pack()
    rects = [canvas.create_rectangle(i * width / slices, 0, (i + 1) * width / slices, 4000,
                                     width=0, fill="black") for i in range(slices)]
    shown = {"key": None}
    t0 = time.monotonic()

    def tick():
        s = read_state(a.state)
        if s is None or not s.get("show", True) or os.getppid() != parent:
            root.destroy()
            return
        name = s.get("pattern", "white")
        if colour(name, 0.5, 0.0) is None:
            name = "white"
        try:
            height = max(8, min(1440, int(s.get("height", 120))))
        except (TypeError, ValueError):
            height = 120
        t = time.monotonic() - t0
        key = (name, height, int(t * 20) if name == "sweep" else 0)
        if key != shown["key"]:
            if shown["key"] is None or key[1] != shown["key"][1]:
                root.geometry("%dx%d+0+0" % (width, height))
                canvas.configure(height=height)
            for i, r in enumerate(rects):
                c = colour(name, (i + 0.5) / slices, t)
                canvas.itemconfig(r, fill="#%02x%02x%02x" % c)
            shown["key"] = key
        root.after(50 if name == "sweep" else 200, tick)

    tick()
    root.mainloop()


if __name__ == "__main__":
    sys.exit(main())
