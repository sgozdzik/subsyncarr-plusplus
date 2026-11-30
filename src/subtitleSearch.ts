import { randomUUID } from 'crypto';
import { existsSync, statSync } from 'fs';
import { mkdir, rm, writeFile } from 'fs/promises';
import { basename, dirname, extname, join } from 'path';
import type { ProcessingCoordinator, SubmitResult } from './coordinator';
import { SubtitleSearchState, SubtitleTitle } from './database';
import { EngineOptions, ProcessingResult, runProcess } from './helpers';
import { Library, LibrarySnapshot, LibraryVideo, isInsideScanPaths, searchLanguage } from './library';
import { MediaGuess, guessMedia } from './mediaInfo';
import { getScanConfig } from './config';
import { StateManager } from './stateManager';

const HOUR = 3600000;
const DAY = 24 * HOUR;
const CLI_TIMEOUT_MS = 3 * 60000;
const AUTO_CHECK_MS = 5 * 60000;

/** What to search for; a title saved for the series/movie folder replaces the guessed one. */
export interface SearchQuery {
  title: string | null;
  year: number | null;
  season: number | null;
  episode: number | null;
  imdbId: string | null;
}

/** One video in a subtitle search run (see ProcessingEngine). */
export interface SubtitleSearchItem {
  video: string;
  /** Where the subtitles are saved, e.g. "Movie (2024).pl.srt". */
  target: string;
  query: SearchQuery;
  /** Results of a search in the UI, checked instead of searching again. */
  candidates?: Candidate[];
  /** Search even if the video has an embedded track in the language (picked by hand). */
  ignoreEmbedded?: boolean;
  /**
   * Look for better subtitles than the ones saved (a weak match): keep them unless another candidate
   * matches the video better than `below`; `current` is not checked again.
   */
  improve?: { below: number; current: string | null };
}

export interface Candidate {
  provider: string;
  id: string;
  key?: string;
  releases?: string[];
  [field: string]: unknown;
}

interface FindJson {
  status: string;
  message: string;
  output: string | null;
  synced_output: string | null;
  confidence: number | null;
  chosen: Candidate | null;
  tried: Array<{ key: string; status?: string; confidence?: number; message?: string }>;
  candidates: number;
  errors: Record<string, string>;
}

export interface SubtitleVideoView extends LibraryVideo {
  guess: MediaGuess;
  query: SearchQuery;
  state: SubtitleSearchState | null;
  rejected: number;
  /** When the automatic search will look at this video (if it is on and the video still needs subtitles). */
  autoAt: number | null;
  /** Subtitles we found that match the video weakly: 'weak' to check, 'ok' when marked as fine. */
  review: 'weak' | 'ok' | null;
}

/** Found subtitles matching the video below this are listed for review (the finder stops searching at 90%). */
export const REVIEW_BELOW = 0.9;
const REVIEW_OK_KEY = 'subs_review_ok';

/** Wait before searching again: often while a video is new (subtitles appear within days), rarely later. */
export function nextSearchTime(now: number, firstSeen: number, mtime: number, intervalHours: number): number {
  const age = now - Math.min(firstSeen, mtime > 0 ? mtime : firstSeen);
  const wait = age < 3 * DAY ? intervalHours * HOUR : age < 14 * DAY ? DAY : age < 90 * DAY ? 7 * DAY : 30 * DAY;
  return now + Math.max(wait, intervalHours * HOUR);
}

function lastJsonLine<T>(stdout: string): T | null {
  const line = stdout.trim().split('\n').pop() || '';
  try {
    return JSON.parse(line) as T;
  } catch {
    return null;
  }
}

function queryArgs(query: SearchQuery): string[] {
  const args: string[] = [];
  if (query.title) args.push('--title', query.title);
  if (query.year) args.push('--year', String(query.year));
  if (query.season !== null && query.episode !== null) {
    args.push('--season', String(query.season), '--episode', String(query.episode));
  }
  if (query.imdbId) args.push('--imdb', query.imdbId);
  return args;
}

function cleanQuery(raw: Record<string, unknown> | Partial<SearchQuery> | undefined): Partial<SearchQuery> {
  if (!raw || typeof raw !== 'object') {
    return {};
  }
  const out: Partial<SearchQuery> = {};
  const num = (v: unknown) => {
    const n = typeof v === 'string' && v.trim() === '' ? NaN : Number(v);
    return Number.isInteger(n) && n >= 0 ? n : null;
  };
  if ('title' in raw)
    out.title = typeof raw.title === 'string' && raw.title.trim() ? raw.title.trim().slice(0, 200) : null;
  if ('year' in raw) out.year = num(raw.year);
  if ('season' in raw) out.season = num(raw.season);
  if ('episode' in raw) out.episode = num(raw.episode);
  if ('imdbId' in raw) {
    // "tt0903747", "0903747" or "903747" (leading zeros dropped) -> "tt0903747"
    const m = String(raw.imdbId ?? '')
      .trim()
      .match(/^(?:tt)?(\d{6,9})$|(?:^|\/)tt(\d{6,9})\b/i);
    const digits = m ? m[1] || m[2] : null;
    out.imdbId = digits ? `tt${digits.padStart(7, '0')}` : null;
  }
  return out;
}

export function isCandidate(value: unknown): value is Candidate {
  const c = value as Candidate;
  return Boolean(c) && typeof c === 'object' && typeof c.provider === 'string' && typeof c.id === 'string';
}

/**
 * Finding subtitles for videos that have none: manual searches from the Subtitles page, downloads,
 * and the automatic search (runs through the run queue, so it never overlaps a sync run).
 */
export class SubtitleSearchService {
  private coordinator: ProcessingCoordinator | null = null;
  /** IMDb id and year from Sonarr/Radarr for a video (set by the server; absent in tests). */
  metadata: ((video: string) => { imdbId: string | null; year: number | null } | null) | null = null;
  /** Called when a subtitle file was saved next to a video (Jellyfin is told about it). */
  onSaved: ((video: string, subtitle: string, kind: 'movie' | 'episode' | null) => void) | null = null;
  private timer: NodeJS.Timeout | null = null;
  private ticking = false;

  constructor(
    private stateManager: StateManager,
    private library: Library,
  ) {}

  attach(coordinator: ProcessingCoordinator): void {
    this.coordinator = coordinator;
  }

  private get db() {
    return this.stateManager.getDatabase();
  }

  private get settings() {
    return this.stateManager.settings;
  }

  targetPath(video: string): string {
    return join(dirname(video), `${basename(video, extname(video))}.${searchLanguage()}.srt`);
  }

  /** Logins and keys for the claudesynchro process. */
  private env(): Record<string, string> {
    const c = this.settings.subtitleCredentials();
    return {
      SUBTITLE_PROVIDERS: this.settings.subtitleSearch().providers.value.join(','),
      NAPISY24_USERNAME: c.napisy24Username,
      NAPISY24_PASSWORD: c.napisy24Password,
      OPENSUBTITLES_API_KEY: c.opensubtitlesApiKey,
      OPENSUBTITLES_USERNAME: c.opensubtitlesUsername,
      OPENSUBTITLES_PASSWORD: c.opensubtitlesPassword,
    };
  }

  /** `titles`: saved search titles by folder, when the caller looks up many videos at once. */
  queryFor(
    video: string,
    roots: string[],
    overrides?: Partial<SearchQuery>,
    titles?: Map<string, SubtitleTitle>,
  ): { guess: MediaGuess; query: SearchQuery } {
    const guess = guessMedia(video, roots);
    const saved = titles
      ? titles.get(guess.titleKey)
      : this.db.getSubtitleTitles().find((t) => t.title_key === guess.titleKey);
    const query: SearchQuery = {
      title: saved?.title || guess.title || null,
      year: saved?.year ?? guess.year,
      season: guess.season,
      episode: guess.episode,
      imdbId: saved?.imdb_id || guess.imdbId,
    };
    // Sonarr/Radarr only fill what is missing: a title saved by hand or read from the name wins.
    if (!query.imdbId || query.year === null) {
      let known: { imdbId: string | null; year: number | null } | null = null;
      try {
        known = this.metadata?.(video) ?? null;
      } catch {
        known = null;
      }
      if (known) {
        const imdb = cleanQuery({ imdbId: known.imdbId }).imdbId ?? null;
        query.imdbId = query.imdbId || imdb;
        // A series' year only helps when the title came from its folder (episodes have their own).
        if (query.year === null && guess.kind === 'movie') {
          query.year = known.year;
        }
      }
    }
    Object.assign(query, cleanQuery(overrides));
    return { guess, query };
  }

  // ---------------------------------------------------------------- listing

  /**
   * Records when videos without subtitles were first seen, and notices subtitles we saved that were
   * deleted since (those are searched again, without the deleted candidate).
   */
  private syncStates(snapshot: LibrarySnapshot): Map<string, SubtitleSearchState> {
    const missing = snapshot.videos.filter((v) => v.target === 'no');
    this.db.ensureSubtitleSearchStates(missing.map((v) => v.path));
    const states = new Map(this.db.getSubtitleSearchStates().map((s) => [s.video_path, s]));
    for (const video of missing) {
      const state = states.get(video.path);
      if (
        state &&
        (state.status === 'found' || state.status === 'downloaded') &&
        !existsSync(state.subtitle_path || '')
      ) {
        if (state.candidate_key) {
          this.db.addRejectedCandidates(video.path, [
            { key: state.candidate_key, confidence: state.best_confidence, message: 'deleted after download' },
          ]);
        }
        this.db.updateSubtitleSearchState(video.path, {
          status: 'wanted',
          next_search: null,
          last_message: `${basename(state.subtitle_path || '')} was deleted; searching again`,
        });
        states.set(video.path, this.db.getSubtitleSearchState(video.path)!);
      }
    }
    return states;
  }

  private autoAt(video: LibraryVideo, state: SubtitleSearchState | undefined): number | null {
    const s = this.settings.subtitleSearch();
    if (!s.auto.value || video.target !== 'no' || !state || state.ignored || state.status === 'embedded') {
      return null;
    }
    if (state.status === 'found' || state.status === 'downloaded') {
      return null;
    }
    return Math.max(state.first_seen + s.delayHours.value * HOUR, state.next_search ?? 0);
  }

  async listVideos(refresh = false) {
    const snapshot = await this.library.get(refresh);
    const states = this.syncStates(snapshot);
    const rejected = new Map<string, number>();
    for (const video of snapshot.videos) {
      if (video.target === 'no') {
        rejected.set(video.path, this.db.getRejectedCandidates(video.path).length);
      }
    }
    const titles = new Map(this.db.getSubtitleTitles().map((t) => [t.title_key, t]));
    const reviewOk = this.reviewOk();
    const videos: SubtitleVideoView[] = snapshot.videos.map((video) => {
      const { guess, query } = this.queryFor(video.path, snapshot.roots, undefined, titles);
      const state = states.get(video.path);
      return {
        ...video,
        guess,
        query,
        state: state ?? null,
        rejected: rejected.get(video.path) ?? 0,
        autoAt: this.autoAt(video, state),
        review: this.reviewState(state, reviewOk),
      };
    });
    return {
      roots: snapshot.roots,
      language: snapshot.language,
      scannedAt: snapshot.scannedAt,
      errors: snapshot.errors,
      videos,
      titles: [...titles.values()],
      auto: this.autoInfo(snapshot, states),
      providers: this.providerStatus(),
    };
  }

  // ---------------------------------------------------------------- weak matches

  private reviewOk(): Record<string, string> {
    try {
      return JSON.parse(this.db.getSetting(REVIEW_OK_KEY) || '{}') as Record<string, string>;
    } catch {
      return {};
    }
  }

  private reviewState(state: SubtitleSearchState | undefined, ok: Record<string, string>): 'weak' | 'ok' | null {
    if (
      !state ||
      state.status !== 'found' ||
      state.best_confidence == null ||
      state.best_confidence >= REVIEW_BELOW ||
      !state.subtitle_path ||
      !existsSync(state.subtitle_path)
    ) {
      return null;
    }
    return ok[state.video_path] && ok[state.video_path] === state.candidate_key ? 'ok' : 'weak';
  }

  /** "Looks good" (or undo): remembered for the subtitles saved now; others found later are reviewed again. */
  setReviewed(videoArg: unknown, ok: boolean): void {
    const video = this.checkVideo(videoArg);
    const state = this.db.getSubtitleSearchState(video);
    const map = this.reviewOk();
    if (ok && state?.candidate_key) {
      map[video] = state.candidate_key;
    } else {
      delete map[video];
    }
    this.db.setSetting(REVIEW_OK_KEY, JSON.stringify(map));
  }

  /** Searches again for subtitles matching better than the saved ones; those stay unless one does. */
  async queueImprove(videoArg: unknown): Promise<SubmitResult & { count: number }> {
    const video = this.checkVideo(videoArg);
    const state = this.db.getSubtitleSearchState(video);
    if (!state || state.status !== 'found' || state.best_confidence == null) {
      throw new Error('Only subtitles found by a search (with a match score) can be improved');
    }
    if (!this.coordinator) {
      throw new Error('Not ready');
    }
    const roots = (await this.library.get()).roots;
    const item: SubtitleSearchItem = {
      video,
      target: this.targetPath(video),
      query: this.queryFor(video, roots).query,
      ignoreEmbedded: true,
      improve: { below: state.best_confidence, current: state.candidate_key },
    };
    // force: the sync engines re-create their results from the new subtitles.
    const result = await this.coordinator.submit({ source: 'subtitles', videos: [item], force: true });
    return { ...result, count: 1 };
  }

  providerStatus() {
    const s = this.settings.subtitleSearch();
    const enabled = (name: string) => s.providers.value.includes(name);
    return [
      {
        name: 'napisy24',
        enabled: enabled('napisy24'),
        ready: Boolean(s.napisy24Username.value && s.napisy24Password.set),
        note:
          s.napisy24Username.value && s.napisy24Password.set
            ? 'title search'
            : 'no login: search only, downloads need an account',
      },
      { name: 'napiprojekt', enabled: enabled('napiprojekt'), ready: true, note: 'exact file (hash) only' },
      {
        name: 'opensubtitles',
        enabled: enabled('opensubtitles'),
        ready: s.opensubtitlesApiKey.set,
        note: s.opensubtitlesApiKey.set ? 'title / IMDb search' : 'needs an API key',
      },
    ];
  }

  private dueVideos(snapshot: LibrarySnapshot, states: Map<string, SubtitleSearchState>, now: number): LibraryVideo[] {
    const s = this.settings.subtitleSearch();
    return snapshot.videos
      .filter((video) => {
        const at = this.autoAt(video, states.get(video.path));
        return at !== null && at <= now;
      })
      .sort((a, b) => b.mtime - a.mtime)
      .slice(0, s.maxPerRun.value);
  }

  autoInfo(snapshot?: LibrarySnapshot, states?: Map<string, SubtitleSearchState>) {
    const s = this.settings.subtitleSearch();
    const lastRun = Number(this.db.getSetting('subs_last_auto_run') || 0) || null;
    const now = Date.now();
    let due: number | null = null;
    let waiting: number | null = null;
    if (snapshot && states) {
      const missing = snapshot.videos.filter((v) => v.target === 'no').map((v) => this.autoAt(v, states.get(v.path)));
      due = missing.filter((at) => at !== null && at <= now).length;
      waiting = missing.filter((at) => at !== null && at > now).length;
    }
    return {
      enabled: s.auto.value,
      intervalHours: s.intervalHours.value,
      delayHours: s.delayHours.value,
      maxPerRun: s.maxPerRun.value,
      lastRun,
      nextRun: s.auto.value ? Math.max(now, (lastRun ?? 0) + s.intervalHours.value * HOUR) : null,
      due,
      waiting,
    };
  }

  // ---------------------------------------------------------------- manual actions

  private async cli<T>(
    args: string[],
    timeoutMs = CLI_TIMEOUT_MS,
  ): Promise<{ json: T | null; stderr: string; code: number | null }> {
    const outcome = await runProcess('claudesynchro', args, { timeoutMs, env: this.env() });
    if (outcome.error) {
      throw new Error(`Could not start claudesynchro: ${outcome.error.message}`);
    }
    if (outcome.timedOut) {
      throw new Error(`claudesynchro took longer than ${Math.round(timeoutMs / 1000)}s`);
    }
    return { json: lastJsonLine<T>(outcome.stdout), stderr: outcome.stderr, code: outcome.code };
  }

  private checkVideo(video: unknown): string {
    if (typeof video !== 'string' || !isInsideScanPaths(video) || !existsSync(video)) {
      throw new Error('video must be a video file in the scan paths');
    }
    return video;
  }

  /**
   * Searches napisy24 and OpenSubtitles.com without a video (release check: are there Polish
   * subtitles for this episode/movie, and for which releases). `folder`: the local series/movie
   * folder, whose saved search title wins.
   */
  async lookup(
    query: SearchQuery,
    folder?: string | null,
  ): Promise<{ candidates: Candidate[]; errors: Record<string, string> }> {
    let q = query;
    if (folder) {
      const saved = this.db.getSubtitleTitles().find((t) => t.title_key === folder);
      if (saved) {
        q = { ...q, title: saved.title || q.title, year: saved.year ?? q.year, imdbId: saved.imdb_id || q.imdbId };
      }
    }
    const providers = this.settings
      .subtitleSearch()
      .providers.value.filter((p) => p !== 'napiprojekt') // hash only: needs the file
      .join(',');
    if (!providers) {
      return { candidates: [], errors: {} };
    }
    const { json, stderr } = await this.cli<{ candidates: Candidate[]; errors: Record<string, string> }>(
      ['subs', 'search', '--json', '--providers', providers, ...queryArgs(q)],
      60000,
    );
    if (!json) {
      throw new Error(`Search failed: ${stderr.trim().split('\n').slice(-2).join(' ') || 'no answer'}`);
    }
    return { candidates: json.candidates || [], errors: json.errors || {} };
  }

  async searchCandidates(videoArg: unknown, overrides?: Partial<SearchQuery>) {
    const video = this.checkVideo(videoArg);
    const roots = (await this.library.get()).roots;
    const { guess, query } = this.queryFor(video, roots, overrides);
    const args = ['subs', 'search', '--video', video, '--json', ...queryArgs(query)];
    const { json, stderr } = await this.cli<{
      candidates: Candidate[];
      errors: Record<string, string>;
      skipped: Record<string, string>;
      embedded: boolean | null;
    }>(args);
    if (!json) {
      throw new Error(`Search failed: ${stderr.trim().split('\n').slice(-3).join(' ') || 'no answer'}`);
    }
    const rejected = new Map(this.db.getRejectedCandidates(video).map((r) => [r.candidate_key, r]));
    return {
      video,
      target: this.targetPath(video),
      targetExists: existsSync(this.targetPath(video)),
      guess,
      query,
      embedded: json.embedded,
      errors: json.errors,
      skipped: json.skipped,
      candidates: json.candidates.map((c) => ({
        ...c,
        rejected: rejected.get(c.key || `${c.provider}:${c.id}`) ?? null,
      })),
    };
  }

  /** Downloads one candidate picked by hand, saves it next to the video and queues the sync engines for it. */
  async download(videoArg: unknown, candidate: unknown, overrides?: Partial<SearchQuery>, replace = false) {
    const video = this.checkVideo(videoArg);
    if (!isCandidate(candidate)) {
      throw new Error('candidate must be a search result');
    }
    const roots = (await this.library.get()).roots;
    const { query } = this.queryFor(video, roots, overrides);
    const target = this.targetPath(video);
    const args = [
      'subs',
      'fetch',
      '--video',
      video,
      '--candidate',
      JSON.stringify(candidate),
      '--output',
      target,
      '--json',
    ];
    if (replace) args.push('--replace');
    const { json, stderr } = await this.cli<FindJson>([...args, ...queryArgs(query)]);
    if (!json) {
      throw new Error(`Download failed: ${stderr.trim().split('\n').slice(-3).join(' ') || 'no answer'}`);
    }
    if (json.status !== 'downloaded') {
      throw new Error(json.message);
    }
    this.db.updateSubtitleSearchState(video, {
      status: 'downloaded',
      subtitle_path: target,
      provider: candidate.provider,
      candidate_key: `${candidate.provider}:${candidate.id}`,
      release_name: candidate.releases?.[0] ?? null,
      best_confidence: null,
      last_search: Date.now(),
      next_search: null,
      last_message: json.message,
    });
    this.library.invalidate();
    this.saved(video, target);
    let run: SubmitResult | null = null;
    if (this.coordinator) {
      run = await this.coordinator.submit({ source: 'subtitles', files: [target], force: replace });
    }
    return { target, message: json.message, run };
  }

  private saved(video: string, subtitle: string): void {
    try {
      const kind = guessMedia(video, getScanConfig().includePaths).kind;
      this.onSaved?.(video, subtitle, kind === 'movie' ? 'movie' : kind === 'episode' ? 'episode' : null);
    } catch {
      // Telling others is a nicety; the subtitle is saved either way.
    }
  }

  /** Queues a search run: every video is searched, candidates are checked by content, the best is kept. */
  async queueFind(
    videos: unknown,
    options: { overrides?: Partial<SearchQuery>; candidates?: unknown; source?: 'subtitles' | 'subtitles-auto' } = {},
  ): Promise<SubmitResult & { count: number }> {
    if (!Array.isArray(videos) || videos.length === 0) {
      throw new Error('videos must be a non-empty list');
    }
    if (!this.coordinator) {
      throw new Error('Not ready');
    }
    const roots = (await this.library.get()).roots;
    const candidates = Array.isArray(options.candidates) ? options.candidates.filter(isCandidate) : undefined;
    const items: SubtitleSearchItem[] = videos.map((v) => {
      const video = this.checkVideo(v);
      return {
        video,
        target: this.targetPath(video),
        // A title typed in the search dialog applies to that one video.
        query: this.queryFor(video, roots, videos.length === 1 ? options.overrides : undefined).query,
        candidates: videos.length === 1 ? candidates : undefined,
        ignoreEmbedded: options.source !== 'subtitles-auto',
      };
    });
    const result = await this.coordinator.submit({ source: options.source ?? 'subtitles', videos: items });
    return { ...result, count: items.length };
  }

  async check(provider: unknown): Promise<{ status: string; message: string }> {
    if (typeof provider !== 'string' || !/^[a-z0-9]+$/.test(provider)) {
      throw new Error('provider required');
    }
    const { json, stderr } = await this.cli<{ status: string; message: string }>(
      ['subs', 'check', '--provider', provider, '--json'],
      60000,
    );
    return json ?? { status: 'error', message: stderr.trim().split('\n').pop() || 'no answer' };
  }

  setTitle(titleKey: unknown, value: { title?: unknown; year?: unknown; imdbId?: unknown } | null): void {
    if (typeof titleKey !== 'string' || !isInsideScanPaths(titleKey)) {
      throw new Error('titleKey must be a folder or file in the scan paths');
    }
    const q = cleanQuery(value ?? {});
    this.db.setSubtitleTitle(
      titleKey,
      value === null ? null : { title: q.title ?? null, year: q.year ?? null, imdbId: q.imdbId ?? null },
    );
  }

  setIgnored(videoArg: unknown, ignored: boolean): void {
    const video = this.checkVideo(videoArg);
    this.db.updateSubtitleSearchState(video, { ignored: ignored ? 1 : 0 });
  }

  /** Forget earlier attempts (rejected candidates, waiting time) so the next search starts fresh. */
  reset(videoArg: unknown): void {
    const video = this.checkVideo(videoArg);
    this.db.clearRejectedCandidates(video);
    this.db.updateSubtitleSearchState(video, {
      status: 'wanted',
      attempts: 0,
      next_search: null,
      best_confidence: null,
      last_message: null,
    });
  }

  // ---------------------------------------------------------------- search runs

  /** Runs `claudesynchro subs find` for one video of a search run and records the outcome. */
  async findForRun(item: SubtitleSearchItem, options: EngineOptions): Promise<ProcessingResult> {
    const s = this.settings.subtitleSearch();
    const args = [
      'subs',
      'find',
      '--video',
      item.video,
      '--output',
      item.target,
      '--json',
      '--max-candidates',
      String(s.candidates.value),
      '--accept-confidence',
      String(
        item.improve
          ? Math.min(1, Math.max(s.minConfidence.value / 100, item.improve.below + 0.01))
          : s.minConfidence.value / 100,
      ),
      ...queryArgs(item.query),
    ];
    if (item.improve) args.push('--replace');
    let candidatesFile: string | null = null;
    if (item.candidates && item.candidates.length > 0) {
      const dir = join(process.env.CLAUDESYNCHRO_DATA_DIR || '/app/data/claudesynchro', 'subsearch');
      await mkdir(dir, { recursive: true });
      candidatesFile = join(dir, `candidates-${randomUUID()}.json`);
      await writeFile(candidatesFile, JSON.stringify(item.candidates), 'utf8');
      args.push('--candidates-file', candidatesFile);
    } else {
      const rejected = this.db.getRejectedCandidates(item.video).map((r) => r.candidate_key);
      if (item.improve?.current) rejected.push(item.improve.current);
      if (rejected.length > 0) args.push('--exclude', rejected.join(','));
    }
    if (item.ignoreEmbedded) args.push('--ignore-embedded');

    let outcome;
    try {
      outcome = await runProcess('claudesynchro', args, { ...options, env: this.env() });
    } finally {
      if (candidatesFile) await rm(candidatesFile, { force: true });
    }
    const stderr = outcome.stderr || undefined;
    const now = Date.now();
    const state = this.db.getSubtitleSearchState(item.video);
    const attempt = {
      attempts: (state?.attempts ?? 0) + 1,
      last_search: now,
    };
    const retryAt = nextSearchTime(now, state?.first_seen ?? now, this.videoMtime(item.video), s.intervalHours.value);

    if (outcome.cancelled) {
      return { success: false, cancelled: true, message: 'Cancelled: subtitle search', stderr };
    }
    if (outcome.timedOut || outcome.error) {
      const message = outcome.timedOut
        ? `Timeout: the subtitle search took longer than ${Math.round(options.timeoutMs / 60000)} min`
        : `Could not start claudesynchro: ${outcome.error?.message}`;
      this.db.updateSubtitleSearchState(item.video, {
        ...attempt,
        status: 'error',
        next_search: retryAt,
        last_message: message,
      });
      return { success: false, message, stderr };
    }
    const json = lastJsonLine<FindJson>(outcome.stdout);
    if (!json) {
      const message = `claudesynchro exited with code ${outcome.code}`;
      this.db.updateSubtitleSearchState(item.video, {
        ...attempt,
        status: 'error',
        next_search: retryAt,
        last_message: message,
      });
      return { success: false, message, stderr };
    }

    const rejected = (json.tried || [])
      .filter((t) => t.status === 'rejected')
      .map((t) => ({ key: t.key, confidence: t.confidence ?? null, message: t.message || '' }));
    if (rejected.length > 0) {
      this.db.addRejectedCandidates(item.video, rejected);
    }
    const tried = json.tried?.length ? ` (${json.tried.length} checked)` : '';
    if (item.improve && json.status !== 'found') {
      // The saved subtitles stay; only say what the new search saw.
      const kept = `kept the current ones (${Math.round(item.improve.below * 100)}%)`;
      const message = ['not_found', 'no_candidates', 'no_reference'].includes(json.status)
        ? `No better subtitles: ${json.message}; ${kept}`
        : `Looking for better subtitles failed: ${json.message}; ${kept}`;
      this.db.updateSubtitleSearchState(item.video, { last_search: now, last_message: message });
      const ok = !['error', 'setup_error'].includes(json.status);
      return { success: ok, skipped: ok, message: `${message}${tried}`, stderr: ok ? undefined : stderr };
    }
    switch (json.status) {
      case 'found':
        this.db.updateSubtitleSearchState(item.video, {
          ...attempt,
          status: 'found',
          next_search: null,
          subtitle_path: json.output,
          provider: json.chosen?.provider ?? null,
          candidate_key: json.chosen ? `${json.chosen.provider}:${json.chosen.id}` : null,
          release_name: json.chosen?.releases?.[0] ?? null,
          best_confidence: json.confidence,
          last_message: json.message,
        });
        this.library.invalidate();
        this.saved(item.video, json.output || item.target);
        return {
          success: true,
          message: `Found: ${json.message}${tried}`,
          stdout: outcome.stdout.trim().split('\n').pop(),
        };
      case 'not_found':
      case 'no_candidates':
      case 'no_reference':
        this.db.updateSubtitleSearchState(item.video, {
          ...attempt,
          status: 'not-found',
          next_search: retryAt,
          best_confidence: json.confidence,
          last_message: json.message,
        });
        return { success: true, skipped: true, message: `${json.message}${tried}` };
      case 'embedded':
        this.db.updateSubtitleSearchState(item.video, {
          ...attempt,
          status: 'embedded',
          next_search: null,
          last_message: json.message,
        });
        return { success: true, skipped: true, message: json.message };
      case 'exists':
        this.library.invalidate();
        return { success: true, skipped: true, message: json.message };
      case 'setup_error':
        this.db.updateSubtitleSearchState(item.video, { last_message: json.message });
        return { success: false, setupError: true, message: json.message, stderr };
      default:
        this.db.updateSubtitleSearchState(item.video, {
          ...attempt,
          status: 'error',
          next_search: retryAt,
          last_message: json.message,
        });
        return { success: false, message: json.message, stderr };
    }
  }

  private videoMtime(video: string): number {
    try {
      return statSync(video).mtimeMs;
    } catch {
      return 0;
    }
  }

  // ---------------------------------------------------------------- automatic search

  start(): void {
    this.timer = setInterval(() => void this.autoTick(), AUTO_CHECK_MS);
    this.timer.unref?.();
    setTimeout(() => void this.autoTick(), 60000).unref?.();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** Starts the automatic search when it is on, due, and nothing else is running. */
  async autoTick(): Promise<void> {
    const s = this.settings.subtitleSearch();
    if (!s.auto.value || this.ticking || !this.coordinator || this.coordinator.isRunning()) {
      return;
    }
    const lastRun = Number(this.db.getSetting('subs_last_auto_run') || 0);
    if (Date.now() - lastRun < s.intervalHours.value * HOUR) {
      return;
    }
    try {
      await this.runDue('subtitles-auto');
    } catch (error) {
      console.error(`[${new Date().toISOString()}] Automatic subtitle search failed:`, error);
    }
  }

  /** Searches the videos that are due now (newest first, up to the per-run limit). */
  async runDue(source: 'subtitles' | 'subtitles-auto'): Promise<SubmitResult & { count: number }> {
    this.ticking = true;
    try {
      const snapshot = await this.library.get(true);
      const states = this.syncStates(snapshot);
      const now = Date.now();
      if (source === 'subtitles-auto') {
        this.db.setSetting('subs_last_auto_run', String(now));
      }
      let due = this.dueVideos(snapshot, states, now);
      if (source === 'subtitles' && due.length === 0) {
        // "Search now" from the page: also videos still inside the waiting time.
        due = snapshot.videos
          .filter((v) => v.target === 'no' && !states.get(v.path)?.ignored && states.get(v.path)?.status !== 'embedded')
          .filter((v) => !['found', 'downloaded'].includes(states.get(v.path)?.status ?? ''))
          .sort((a, b) => b.mtime - a.mtime)
          .slice(0, this.settings.subtitleSearch().maxPerRun.value);
      }
      if (due.length === 0) {
        console.log(`[${new Date().toISOString()}] Subtitle search: nothing due`);
        return { count: 0 };
      }
      console.log(`[${new Date().toISOString()}] Subtitle search (${source}): ${due.length} video(s)`);
      const items: SubtitleSearchItem[] = due.map((video) => ({
        video: video.path,
        target: this.targetPath(video.path),
        query: this.queryFor(video.path, snapshot.roots).query,
      }));
      const result = await this.coordinator!.submit({ source, videos: items });
      return { ...result, count: items.length };
    } finally {
      this.ticking = false;
    }
  }
}
