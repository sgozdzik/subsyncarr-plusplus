# Subsyncarr++

A drop-in replacement for [Subsyncarr Plus](https://github.com/tomtomwillis/subsyncarr_plus) (itself a fork of [subsyncarr](https://github.com/johnpc/subsyncarr)) that adds a fourth engine, **claudesynchro**, which synchronises subtitles **by what is said, not only by when somebody speaks**.

It was built for Polish subtitles, where the subtitle text has to stay (English does not tell you whether a speaker is male or female, Polish does), but it works for any language pair.

- Same container layout as Subsyncarr Plus: same env vars, port `3000`, `/app/data` volume and database. Switching is a change of image name.
- ffsubsync, autosubsync and alass still run as before; claudesynchro writes its own `*.claudesynchro.srt` next to them.
- It can tell Sonarr/Radarr which Usenet releases [have Polish subtitles inside](#preferring-releases-with-polish-subtitles-usenet) before they download.
- It can also [find missing subtitles](#finding-subtitles) (napisy24 by title, napiprojekt, OpenSubtitles.com) and keep only the ones that match the video by content: a fallback for Bazarr, or its replacement.

## What claudesynchro does differently

ffsubsync, autosubsync and alass align **timing patterns**: where speech is in the audio (or where lines are in a reference file) versus where subtitle lines are. They never look at the text, so they cannot tell that a block of subtitles belongs to a scene that is not in your cut, and they always write a result, right or wrong.

claudesynchro compares every subtitle line with a **reference that is known to match your video**, by meaning, across languages ("Gdzie jest Anna?" ≈ "Where is Anna?"):

1. **Reference**, best first: an English (or other) text track embedded in the video → external subtitles next to the video (checked against the audio first) → a Whisper transcript of the audio (local, cached).
2. **Matching**: a small multilingual sentence-embedding model scores every pair of lines; names and numbers count extra; generic lines ("Yes.", "Sorry.") count little.
3. **Timeline**: the best chain of matches is split wherever the time offset jumps. Each jump is a cut, an ad break or an extended scene; frame-rate differences (23.976 / 24 / 25 / 29.97) are detected.
4. **Cuts are resolved line by line**:
   - **subtitles longer than the video** (subtitles for an extended cut, TV edit with trimmed scenes) → the lines of the missing scenes are **dropped**;
   - **video longer than the subtitles** (extended edition, commercial breaks) → the extra scenes are **left empty, filled with the English lines, or translated** by an LLM using the surrounding Polish lines for grammatical gender and names.
5. **Confidence**: every result gets a score and a report (cuts, dropped and filled lines). Below `CLAUDESYNCHRO_MIN_CONFIDENCE` nothing is written, so a wrong subtitle file (another episode, another film) does not produce a broken `.srt`.

Your original subtitle text is never changed; only timing is, plus optional filled-in lines.

### How it compares

Synthetic benchmark (real English/Polish sentence pairs from Tatoeba, ~1,100-line "films", ground truth known; alass given the reference as a subtitle file), share of lines placed within 0.5 s:

| Scenario                                                    | alass                      | claudesynchro                           |
| ----------------------------------------------------------- | -------------------------- | --------------------------------------- |
| Offset, frame rate 25↔23.976, silent ad breaks             | 100 %                      | 100 %                                   |
| Video extended (+3 scenes)                                  | 99.9–100 %                 | 100 %, extra scenes filled with English |
| Subtitles extended (+3 scenes)                              | 41–60 % (no lines dropped) | 100 %, 100 % of extra lines dropped     |
| TV edit with 2–4 lines trimmed from scenes                  | 87–97 %                    | 99.9–100 %                              |
| Noisy transcript reference, subtitles extended + frame rate | 36–78 %                    | 99.7–100 %                              |
| Subtitles for a different film                              | writes garbage             | refuses (no output)                     |

Real audio ([Tears of Steel](https://mango.blender.org), CC-BY, with its Polish community subtitles), "TV version" with a scene cut out, a 90 s ad break and PAL speed-up (24→25 fps), and "extended" version vs. shortened subtitles:

| Scenario                                              | alass (audio, as used by Subsyncarr) | claudesynchro                                          |
| ----------------------------------------------------- | ------------------------------------ | ------------------------------------------------------ |
| TV version, embedded English track                    | 0 / 67 lines within 0.5 s            | **67 / 67**, 9 / 9 lines of the cut scene dropped      |
| TV version, no English subtitles (Whisper `base`)     | 0 / 67                               | **63 / 67**, 7 / 9 dropped                             |
| Extended video, embedded English track                | 0 / 67                               | **67 / 67**, missing scene filled with 9 English lines |
| Extended video, no English subtitles (Whisper `base`) | 0 / 67                               | **64 / 67** (rest within 0.6 s)                        |

Tears of Steel is short and music-heavy, which is hard for audio-pattern engines; on dialogue-heavy films without cuts alass usually does well. Where claudesynchro gains most is cuts, extended editions and ad breaks, and knowing when it got it right.

**Cost** (measured with 4 threads): peak memory is ~0.8 GB with an embedded/external English track and ~0.9 GB when Whisper runs, so a 2 GB container limit leaves room for the Node service. With an English track a film takes seconds. Without one, the audio is transcribed once (cached): a 12-minute film took 5 s on an Apple M5; on a 4-core NAS Celeron my estimate (not yet measured) is 10–30 minutes per 2-hour film with the `base` model.

## Finding subtitles

The **Subtitles** page lists every video in the scan paths that has no subtitles in your language (the first of `CLAUDESYNCHRO_LANGUAGES`, `pl` by default), grouped by show and season. From there you can:

- **🔍 search by title** and pick a result by hand: it is saved as `Video.pl.srt` (UTF-8 SRT) and synced;
- **✨ find the best match by content**, for one video, a whole season (folder ✨) or a selection: up to 5 candidates are downloaded, best-ranked first, each one is aligned against the video like claudesynchro does, and the one with the highest confidence (at least 60 %) is kept. Subtitles for another episode, another cut or in another language score low and are rejected; candidates that did not match are remembered and not downloaded again;
- **✏ set the search title** for a show or film when the subtitle site knows it under another name (it is used for every episode in that folder), with the year or IMDb id if needed.

Why Bazarr misses subtitles that the sites have: its napisy24 provider asks only by **file hash**, so it finds subtitles only if somebody uploaded them for exactly your file. napisy24's own search works by title (and season/episode), which is what this uses. Because every candidate is checked against the video and synced, the release name no longer has to match.

| Site              | How                                          | Needs                                                                                       |
| ----------------- | -------------------------------------------- | ------------------------------------------------------------------------------------------- |
| napisy24.pl       | title (series: title + season + episode)     | a free account to download (searching works without)                                        |
| napiprojekt.pl    | file hash only: subtitles made for your file | nothing. Its title search sits behind a Cloudflare browser check                            |
| OpenSubtitles.com | IMDb id or title, plus the file hash         | an API key (free, from your profile → API consumers); an account for more downloads per day |

Logins and API keys are entered in **Settings → Subtitle search** (stored in the database, never shown again or written to the logs), or set as environment variables.

### Automatic search (running next to Bazarr, or instead of it)

Off by default. When turned on (Settings), every few hours the newest videos without subtitles are searched (through the same queue as sync runs, so it never runs at the same time as one):

- a video is searched only after it has been without subtitles for the **waiting time** (24 h by default) — while Bazarr also runs, it gets the first go; set 0 once Bazarr is switched off;
- videos with subtitles in that language inside the file (embedded track) are skipped;
- what is not found is tried again: every run for 3 days, then daily for 2 weeks, weekly for 3 months, then monthly;
- if you delete subtitles it downloaded, the video is searched again without that candidate.

Found subtitles are saved as `Video.pl.srt` (what Bazarr would write, so Bazarr sees them on its next disk scan and stops searching) and synced; `Video.pl.claudesynchro.srt` is written by the same step, the other engines follow.

| Variable                         | Default                              | Description                                                    |
| -------------------------------- | ------------------------------------ | -------------------------------------------------------------- |
| `NAPISY24_USERNAME`              | _(none)_                             | napisy24 login (or set it in Settings)                         |
| `NAPISY24_PASSWORD`              | _(none)_                             |                                                                |
| `OPENSUBTITLES_API_KEY`          | _(none)_                             | OpenSubtitles.com API key                                      |
| `OPENSUBTITLES_USERNAME`         | _(none)_                             | Optional OpenSubtitles.com account (more downloads per day)    |
| `OPENSUBTITLES_PASSWORD`         | _(none)_                             |                                                                |
| `SUBTITLE_PROVIDERS`             | `napisy24,napiprojekt,opensubtitles` | Sites to use                                                   |
| `SUBTITLE_SEARCH_AUTO`           | `false`                              | Search for missing subtitles automatically                     |
| `SUBTITLE_SEARCH_INTERVAL_HOURS` | `6`                                  | How often the automatic search runs                            |
| `SUBTITLE_SEARCH_DELAY_HOURS`    | `24`                                 | Wait after a video appears before searching (0 without Bazarr) |
| `SUBTITLE_SEARCH_MAX_PER_RUN`    | `10`                                 | Videos per automatic run (newest first)                        |
| `SUBTITLE_SEARCH_CANDIDATES`     | `5`                                  | Candidates downloaded and checked per video                    |
| `SUBTITLE_SEARCH_MIN_CONFIDENCE` | `60`                                 | Minimum match (percent) to keep subtitles                      |

Values set in Settings override these. Checking candidates costs about as much as a claudesynchro sync: seconds with an English track in the file; without one the audio is transcribed once (cached), so the first video of a season without English subtitles takes a while on a NAS CPU.

Command line (inside the container):

```bash
claudesynchro subs search --title "Breaking Bad" --season 1 --episode 2 [--video file.mkv]
claudesynchro subs find --video "Show - S01E02.mkv" --output "Show - S01E02.pl.srt" --title "Show" --season 1 --episode 2
claudesynchro subs check --provider napisy24
```

## Preferring releases with Polish subtitles (Usenet)

Few Usenet releases say "PL" or "MULTi" in the name, but many WEB-DL releases carry Polish subtitles inside the MKV. Subsyncarr++ can sit between Sonarr/Radarr and a newznab indexer and look inside:

1. Sonarr/Radarr search the indexer through `http://subsyncarr:3000/indexer/<sonarr|radarr>/<name>` (API path `/api`, the indexer's own API key, passed through).
2. For releases they would want (asked through their `parse` API: monitored, missing, allowed quality, custom format score above the minimum; at most a few per episode/movie, best first) the NZB is downloaded and the first 1–3 articles of the video are read from your Usenet provider: plain MKV/MP4 or inside a stored RAR4/RAR5, obfuscated names included. The Matroska/MP4 track list gives every subtitle track with its language and forced flag. Polish `.srt` files in the post and MediaInfo in the NFO count too. An indexer `subs` attribute that names Polish is used without downloading anything; one without Polish is not trusted (NZBgeek, for one, lists a single, seemingly random language), so the release is checked.
3. Titles of releases with a full Polish text track get `PLSUBS` before the release group (`Show.S01E01.1080p.WEB-DL.H.264.PLSUBS-GRP`), picture-only Polish subtitles (PGS/VobSub) `PLPGS`. Releases with no Polish text track but a full text track in another language get `TXTSUBS`: subtitles from the sites are then synced against that track instead of a Whisper transcript (faster on a small CPU, and usually more exact). Neither changes what Sonarr/Radarr parse (language, quality, group). Custom formats matching these words decide how much they count.
4. Only the best quality tier on offer is checked (Sonarr/Radarr compare custom format scores only within a quality or quality group; put 1080p and 2160p in one group if Polish subtitles should decide between them), up to 50 releases per episode/movie, likeliest first: MULTi/PL in the name, WEB-DL from Apple TV+, Netflix, Disney+, Max or SkyShowtime, release groups that had Polish subtitles in earlier checks; releases for another language market (GERMAN, FRENCH, ...) last.
5. When none of an episode's/movie's releases has a Polish text track inside (or only picture subtitles), napisy24 and OpenSubtitles.com are asked once (remembered 1 h for new episodes, a day otherwise) which versions Polish subtitles were made for. Releases matching them get `PLSRT` (the same release, else the same group, else the same source and streaming service); after the download the import webhook fetches and syncs those subtitles. Releases with only Polish sound (dubbing, voice-over, no original track) get `PLAUDIO`; Polish sound next to the original is fine, and for a Polish film or series (original language from Sonarr/Radarr) Polish sound is the original, so it is never tagged. Polish originals are also left out of "Without Polish subtitles" and of the automatic replacement. Suggested scores: `PLSUBS` 50, `PLSRT` 35, `PLPGS` 20, `TXTSUBS` 10, `PLAUDIO` -60 (scores add up: `PLPGS` + `TXTSUBS` = 30; a release with only Polish sound falls below 0 and is not grabbed, Polish subtitles or not).
6. A search waits at most the time budget (80 s; Sonarr/Radarr give up on an indexer after about 100 s); slower checks finish in the background and are remembered (by release name, shared across indexers, 90 days). Errors are retried after an hour.

Anything that goes wrong (Usenet, Sonarr API, a parsing error) passes the indexer's answer through unchanged, and the checking can be switched off on the **Releases** page without touching Sonarr/Radarr. For extra safety keep the direct indexer as a second, lower-priority entry: when Subsyncarr++ is down Sonarr/Radarr still search it directly, and while both work the tagged copy of a release scores higher.

Cost: one NZB download per checked release (indexers count these like grabs; there is a daily cap per indexer) and about 1–3 MB of articles. Password-protected or compressed archives cannot be read ("unknown").

**Instead of Bazarr:** add a webhook in Sonarr and Radarr (Settings → Connect → Webhook, _On Import_ and _On Upgrade_, `http://subsyncarr:3000/api/hooks/arr`, POST). Each imported video without Polish subtitles inside or next to it is searched right away (napisy24, napiprojekt, OpenSubtitles.com, every candidate checked against the video) and synced; the automatic search keeps retrying the ones not found. Paths are matched to the scan paths by their tail, so Sonarr/Radarr may mount the library elsewhere.

Everything is set on the **Releases** page: Usenet server (host, port, SSL, login, connections), Sonarr/Radarr URL and API key, the indexers (name + URL) and the limits. The page lists recent searches and every checked release with its subtitle tracks.

## Switching from Subsyncarr Plus (Portainer / QNAP)

1. In your stack, change the image to `ghcr.io/<your-github-user>/subsyncarr-plusplus:latest`.
2. If you set `INCLUDE_ENGINES`, add `claudesynchro` to it (if you do not set it, all four engines run).
3. Raise the memory limit to **2G** (claudesynchro peaks at ~0.9 GB).
4. Optionally set `CLAUDESYNCHRO_LANGUAGES` (default `pl`) and `CLAUDESYNCHRO_GAP_FILL` (default `english`).
5. Redeploy. History, database and logs in `/app/data` are kept. Models (~300 MB) are downloaded into `/app/data/claudesynchro/models` on first use.

The image is `linux/amd64` (Intel/AMD NAS). It is built by GitHub Actions on every push to `main` (see `.github/workflows/docker-publish.yml`).

## claudesynchro settings

| Variable                                 | Default                        | Description                                                                                                                                                            |
| ---------------------------------------- | ------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `CLAUDESYNCHRO_LANGUAGES`                | `pl`                           | Subtitle languages to synchronise (ISO 639-1, comma-separated). Other subtitles are skipped by this engine without starting it. Untagged files are checked by content. |
| `CLAUDESYNCHRO_GAP_FILL`                 | `english`                      | Scenes that exist in the video but not in the subtitles: `none`, `english` (copy the reference lines) or `translate` (LLM via OpenRouter, needs `OPENROUTER_API_KEY`). |
| `CLAUDESYNCHRO_GAP_FILL_PREFIX`          | _(empty)_                      | Text put in front of filled lines, e.g. `[EN] `.                                                                                                                       |
| `CLAUDESYNCHRO_GAP_FILL_FROM_TRANSCRIPT` | `false`                        | Also fill when the reference is a Whisper transcript. Off by default: a "scene" missing from the subtitles may be an ad break, and you would get the ad's speech.      |
| `CLAUDESYNCHRO_MIN_CONFIDENCE`           | `0.5`                          | Do not write a result below this confidence (0–1).                                                                                                                     |
| `CLAUDESYNCHRO_REFERENCE`                | `embedded,external,transcript` | Reference sources, in order of preference. Remove `transcript` to never run Whisper.                                                                                   |
| `CLAUDESYNCHRO_REFERENCE_LANGUAGES`      | `en,*`                         | Preferred reference languages; `*` allows any other language afterwards.                                                                                               |
| `CLAUDESYNCHRO_VERIFY_EXTERNAL`          | `true`                         | Check external reference subtitles against the speech in the audio (in 10-minute windows) before trusting them.                                                        |
| `CLAUDESYNCHRO_TIMEOUT_MS`               | `10800000`                     | Timeout per file (3 h; transcription on a slow CPU takes a while).                                                                                                     |
| `WHISPER_MODEL`                          | `base`                         | `tiny`, `base`, `small`, … Only used when there is no usable subtitle reference. `small` is more accurate and ~2.5× slower.                                            |
| `WHISPER_COMPUTE_TYPE`                   | `int8`                         | CTranslate2 compute type; falls back automatically if the CPU does not support it.                                                                                     |
| `CLAUDESYNCHRO_THREADS`                  | _(all cores)_                  | CPU threads for Whisper and embeddings. Set e.g. `2` to leave room for Plex.                                                                                           |
| `CLAUDESYNCHRO_TRANSCRIBER`              | `local`                        | `local` or `openrouter` (Whisper in the cloud, ~$0.006/min, nothing heavy on the NAS).                                                                                 |
| `CLAUDESYNCHRO_EMBEDDINGS`               | `local`                        | `local` or `openrouter`.                                                                                                                                               |
| `OPENROUTER_API_KEY`                     | _(none)_                       | Only needed for `translate`, or the OpenRouter backends.                                                                                                               |
| `OPENROUTER_MODEL`                       | `anthropic/claude-haiku-5.5`   | LLM for `translate`.                                                                                                                                                   |
| `OPENROUTER_TRANSCRIBE_MODEL`            | `openai/whisper-large-v3`      | Speech-to-text model for `CLAUDESYNCHRO_TRANSCRIBER=openrouter`.                                                                                                       |
| `OPENROUTER_EMBED_MODEL`                 | `baai/bge-m3`                  | Embedding model for `CLAUDESYNCHRO_EMBEDDINGS=openrouter`.                                                                                                             |
| `CLAUDESYNCHRO_DATA_DIR`                 | `/app/data/claudesynchro`      | Models, transcript cache and reports.                                                                                                                                  |

With the defaults nothing leaves your NAS and no LLM is used: the "AI" is a 120 MB multilingual sentence model and, when needed, Whisper.

### Files

```
Movie (2024)/
├── Movie (2024).mkv
├── Movie (2024).pl.srt                  # your subtitles (never modified)
├── Movie (2024).pl.claudesynchro.srt    # claudesynchro result
├── Movie (2024).pl.alass.srt            # other engines, as before
└── Movie (2024).txt                     # Napiprojekt MicroDVD/MPL2 .txt is supported too → Movie (2024).pl.claudesynchro.srt
```

Supported subtitle input: SRT, ASS/SSA, WebVTT, MicroDVD, MPL2 and TMPlayer, in UTF-8/16, CP1250 or ISO-8859-2 (detected automatically). Output is always UTF-8 SRT.

In the web UI, every file shows claudesynchro's summary (confidence, reference, frame rate, cuts, dropped/filled lines) with a link to the full report (`/api/claudesynchro/report?file=…`), which also lists the dropped lines.

### Command line

The engine can be run on its own, inside the container or anywhere Python 3.10+ and ffmpeg are installed:

```bash
docker exec -it subsyncarr-plusplus claudesynchro sync \
  --video "/movies/Movie (2024)/Movie (2024).mkv" \
  --subtitle "/movies/Movie (2024)/Movie (2024).pl.srt"

claudesynchro probe --video movie.mkv                       # streams and reference candidates
claudesynchro transcribe --video movie.mkv --output t.srt   # Whisper transcript as SRT
```

Exit codes: `0` written, `2` not written (low confidence), `3` skipped, `1` error. `--json` prints a machine-readable result.

### Development

```bash
npm install && npm run build && npm test          # Node service (use Node 22)
cd claudesynchro && pip install -e '.[dev]' && pytest
```

## General configuration

All Subsyncarr Plus settings work unchanged. claudesynchro's own settings are listed [above](#claudesynchro-settings).

### Core Configuration

| Variable                    | Default                                     | Description                                                                      |
| --------------------------- | ------------------------------------------- | -------------------------------------------------------------------------------- |
| `SCAN_PATHS`                | `/scan_dir`                                 | Comma-separated directories to scan for SRT files (must be mounted as volumes)   |
| `EXCLUDE_PATHS`             | _(none)_                                    | Comma-separated directories to exclude from scanning                             |
| `CRON_SCHEDULE`             | `0 0 * * *`                                 | Cron expression for sync schedule (daily at midnight), or `disabled` to turn off |
| `MAX_CONCURRENT_SYNC_TASKS` | `1`                                         | Number of subtitle files to process in parallel (higher = faster but more CPU)   |
| `INCLUDE_ENGINES`           | `ffsubsync,autosubsync,alass,claudesynchro` | Which sync engines to use (comma-separated)                                      |
| `SYNC_ENGINE_TIMEOUT_MS`    | `1800000`                                   | Timeout for each sync engine in milliseconds (30 min default)                    |
| `NODE_OPTIONS`              | `--max-old-space-size=512`                  | Node.js options, used here to set memory limit (in MB)                           |
| `TZ`                        | _(system)_                                  | Timezone for logging and cron scheduling (e.g., `America/New_York`)              |
| `PUID`                      | `1000`                                      | User ID for file permissions (run `id -u` to find yours)                         |
| `PGID`                      | `1000`                                      | Group ID for file permissions (run `id -g` to find yours)                        |

### Database & Log Configuration

| Variable                           | Default                        | Description                                 |
| ---------------------------------- | ------------------------------ | ------------------------------------------- |
| `DB_PATH`                          | `/app/data/subsyncarr-plus.db` | SQLite database location                    |
| `LOG_BUFFER_SIZE`                  | `1000`                         | Ring buffer size for in-memory logs         |
| `RETENTION_KEEP_RUNS_DAYS`         | `30`                           | Keep complete runs for N days               |
| `RETENTION_TRIM_LOGS_DAYS`         | `7`                            | Trim logs after N days (keeps summary only) |
| `RETENTION_MAX_LOG_SIZE`           | `10000`                        | Max size for trimmed logs in bytes          |
| `RETENTION_CLEANUP_INTERVAL_HOURS` | `24`                           | How often to run cleanup (in hours)         |

### Timeout Configuration

The `SYNC_ENGINE_TIMEOUT_MS` environment variable controls how long each sync engine can run before being terminated. This prevents hung processes from blocking the queue.

Example configuration:

```yaml
environment:
  - SYNC_ENGINE_TIMEOUT_MS=3600000 # 60 minutes for large files
```

### Directory Structure

Your media directory should be organized with video files and their corresponding subtitle files using matching names:

```txt
/movies
├── Movie Title (2024).mkv
├── Movie Title (2024).srt          # Will be synchronized
├── Movie Title (2024).ffsubsync.srt # Generated output
└── Another Movie.mp4
    └── Another Movie.srt

/tv
├── Show Name/
│   ├── Season 01/
│   │   ├── Show.S01E01.mkv
│   │   └── Show.S01E01.srt
```

The app follows standard naming conventions compatible with Plex, Jellyfin, Emby, and Bazarr.

## Web UI

Subsyncarr Plus includes a comprehensive web-based monitoring interface accessible at `http://localhost:3000` after starting the container.

### UI Features

**Real-time Monitoring:**

- Live progress bars showing current processing status
- File-by-file status updates via WebSocket
- Engine-level detail (see which sync engine is running)
- Current and queued files display

**Manual Control:**

- **Start Full Run** - Process all configured directories immediately
- **Scan Specific Path** - Process a custom directory on demand
- **Stop Processing** - Cancel all remaining files in current run
- **Skip File** - Cancel processing for individual files

**File Management:**

- View completed and skipped files
- Clear processed files from the UI
- Track file status (pending, processing, completed, skipped, error)
- See matched video files for each subtitle

**Processing History:**

- Sortable run history table with timestamps
- Per-run statistics (total, completed, skipped, failed counts)
- Engine-level results summary with notation:
  - **F** = ffsubsync result
  - **Au** = autosubsync result
  - **Al** = alass result
- Duration tracking for each run
- View detailed logs for any past run with copy-to-clipboard functionality

**Subtitles page:** videos without subtitles, search by title, download or pick the best match by content, automatic search status ([details](#finding-subtitles)).

**Configuration Dashboard:**

- Display of monitored paths and excluded paths
- Schedule status with next run time
- Human-readable cron schedule translation

### Database Persistence

Processing history is stored in SQLite and persists across container restarts. Ensure the data volume is mounted:

```yaml
volumes:
  - ./data:/app/data # Database and logs stored here
```

### Sonarr / Radarr in the library

With the Sonarr/Radarr URL and API key set on the Releases page:

- **Without Polish subtitles** (Subtitles page): one row per film and series, with posters. _Find a release
  with PL_ asks Sonarr/Radarr to search the indexers for that episode/movie; the release check looks inside the
  releases even though a file exists, and you pick one to grab (it replaces the file).
- **Replace when missing** (Releases → Settings, off by default): videos that still have no Polish subtitles after
  N days get the best release tagged `PLSUBS` grabbed automatically (at most M per day, each video every 14 days).
  Sonarr/Radarr import it as a custom-format upgrade; the import webhook then checks it again.
- The subtitle search fills a missing IMDb id (and a film's year) from Sonarr/Radarr. Titles saved by hand and
  names read from the files always win.
- **On the calendar** (Overview): episodes and films due in the next 7 days, marked when the service usually
  carries Polish subtitles.
- **Jellyfin** (optional URL + API key): told about every new Polish subtitle file, so it shows up without a
  library scan.

## Advanced Features

### Auto-Skip on Repeated Failures

The app intelligently tracks failures for each file/engine combination. After 3 consecutive failures, that engine will be automatically skipped for that specific file, preventing wasted processing time. You can reset skip status via the API endpoint `/api/skip-status/reset`.

### Memory Management

Optimized for low-memory environments with:

- Configurable memory limits (768MB default, 128MB minimum)
- SQLite optimizations for low RAM usage
- File-based logging with buffering to reduce memory pressure
- Automatic database vacuuming and cleanup
- Ring buffer for in-memory logs

### Log Retention & Cleanup

Automatic cleanup keeps your database size manageable:

- Complete runs retained for 30 days (configurable)
- Logs trimmed after 7 days, keeping only summaries
- Runs beyond retention period are automatically deleted
- Cleanup runs every 24 hours (configurable)

## Troubleshooting

### View Container Logs

```bash
docker logs -f subsyncarr-plus
```

### Check Web UI Logs

Detailed processing logs are available in the Web UI under "Processing History" - click on any run to view full logs.

### Permission Issues

If you encounter permission errors, ensure `PUID` and `PGID` match your host user:

```bash
id -u  # Get your user ID
id -g  # Get your group ID
```

Then update your docker-compose.yaml with these values.

### Memory Issues

If the container is being killed due to OOM (Out Of Memory):

1. Reduce `MAX_CONCURRENT_SYNC_TASKS` to 1
2. Increase memory limit in `NODE_OPTIONS` (e.g., `--max-old-space-size=1024`)
3. Increase memory limit in docker-compose.yaml
4. Reduce `SYNC_ENGINE_TIMEOUT_MS` for faster timeouts
5. Exclude large files or problematic directories with `EXCLUDE_PATHS`

### Files Not Being Processed

Check that:

1. Your subtitle files are named to match video files (e.g., `movie.mkv` and `movie.srt`)
2. `SCAN_PATHS` matches your mounted volumes
3. Files haven't already been synced (check for `.ffsubsync.srt` files)
4. Files aren't being auto-skipped due to repeated failures (check skip status in Web UI)

## Contributing

Issues and pull requests are welcome.

## Credits

- [subsyncarr](https://github.com/johnpc/subsyncarr) by johnpc and [Subsyncarr Plus](https://github.com/tomtomwillis/subsyncarr_plus) by tomtomwillis, which this builds on.
- [ffsubsync](https://github.com/smacke/ffsubsync), [autosubsync](https://github.com/oseiskar/autosubsync), [alass](https://github.com/kaegi/alass).
- [faster-whisper](https://github.com/SYSTRAN/faster-whisper) and [paraphrase-multilingual-MiniLM-L12-v2](https://huggingface.co/sentence-transformers/paraphrase-multilingual-MiniLM-L12-v2) (ONNX export by [Xenova](https://huggingface.co/Xenova/paraphrase-multilingual-MiniLM-L12-v2)) used by claudesynchro.
