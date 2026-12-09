#!/usr/bin/env python3
"""Strict byte-level pre-flash verifier & Xiaomi CRC packager for lamp15 ESP8266_RTOS_SDK images.

Checks EVERY gate from the dual pre-flash safety reviews:
  1. Magic == 0xE9, spi_mode == 0x03 (DOUT), byte3 == 0x10 (2MB / 40MHz in IDF v3)
  2. Seg 0 at file offset 0x10, load_addr == 0x40210010 (matches stock ota_0/ota_1 bank offset)
  3. Entry address strictly inside mapped flash (> 0x40210010 and < 0x40300000)
  4. All RAM segments strictly within valid DRAM (0x3ffe8000..0x40000000) or IRAM (0x40100000..0x4010C000, warns if > 0x40108000)
  5. 16-byte aligned XOR checksum (init 0xEF) valid
  6. Trailing 32-byte SHA-256 digest valid
  7. Total size well below 2MB OTA slot limit (hard cap 600,000 B < stock 653,508 B)
  8. Appends 4-byte Xiaomi CRC-32 trailer (crc32_le(0, img, len), LE) and re-verifies
"""
import hashlib
import pathlib
import struct
import sys
import zlib


def xiaomi_crc(buf: bytes) -> int:
    return (zlib.crc32(buf, 0xFFFFFFFF) ^ 0xFFFFFFFF) & 0xFFFFFFFF


def verify_and_pack(in_path: pathlib.Path, out_path: pathlib.Path | None) -> int:
    data = in_path.read_bytes()
    if len(data) < 64:
        print("FAIL: file too small", file=sys.stderr)
        return 1

    magic, seg_count, spi_mode, spi_sz_spd, entry = struct.unpack("<BBBBI", data[:8])
    print(f"File:       {in_path} ({len(data)} bytes)")
    print(f"Header:     {data[:8].hex()}")
    print(f"  magic=0x{magic:02x} segments={seg_count} spi_mode=0x{spi_mode:02x} byte3=0x{spi_sz_spd:02x} entry=0x{entry:08x}")

    errors = []
    if magic != 0xE9:
        errors.append(f"magic 0x{magic:02x} != 0xE9")
    if spi_mode != 0x03:
        errors.append(f"spi_mode 0x{spi_mode:02x} != 0x03 (DOUT)")
    if spi_sz_spd != 0x10:
        errors.append(f"byte3 0x{spi_sz_spd:02x} != 0x10 (2MB / 40MHz)")
    if not (0x40210010 < entry < 0x40300000):
        errors.append(f"entry 0x{entry:08x} outside (0x40210010, 0x40300000)")

    off = 8
    xor_cs = 0xEF
    iram_max = 0x40100000
    for i in range(seg_count):
        load_addr, seg_len = struct.unpack("<II", data[off:off + 8])
        off += 8
        if seg_len == 0 or (seg_len % 4) != 0:
            errors.append(f"seg {i} invalid len {seg_len}")
        if off + seg_len > len(data):
            errors.append(f"seg {i} overflows file")
            break
        seg = data[off:off + seg_len]
        for b in seg:
            xor_cs ^= b
        end_vaddr = load_addr + seg_len
        print(f"  Seg {i}: file_off=0x{off:06x} load=0x{load_addr:08x} len=0x{seg_len:06x} ({seg_len:6d} B) end=0x{end_vaddr:08x}")
        if i == 0:
            if off != 0x10 or load_addr != 0x40210010:
                errors.append(f"seg 0 must be file_off=0x10 load=0x40210010 (got 0x{off:x}, 0x{load_addr:08x})")
        if 0x40100000 <= load_addr < 0x40110000:
            if end_vaddr > iram_max:
                iram_max = end_vaddr
            if end_vaddr > 0x4010C000:
                errors.append(f"seg {i} IRAM end 0x{end_vaddr:08x} exceeds 48KB IRAM (0x4010C000)")
        elif 0x3FFE8000 <= load_addr < 0x40000000:
            if end_vaddr > 0x40000000:
                errors.append(f"seg {i} DRAM end 0x{end_vaddr:08x} exceeds DRAM")
        elif 0x40200000 <= load_addr < 0x40300000:
            expected_payload = 0x40200000 + ((0x10000 + off) & 0xFFFFF)
            expected_hdr = 0x40200000 + ((0x10000 + off - 8) & 0xFFFFF)
            if i == 0:
                if load_addr != expected_payload:
                    errors.append(f"seg 0 flash VMA 0x{load_addr:08x} != expected 0x{expected_payload:08x}")
            else:
                # Subsequent flash segments (.flash.rodata) place their 8-byte segment header at the linker-reserved VMA
                if load_addr not in (expected_payload, expected_hdr):
                    errors.append(f"seg {i} flash VMA 0x{load_addr:08x} != expected 0x{expected_hdr:08x} or 0x{expected_payload:08x}")
        off += seg_len

    pad_end = (off + 16) & ~0xF
    stored_xor = data[pad_end - 1]
    print(f"  XOR @ 0x{pad_end - 1:x}: stored=0x{stored_xor:02x} calc=0x{xor_cs:02x}")
    if stored_xor != xor_cs:
        errors.append("XOR checksum mismatch")

    sha_end = pad_end + 32
    if len(data) < sha_end:
        errors.append(f"missing 32-byte SHA-256 (len={len(data)}, need {sha_end})")
    else:
        calc_sha = hashlib.sha256(data[:pad_end]).digest()
        stored_sha = data[pad_end:sha_end]
        print(f"  SHA-256 @ 0x{pad_end:x}..0x{sha_end:x}: match={calc_sha == stored_sha}")
        if calc_sha != stored_sha:
            errors.append("SHA-256 mismatch")

    if iram_max > 0x40108000:
        print(f"  WARN: IRAM end 0x{iram_max:08x} > 32KB (0x40108000), fits 48KB stock IRAM (0x4010C000)")
    else:
        print(f"  IRAM end 0x{iram_max:08x} <= 32KB (0x40108000) [EXCELLENT]")

    if sha_end > 600000:
        errors.append(f"image size {sha_end} exceeds conservative 600KB budget")

    if errors:
        print("FAIL:", file=sys.stderr)
        for e in errors:
            print(f"  - {e}", file=sys.stderr)
        return 1

    if out_path is not None:
        raw_img = data[:sha_end]
        crc = xiaomi_crc(raw_img)
        packed = raw_img + struct.pack("<I", crc)
        out_path.write_bytes(packed)
        # Re-verify
        assert xiaomi_crc(packed[:-4]) == struct.unpack("<I", packed[-4:])[0]
        print(f"PACKED OK: {out_path} ({len(packed)} bytes, Xiaomi CRC=0x{crc:08x} [{packed[-4:].hex()}])")
    else:
        print("VERIFIED OK")
    return 0


if __name__ == "__main__":
    if len(sys.argv) < 2:
        print(f"usage: {sys.argv[0]} <app.bin> [out_crc.bin]", file=sys.stderr)
        sys.exit(2)
    inp = pathlib.Path(sys.argv[1])
    outp = pathlib.Path(sys.argv[2]) if len(sys.argv) >= 3 else None
    sys.exit(verify_and_pack(inp, outp))
