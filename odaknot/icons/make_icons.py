#!/usr/bin/env python3
"""Generates the OdakNot toolbar icons (16/32/48/128 px PNG) without any dependency.

Usage:  python3 make_icons.py        (writes icon16.png ... icon128.png next to this file)

The icon is a warm-yellow sticky note with a folded corner and three text lines.
Shapes are described in a 128x128 design space and rasterised with 4x4 supersampling.
"""
import os
import struct
import zlib

SIZES = (16, 32, 48, 128)
SS = 4  # supersampling factor per axis


def in_rrect(x, y, x0, y0, x1, y1, r):
    """True if (x, y) lies inside the rounded rectangle."""
    if x < x0 or x > x1 or y < y0 or y > y1:
        return False
    cx = min(max(x, x0 + r), x1 - r)
    cy = min(max(y, y0 + r), y1 - r)
    return (x - cx) ** 2 + (y - cy) ** 2 <= r * r


def lerp(a, b, t):
    return tuple(a[i] + (b[i] - a[i]) * t for i in range(3))


TOP = (255, 232, 130)
BOTTOM = (245, 176, 0)
FLAP = (205, 140, 0)
INK = (88, 64, 0)
LINES = ((24, 38, 104, 48), (24, 60, 104, 70), (24, 82, 66, 92))


def sample(x, y):
    """Colour of the design at (x, y) in 128-space as (r, g, b, a) or None if transparent."""
    if not in_rrect(x, y, 4, 4, 124, 124, 26):
        return None
    if x + y > 210:  # folded (cut) corner
        return None
    if x >= 86 and y >= 86 and x + y <= 210:  # the fold flap
        shade = (x + y - 172) / 38.0
        c = lerp((222, 160, 8), FLAP, max(0.0, min(1.0, shade)))
        return c + (1.0,)
    for (lx0, ly0, lx1, ly1) in LINES:
        if in_rrect(x, y, lx0, ly0, lx1, ly1, 5):
            return INK + (1.0,)
    return lerp(TOP, BOTTOM, (y - 4) / 120.0) + (1.0,)


def render(size):
    scale = 128.0 / size
    rows = []
    for py in range(size):
        row = bytearray([0])  # PNG filter type 0
        for px in range(size):
            r = g = b = a = 0.0
            for sy in range(SS):
                for sx in range(SS):
                    x = (px + (sx + 0.5) / SS) * scale
                    y = (py + (sy + 0.5) / SS) * scale
                    c = sample(x, y)
                    if c:
                        r += c[0]
                        g += c[1]
                        b += c[2]
                        a += c[3]
            n = SS * SS
            if a:
                row += bytes((round(r / a), round(g / a), round(b / a), round(255 * a / n)))
            else:
                row += bytes((0, 0, 0, 0))
        rows.append(bytes(row))
    return b"".join(rows)


def chunk(tag, data):
    body = tag + data
    return struct.pack(">I", len(data)) + body + struct.pack(">I", zlib.crc32(body) & 0xFFFFFFFF)


def write_png(path, size):
    raw = render(size)
    png = (
        b"\x89PNG\r\n\x1a\n"
        + chunk(b"IHDR", struct.pack(">IIBBBBB", size, size, 8, 6, 0, 0, 0))
        + chunk(b"IDAT", zlib.compress(raw, 9))
        + chunk(b"IEND", b"")
    )
    with open(path, "wb") as fh:
        fh.write(png)


if __name__ == "__main__":
    here = os.path.dirname(os.path.abspath(__file__))
    for s in SIZES:
        out = os.path.join(here, "icon%d.png" % s)
        write_png(out, s)
        print("wrote", out)
