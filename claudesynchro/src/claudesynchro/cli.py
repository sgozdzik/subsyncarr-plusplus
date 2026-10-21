"""Command line entry point.

    claudesynchro sync --video Movie.mkv --subtitle Movie.pl.srt [--output out.srt] [--json]
    claudesynchro probe --video Movie.mkv
    claudesynchro transcribe --video Movie.mkv --output Movie.transcript.srt
    claudesynchro doctor [--json]
    claudesynchro subs search --title "Show" --season 1 --episode 2 [--video Show.S01E02.mkv] [--json]
    claudesynchro subs find --video Show.S01E02.mkv --output Show.S01E02.pl.srt --title "Show" [--json]
    claudesynchro subs fetch --candidate '{...}' --output Show.S01E02.pl.srt [--json]
    claudesynchro subs check --provider napisy24 [--json]

Exit codes for `sync`: 0 written, 2 not written (low confidence), 3 skipped, 1 error,
4 setup error (cannot run in this environment, e.g. a model download failed; not the file's fault).
With --json the last stdout line is a JSON object with status, message, output and report.

`subs` (finding subtitles): 0 found / saved, 2 nothing suitable found, 3 skipped (the video has
embedded subtitles in that language, or the file exists), 1 error, 4 setup error. Logins and API
keys come from the environment (NAPISY24_USERNAME, NAPISY24_PASSWORD, OPENSUBTITLES_API_KEY, ...).
"""

from __future__ import annotations

import argparse
import json
import sys
import time
import traceback
from pathlib import Path

from .config import Settings


def _log(message: str) -> None:
    print(f"[{time.strftime('%H:%M:%S')}] {message}", file=sys.stderr, flush=True)


def _apply_overrides(settings: Settings, args: argparse.Namespace) -> None:
    if getattr(args, "reference", None):
        settings.reference_order = [p.strip() for p in args.reference.split(",")]
    if getattr(args, "gap_fill", None):
        settings.gap_fill = args.gap_fill
    if getattr(args, "min_confidence", None) is not None:
        settings.min_confidence = args.min_confidence
    if getattr(args, "whisper_model", None):
        settings.whisper_model = args.whisper_model
    if getattr(args, "languages", None):
        settings.languages = [p.strip().lower() for p in args.languages.split(",")]


def cmd_sync(args: argparse.Namespace) -> int:
    from .downloads import SetupError
    from .sync import Outcome, run

    settings = Settings()
    _apply_overrides(settings, args)
    try:
        outcome = run(
            Path(args.video),
            Path(args.subtitle),
            Path(args.output) if args.output else None,
            settings,
            _log,
            reference_file=Path(args.reference_file) if args.reference_file else None,
            check_language=not args.any_language,
        )
    except SetupError as err:
        _log(traceback.format_exc())
        outcome = Outcome("setup_error", str(err))
    except Exception as err:  # noqa: BLE001 - reported to the caller as JSON
        _log(traceback.format_exc())
        outcome = Outcome("error", f"{type(err).__name__}: {err}")
    _log(f"{outcome.status}: {outcome.message}")
    if args.json:
        print(
            json.dumps(
                {
                    "status": outcome.status,
                    "message": outcome.message,
                    "output": outcome.output,
                    "confidence": outcome.confidence,
                    "report": outcome.report,
                },
                ensure_ascii=False,
            )
        )
    return outcome.exit_code


def cmd_probe(args: argparse.Namespace) -> int:
    from .media import probe
    from .references import embedded_candidates

    settings = Settings()
    info = probe(args.video)
    print(f"duration {info.duration:.1f}s, fps {info.fps}")
    for s in info.streams:
        flags = ",".join(f for f, on in (("default", s.default), ("forced", s.forced), ("sdh", s.hearing_impaired)) if on)
        print(f"  #{s.index} {s.type:8} {s.codec:10} {s.language or 'und':4} {flags:20} {s.title}")
    ranked = embedded_candidates(info, None, settings.reference_languages)
    print("embedded reference candidates:", [s.index for s in ranked] or "none")
    return 0


def cmd_transcribe(args: argparse.Namespace) -> int:
    from .media import pick_audio_stream, probe
    from .subtitles import write_srt
    from .transcribe import get_transcript

    settings = Settings()
    _apply_overrides(settings, args)
    info = probe(args.video)
    stream = pick_audio_stream(info, settings.reference_languages)
    if stream is None:
        _log("No audio stream")
        return 1
    cues = get_transcript(info, stream, settings, _log, lambda f: _log(f"{f:.0%}"))
    write_srt(cues, args.output)
    _log(f"Wrote {len(cues)} lines to {args.output}")
    return 0


def _dir_size(path: Path) -> int:
    try:
        # Hugging Face caches link snapshots to blobs; count real files only.
        return sum(f.stat().st_size for f in path.rglob("*") if f.is_file() and not f.is_symlink())
    except OSError:
        return 0


def cmd_doctor(args: argparse.Namespace) -> int:
    """Environment check for the Diagnostics page: versions, CPU support, caches, settings."""
    import dataclasses
    import importlib.metadata
    import os
    import platform
    import shutil

    from . import __version__

    settings = Settings()
    info: dict = {
        "version": __version__,
        "python": sys.version.split()[0],
        "platform": platform.platform(),
        "cpu_count": os.cpu_count(),
        "threads": settings.cpu_threads,
        "ffmpeg": shutil.which("ffmpeg"),
        "ffprobe": shutil.which("ffprobe"),
    }
    packages = {}
    for name in ("numpy", "onnxruntime", "ctranslate2", "faster-whisper", "tokenizers", "huggingface-hub", "av"):
        try:
            packages[name] = importlib.metadata.version(name)
        except importlib.metadata.PackageNotFoundError:
            packages[name] = None
    info["packages"] = packages
    try:
        import ctranslate2

        info["whisper_cpu_compute_types"] = sorted(ctranslate2.get_supported_compute_types("cpu"))
    except Exception as err:  # noqa: BLE001 - reported, not fatal
        info["whisper_cpu_compute_types"] = f"error: {err}"
    try:
        import onnxruntime

        info["onnxruntime_providers"] = onnxruntime.get_available_providers()
    except Exception as err:  # noqa: BLE001
        info["onnxruntime_providers"] = f"error: {err}"

    data = settings.data_dir
    writable = False
    try:
        data.mkdir(parents=True, exist_ok=True)
        probe_file = data / ".write-test"
        probe_file.write_text("ok")
        probe_file.unlink()
        writable = True
    except OSError:
        pass
    info["data_dir"] = {
        "path": str(data),
        "writable": writable,
        "models_mb": round(_dir_size(settings.models_dir) / 1e6, 1),
        "whisper_models": sorted(p.name for p in (settings.models_dir / "whisper").glob("models--*")),
        "transcripts_cached": len(list((settings.cache_dir / "transcripts").glob("*.json"))),
        "reports": len(list(settings.reports_dir.glob("*.json"))),
    }
    from .downloads import check_https, tls_info

    info["network"] = {"huggingface.co": check_https()}
    info["tls"] = tls_info()
    effective = {k: (str(v) if isinstance(v, Path) else v) for k, v in dataclasses.asdict(settings).items()}
    if effective.get("openrouter_api_key"):
        effective["openrouter_api_key"] = "***" + str(effective["openrouter_api_key"])[-4:]
    info["settings"] = effective

    if args.json:
        print(json.dumps(info))
    else:
        print(json.dumps(info, indent=2))
    return 0


# ---------------------------------------------------------------------------
# Finding subtitles
# ---------------------------------------------------------------------------


def _subs_query(args: argparse.Namespace):
    from .subsearch.models import Query

    imdb = (args.imdb or "").strip() or None
    if imdb and not imdb.startswith("tt"):
        imdb = f"tt{imdb}"
    language = args.language or next(iter(Settings().languages), "pl")
    return Query(
        title=(args.title or "").strip() or None,
        year=args.year,
        season=args.season,
        episode=args.episode,
        imdb_id=imdb,
        language=language.strip().lower(),
        video=Path(args.video) if getattr(args, "video", None) else None,
    )


def _subs_providers(args: argparse.Namespace):
    from .subsearch.config import SearchConfig, make_providers

    only = [p.strip() for p in args.providers.split(",")] if getattr(args, "providers", None) else None
    return make_providers(SearchConfig(), Settings().data_dir, only)


def _print_json(args: argparse.Namespace, payload: dict) -> None:
    if args.json:
        print(json.dumps(payload, ensure_ascii=False))


def _load_candidates(path: str | None):
    from .subsearch.models import Candidate

    if not path:
        return None
    data = json.loads(Path(path).read_text(encoding="utf-8"))
    return [Candidate.from_dict(d) for d in data]


def cmd_subs_search(args: argparse.Namespace) -> int:
    from .media import probe
    from .subsearch.finder import search, with_video

    query = _subs_query(args)
    info = None
    if query.video is not None:
        try:
            info = probe(query.video)
        except Exception as err:  # noqa: BLE001 - the search works without it
            _log(f"Could not probe the video: {err}")
    with_video(query, query.video, info)
    providers, skipped = _subs_providers(args)
    candidates, errors = search(query, providers, _log)
    embedded = None
    if info is not None:
        from .subsearch.finder import embedded_language

        embedded = embedded_language(info, query.language)
    _print_json(
        args,
        {
            "status": "ok",
            "query": {k: (str(v) if isinstance(v, Path) else v) for k, v in query.__dict__.items()},
            "candidates": [c.to_dict() for c in candidates],
            "errors": errors,
            "skipped": skipped,
            "embedded": embedded,
        },
    )
    if not args.json:
        for c in candidates:
            print(f"{c.rank:6.1f}  {c.key:28} {', '.join(c.releases)[:80]}  {'; '.join(c.hints)}")
        for name, message in {**errors, **skipped}.items():
            print(f"{name}: {message}")
    return 0 if candidates else 2


def cmd_subs_fetch(args: argparse.Namespace) -> int:
    from .subsearch.finder import FindOutcome, fetch
    from .subsearch.models import Candidate

    query = _subs_query(args)
    providers, _ = _subs_providers(args)
    try:
        candidate = Candidate.from_dict(json.loads(args.candidate))
        outcome = fetch(candidate, query, Path(args.output), providers, _log, replace=args.replace)
    except Exception as err:  # noqa: BLE001 - reported to the caller as JSON
        _log(traceback.format_exc())
        outcome = FindOutcome("error", f"{type(err).__name__}: {err}")
    _log(f"{outcome.status}: {outcome.message}")
    _print_json(args, outcome.to_dict())
    return outcome.exit_code


def cmd_subs_find(args: argparse.Namespace) -> int:
    from .downloads import SetupError
    from .subsearch.finder import FindOutcome, find

    settings = Settings()
    _apply_overrides(settings, args)
    query = _subs_query(args)
    providers, skipped = _subs_providers(args)
    try:
        outcome = find(
            Path(args.video),
            query,
            Path(args.output),
            settings,
            providers,
            _log,
            max_candidates=args.max_candidates,
            min_confidence=args.accept_confidence,
            exclude={k.strip() for k in (args.exclude or "").split(",") if k.strip()},
            candidates=_load_candidates(args.candidates_file),
            replace=args.replace,
            ignore_embedded=args.ignore_embedded,
        )
    except SetupError as err:
        _log(traceback.format_exc())
        outcome = FindOutcome("setup_error", str(err))
    except Exception as err:  # noqa: BLE001
        _log(traceback.format_exc())
        outcome = FindOutcome("error", f"{type(err).__name__}: {err}")
    if skipped and outcome.status in ("no_candidates", "not_found"):
        outcome.errors.update(skipped)
    _log(f"{outcome.status}: {outcome.message}")
    _print_json(args, outcome.to_dict())
    return outcome.exit_code


def cmd_subs_check(args: argparse.Namespace) -> int:
    from .subsearch.config import SearchConfig, make_providers
    from .subsearch.http import HttpError
    from .subsearch.models import ProviderError

    providers, skipped = make_providers(SearchConfig(), Settings().data_dir, [args.provider])
    if not providers:
        result = {"status": "not_configured", "message": skipped.get(args.provider, "not configured")}
    else:
        try:
            result = {"status": "ok", "message": providers[0].check()}
        except (ProviderError, HttpError) as err:
            result = {"status": "error", "message": str(err)}
    _log(f"{args.provider}: {result['status']}: {result['message']}")
    _print_json(args, result)
    return 0 if result["status"] == "ok" else 1


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(prog="claudesynchro", description=__doc__.split("\n")[0])
    sub = parser.add_subparsers(dest="command", required=True)

    p = sub.add_parser("sync", help="synchronise a subtitle file to a video")
    p.add_argument("--video", required=True)
    p.add_argument("--subtitle", required=True)
    p.add_argument("--output")
    p.add_argument("--reference-file", help="use this subtitle file as the reference timeline")
    p.add_argument("--reference", help="reference sources in order, e.g. embedded,external,transcript")
    p.add_argument("--gap-fill", choices=["none", "english", "translate"])
    p.add_argument("--min-confidence", type=float)
    p.add_argument("--whisper-model")
    p.add_argument("--languages", help="subtitle languages to sync, e.g. pl")
    p.add_argument("--any-language", action="store_true", help="do not check the subtitle language")
    p.add_argument("--json", action="store_true", help="print a JSON result as the last stdout line")
    p.set_defaults(func=cmd_sync)

    p = sub.add_parser("probe", help="list streams and reference candidates")
    p.add_argument("--video", required=True)
    p.set_defaults(func=cmd_probe)

    p = sub.add_parser("transcribe", help="write the speech transcript of a video as SRT")
    p.add_argument("--video", required=True)
    p.add_argument("--output", required=True)
    p.add_argument("--whisper-model")
    p.set_defaults(func=cmd_transcribe)

    p = sub.add_parser("doctor", help="check versions, CPU support, caches and settings")
    p.add_argument("--json", action="store_true", help="single-line JSON")
    p.set_defaults(func=cmd_doctor)

    subs = sub.add_parser("subs", help="find and download subtitles").add_subparsers(dest="subs_command", required=True)

    def query_args(p: argparse.ArgumentParser) -> None:
        p.add_argument("--title")
        p.add_argument("--year", type=int)
        p.add_argument("--season", type=int)
        p.add_argument("--episode", type=int)
        p.add_argument("--imdb", help="IMDb id (of the series, for episodes)")
        p.add_argument("--language", help="subtitle language (default: first of CLAUDESYNCHRO_LANGUAGES)")
        p.add_argument("--providers", help="comma-separated, default SUBTITLE_PROVIDERS or all")
        p.add_argument("--json", action="store_true", help="print a JSON result as the last stdout line")

    p = subs.add_parser("search", help="list subtitles found for a title / episode")
    query_args(p)
    p.add_argument("--video", help="the video file (hash search, file size and release matching)")
    p.set_defaults(func=cmd_subs_search)

    p = subs.add_parser("fetch", help="download one search result and save it as UTF-8 SRT")
    query_args(p)
    p.add_argument("--video")
    p.add_argument("--candidate", required=True, help="one candidate from `subs search` (JSON)")
    p.add_argument("--output", required=True)
    p.add_argument("--replace", action="store_true", help="overwrite an existing file")
    p.set_defaults(func=cmd_subs_fetch)

    p = subs.add_parser("find", help="search, check candidates by content and save the best one")
    query_args(p)
    p.add_argument("--video", required=True)
    p.add_argument("--output", required=True, help="where to save the subtitles, e.g. Movie.pl.srt")
    p.add_argument("--max-candidates", type=int, default=5)
    p.add_argument("--accept-confidence", type=float, default=0.6, help="minimum confidence to keep a candidate")
    p.add_argument("--exclude", help="comma-separated candidate keys to skip (provider:id)")
    p.add_argument("--candidates-file", help="JSON list of candidates to check instead of searching")
    p.add_argument("--replace", action="store_true")
    p.add_argument("--ignore-embedded", action="store_true", help="search even if the video has embedded subtitles")
    p.add_argument("--reference", help="reference sources in order, e.g. embedded,external,transcript")
    p.add_argument("--gap-fill", choices=["none", "english", "translate"])
    p.add_argument("--whisper-model")
    p.set_defaults(func=cmd_subs_find)

    p = subs.add_parser("check", help="test a provider's login / API key")
    p.add_argument("--provider", required=True)
    p.add_argument("--json", action="store_true")
    p.set_defaults(func=cmd_subs_check)

    args = parser.parse_args(argv)
    return args.func(args)


if __name__ == "__main__":
    sys.exit(main())
