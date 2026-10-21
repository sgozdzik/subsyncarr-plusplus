"""Order candidates before downloading: exact-file matches first, then release name, frame rate and
popularity. Only an ordering: the content check decides which file is used."""

from __future__ import annotations

import math
import re

from .models import Candidate, Query

SOURCES = {
    "web": {"web", "webdl", "web-dl", "webrip", "amzn", "nf", "dsnp", "hmax", "atvp", "hulu"},
    "bluray": {"bluray", "blu-ray", "bdrip", "brrip", "bdremux", "remux", "bd"},
    "hdtv": {"hdtv", "pdtv", "dsr", "tvrip"},
    "dvd": {"dvdrip", "dvd", "dvdscr"},
}
RESOLUTIONS = {"2160p", "1080p", "720p", "576p", "480p"}
SAME_SIZE_BYTES = 20 * 1024
_NOISE = {"x264", "x265", "h264", "h265", "hevc", "avc", "aac", "ac3", "dts", "ddp5", "dd5", "proper", "repack", "mkv"}


def _tokens(text: str) -> list[str]:
    return [t for t in re.split(r"[^a-z0-9]+", text.lower()) if t]


def _group(text: str) -> str | None:
    m = re.search(r"-([A-Za-z0-9]+)(?:\[[^\]]*\])?(?:\.\w{2,4})?$", text.strip())
    if not m:
        return None
    group = m.group(1).lower()
    return None if group in RESOLUTIONS or group in _NOISE else group


def _source(tokens: list[str]) -> str | None:
    joined = set(tokens) | {f"{a}{b}" for a, b in zip(tokens, tokens[1:])}
    for name, words in SOURCES.items():
        if joined & words:
            return name
    return None


def release_match(video_name: str, release: str) -> tuple[int, list[str]]:
    """Score and reasons for how well a release name fits the video's file name."""
    vt, rt = _tokens(video_name), _tokens(release)
    score, why = 0, []
    vg, rg = _group(video_name), _group(release)
    if vg and rg and vg == rg:
        score += 20
        why.append(f"group {rg}")
    vs, rs = _source(vt), _source(rt)
    if vs and rs and vs == rs:
        score += 10
        why.append(rs)
    res = RESOLUTIONS & set(vt) & set(rt)
    if res:
        score += 5
        why.append(next(iter(res)))
    return score, why


def rank(candidates: list[Candidate], query: Query) -> list[Candidate]:
    video_name = query.video.name if query.video else ""
    for c in candidates:
        score, hints = 0.0, []
        if c.hash_match:
            score += 100
            hints.append("made for this exact file")
        # napisy24 lists the size in MB with two decimals, so the same file is within ~10 KB.
        if query.video_size and c.video_size and abs(c.video_size - query.video_size) <= SAME_SIZE_BYTES:
            score += 50
            hints.append("same file size")
        if video_name and c.releases:
            best, why = max((release_match(video_name, r) for r in c.releases), key=lambda x: x[0])
            if best:
                score += best
                hints.append("release " + ", ".join(why))
        if query.video_fps and c.fps:
            if abs(query.video_fps - c.fps) < 0.01:
                score += 5
                hints.append("same frame rate")
            else:
                hints.append(f"{c.fps:g} fps (video {query.video_fps:.3f})")
        score += min(5.0, math.log10((c.downloads or 0) + 1))
        if "machine-translated" in c.flags:
            score -= 30
        if "foreign-parts-only" in c.flags:
            score -= 60
        c.rank, c.hints = round(score, 2), hints
    return sorted(candidates, key=lambda c: c.rank, reverse=True)
