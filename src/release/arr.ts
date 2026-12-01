/** Sonarr / Radarr: does a release title match something they want, and how good is it for them? */

export type ArrKind = 'sonarr' | 'radarr';

export interface ArrConfig {
  url: string;
  apiKey: string;
}

export interface Relevance {
  wanted: boolean;
  /** What it matched ("Show S01E02", "Movie (2024)"), for the log. */
  label: string;
  /** Key of the wanted item (episodes or movie) so probes can be limited per item. */
  itemKey: string;
  /** Higher is better: position of the quality in the profile, then custom format score. */
  rank: number;
  /** Position of the quality in the profile (a quality group counts as one): only the best tier matters. */
  tier: number;
  /** Custom format score the app gives the release. */
  score: number;
  /** For looking up subtitles on the sites: what the release is, and the app's folder for it. */
  query?: { title: string; year: number | null; season: number | null; episode: number | null; imdbId: string | null };
  folder?: string | null;
  /** First air date of the episode (ms), null for movies or when unknown. */
  airDate?: number | null;
  /** Original language of the series/movie ("Polish"), when the app gives it. */
  originalLanguage?: string | null;
  reason: string;
}

interface QualityProfile {
  id: number;
  upgradeAllowed: boolean;
  minFormatScore: number;
  /** Radarr: required language id (-1 any, -2 the movie's original language); Sonarr: null. */
  language: number | null;
  /** quality id -> position (higher is better); only allowed qualities. */
  allowed: Map<number, number>;
}

interface ProfileItem {
  quality?: { id: number };
  allowed: boolean;
  items?: ProfileItem[];
}

const PROFILE_TTL_MS = 10 * 60 * 1000;
const REQUEST_TIMEOUT_MS = 10000;

export class ArrClient {
  private profiles: { at: number; byId: Map<number, QualityProfile> } | null = null;
  /**
   * Items being hunted for a release with Polish subtitles ("e<episodeId>", "m<movieId>"): they count
   * as wanted even though they have a file and the profile does not allow upgrades.
   */
  hunted: (key: string) => boolean = () => false;

  constructor(
    public kind: ArrKind,
    private config: ArrConfig,
  ) {}

  get configured(): boolean {
    return Boolean(this.config.url && this.config.apiKey);
  }

  private async call(path: string, init: RequestInit = {}, timeoutMs = REQUEST_TIMEOUT_MS): Promise<Response> {
    const url = `${this.config.url.replace(/\/+$/, '')}/api/v3/${path}`;
    const response = await fetch(url, {
      ...init,
      headers: { 'X-Api-Key': this.config.apiKey, 'Content-Type': 'application/json', ...(init.headers || {}) },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!response.ok) {
      const text = await response.text().catch(() => '');
      const detail = text.match(/"(?:message|errorMessage)"\s*:\s*"([^"]+)"/)?.[1];
      throw new Error(`${this.kind} ${path.split('?')[0]}: HTTP ${response.status}${detail ? ` (${detail})` : ''}`);
    }
    return response;
  }

  async get<T>(path: string, timeoutMs = REQUEST_TIMEOUT_MS): Promise<T> {
    return (await (await this.call(path, {}, timeoutMs)).json()) as T;
  }

  async post<T>(path: string, body: unknown, timeoutMs = REQUEST_TIMEOUT_MS): Promise<T> {
    const response = await this.call(path, { method: 'POST', body: JSON.stringify(body) }, timeoutMs);
    const text = await response.text();
    return (text ? JSON.parse(text) : null) as T;
  }

  /** Poster (or other cover) image bytes from the app's cache. */
  async cover(id: number, file: string): Promise<{ type: string; body: Buffer }> {
    const response = await this.call(`mediacover/${id}/${file}`);
    return {
      type: response.headers.get('content-type') || 'image/jpeg',
      body: Buffer.from(await response.arrayBuffer()),
    };
  }

  async status(): Promise<{ version: string; appName: string }> {
    return this.get('system/status');
  }

  private async profile(id: number): Promise<QualityProfile | null> {
    if (!this.profiles || Date.now() - this.profiles.at > PROFILE_TTL_MS) {
      const list = await this.get<
        Array<{
          id: number;
          upgradeAllowed: boolean;
          minFormatScore: number;
          items: ProfileItem[];
          language?: { id: number };
        }>
      >('qualityprofile');
      const byId = new Map<number, QualityProfile>();
      for (const p of list) {
        const allowed = new Map<number, number>();
        p.items.forEach((item, position) => {
          const ids = item.quality ? [item.quality.id] : (item.items || []).map((i) => i.quality?.id ?? -1);
          if (item.allowed) {
            ids.forEach((id) => allowed.set(id, position));
          }
        });
        byId.set(p.id, {
          id: p.id,
          upgradeAllowed: p.upgradeAllowed,
          minFormatScore: p.minFormatScore ?? 0,
          allowed,
          language: p.language ? p.language.id : null,
        });
      }
      this.profiles = { at: Date.now(), byId };
    }
    return this.profiles.byId.get(id) ?? null;
  }

  /** Asks the app to parse the title, then decides whether it would consider grabbing it. */
  async relevance(title: string): Promise<Relevance> {
    const parsed = await this.get<ParseResponse>(`parse?title=${encodeURIComponent(title)}`);
    const not = (reason: string, label = ''): Relevance => ({
      wanted: false,
      label,
      itemKey: '',
      rank: 0,
      tier: 0,
      score: 0,
      reason,
    });
    const quality = (this.kind === 'sonarr' ? parsed.parsedEpisodeInfo : parsed.parsedMovieInfo)?.quality?.quality?.id;
    const score = parsed.customFormatScore ?? 0;

    if (this.kind === 'sonarr') {
      const series = parsed.series;
      if (!series) {
        return not('not a series in Sonarr');
      }
      const episodes = parsed.episodes || [];
      const label = `${series.title} ${episodes
        .map((e) => `S${String(e.seasonNumber).padStart(2, '0')}E${String(e.episodeNumber).padStart(2, '0')}`)
        .join(',')}`.trim();
      if (!series.monitored && !episodes.some((e) => this.hunted(`e${e.id}`))) {
        return not('series not monitored', label);
      }
      const profile = await this.profile(series.qualityProfileId);
      const missing = episodes.filter((e) => (e.monitored && !e.hasFile) || this.hunted(`e${e.id}`));
      const upgradable = profile?.upgradeAllowed ? episodes.filter((e) => e.monitored) : [];
      if (!missing.length && !upgradable.length) {
        return not(
          episodes.length ? 'episodes not wanted (have files or not monitored)' : 'no episodes matched',
          label,
        );
      }
      const first = episodes[0];
      return {
        ...this.judge(profile, quality, score, label, `s${series.id}:${episodes.map((e) => e.id).join(',')}`),
        query: {
          title: series.title.replace(/\s*\((19|20)\d{2}\)$/, ''),
          year: series.year ?? null,
          season: first ? first.seasonNumber : null,
          episode: first ? first.episodeNumber : null,
          imdbId: series.imdbId || null,
        },
        folder: series.path ?? null,
        airDate: first?.airDateUtc ? Date.parse(first.airDateUtc) : null,
        originalLanguage: series.originalLanguage?.name ?? null,
      };
    }

    const movie = parsed.movie;
    if (!movie) {
      return not('not a movie in Radarr');
    }
    const label = `${movie.title}${movie.year ? ` (${movie.year})` : ''}`;
    const hunted = this.hunted(`m${movie.id}`);
    if (!movie.monitored && !hunted) {
      return not('movie not monitored', label);
    }
    const profile = await this.profile(movie.qualityProfileId);
    if (movie.hasFile && !profile?.upgradeAllowed && !hunted) {
      return not('movie already has a file', label);
    }
    // Radarr rejects releases in another language than the profile's ("English is wanted, but found French").
    const required = profile?.language === -2 ? movie.originalLanguage?.id ?? null : profile?.language ?? null;
    const languages = (parsed.languages || []).map((l) => l.id);
    if (required !== null && required >= 0 && languages.length && !languages.includes(required)) {
      return not('language not wanted in the profile', label);
    }
    return {
      ...this.judge(profile, quality, score, label, `m${movie.id}`),
      query: {
        title: movie.title,
        year: movie.year ?? null,
        season: null,
        episode: null,
        imdbId: movie.imdbId || null,
      },
      folder: movie.path ?? movie.folderPath ?? null,
      airDate: null,
      originalLanguage: movie.originalLanguage?.name ?? null,
    };
  }

  private judge(
    profile: QualityProfile | null,
    quality: number | undefined,
    score: number,
    label: string,
    itemKey: string,
  ): Relevance {
    if (!profile) {
      return { wanted: false, label, itemKey, rank: 0, tier: 0, score, reason: 'quality profile not found' };
    }
    const position = quality === undefined ? undefined : profile.allowed.get(quality);
    if (position === undefined) {
      return { wanted: false, label, itemKey, rank: 0, tier: 0, score, reason: 'quality not allowed in the profile' };
    }
    if (score < profile.minFormatScore) {
      return {
        wanted: false,
        label,
        itemKey,
        rank: 0,
        tier: position,
        score,
        reason: `custom format score ${score} below the minimum`,
      };
    }
    return { wanted: true, label, itemKey, rank: position * 1e6 + score, tier: position, score, reason: 'wanted' };
  }
}

interface ParseResponse {
  title: string;
  parsedEpisodeInfo?: { quality?: { quality?: { id: number } } };
  parsedMovieInfo?: { quality?: { quality?: { id: number } } };
  series?: {
    id: number;
    title: string;
    monitored: boolean;
    qualityProfileId: number;
    year?: number;
    imdbId?: string;
    path?: string;
    originalLanguage?: { id: number; name?: string };
  };
  episodes?: Array<{
    id: number;
    seasonNumber: number;
    episodeNumber: number;
    hasFile: boolean;
    monitored: boolean;
    airDateUtc?: string;
  }>;
  movie?: {
    id: number;
    title: string;
    year?: number;
    monitored: boolean;
    hasFile: boolean;
    qualityProfileId: number;
    originalLanguage?: { id: number; name?: string };
    imdbId?: string;
    path?: string;
    folderPath?: string;
  };
  /** Languages the app assumes for the release (unknown means the original language). */
  languages?: Array<{ id: number; name: string }>;
  customFormatScore?: number;
}
