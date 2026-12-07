#!/usr/bin/env python3
"""Full-screen test patterns that always give the screen back.

Commands arrive as one JSON object per line on stdin:

    {"solid": [r, g, b]}
    {"rects": [[x, y, w, h, r, g, b], ...], "background": [r, g, b]}
    {"sweep": [r, g, b], "width": 0.1, "period": 2.0}     # block moving left and right
    {"blink": [[r, g, b], [r, g, b]], "period": 1.0}      # alternate the two colours
    {"ball": [r, g, b], "x": 0.5, "y": 0.5, "radius": 0.2}  # round dot, radius of the height
    {"ball": [r, g, b], "period": 4.0, "radius": 0.2}     # the dot moving left and right
    {"ping": true}                                        # keep alive, change nothing
    {"quit": true}

Positions and sizes are fractions of the screen. The window closes on any key or
mouse button, when it loses focus (Alt+Tab, the launcher key), when stdin closes,
after --idle seconds without a command and after --max seconds in total. SIGALRM
ends the process a little later even if Qt stops responding. It never grabs the
keyboard or mouse and never bypasses the window manager.
"""

import argparse
import json
import os
import signal
import sys
import time

from PyQt6.QtCore import QEvent, QPointF, QSocketNotifier, Qt, QTimer
from PyQt6.QtGui import QColor, QPainter
from PyQt6.QtWidgets import QApplication, QWidget

HARD_LIMIT_MARGIN_S = 5


def _rgb(value):
    if not (isinstance(value, list) and len(value) == 3):
        raise ValueError("a colour is [r, g, b]")
    return QColor(*(max(0, min(255, int(v))) for v in value))


def parse(command):
    """Return (kind, data) for one command, or raise ValueError."""
    if not isinstance(command, dict):
        raise ValueError("a command is a JSON object")
    if "quit" in command:
        return "quit", None
    if "ping" in command:
        return "ping", None
    if "solid" in command:
        return "solid", _rgb(command["solid"])
    if "rects" in command:
        rects = []
        for item in command["rects"]:
            if len(item) != 7:
                raise ValueError("a rect is [x, y, w, h, r, g, b]")
            rects.append((tuple(float(v) for v in item[:4]), _rgb(list(item[4:]))))
        return "rects", (_rgb(command.get("background", [0, 0, 0])), rects)
    if "sweep" in command:
        width = float(command.get("width", 0.1))
        period = float(command.get("period", 2.0))
        if not (0 < width <= 1 and period >= 0.1):
            raise ValueError("sweep needs 0 < width <= 1 and period >= 0.1")
        return "sweep", (_rgb(command["sweep"]), width, period)
    if "ball" in command:
        radius = float(command.get("radius", 0.2))
        x = float(command.get("x", 0.5))
        y = float(command.get("y", 0.5))
        period = command.get("period")
        period = None if period is None else float(period)
        if not (0 < radius <= 0.5 and 0 <= x <= 1 and 0 <= y <= 1 and (period is None or period >= 0.5)):
            raise ValueError("ball needs 0 < radius <= 0.5, 0 <= x <= 1 and period >= 0.5")
        return "ball", (_rgb(command["ball"]), radius, (x, y), period)
    if "blink" in command:
        first, second = command["blink"]
        period = float(command.get("period", 1.0))
        # Faster full-screen flashing is a photosensitivity hazard.
        if period < 0.4:
            raise ValueError("blink period must be at least 0.4 s")
        return "blink", (_rgb(first), _rgb(second), period)
    raise ValueError("unknown command")


def report(**event):
    print(json.dumps({"t": time.monotonic(), **event}), flush=True)


class Screen(QWidget):
    def __init__(self, idle_s, max_s):
        super().__init__()
        self.pattern = ("solid", QColor(0, 0, 0))
        self.started = time.monotonic()
        self.last_command = self.started
        self.idle_s = idle_s
        self.max_s = max_s
        self.was_active = False
        self.reason = None
        self.setWindowTitle("Light bar calibration")
        self.setWindowFlag(Qt.WindowType.WindowStaysOnTopHint)
        self.setCursor(Qt.CursorShape.BlankCursor)
        self.timer = QTimer(self)
        self.timer.setTimerType(Qt.TimerType.PreciseTimer)
        self.timer.timeout.connect(self.tick)
        self.timer.start(8)

    def finish(self, reason):
        if self.reason is None:
            self.reason = reason
            report(closed=reason)
            self.timer.stop()
            self.close()
            QApplication.instance().quit()

    def apply(self, line):
        try:
            kind, data = parse(json.loads(line))
        except (ValueError, TypeError) as error:
            report(error=str(error))
            return
        self.last_command = time.monotonic()
        if kind == "quit":
            self.finish("quit")
        elif kind != "ping":
            self.pattern = (kind, data)
            self.pattern_since = self.last_command
            self.repaint()
            report(shown=kind)

    def tick(self):
        now = time.monotonic()
        if now - self.started >= self.max_s:
            self.finish("max-time")
        elif now - self.last_command >= self.idle_s:
            self.finish("idle")
        elif self.pattern[0] in ("sweep", "blink", "ball"):
            self.update()

    def paintEvent(self, _event):
        painter = QPainter(self)
        kind, data = self.pattern
        width, height = self.width(), self.height()
        if kind == "solid":
            painter.fillRect(self.rect(), data)
        elif kind == "rects":
            background, rects = data
            painter.fillRect(self.rect(), background)
            for (x, y, w, h), colour in rects:
                painter.fillRect(
                    round(x * width), round(y * height), round(w * width), round(h * height), colour
                )
        elif kind == "sweep":
            colour, block, period = data
            phase = ((time.monotonic() - self.pattern_since) / period) % 1.0
            position = 1.0 - abs(2.0 * phase - 1.0)
            painter.fillRect(self.rect(), QColor(0, 0, 0))
            painter.fillRect(
                round(position * (1.0 - block) * width), 0, round(block * width), height, colour
            )
        elif kind == "ball":
            colour, radius, (x, y), period = data
            r = radius * height
            if period is not None:
                phase = ((time.monotonic() - self.pattern_since) / period) % 1.0
                x = 1.0 - abs(2.0 * phase - 1.0)
            painter.fillRect(self.rect(), QColor(0, 0, 0))
            painter.setRenderHint(QPainter.RenderHint.Antialiasing)
            painter.setPen(Qt.PenStyle.NoPen)
            painter.setBrush(colour)
            painter.drawEllipse(QPointF(r + x * (width - 2 * r), r + y * (height - 2 * r)), r, r)
        elif kind == "blink":
            first, second, period = data
            phase = ((time.monotonic() - self.pattern_since) / period) % 1.0
            painter.fillRect(self.rect(), first if phase < 0.5 else second)

    def keyPressEvent(self, _event):
        self.finish("key")

    def mousePressEvent(self, _event):
        self.finish("mouse")

    def changeEvent(self, event):
        if event.type() == QEvent.Type.ActivationChange:
            report(active=self.isActiveWindow(), size=[self.width(), self.height()])
            if self.isActiveWindow():
                self.was_active = True
            elif self.was_active:
                self.finish("focus-lost")
        super().changeEvent(event)

    def closeEvent(self, event):
        self.finish("window-closed")
        super().closeEvent(event)


def inhibit_screen_blanking():
    """Ask the desktop not to blank or lock. It forgets the request when we exit."""
    try:
        from PyQt6.QtDBus import QDBusConnection, QDBusInterface

        bus = QDBusConnection.sessionBus()
        saver = QDBusInterface(
            "org.freedesktop.ScreenSaver", "/ScreenSaver", "org.freedesktop.ScreenSaver", bus
        )
        if saver.isValid():
            saver.call("Inhibit", "lugn-calibration", "showing test patterns")
            return saver
    except ImportError:
        pass
    return None


def use_desktop_session():
    """Draw natively on Wayland, also from a shell that does not know about the session."""
    if os.environ.get("QT_QPA_PLATFORM"):
        return
    runtime = os.environ.get("XDG_RUNTIME_DIR")
    if not os.environ.get("WAYLAND_DISPLAY") and runtime:
        if os.path.exists(os.path.join(runtime, "wayland-0")):
            os.environ["WAYLAND_DISPLAY"] = "wayland-0"
    if os.environ.get("WAYLAND_DISPLAY"):
        os.environ["QT_QPA_PLATFORM"] = "wayland"


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    parser.add_argument("--idle", type=float, default=30.0, help="close after this long without a command")
    parser.add_argument("--max", type=float, default=900.0, help="close after this long in total")
    args = parser.parse_args(argv)
    if not (0 < args.idle <= 300 and 0 < args.max <= 3600):
        parser.error("--idle is at most 300 s and --max at most 3600 s")

    signal.signal(signal.SIGALRM, signal.SIG_DFL)
    signal.alarm(int(args.max) + HARD_LIMIT_MARGIN_S)
    signal.signal(signal.SIGINT, signal.SIG_DFL)
    signal.signal(signal.SIGTERM, signal.SIG_DFL)

    use_desktop_session()
    app = QApplication(sys.argv[:1])
    window = Screen(args.idle, args.max)
    inhibitor = inhibit_screen_blanking()

    buffered = bytearray()

    def read_stdin():
        chunk = os.read(sys.stdin.fileno(), 65536)
        if not chunk:
            window.finish("stdin-closed")
            return
        buffered.extend(chunk)
        while b"\n" in buffered and window.reason is None:
            line, _, rest = bytes(buffered).partition(b"\n")
            buffered[:] = rest
            if line.strip():
                window.apply(line)

    notifier = QSocketNotifier(sys.stdin.fileno(), QSocketNotifier.Type.Read)
    notifier.activated.connect(read_stdin)

    window.showFullScreen()
    window.activateWindow()
    report(open=[window.width(), window.height()], inhibited=inhibitor is not None)
    app.exec()
    return 0


if __name__ == "__main__":
    sys.exit(main())
