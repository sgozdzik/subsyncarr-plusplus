import { basename } from 'path';
import { getScanConfig } from '../config';
import { SubsyncarrPlusDatabase } from '../database';
import { ArrClient, ArrKind } from './arr';
import { foreignMarket } from './likelihood';
import { mapToLocal } from './webhook';

/**
 * What Sonarr and Radarr know about the library: which series/movie a video belongs to (IMDb ids,
 * posters, network), what is coming up, and finding + grabbing a release with Polish subtitles
 * inside for a video that has none.
 */

export interface ArrItem {
  kind: ArrKind;
  id: number;
  title: string;
  year: number | null;
  imdbId: string | null;
  arrPath: string;
  /** The same folder under our scan paths (null when it is not there). */
  localPath: string | null;
  /** Series: the network ("Apple TV+"); movies: the studio. */
  network: string | null;
  monitored: boolean;
  /** Original language ("English", "Polish"), null when the app does not say. */
  originalLanguage: string | null;
}

/** A Polish film or series: the original sound is Polish, so it needs no Polish subtitles. */
export function polishOriginal(item: Pick<ArrItem, 'originalLanguage'> | null | undefined): boolean {
  return item?.originalLanguage === 'Polish';
}

export interface ArrRelease {
  guid: string;
  indexerId: number;
  indexer: string;
  title: string;
  quality: string;
  size: number;
  ageDays: number | null;
  score: number;
  formats: string[];
  rejections: string[];
  /** The tag our release check gave it. */
  pl: 'PLSUBS' | 'PLPGS' | 'PLSRT' | null;
  /** Fine to grab as a replacement: the only rejections are about the file it already has. */
  replaceable: boolean;
  /** Languages the app parsed from the name; "Unknown" when none is named (the original). */
  languages: string[];
}

export interface HuntEvent {
  at: number;
  video: string;
  label: string;
  how: 'manual' | 'auto';
  outcome: 'grabbed' | 'none' | 'error';
  release: string | null;
  message: string;
}

export interface CalendarEntry {
  kind: ArrKind;
  itemId: number;
  at: number;
  title: string;
  detail: string;
  network: string | null;
  hasFile: boolean;
  /** Streaming service that usually carries Polish subtitles, when the network is one. */
  plLikely: string | null;
}

export interface RecentImport {
  kind: ArrKind;
  itemId: number;
  at: number;
  title: string;
  detail: string;
  quality: string;
  release: string;
  /** The imported file under our scan paths (null when it is not there, e.g. replaced since). */
  localPath: string | null;
}

export interface QueueEntry {
  kind: ArrKind;
  itemId: number | null;
  title: string;
  release: string;
  /** downloading, importPending, importBlocked, failedPending… */
  state: string;
  status: string;
  message: string;
  progress: number | null;
  eta: number | null;
  added: number | null;
}

interface HistoryResource {
  date: string;
  sourceTitle?: string;
  quality?: { quality?: { name?: string } };
  data?: Record<string, string>;
  seriesId?: number;
  movieId?: number;
  series?: { title?: string };
  episode?: { seasonNumber: number; episodeNumber: number; title?: string };
  movie?: { title?: string; year?: number };
}

interface QueueResource {
  title?: string;
  size?: number;
  sizeleft?: number;
  estimatedCompletionTime?: string;
  added?: string;
  trackedDownloadState?: string;
  trackedDownloadStatus?: string;
  status?: string;
  errorMessage?: string;
  statusMessages?: Array<{ title?: string; messages?: string[] }>;
  seriesId?: number;
  movieId?: number;
  series?: { title?: string };
  episode?: { seasonNumber: number; episodeNumber: number };
  movie?: { title?: string; year?: number };
}

interface SeriesResource {
  id: number;
  title: string;
  year?: number;
  imdbId?: string;
  path: string;
  network?: string;
  monitored: boolean;
  originalLanguage?: { name?: string };
}
interface MovieResource {
  id: number;
  title: string;
  year?: number;
  imdbId?: string;
  path: string;
  studio?: string;
  monitored: boolean;
  originalLanguage?: { name?: string };
  hasFile?: boolean;
  inCinemas?: string;
  digitalRelease?: string;
  physicalRelease?: string;
}
interface EpisodeResource {
  id: number;
  seriesId: number;
  seasonNumber: number;
  episodeNumber: number;
  title?: string;
  airDateUtc?: string;
  hasFile: boolean;
  monitored: boolean;
  episodeFileId?: number;
  series?: SeriesResource;
}
interface ReleaseResource {
  guid: string;
  indexerId: number;
  indexer?: string;
  title: string;
  size?: number;
  age?: number;
  quality?: { quality?: { name?: string } };
  customFormatScore?: number;
  customFormats?: Array<{ name: string }>;
  rejections?: Array<string | { reason?: string }>;
  protocol?: string;
  /** Languages the app parsed from the name ("Unknown" means none named, i.e. the original). */
  languages?: Array<{ name?: string }>;
}

const ITEMS_TTL_MS = 10 * 60 * 1000;
const POSTER_TTL_MS = 24 * 3600 * 1000;
const SEARCH_TIMEOUT_MS = 4 * 60 * 1000;
const HUNT_LOG_KEY = 'rc_hunt_log';
const RETRY_HUNT_MS = 14 * 86400000;

/** Services whose WEB-DLs usually carry Polish subtitles (and the name to show). */
const PL_SERVICES: Array<[RegExp, string]> = [
  [/apple/i, 'Apple TV+'],
  [/netflix/i, 'Netflix'],
  [/disney/i, 'Disney+'],
  [/hbo|\bmax\b/i, 'Max'],
  [/skyshowtime|paramount|showtime/i, 'SkyShowtime'],
  [/canal\+|canal plus/i, 'Canal+'],
  [/amazon|prime video/i, 'Prime Video'],
];

export function plService(network: string | null | undefined): string | null {
  if (!network) {
    return null;
  }
  return PL_SERVICES.find(([re]) => re.test(network))?.[1] ?? null;
}

export function releaseTag(title: string): ArrRelease['pl'] {
  for (const tag of ['PLSUBS', 'PLPGS', 'PLSRT'] as const) {
    if (new RegExp(`(^|[^A-Za-z0-9])${tag}([^A-Za-z0-9]|$)`).test(title)) {
      return tag;
    }
  }
  return null;
}

/** Rejections that only say "you already have a file": grabbing by hand replaces it, which is the point. */
const REPLACE_OK = /upgrade|cutoff|existing (episode )?file|already (has|meets)|not wanted in profile.*existing/i;

export function toRelease(r: ReleaseResource): ArrRelease {
  const rejections = (r.rejections || []).map((x) => (typeof x === 'string' ? x : x.reason || '')).filter(Boolean);
  return {
    guid: r.guid,
    indexerId: r.indexerId,
    indexer: r.indexer || '',
    title: r.title,
    quality: r.quality?.quality?.name || '',
    size: r.size || 0,
    ageDays: typeof r.age === 'number' ? r.age : null,
    score: r.customFormatScore ?? 0,
    formats: (r.customFormats || []).map((f) => f.name),
    rejections,
    pl: releaseTag(r.title),
    replaceable: rejections.every((x) => REPLACE_OK.test(x)),
    languages: (r.languages || []).map((l) => l.name || '').filter(Boolean),
  };
}

/**
 * A release for another language market (GERMAN.DL for an English series: German sound by default).
 * Judged against the original language when the app gives it, so FRENCH for a French film is the
 * original; by the words in the name otherwise.
 */
export function otherMarket(release: ArrRelease, originalLanguage?: string | null): boolean {
  if (originalLanguage) {
    const named = release.languages.filter((l) => l !== 'Unknown');
    return named.length > 0 && !named.includes(originalLanguage);
  }
  return foreignMarket(release.title);
}

/**
 * Best first: full Polish text inside, then PLSRT, then pictures; releases for another language
 * market (GERMAN.DL, ...: German audio by default) after the others; then the app's own score.
 */
export function rankReleases(list: ArrRelease[], originalLanguage?: string | null): ArrRelease[] {
  const tagRank = { PLSUBS: 3, PLSRT: 2, PLPGS: 1 } as const;
  return [...list].sort(
    (a, b) =>
      (b.pl ? tagRank[b.pl] : 0) - (a.pl ? tagRank[a.pl] : 0) ||
      Number(b.replaceable) - Number(a.replaceable) ||
      Number(otherMarket(a, originalLanguage)) - Number(otherMarket(b, originalLanguage)) ||
      b.score - a.score ||
      b.size - a.size,
  );
}

/** The release a replacement grabs: Polish text inside, nothing against it but the existing file. */
export function pickReplacement(list: ArrRelease[], originalLanguage?: string | null): ArrRelease | null {
  return rankReleases(list, originalLanguage).find((r) => r.pl === 'PLSUBS' && r.replaceable) ?? null;
}

export class ArrLibrary {
  private cache: { at: number; items: ArrItem[] } | null = null;
  private loading: Promise<ArrItem[]> | null = null;
  private posters = new Map<string, { at: number; type: string; body: Buffer }>();
  private running = new Set<string>();

  constructor(
    private db: SubsyncarrPlusDatabase,
    private client: (kind: ArrKind) => ArrClient,
    private hunt: (kind: ArrKind, keys: string[]) => void,
    private roots: () => string[] = () => getScanConfig().includePaths,
  ) {}

  private configured(kind: ArrKind): ArrClient | null {
    const c = this.client(kind);
    return c.configured ? c : null;
  }

  // ---------------------------------------------------------------- items

  async items(force = false): Promise<ArrItem[]> {
    if (!force && this.cache && Date.now() - this.cache.at < ITEMS_TTL_MS) {
      return this.cache.items;
    }
    if (!this.loading) {
      this.loading = this.load().finally(() => (this.loading = null));
    }
    return this.loading;
  }

  /** Cached items without waiting (refreshed in the background when stale); [] before the first load. */
  cachedItems(): ArrItem[] {
    if (!this.cache || Date.now() - this.cache.at > ITEMS_TTL_MS) {
      this.items().catch(() => undefined);
    }
    return this.cache?.items ?? [];
  }

  private async load(): Promise<ArrItem[]> {
    const roots = this.roots();
    const items: ArrItem[] = [];
    const errors: string[] = [];
    const sonarr = this.configured('sonarr');
    const radarr = this.configured('radarr');
    await Promise.all([
      sonarr
        ?.get<SeriesResource[]>('series', 30000)
        .then((list) =>
          list.forEach((s) =>
            items.push({
              kind: 'sonarr',
              id: s.id,
              title: s.title,
              year: s.year || null,
              imdbId: s.imdbId || null,
              arrPath: s.path,
              localPath: mapToLocal(s.path, roots),
              network: s.network || null,
              monitored: s.monitored,
              originalLanguage: s.originalLanguage?.name || null,
            }),
          ),
        )
        .catch((e: Error) => errors.push(e.message)),
      radarr
        ?.get<MovieResource[]>('movie', 30000)
        .then((list) =>
          list.forEach((m) =>
            items.push({
              kind: 'radarr',
              id: m.id,
              title: m.title,
              year: m.year || null,
              imdbId: m.imdbId || null,
              arrPath: m.path,
              localPath: mapToLocal(m.path, roots),
              network: m.studio || null,
              monitored: m.monitored,
              originalLanguage: m.originalLanguage?.name || null,
            }),
          ),
        )
        .catch((e: Error) => errors.push(e.message)),
    ]);
    if (errors.length && !items.length && this.cache) {
      throw new Error(errors.join('; '));
    }
    this.cache = { at: Date.now(), items };
    return items;
  }

  /** The series/movie whose folder holds this video (by the cached list). */
  itemForVideo(video: string, items = this.cachedItems()): ArrItem | null {
    let best: ArrItem | null = null;
    for (const item of items) {
      if (item.localPath && video.startsWith(`${item.localPath}/`)) {
        if (!best || item.localPath.length > (best.localPath?.length ?? 0)) {
          best = item;
        }
      }
    }
    return best;
  }

  /** IMDb id and year for the subtitle search; null when unknown (never blocks on the network). */
  metadataFor(video: string): { imdbId: string | null; year: number | null } | null {
    const item = this.itemForVideo(video);
    return item ? { imdbId: item.imdbId, year: item.year } : null;
  }

  // ---------------------------------------------------------------- posters, calendar

  async poster(kind: ArrKind, id: number): Promise<{ type: string; body: Buffer } | null> {
    const key = `${kind}:${id}`;
    const cached = this.posters.get(key);
    if (cached && Date.now() - cached.at < POSTER_TTL_MS) {
      return cached;
    }
    const client = this.configured(kind);
    if (!client) {
      return null;
    }
    const image = await client.cover(id, 'poster-250.jpg');
    this.posters.set(key, { at: Date.now(), ...image });
    if (this.posters.size > 600) {
      const oldest = [...this.posters.entries()].sort((a, b) => a[1].at - b[1].at).slice(0, 100);
      oldest.forEach(([k]) => this.posters.delete(k));
    }
    return image;
  }

  async calendar(days = 7): Promise<{ entries: CalendarEntry[]; errors: string[] }> {
    const start = new Date(Date.now() - 12 * 3600 * 1000);
    const end = new Date(Date.now() + days * 86400000);
    const range = `start=${start.toISOString()}&end=${end.toISOString()}&unmonitored=false`;
    const entries: CalendarEntry[] = [];
    const errors: string[] = [];
    const sonarr = this.configured('sonarr');
    const radarr = this.configured('radarr');
    await Promise.all([
      sonarr
        ?.get<EpisodeResource[]>(`calendar?${range}&includeSeries=true`)
        .then((list) =>
          list.forEach((e) => {
            if (!e.airDateUtc) {
              return;
            }
            const network = e.series?.network || null;
            entries.push({
              kind: 'sonarr',
              itemId: e.seriesId,
              at: Date.parse(e.airDateUtc),
              title: e.series?.title || 'Episode',
              detail: `S${String(e.seasonNumber).padStart(2, '0')}E${String(e.episodeNumber).padStart(2, '0')}${e.title ? ` · ${e.title}` : ''}`,
              network,
              hasFile: e.hasFile,
              plLikely: plService(network),
            });
          }),
        )
        .catch((e: Error) => errors.push(e.message)),
      radarr
        ?.get<MovieResource[]>(`calendar?${range}`)
        .then((list) =>
          list.forEach((m) => {
            const dates: Array<[string | undefined, string]> = [
              [m.digitalRelease, 'digital release'],
              [m.physicalRelease, 'Blu-ray/DVD release'],
              [m.inCinemas, 'in cinemas'],
            ];
            const hit = dates
              .map(([d, label]) => [d ? Date.parse(d) : NaN, label] as const)
              .find(([t]) => t >= start.getTime() && t <= end.getTime());
            if (!hit) {
              return;
            }
            entries.push({
              kind: 'radarr',
              itemId: m.id,
              at: hit[0],
              title: `${m.title}${m.year ? ` (${m.year})` : ''}`,
              detail: hit[1],
              network: m.studio || null,
              hasFile: Boolean(m.hasFile),
              plLikely: null,
            });
          }),
        )
        .catch((e: Error) => errors.push(e.message)),
    ]);
    entries.sort((a, b) => a.at - b.at);
    return { entries, errors };
  }

  /** What Sonarr/Radarr imported lately, and what is downloading or stuck in their queues. */
  async recent(days = 14): Promise<{ imports: RecentImport[]; queue: QueueEntry[]; errors: string[] }> {
    const since = new Date(Date.now() - days * 86400000).toISOString();
    const roots = this.roots();
    const imports: RecentImport[] = [];
    const queue: QueueEntry[] = [];
    const errors: string[] = [];
    const code = (e?: { seasonNumber: number; episodeNumber: number }) =>
      e ? `S${String(e.seasonNumber).padStart(2, '0')}E${String(e.episodeNumber).padStart(2, '0')}` : '';
    const jobs: Array<Promise<unknown>> = [];
    for (const kind of ['sonarr', 'radarr'] as const) {
      const client = this.configured(kind);
      if (!client) {
        continue;
      }
      const include = kind === 'sonarr' ? 'includeSeries=true&includeEpisode=true' : 'includeMovie=true';
      jobs.push(
        client
          .get<HistoryResource[]>(`history/since?date=${since}&eventType=downloadFolderImported&${include}`, 20000)
          .then((list) =>
            list.forEach((h) => {
              const importedPath = h.data?.importedPath || '';
              imports.push({
                kind,
                itemId: (kind === 'sonarr' ? h.seriesId : h.movieId) ?? 0,
                at: Date.parse(h.date),
                title:
                  kind === 'sonarr'
                    ? h.series?.title || 'Episode'
                    : `${h.movie?.title || 'Movie'}${h.movie?.year ? ` (${h.movie.year})` : ''}`,
                detail: kind === 'sonarr' ? `${code(h.episode)}${h.episode?.title ? ` · ${h.episode.title}` : ''}` : '',
                quality: h.quality?.quality?.name || '',
                release: h.sourceTitle || '',
                localPath: importedPath ? mapToLocal(importedPath, roots) : null,
              });
            }),
          )
          .catch((e: Error) => errors.push(e.message)),
        client
          .get<{ records?: QueueResource[] }>(`queue?pageSize=100&${include}`, 20000)
          .then((page) =>
            (page.records || []).forEach((q) => {
              const messages = (q.statusMessages || []).flatMap((m) => m.messages || []);
              queue.push({
                kind,
                itemId: (kind === 'sonarr' ? q.seriesId : q.movieId) ?? null,
                title:
                  kind === 'sonarr'
                    ? `${q.series?.title || 'Episode'} ${code(q.episode)}`.trim()
                    : `${q.movie?.title || 'Movie'}${q.movie?.year ? ` (${q.movie.year})` : ''}`,
                release: q.title || '',
                state: q.trackedDownloadState || q.status || '',
                status: q.trackedDownloadStatus || '',
                message: [q.errorMessage, ...messages].filter(Boolean).join(' '),
                progress: q.size ? Math.max(0, Math.min(1, 1 - (q.sizeleft ?? 0) / q.size)) : null,
                eta: q.estimatedCompletionTime ? Date.parse(q.estimatedCompletionTime) : null,
                added: q.added ? Date.parse(q.added) : null,
              });
            }),
          )
          .catch((e: Error) => errors.push(e.message)),
      );
    }
    await Promise.all(jobs);
    imports.sort((a, b) => b.at - a.at);
    return { imports: imports.slice(0, 60), queue, errors };
  }

  // ---------------------------------------------------------------- release with Polish subtitles

  /**
   * Asks Sonarr/Radarr to search the indexers for this video's episode/movie. The searches go through
   * our release check, which looks inside releases even though a file exists (the item is "hunted").
   */
  async releasesFor(video: string): Promise<{ item: ArrItem; label: string; releases: ArrRelease[] }> {
    let item = this.itemForVideo(video, await this.items());
    if (!item) {
      item = this.itemForVideo(video, await this.items(true));
    }
    if (!item) {
      throw new Error('This video is not in Sonarr or Radarr (no series/movie folder matches it)');
    }
    const client = this.client(item.kind);
    let raw: ReleaseResource[];
    let label: string;
    if (item.kind === 'sonarr') {
      const episodes = await this.episodesOfFile(client, item, video);
      if (!episodes.length) {
        throw new Error(`Sonarr does not list ${basename(video)} as a file of ${item.title}`);
      }
      label = `${item.title} ${episodes
        .map((e) => `S${String(e.seasonNumber).padStart(2, '0')}E${String(e.episodeNumber).padStart(2, '0')}`)
        .join(',')}`;
      this.hunt(
        'sonarr',
        episodes.map((e) => `e${e.id}`),
      );
      raw = await client.get<ReleaseResource[]>(`release?episodeId=${episodes[0].id}`, SEARCH_TIMEOUT_MS);
    } else {
      label = `${item.title}${item.year ? ` (${item.year})` : ''}`;
      this.hunt('radarr', [`m${item.id}`]);
      raw = await client.get<ReleaseResource[]>(`release?movieId=${item.id}`, SEARCH_TIMEOUT_MS);
    }
    return { item, label, releases: rankReleases(raw.map(toRelease), item.originalLanguage) };
  }

  private async episodesOfFile(client: ArrClient, item: ArrItem, video: string): Promise<EpisodeResource[]> {
    const files = await client.get<Array<{ id: number; relativePath?: string; path?: string }>>(
      `episodefile?seriesId=${item.id}`,
    );
    const name = basename(video);
    const file = files.find((f) => basename(f.path || f.relativePath || '') === name);
    if (!file) {
      return [];
    }
    const episodes = await client.get<EpisodeResource[]>(`episode?seriesId=${item.id}`);
    return episodes.filter((e) => e.episodeFileId === file.id);
  }

  /** Grabs a release from the last search (Sonarr/Radarr keep the results for about 30 minutes). */
  async grab(kind: ArrKind, guid: string, indexerId: number): Promise<void> {
    if (typeof guid !== 'string' || !guid || !Number.isInteger(indexerId)) {
      throw new Error('guid and indexerId are required');
    }
    await this.client(kind).post('release', { guid, indexerId }, 60000);
  }

  // ---------------------------------------------------------------- hunt log

  huntLog(): HuntEvent[] {
    try {
      const list = JSON.parse(this.db.getSetting(HUNT_LOG_KEY) || '[]');
      return Array.isArray(list) ? list : [];
    } catch {
      return [];
    }
  }

  logHunt(event: HuntEvent): void {
    const list = [event, ...this.huntLog()].slice(0, 200);
    this.db.setSetting(HUNT_LOG_KEY, JSON.stringify(list));
  }

  /**
   * Automatic replacement: for videos that still have no Polish subtitles, grab a release that has
   * them inside. One video at a time; each search can take a few minutes.
   */
  async autoReplace(
    videos: Array<{ path: string; label: string; since: number }>,
    options: { afterDays: number; perDay: number },
  ): Promise<number> {
    const now = Date.now();
    const log = this.huntLog();
    const today = new Date().toDateString();
    let grabbedToday = log.filter(
      (e) => e.how === 'auto' && e.outcome === 'grabbed' && new Date(e.at).toDateString() === today,
    ).length;
    const triedRecently = new Set(log.filter((e) => now - e.at < RETRY_HUNT_MS).map((e) => e.video));
    let done = 0;
    for (const v of videos) {
      if (grabbedToday >= options.perDay) {
        break;
      }
      if (now - v.since < options.afterDays * 86400000 || triedRecently.has(v.path) || this.running.has(v.path)) {
        continue;
      }
      const item = this.itemForVideo(v.path, await this.items());
      // A Polish film needs no Polish subtitles: its sound is Polish.
      if (!item || polishOriginal(item)) {
        continue;
      }
      const outcome = await this.replace(v.path, v.label, 'auto');
      done++;
      if (outcome.outcome === 'grabbed') {
        grabbedToday++;
      }
    }
    return done;
  }

  /** Searches and, when there is one, grabs the best release with Polish subtitles inside. */
  async replace(video: string, label: string, how: 'manual' | 'auto'): Promise<HuntEvent> {
    this.running.add(video);
    const log = (event: Omit<HuntEvent, 'at' | 'video' | 'how'>): HuntEvent => {
      const e = { at: Date.now(), video, how, ...event };
      this.logHunt(e);
      console.log(
        `[${new Date().toISOString()}] [pl-replace] ${e.label}: ${e.outcome} ${e.release ?? ''} ${e.message}`,
      );
      return e;
    };
    try {
      const found = await this.releasesFor(video);
      const pick = pickReplacement(found.releases, found.item.originalLanguage);
      if (!pick) {
        const pl = found.releases.filter((r) => r.pl === 'PLSUBS').length;
        return log({
          label: found.label,
          outcome: 'none',
          release: null,
          message: pl
            ? `${pl} release(s) with Polish subtitles, none allowed by the profile`
            : `No release with Polish subtitles among ${found.releases.length}`,
        });
      }
      await this.grab(found.item.kind, pick.guid, pick.indexerId);
      return log({
        label: found.label,
        outcome: 'grabbed',
        release: pick.title,
        message: `${pick.quality}, ${pick.indexer}`,
      });
    } catch (error) {
      return log({
        label,
        outcome: 'error',
        release: null,
        message: error instanceof Error ? error.message : String(error),
      });
    } finally {
      this.running.delete(video);
    }
  }
}
