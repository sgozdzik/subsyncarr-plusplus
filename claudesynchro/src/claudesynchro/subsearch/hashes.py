"""Video file hashes used by subtitle sites to find subtitles made for exactly this file."""

from __future__ import annotations

import hashlib
import os
import struct
from pathlib import Path


def napiprojekt_hash(path: str | Path) -> str:
    """MD5 of the first 10 MB."""
    with open(path, "rb") as fh:
        return hashlib.md5(fh.read(10 * 1024 * 1024)).hexdigest()


def napiprojekt_subhash(md5: str) -> str:
    """The second value napiprojekt's API wants next to the hash."""
    idx = [0xE, 0x3, 0x6, 0x8, 0x2]
    mul = [2, 2, 5, 4, 3]
    add = [0, 0xD, 0x10, 0xB, 0x5]
    out = []
    for i, m, a in zip(idx, mul, add):
        t = a + int(md5[i], 16)
        v = int(md5[t : t + 2], 16)
        out.append(f"{v * m:x}"[-1])
    return "".join(out)


def opensubtitles_hash(path: str | Path) -> str | None:
    """File size plus the 64-bit sums of the first and last 64 KB."""
    size = os.path.getsize(path)
    if size < 65536 * 2:
        return None
    total = size
    with open(path, "rb") as fh:
        for offset in (0, size - 65536):
            fh.seek(offset)
            for (value,) in struct.iter_unpack("<q", fh.read(65536)):
                total = (total + value) & 0xFFFFFFFFFFFFFFFF
    return f"{total:016x}"
