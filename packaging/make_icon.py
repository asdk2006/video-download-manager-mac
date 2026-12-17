#!/usr/bin/env python3
"""Draw the app icon (blue rounded square with a white download arrow) and build AppIcon.icns.

usage: make_icon.py OUTPUT.icns     (needs macOS `iconutil`; standard library only)
"""
import os
import shutil
import struct
import subprocess
import sys
import tempfile
import zlib


def draw(size):
    ss = 3 if size <= 256 else 2            # supersampling for smooth edges
    n = size * ss
    r = 0.225 * n

    def in_round(x, y):
        cx = min(max(x, r), n - r)
        cy = min(max(y, r), n - r)
        return (x - cx) ** 2 + (y - cy) ** 2 <= r * r

    def in_arrow(x, y):
        u, v = x / n, y / n
        if 0.44 <= u <= 0.56 and 0.20 <= v <= 0.48:
            return True                                     # shaft
        if 0.40 <= v <= 0.62 and abs(u - 0.5) <= (0.62 - v):
            return True                                     # head
        return 0.24 <= u <= 0.76 and 0.70 <= v <= 0.78      # tray

    cov = []                                                # per-pixel (is_icon, is_white)
    for y in range(n):
        row = []
        for x in range(n):
            if in_round(x + .5, y + .5):
                row.append(2 if in_arrow(x + .5, y + .5) else 1)
            else:
                row.append(0)
        cov.append(row)

    raw = bytearray()
    for y in range(size):
        raw.append(0)
        for x in range(size):
            tot = white = 0
            for dy in range(ss):
                for dx in range(ss):
                    c = cov[y * ss + dy][x * ss + dx]
                    if c:
                        tot += 1
                        if c == 2:
                            white += 1
            if tot == 0:
                raw += bytes((0, 0, 0, 0))
                continue
            w = white / tot                                  # blend blue -> white
            rch = int(10 + (255 - 10) * w)
            gch = int(132 + (255 - 132) * w)
            bch = 255
            raw += bytes((rch, gch, bch, int(255 * tot / (ss * ss))))
    return bytes(raw)


def write_png(path, size):
    raw = draw(size)

    def chunk(t, d):
        c = struct.pack(">I", len(d)) + t + d
        return c + struct.pack(">I", zlib.crc32(t + d) & 0xFFFFFFFF)

    data = (b"\x89PNG\r\n\x1a\n"
            + chunk(b"IHDR", struct.pack(">IIBBBBB", size, size, 8, 6, 0, 0, 0))
            + chunk(b"IDAT", zlib.compress(raw, 9))
            + chunk(b"IEND", b""))
    with open(path, "wb") as f:
        f.write(data)


def main():
    out = sys.argv[1]
    tmp = tempfile.mkdtemp()
    iconset = os.path.join(tmp, "AppIcon.iconset")
    os.makedirs(iconset)
    for base in (16, 32, 128, 256, 512):
        write_png(os.path.join(iconset, "icon_%dx%d.png" % (base, base)), base)
        write_png(os.path.join(iconset, "icon_%dx%d@2x.png" % (base, base)), base * 2)
    subprocess.run(["iconutil", "-c", "icns", iconset, "-o", out], check=True)
    shutil.rmtree(tmp)


if __name__ == "__main__":
    main()
