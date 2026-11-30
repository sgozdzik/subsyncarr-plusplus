import { SubsyncarrPlusDatabase } from '../database';
import { ArrConfig } from './arr';
import { NntpConfig } from './nntp';

/** An indexer the proxy may forward to: Sonarr/Radarr use http://<subsyncarr>/indexer/<arr>/<name>. */
export interface UpstreamIndexer {
  name: string;
  url: string;
}

export interface ReleaseCheckConfig {
  enabled: boolean;
  nntp: NntpConfig;
  sonarr: ArrConfig;
  radarr: ArrConfig;
  indexers: UpstreamIndexer[];
  /** Seconds a search waits for checks before answering Sonarr/Radarr. */
  budgetSeconds: number;
  /** Releases checked per wanted episode/movie in one search. */
  maxPerItem: number;
  /** Releases checked per indexer request. */
  maxPerRequest: number;
  /** NZB downloads per indexer per day (indexers count them like grabs). */
  nzbPerDay: number;
  /** Megabytes of articles read per release at most. */
  maxMegabytes: number;
  /** Jellyfin: told about new subtitle files so they show up without a library scan. */
  jellyfin: ArrConfig;
  /** Grab a release with Polish subtitles inside for videos that still have none after `replaceAfterDays`. */
  replaceEnabled: boolean;
  replaceAfterDays: number;
  replacePerDay: number;
}

/** What the browser gets: secrets only as "set". */
export interface ReleaseCheckSnapshot extends Omit<ReleaseCheckConfig, 'nntp' | 'sonarr' | 'radarr' | 'jellyfin'> {
  nntp: Omit<NntpConfig, 'password'> & { passwordSet: boolean };
  sonarr: { url: string; apiKeySet: boolean };
  radarr: { url: string; apiKeySet: boolean };
  jellyfin: { url: string; apiKeySet: boolean };
}

export interface ReleaseCheckUpdate {
  enabled?: boolean;
  nntp?: Partial<NntpConfig>;
  sonarr?: Partial<ArrConfig>;
  radarr?: Partial<ArrConfig>;
  indexers?: UpstreamIndexer[];
  budgetSeconds?: number;
  maxPerItem?: number;
  maxPerRequest?: number;
  nzbPerDay?: number;
  maxMegabytes?: number;
  jellyfin?: Partial<ArrConfig>;
  replaceEnabled?: boolean;
  replaceAfterDays?: number;
  replacePerDay?: number;
}

// [setting key, minimum, maximum, default]
const NUMBERS: Record<
  | 'budgetSeconds'
  | 'maxPerItem'
  | 'maxPerRequest'
  | 'nzbPerDay'
  | 'maxMegabytes'
  | 'replaceAfterDays'
  | 'replacePerDay',
  [string, number, number, number]
> = {
  budgetSeconds: ['rc_budget_seconds', 5, 90, 80],
  maxPerItem: ['rc_max_per_item', 1, 100, 50],
  maxPerRequest: ['rc_max_per_request', 1, 200, 60],
  nzbPerDay: ['rc_nzb_per_day', 1, 5000, 1000],
  maxMegabytes: ['rc_max_mb', 1, 50, 6],
  replaceAfterDays: ['rc_replace_days', 1, 365, 7],
  replacePerDay: ['rc_replace_per_day', 1, 50, 3],
};

const NAME_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;

export class ReleaseCheckSettings {
  constructor(private db: SubsyncarrPlusDatabase) {}

  private str(key: string, fallback = ''): string {
    return this.db.getSetting(key) ?? fallback;
  }

  private num(field: keyof typeof NUMBERS): number {
    const [key, min, max, fallback] = NUMBERS[field];
    const n = parseInt(this.db.getSetting(key) ?? '', 10);
    return Number.isInteger(n) && n >= min && n <= max ? n : fallback;
  }

  config(): ReleaseCheckConfig {
    let indexers: UpstreamIndexer[] = [];
    try {
      const stored = JSON.parse(this.str('rc_indexers', '[]'));
      if (Array.isArray(stored)) {
        indexers = stored.filter((i) => i && typeof i.name === 'string' && typeof i.url === 'string');
      }
    } catch {
      // keep empty
    }
    return {
      enabled: this.str('rc_enabled') === '1',
      nntp: {
        host: this.str('rc_nntp_host'),
        port: parseInt(this.str('rc_nntp_port', '563'), 10) || 563,
        ssl: this.str('rc_nntp_ssl', '1') === '1',
        username: this.str('rc_nntp_user'),
        password: this.str('rc_nntp_pass'),
        connections: Math.min(50, Math.max(1, parseInt(this.str('rc_nntp_connections', '4'), 10) || 4)),
      },
      sonarr: { url: this.str('rc_sonarr_url'), apiKey: this.str('rc_sonarr_key') },
      radarr: { url: this.str('rc_radarr_url'), apiKey: this.str('rc_radarr_key') },
      jellyfin: { url: this.str('rc_jellyfin_url'), apiKey: this.str('rc_jellyfin_key') },
      replaceEnabled: this.str('rc_replace_enabled') === '1',
      replaceAfterDays: this.num('replaceAfterDays'),
      replacePerDay: this.num('replacePerDay'),
      indexers,
      budgetSeconds: this.num('budgetSeconds'),
      maxPerItem: this.num('maxPerItem'),
      maxPerRequest: this.num('maxPerRequest'),
      nzbPerDay: this.num('nzbPerDay'),
      maxMegabytes: this.num('maxMegabytes'),
    };
  }

  snapshot(): ReleaseCheckSnapshot {
    const c = this.config();
    const { password, ...nntp } = c.nntp;
    return {
      ...c,
      nntp: { ...nntp, passwordSet: password !== '' },
      sonarr: { url: c.sonarr.url, apiKeySet: c.sonarr.apiKey !== '' },
      radarr: { url: c.radarr.url, apiKeySet: c.radarr.apiKey !== '' },
      jellyfin: { url: c.jellyfin.url, apiKeySet: c.jellyfin.apiKey !== '' },
    };
  }

  /** Validates and stores an update. Empty secrets are left unchanged; `null` removes them. */
  update(update: ReleaseCheckUpdate): void {
    const set = (key: string, value: string | null) => this.db.setSetting(key, value);
    const text = (value: unknown, field: string): string => {
      if (typeof value !== 'string') {
        throw new Error(`${field} must be text`);
      }
      return value.trim();
    };
    const secret = (key: string, value: unknown, field: string) => {
      if (value === undefined) {
        return;
      }
      if (value === null) {
        set(key, null);
        return;
      }
      const v = text(value, field);
      if (v) {
        set(key, v);
      }
    };
    const url = (value: unknown, field: string): string => {
      const v = text(value, field).replace(/\/+$/, '');
      if (v && !/^https?:\/\/[^\s/]+/i.test(v)) {
        throw new Error(`${field} must be an http(s) URL`);
      }
      return v;
    };

    if (update.enabled !== undefined) {
      set('rc_enabled', update.enabled ? '1' : '0');
    }
    const n = update.nntp;
    if (n) {
      if (n.host !== undefined) {
        set('rc_nntp_host', text(n.host, 'Usenet server') || null);
      }
      if (n.port !== undefined) {
        const port = Number(n.port);
        if (!Number.isInteger(port) || port < 1 || port > 65535) {
          throw new Error('Usenet port must be a whole number between 1 and 65535');
        }
        set('rc_nntp_port', String(port));
      }
      if (n.ssl !== undefined) {
        set('rc_nntp_ssl', n.ssl ? '1' : '0');
      }
      if (n.username !== undefined) {
        set('rc_nntp_user', text(n.username, 'Usenet user name') || null);
      }
      secret('rc_nntp_pass', n.password, 'Usenet password');
      if (n.connections !== undefined) {
        const c = Number(n.connections);
        if (!Number.isInteger(c) || c < 1 || c > 50) {
          throw new Error('Connections must be a whole number between 1 and 50');
        }
        set('rc_nntp_connections', String(c));
      }
    }
    if (update.replaceEnabled !== undefined) {
      set('rc_replace_enabled', update.replaceEnabled ? '1' : '0');
    }
    for (const kind of ['sonarr', 'radarr', 'jellyfin'] as const) {
      const a = update[kind];
      if (!a) {
        continue;
      }
      if (a.url !== undefined) {
        set(`rc_${kind}_url`, url(a.url, `${kind} URL`) || null);
      }
      secret(`rc_${kind}_key`, a.apiKey, `${kind} API key`);
    }
    if (update.indexers !== undefined) {
      if (!Array.isArray(update.indexers)) {
        throw new Error('indexers must be a list');
      }
      const seen = new Set<string>();
      const list = update.indexers.map((i) => {
        const name = text(i?.name, 'Indexer name').toLowerCase();
        if (!NAME_RE.test(name)) {
          throw new Error(`Indexer name "${name}" must be lower-case letters, digits, - or _`);
        }
        if (seen.has(name)) {
          throw new Error(`Indexer "${name}" already exists`);
        }
        seen.add(name);
        const u = url(i?.url, `URL of ${name}`);
        if (!u) {
          throw new Error(`URL of ${name} is required`);
        }
        return { name, url: u };
      });
      set('rc_indexers', JSON.stringify(list));
    }
    for (const field of Object.keys(NUMBERS) as Array<keyof typeof NUMBERS>) {
      const value = update[field];
      if (value === undefined) {
        continue;
      }
      const [key, min, max] = NUMBERS[field];
      const v = Number(value);
      if (!Number.isInteger(v) || v < min || v > max) {
        throw new Error(`${field} must be a whole number between ${min} and ${max}`);
      }
      set(key, String(v));
    }
  }
}
