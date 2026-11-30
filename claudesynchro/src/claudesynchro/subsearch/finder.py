"""Search, download, and pick the subtitles that match the video by content.

Release names on subtitle sites rarely match the file exactly. Instead of trusting them, every
candidate (best-ranked first) is aligned against the video's reference (English track or
transcript) and the one with the highest confidence is kept. Subtitles for another episode or
another cut score low and are rejected.
"""

from __future__ import annotations

import os
import time
from dataclasses import dataclass, field
from pathlib import Path
from typing import Callable

from ..align import AlignmentError
from ..config import Settings
from ..language import detect_language
from ..media import MediaInfo, probe
from ..references import NoReferenceError
from ..subtitles import SubtitleFile, clean_text, decode_bytes, parse_subtitles, write_srt
from ..sync import Prepared, align_to, default_output_path, finish, prepare, summarize
from .archive import pick_file, subtitle_files
from .http import HttpError
from .models import Candidate, ProviderError, Query
from .rank import rank

Log = Callable[[str], None]

GOOD_ENOUGH = 0.9


@dataclass
class FindOutcome:
    # found | downloaded | not_found | no_candidates | no_reference | embedded | exists | error | setup_error
    status: str
    message: str
    output: str | None = None
    synced_output: str | None = None
    confidence: float | None = None
    chosen: dict | None = None
    tried: list[dict] = field(default_factory=list)
    candidates: int = 0
    errors: dict[str, str] = field(default_factory=dict)

    @property
    def exit_code(self) -> int:
        return {
            "found": 0, "downloaded": 0, "not_found": 2, "no_candidates": 2, "no_reference": 2,
            "embedded": 3, "exists": 3, "setup_error": 4,
        }.get(self.status, 1)

    def to_dict(self) -> dict:
        return {k: getattr(self, k) for k in self.__dataclass_fields__}


def search(query: Query, providers: list, log: Log) -> tuple[list[Candidate], dict[str, str]]:
    found: dict[str, Candidate] = {}
    errors: dict[str, str] = {}
    for provider in providers:
        log(f"Searching {provider.name}…")
        try:
            results = provider.search(query)
        except (ProviderError, HttpError) as err:
            errors[provider.name] = str(err)
            log(f"{provider.name}: {err}")
            continue
        log(f"{provider.name}: {len(results)} result(s) for {query.describe()}")
        for c in results:
            found.setdefault(c.key, c)
    return rank(list(found.values()), query), errors


def load_candidate(candidate: Candidate, providers: list, query: Query, fps: float | None) -> SubtitleFile:
    provider = next((p for p in providers if p.name == candidate.provider), None)
    if provider is None:
        raise ProviderError(f"{candidate.provider} is not enabled or not configured")
    files: list[tuple[str, bytes]] = []
    for name, data in provider.download(candidate):
        files.extend(subtitle_files(name, data))
    _, data = pick_file(files, query)
    text, encoding = decode_bytes(data)
    try:
        cues, fmt = parse_subtitles(text, fps)
    except ValueError as err:
        raise ProviderError(f"Not a subtitle file ({err})") from err
    return SubtitleFile(cues=cues, format=fmt, encoding=encoding)


def write_subtitle(sub: SubtitleFile, path: Path, replace: bool) -> None:
    """UTF-8 SRT, written atomically; an existing file is only replaced on request."""
    if path.exists() and not replace:
        raise FileExistsError(str(path))
    tmp = path.with_name(f".{path.name}.part")
    write_srt(sub.cues, tmp)
    os.replace(tmp, path)


def embedded_language(info: MediaInfo, language: str) -> bool:
    return any(s.language == language and not s.forced for s in info.of_type("subtitle"))


def with_video(query: Query, video: Path | None, info: MediaInfo | None) -> Query:
    if video is not None:
        query.video = video
        try:
            query.video_size = video.stat().st_size
        except OSError:
            pass
    if info is not None:
        query.video_fps = info.fps
    return query


def fetch(
    candidate: Candidate,
    query: Query,
    output: Path,
    providers: list,
    log: Log,
    replace: bool = False,
) -> FindOutcome:
    """Download one candidate chosen by hand and save it as UTF-8 SRT."""
    info = probe(query.video) if query.video else None
    try:
        sub = load_candidate(candidate, providers, query, info.fps if info else None)
    except (ProviderError, HttpError) as err:
        return FindOutcome("error", str(err), chosen=candidate.to_dict())
    if len(sub.cues) < 10:
        return FindOutcome("error", f"Only {len(sub.cues)} subtitle lines", chosen=candidate.to_dict())
    try:
        write_subtitle(sub, output, replace)
    except FileExistsError:
        return FindOutcome("exists", f"{output.name} already exists", chosen=candidate.to_dict())
    log(f"Saved {candidate.label()} as {output.name} ({sub.format}, {sub.encoding}, {len(sub.cues)} lines)")
    return FindOutcome(
        "downloaded", f"Saved {output.name} ({len(sub.cues)} lines)", output=str(output), chosen=candidate.to_dict()
    )


def find(
    video: Path,
    query: Query,
    output: Path,
    settings: Settings,
    providers: list,
    log: Log,
    max_candidates: int = 5,
    min_confidence: float = 0.6,
    exclude: set[str] | None = None,
    candidates: list[Candidate] | None = None,
    replace: bool = False,
    ignore_embedded: bool = False,
    errors: dict[str, str] | None = None,
) -> FindOutcome:
    started = time.time()
    info = probe(video)
    with_video(query, video, info)
    if not ignore_embedded and embedded_language(info, query.language):
        return FindOutcome("embedded", f"The video already has an embedded {query.language} subtitle track")
    if output.exists() and not replace:
        return FindOutcome("exists", f"{output.name} already exists")

    errors = dict(errors or {})
    if candidates is None:
        candidates, errors = search(query, providers, log)
    else:
        candidates = rank(candidates, query)
    exclude = exclude or set()
    pool = [c for c in candidates if c.key not in exclude][: max(1, max_candidates)]
    outcome = FindOutcome("no_candidates", "", candidates=len(candidates), errors=errors)
    if not pool:
        if candidates:
            outcome.message = f"All {len(candidates)} candidate(s) were checked before and did not match"
        else:
            problems = "; ".join(f"{k}: {v}" for k, v in errors.items())
            outcome.message = f"No subtitles found for {query.describe()}" + (f" ({problems})" if problems else "")
        return outcome

    accept = max(min_confidence, settings.min_confidence)
    prep: Prepared | None = None
    best = None  # (confidence, candidate, sub, alignment)
    log(f"{len(candidates)} candidate(s) found, checking up to {len(pool)} against the video")
    for index, c in enumerate(pool, 1):
        log(f"Candidate {index}/{len(pool)}: {c.label()}")
        entry = {"key": c.key, "provider": c.provider, "id": c.id, "label": c.label(), "rank": c.rank}
        outcome.tried.append(entry)
        try:
            sub = load_candidate(c, providers, query, info.fps)
        except (ProviderError, HttpError) as err:
            entry.update(status="download_error", message=str(err))
            log(f"{c.label()}: {err}")
            continue
        texts = [clean_text(cue.text) for cue in sub.cues]
        lang = detect_language(texts)
        if len(sub.cues) < 10:
            entry.update(status="rejected", message=f"only {len(sub.cues)} lines")
            continue
        if lang is not None and lang != query.language:
            entry.update(status="rejected", message=f"language is {lang}")
            continue
        if prep is None:
            try:
                prep = prepare(info, video, output, sub.cues, query.language, settings, log)
            except NoReferenceError as err:
                outcome.status, outcome.message = "no_reference", f"Cannot check candidates by content: {err}"
                entry.update(status="unchecked", message=str(err))
                return outcome
        try:
            alignment = align_to(prep, sub.cues, settings, log)
        except AlignmentError as err:
            entry.update(status="rejected", confidence=0.0, message=str(err))
            log(f"{c.label()}: {err}")
            continue
        entry.update(status="rejected", confidence=round(alignment.confidence, 3), message=summarize(alignment, prep.reference))
        log(f"{c.label()}: {entry['message']}")
        if best is None or alignment.confidence > best[0]:
            best = (alignment.confidence, c, sub, alignment, entry)
        if alignment.confidence >= GOOD_ENOUGH:
            break

    if best is None or best[0] < accept:
        outcome.status = "not_found"
        outcome.confidence = round(best[0], 3) if best else None
        outcome.message = (
            f"No candidate matched the video (best {best[0]:.0%} {best[1].label()}, minimum {accept:.0%})"
            if best
            else "None of the candidates could be checked"
        )
        return outcome

    confidence, chosen, sub, alignment, entry = best
    entry["status"] = "chosen"
    try:
        write_subtitle(sub, output, replace)
    except FileExistsError:
        return FindOutcome("exists", f"{output.name} appeared while searching; left as it is")
    synced = finish(
        prep, sub, output, default_output_path(output, video, query.language), query.language, alignment,
        settings, log, started,
        extra={"downloaded_from": {**chosen.to_dict(), "tried": outcome.tried}},
    )
    outcome.status = "found"
    outcome.output = str(output)
    outcome.synced_output = synced.output
    outcome.confidence = round(confidence, 3)
    outcome.chosen = chosen.to_dict()
    outcome.message = f"{chosen.label()} · {synced.message}"
    return outcome
