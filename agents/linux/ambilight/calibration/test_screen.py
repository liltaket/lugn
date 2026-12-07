"""Runs on Qt's offscreen platform, so no window appears on a real screen."""

import json
import os
import subprocess
import sys
import time
import unittest

os.environ["QT_QPA_PLATFORM"] = "offscreen"

from PyQt6.QtCore import Qt  # noqa: E402
from PyQt6.QtTest import QTest  # noqa: E402
from PyQt6.QtWidgets import QApplication  # noqa: E402

import screen  # noqa: E402

HERE = os.path.dirname(os.path.abspath(__file__))
app = QApplication.instance() or QApplication([])


def run(args, lines=(), close_stdin=False):
    process = subprocess.Popen(
        [sys.executable, os.path.join(HERE, "screen.py"), *args],
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        stderr=subprocess.DEVNULL,
        text=True,
    )
    for line in lines:
        process.stdin.write(json.dumps(line) + "\n")
    process.stdin.flush()
    if close_stdin:
        process.stdin.close()
    started = time.monotonic()
    process.wait(timeout=20)
    events = [json.loads(line) for line in process.stdout.read().splitlines() if line.startswith("{")]
    process.stdout.close()
    if not close_stdin:
        process.stdin.close()
    closed = [event["closed"] for event in events if "closed" in event]
    return closed, events, time.monotonic() - started


class WaysOut(unittest.TestCase):
    def test_silent_controller_loses_the_screen(self):
        closed, _, took = run(["--idle", "1", "--max", "30"])
        self.assertEqual(closed, ["idle"])
        self.assertLess(took, 10)

    def test_total_time_is_capped(self):
        closed, _, _ = run(["--idle", "30", "--max", "1"])
        self.assertEqual(closed, ["max-time"])

    def test_dead_controller_loses_the_screen(self):
        closed, _, _ = run(["--idle", "30"], [{"solid": [1, 2, 3]}], close_stdin=True)
        self.assertEqual(closed, ["stdin-closed"])

    def test_quit_command(self):
        closed, events, _ = run([], [{"solid": [255, 0, 0]}, {"quit": True}])
        self.assertEqual(closed, ["quit"])
        self.assertIn("solid", [event.get("shown") for event in events])

    def test_any_key_or_click_closes(self):
        for press, reason in (
            (lambda w: QTest.keyClick(w, Qt.Key.Key_A), "key"),
            (lambda w: QTest.keyClick(w, Qt.Key.Key_Escape), "key"),
            (lambda w: QTest.mouseClick(w, Qt.MouseButton.LeftButton), "mouse"),
        ):
            window = screen.Screen(idle_s=30, max_s=30)
            window.show()
            press(window)
            self.assertEqual(window.reason, reason)


class Patterns(unittest.TestCase):
    def pixel(self, window, x, y):
        colour = window.grab().toImage().pixelColor(x, y)
        return colour.red(), colour.green(), colour.blue()

    def test_solid_and_rects_paint_exact_colours(self):
        window = screen.Screen(idle_s=30, max_s=30)
        window.resize(100, 40)
        window.show()
        window.apply('{"solid": [12, 200, 7]}')
        self.assertEqual(self.pixel(window, 50, 20), (12, 200, 7))
        window.apply('{"rects": [[0, 0, 0.5, 1, 255, 0, 0]], "background": [0, 0, 255]}')
        self.assertEqual(self.pixel(window, 10, 20), (255, 0, 0))
        self.assertEqual(self.pixel(window, 90, 20), (0, 0, 255))
        window.timer.stop()

    def test_ball_sits_where_asked(self):
        window = screen.Screen(idle_s=30, max_s=30)
        window.resize(200, 40)
        window.show()
        window.apply('{"ball": [0, 0, 255], "x": 0, "radius": 0.5}')
        self.assertEqual(self.pixel(window, 20, 20), (0, 0, 255))
        self.assertEqual(self.pixel(window, 180, 20), (0, 0, 0))
        window.apply('{"ball": [0, 0, 255], "x": 1, "radius": 0.5}')
        self.assertEqual(self.pixel(window, 180, 20), (0, 0, 255))
        window.timer.stop()

    def test_bad_commands_are_rejected(self):
        for command in (
            {"solid": [1, 2]},
            {"blink": [[0, 0, 0], [255, 255, 255]], "period": 0.1},
            {"sweep": [1, 1, 1], "width": 0},
            {"nope": 1},
            [1],
        ):
            with self.assertRaises((ValueError, TypeError)):
                screen.parse(command)


if __name__ == "__main__":
    unittest.main()
