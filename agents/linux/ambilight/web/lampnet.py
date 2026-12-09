"""Finding the lamp on the LAN and talking to its UDP control port (stdlib only).

The firmware answers a STATUS request (`4C 01 04 <seq>`, UDP 21325) with a 0x84
status reply to the sender, also when the request was sent to the broadcast address
(see firmware-native/PROTOCOL.md). So the lamp can be found without knowing its IP.
"""
import socket
import struct
import time

CTRL_PORT = 21325
STREAM_PORT = 21324
MAGIC, VERSION, STATUS, STATUS_REPLY = 0x4C, 1, 0x04, 0x84
BROADCAST = "255.255.255.255"


def status_request(seq):
    """A STATUS request whose reply carries `seq` (1..255; 0 would mean no reply)."""
    if not 1 <= seq <= 255:
        raise ValueError("seq must be 1..255")
    return bytes((MAGIC, VERSION, STATUS, seq))


def parse_status(d, seq=None):
    """The fields of a 0x84 status reply, or None if `d` is not one (or answers
    another request than `seq`). Replies of firmware 0.2.0 are 28 bytes; later ones
    add the profile and a second flags byte."""
    if not d or len(d) < 28 or d[0] != MAGIC or d[1] != VERSION or d[2] != STATUS_REPLY:
        return None
    if seq is not None and d[3] != seq:
        return None
    f = d[5]
    out = {"result": d[4],
           "front_on": bool(f & 1), "front_lit": bool(f & 2), "stream_live": bool(f & 4),
           "rear_lit": bool(f & 8), "rail": bool(f & 16), "confirmed": bool(f & 32),
           "rescue_ap": bool(f & 64),
           "front_target_pm": struct.unpack_from("<H", d, 6)[0],
           "front_cur_pm": struct.unpack_from("<H", d, 8)[0],
           "ct_target": struct.unpack_from("<H", d, 10)[0],
           "ct_cur": struct.unpack_from("<H", d, 12)[0],
           "rear_target": list(d[14:17]), "rear_cur": list(d[17:20]),
           "uptime_s": struct.unpack_from("<I", d, 20)[0],
           "rssi": struct.unpack("b", d[24:25])[0], "fw": "%d.%d.%d" % tuple(d[25:28])}
    if len(d) >= 30:
        out["profile"] = "quality" if d[28] & 0x7F == 1 else "perf"
        out["stream_drgb16"] = bool(d[29] & 16)
    return out


def discover(hint=None, timeout=1.0, broadcast=BROADCAST, port=CTRL_PORT, sock=None, seq=None):
    """Asks `hint` (if any) and then the broadcast address for a status reply and
    returns (ip, status) of the first lamp that answers, or None. `sock` is for tests."""
    own = sock is None
    if own:
        sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        sock.setsockopt(socket.SOL_SOCKET, socket.SO_BROADCAST, 1)
    seq = seq or (int(time.monotonic() * 1000) % 255) + 1
    pkt = status_request(seq)
    try:
        targets = ([hint] if hint else []) + [broadcast]
        for i, target in enumerate(targets):
            try:
                sock.sendto(pkt, (target, port))
            except OSError:
                continue
            # A hint gets a short wait of its own before the broadcast goes out.
            wait = timeout / 3 if (hint and i == 0) else timeout
            deadline = time.monotonic() + wait
            while True:
                left = deadline - time.monotonic()
                if left <= 0:
                    break
                sock.settimeout(left)
                try:
                    d, addr = sock.recvfrom(256)
                except (socket.timeout, OSError):
                    break
                st = parse_status(d, seq)
                if st is not None:
                    return addr[0], st
        return None
    finally:
        if own:
            sock.close()


def local_ip_towards(ip, port=CTRL_PORT):
    """This machine's address on the route to `ip` (no packet is sent), or None."""
    s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    try:
        s.connect((ip, port))
        return s.getsockname()[0]
    except OSError:
        return None
    finally:
        s.close()
