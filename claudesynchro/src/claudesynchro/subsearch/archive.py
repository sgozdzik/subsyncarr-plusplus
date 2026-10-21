"""Getting the subtitle file out of what a provider sent (ZIP, gzip or plain text)."""

from __future__ import annotations

import gzip
import io
import re
import zipfile
from pathlib import PurePosixPath

from .models import ProviderError, Query

SUBTITLE_EXTENSIONS = {".srt", ".sub", ".txt", ".ass", ".ssa", ".vtt", ".mpl", ".tmp"}
MAX_FILE_BYTES = 10 * 1024 * 1024


def subtitle_files(name: str, data: bytes) -> list[tuple[str, bytes]]:
    """Subtitle files in a download, as (name, bytes)."""
    if data[:4] == b"PK\x03\x04":
        files = []
        try:
            with zipfile.ZipFile(io.BytesIO(data)) as zf:
                for info in zf.infolist():
                    path = PurePosixPath(info.filename)
                    if info.is_dir() or "__MACOSX" in path.parts or path.name.startswith("."):
                        continue
                    if path.suffix.lower() not in SUBTITLE_EXTENSIONS or info.file_size > MAX_FILE_BYTES:
                        continue
                    files.append((path.name, zf.read(info)))
        except zipfile.BadZipFile as err:
            raise ProviderError(f"Broken ZIP archive: {err}") from err
        if not files:
            raise ProviderError("The archive has no subtitle files")
        return files
    if data[:2] == b"\x1f\x8b":
        return [(re.sub(r"\.gz$", "", name), gzip.decompress(data))]
    if data[:4] == b"Rar!" or data[:6] == b"7z\xbc\xaf\x27\x1c":
        raise ProviderError("RAR/7z archives are not supported")
    if not data.strip():
        raise ProviderError("Empty download")
    return [(name, data)]


def _episode_matches(name: str, season: int, episode: int) -> bool:
    patterns = [
        rf"s0*{season}[ ._-]*e0*{episode}(?!\d)",
        rf"(?<!\d)0*{season}x0*{episode}(?!\d)",
        rf"(?<!\d){season}{episode:02d}(?!\d)",
    ]
    lower = name.lower()
    return any(re.search(p, lower) for p in patterns)


def pick_file(files: list[tuple[str, bytes]], query: Query) -> tuple[str, bytes]:
    """The file for this episode (season packs), preferring SubRip and the largest file."""
    if len(files) == 1:
        return files[0]
    pool = files
    if query.is_episode:
        matching = [f for f in files if _episode_matches(f[0], query.season or 0, query.episode or 0)]
        if matching:
            pool = matching
        elif all(re.search(r"s\d+[ ._-]*e\d+|\d+x\d+", f[0].lower()) for f in files):
            raise ProviderError(f"The archive has no file for S{query.season:02d}E{query.episode:02d}")
    return max(pool, key=lambda f: (f[0].lower().endswith(".srt"), len(f[1])))
