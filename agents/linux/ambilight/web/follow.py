"""Auto mode: the rear light follows Lugn (stdlib only, no I/O in the state logic).

Lugn answers `GET <url>/api/lamp15/ambilight` (header `Authorization: Bearer
<token>`) with {"ambilight": "off" | "cinema" | "gaming", "reason": "..."} and, from
Lugn versions that know the strip under the desk, "under": {"mode": "bottom" |
"average" | "weighted" | "top", "host": "<LB100 address>"} or null. `url` and
`token` come from ~/.config/lugn-ambilight/follow.json. "cinema"/"gaming": run the
ambilight with that preset; "off": stop it and send nothing, so the lamp goes back to
Lugn's own light. No config, or no answer for longer than `STALE_S`: off.
"""
import json
import os
import stat
import urllib.error
import urllib.request

ANSWERS = ("off", "cinema", "gaming")
UNDER_MODES = ("bottom", "average", "weighted", "top")
# The answer did not say anything about the strip under the desk (older Lugn).
UNSAID = "unsaid"
STALE_S = 20.0
POLL_S = 1.0
MAX_BACKOFF_S = 8.0


class ConfigError(ValueError):
    pass


def read_config(path):
    """(url, token, warning): the follow config, or ConfigError if it is missing or
    invalid. `warning` is set when other users can read the file (it holds a token)."""
    try:
        st = os.stat(path)
        with open(path) as f:
            data = json.load(f)
    except FileNotFoundError:
        raise ConfigError("no %s" % path)
    except (OSError, ValueError) as e:
        raise ConfigError("%s unreadable: %s" % (path, type(e).__name__))
    if not isinstance(data, dict):
        raise ConfigError("%s must be a JSON object" % path)
    url, token = data.get("url"), data.get("token")
    if not isinstance(url, str) or not url.startswith(("http://", "https://")):
        raise ConfigError("%s: url must be http://host:port" % path)
    if not isinstance(token, str) or not token:
        raise ConfigError("%s: token missing" % path)
    warning = None
    if st.st_mode & (stat.S_IRWXG | stat.S_IRWXO):
        warning = "%s is readable by other users (chmod 600 it)" % path
    return url.rstrip("/"), token, warning


def parse_under(data):
    """(mode, host) for the strip under the desk, None for off, UNSAID if absent."""
    if "under" not in data:
        return UNSAID
    u = data["under"]
    if u is None:
        return None
    if not isinstance(u, dict) or u.get("mode") not in UNDER_MODES:
        raise ValueError("answer has an invalid 'under'")
    host = u.get("host")
    parts = host.split(".") if isinstance(host, str) else []
    if len(parts) != 4 or not all(p.isdigit() and 0 <= int(p) <= 255 for p in parts):
        raise ValueError("answer has an invalid 'under.host'")
    return u["mode"], host


def parse_full(body):
    """(ambilight, reason, under) from Lugn's JSON answer; ValueError if it is not one."""
    data = _load(body)
    reason = data.get("reason", "")
    return data["ambilight"], reason if isinstance(reason, str) else "", parse_under(data)


def _load(body):
    try:
        data = json.loads(body)
    except (TypeError, ValueError, UnicodeDecodeError):
        raise ValueError("answer is not JSON")
    if not isinstance(data, dict) or data.get("ambilight") not in ANSWERS:
        raise ValueError("answer has no valid 'ambilight'")
    return data


def parse_answer(body):
    """(ambilight, reason) from Lugn's JSON answer; ValueError if it is not one."""
    ambilight, reason, _ = parse_full(body)
    return ambilight, reason


def fetch(url, token, timeout=3.0):
    """One poll. Errors are reduced to a short text that never contains the token."""
    req = urllib.request.Request(url + "/api/lamp15/ambilight",
                                 headers={"Authorization": "Bearer " + token,
                                          "Accept": "application/json"})
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r:
            return parse_full(r.read(4096))
    except urllib.error.HTTPError as e:
        raise ValueError("Lugn answered HTTP %d" % e.code)
    except (urllib.error.URLError, OSError) as e:
        raise ValueError("Lugn unreachable (%s)" % type(getattr(e, "reason", e)).__name__)


class FollowState:
    """What Lugn last said and when; what the light should do now."""

    def __init__(self, stale_s=STALE_S):
        self.stale_s = stale_s
        self.answer = None      # last valid answer
        self.reason = ""
        self.ok_t = None        # time of the last valid answer
        self.error = ""         # last problem (empty after a valid answer)
        self.failures = 0
        self.under = UNSAID     # (mode, host), None (off) or UNSAID

    def on_answer(self, t, answer, reason="", under=UNSAID):
        if answer not in ANSWERS:
            raise ValueError(answer)
        self.answer, self.reason, self.ok_t = answer, reason, t
        self.under = under
        self.error, self.failures = "", 0

    def on_error(self, t, error):
        self.error = error
        self.failures += 1

    def on_no_config(self, t, error):
        """No usable follow.json: off at once (there is nothing to wait for)."""
        self.answer, self.reason, self.ok_t = None, "", None
        self.under = UNSAID
        self.on_error(t, error)

    def wanted(self, t):
        """(preset or None, why). None means off: no client, nothing sent."""
        if self.ok_t is None:
            return None, "off: " + (self.error or "no answer from Lugn yet")
        age = t - self.ok_t
        if age > self.stale_s:
            return None, "off: Lugn not answering for %.0f s (%s)" % (age, self.error or "no answer")
        if self.answer == "off":
            return None, "off (Lugn: %s)" % (self.reason or "no reason given")
        return self.answer, "%s (Lugn: %s)" % (self.answer, self.reason or "no reason given")

    def delay(self):
        """Seconds to the next poll: POLL_S, doubling after each failure up to
        MAX_BACKOFF_S."""
        if self.failures == 0:
            return POLL_S
        return min(MAX_BACKOFF_S, POLL_S * 2 ** min(self.failures, 4))


def decide(running, wanted):
    """What to do with the ambilight client. `running` and `wanted` are
    (preset, lamp ip[, under-desk strip]) or None. Returns "start", "restart", "stop" or "keep"."""
    if wanted is None or wanted[1] is None:
        return "stop" if running else "keep"
    if running is None:
        return "start"
    return "keep" if tuple(running) == tuple(wanted) else "restart"
