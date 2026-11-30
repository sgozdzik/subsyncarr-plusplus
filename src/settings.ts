import { SubsyncarrPlusDatabase } from './database';
import { ALL_ENGINES, envEngines, setEngineOverride } from './engines';

/** Times entered in the UI are in this timezone (the schedule runs on Warsaw time). */
export const SCHEDULE_TIMEZONE = process.env.SCHEDULE_TIMEZONE || 'Europe/Warsaw';

const DEFAULT_ENGINE_TIMEOUT_MIN = 30;
const DEFAULT_CLAUDESYNCHRO_TIMEOUT_MIN = 60;
const DEFAULT_MAX_FAILURES = 2;

export const SUBTITLE_PROVIDERS = ['napisy24', 'napiprojekt', 'opensubtitles'];

export type SettingSource = 'ui' | 'env' | 'default';

interface Value<T> {
  value: T;
  source: SettingSource;
}

/** A password or API key: only whether it is set is ever sent to the browser. */
interface Secret {
  set: boolean;
  source: SettingSource;
}

export interface SubtitleSearchSettings {
  providers: Value<string[]>;
  napisy24Username: Value<string>;
  napisy24Password: Secret;
  opensubtitlesApiKey: Secret;
  opensubtitlesUsername: Value<string>;
  opensubtitlesPassword: Secret;
  /** Search for missing subtitles automatically. */
  auto: Value<boolean>;
  intervalHours: Value<number>;
  /** Hours to wait after the scan finds a video before searching (webhook imports are searched at once). */
  delayHours: Value<number>;
  maxPerRun: Value<number>;
  /** Candidates downloaded and checked by content per video. */
  candidates: Value<number>;
  /** Minimum claudesynchro confidence (percent) to keep a downloaded subtitle. */
  minConfidence: Value<number>;
}

export interface SubtitleSearchUpdate {
  providers?: string[] | null;
  napisy24Username?: string | null;
  napisy24Password?: string | null;
  opensubtitlesApiKey?: string | null;
  opensubtitlesUsername?: string | null;
  opensubtitlesPassword?: string | null;
  auto?: boolean | null;
  intervalHours?: number | null;
  delayHours?: number | null;
  maxPerRun?: number | null;
  candidates?: number | null;
  minConfidence?: number | null;
}

/** Logins and keys for the subtitle sites (UI value, else environment). */
export interface SubtitleCredentials {
  napisy24Username: string;
  napisy24Password: string;
  opensubtitlesApiKey: string;
  opensubtitlesUsername: string;
  opensubtitlesPassword: string;
}

// [setting key, environment variable, minimum, maximum, default]
const SUBTITLE_NUMBERS: Record<
  'intervalHours' | 'delayHours' | 'maxPerRun' | 'candidates' | 'minConfidence',
  [string, string, number, number, number]
> = {
  intervalHours: ['subs_interval_hours', 'SUBTITLE_SEARCH_INTERVAL_HOURS', 1, 24 * 7, 6],
  delayHours: ['subs_delay_hours', 'SUBTITLE_SEARCH_DELAY_HOURS', 0, 24 * 30, 24],
  maxPerRun: ['subs_max_per_run', 'SUBTITLE_SEARCH_MAX_PER_RUN', 1, 500, 10],
  candidates: ['subs_candidates', 'SUBTITLE_SEARCH_CANDIDATES', 1, 20, 5],
  minConfidence: ['subs_min_confidence', 'SUBTITLE_SEARCH_MIN_CONFIDENCE', 1, 100, 60],
};

// [setting key, environment variable]
const SUBTITLE_STRINGS: Record<keyof SubtitleCredentials, [string, string]> = {
  napisy24Username: ['napisy24_username', 'NAPISY24_USERNAME'],
  napisy24Password: ['napisy24_password', 'NAPISY24_PASSWORD'],
  opensubtitlesApiKey: ['opensubtitles_api_key', 'OPENSUBTITLES_API_KEY'],
  opensubtitlesUsername: ['opensubtitles_username', 'OPENSUBTITLES_USERNAME'],
  opensubtitlesPassword: ['opensubtitles_password', 'OPENSUBTITLES_PASSWORD'],
};

export interface ScheduleSetting {
  /** 'daily' = every day at `time` (SCHEDULE_TIMEZONE), 'disabled', or 'env' = CRON_SCHEDULE. */
  mode: 'daily' | 'disabled' | 'env';
  time: string | null;
  cron: string | null;
  timezone: string | null;
  source: SettingSource;
}

export interface SettingsSnapshot {
  schedule: ScheduleSetting;
  engineTimeoutMinutes: { value: number; source: SettingSource };
  claudesynchroTimeoutMinutes: { value: number; source: SettingSource };
  maxFailures: { value: number; source: SettingSource };
  engines: { value: string[]; source: SettingSource };
  subtitleSearch: SubtitleSearchSettings;
}

export interface SettingsUpdate {
  schedule?: { mode: 'daily' | 'disabled' | 'env'; time?: string };
  engineTimeoutMinutes?: number | null;
  claudesynchroTimeoutMinutes?: number | null;
  maxFailures?: number | null;
  /** Engines for scheduled and dashboard runs; `null` goes back to INCLUDE_ENGINES. */
  engines?: string[] | null;
  subtitleSearch?: SubtitleSearchUpdate;
}

const TIME_RE = /^([01]\d|2[0-3]):([0-5]\d)$/;

function envMinutes(name: string): number | null {
  const ms = parseInt(process.env[name] || '', 10);
  return Number.isFinite(ms) && ms > 0 ? Math.round(ms / 60000) : null;
}

function envInt(name: string): number | null {
  const value = parseInt(process.env[name] || '', 10);
  return Number.isFinite(value) && value > 0 ? value : null;
}

/** Settings editable in the web UI. A UI value overrides the environment variable, which overrides the default. */
export class SettingsStore {
  constructor(private db: SubsyncarrPlusDatabase) {
    setEngineOverride(this.storedEngines());
  }

  private storedEngines(): string[] | null {
    try {
      const value = JSON.parse(this.db.getSetting('engines') || 'null');
      return Array.isArray(value) && value.length > 0 ? value : null;
    } catch {
      return null;
    }
  }

  private number(key: string, envValue: number | null, fallback: number): { value: number; source: SettingSource } {
    const stored = parseInt(this.db.getSetting(key) || '', 10);
    if (Number.isFinite(stored) && stored > 0) {
      return { value: stored, source: 'ui' };
    }
    if (envValue !== null) {
      return { value: envValue, source: 'env' };
    }
    return { value: fallback, source: 'default' };
  }

  schedule(): ScheduleSetting {
    const mode = this.db.getSetting('schedule_mode');
    const time = this.db.getSetting('schedule_time');
    if (mode === 'disabled') {
      return { mode: 'disabled', time, cron: null, timezone: null, source: 'ui' };
    }
    if (mode === 'daily' && time && TIME_RE.test(time)) {
      const [hours, minutes] = time.split(':').map((part) => parseInt(part, 10));
      return { mode: 'daily', time, cron: `${minutes} ${hours} * * *`, timezone: SCHEDULE_TIMEZONE, source: 'ui' };
    }
    const cron = process.env.CRON_SCHEDULE || '0 0 * * *';
    if (cron === 'disabled') {
      return { mode: 'disabled', time: null, cron: null, timezone: null, source: 'env' };
    }
    // Environment cron keeps the upstream behaviour: container time zone (TZ).
    return { mode: 'env', time: null, cron, timezone: process.env.TZ || null, source: 'env' };
  }

  engineTimeoutMs(engine: string): number {
    const minutes =
      engine === 'claudesynchro'
        ? this.number(
            'claudesynchro_timeout_minutes',
            envMinutes('CLAUDESYNCHRO_TIMEOUT_MS'),
            DEFAULT_CLAUDESYNCHRO_TIMEOUT_MIN,
          )
        : this.number('engine_timeout_minutes', envMinutes('SYNC_ENGINE_TIMEOUT_MS'), DEFAULT_ENGINE_TIMEOUT_MIN);
    return minutes.value * 60000;
  }

  maxFailures(): number {
    return this.number('max_failures', envInt('ENGINE_MAX_FAILURES'), DEFAULT_MAX_FAILURES).value;
  }

  private text(field: keyof SubtitleCredentials): Value<string> {
    const [key, env] = SUBTITLE_STRINGS[field];
    const stored = this.db.getSetting(key);
    if (stored) {
      return { value: stored, source: 'ui' };
    }
    const fromEnv = (process.env[env] || '').trim();
    return fromEnv ? { value: fromEnv, source: 'env' } : { value: '', source: 'default' };
  }

  private secret(field: keyof SubtitleCredentials): Secret {
    const { value, source } = this.text(field);
    return { set: value !== '', source };
  }

  private subtitleNumber(field: keyof typeof SUBTITLE_NUMBERS): Value<number> {
    const [key, env, min, max, fallback] = SUBTITLE_NUMBERS[field];
    const inRange = (n: number) => Number.isInteger(n) && n >= min && n <= max;
    const stored = parseInt(this.db.getSetting(key) ?? '', 10);
    if (inRange(stored)) {
      return { value: stored, source: 'ui' };
    }
    const fromEnv = parseInt(process.env[env] ?? '', 10);
    if (inRange(fromEnv)) {
      return { value: fromEnv, source: 'env' };
    }
    return { value: fallback, source: 'default' };
  }

  subtitleSearch(): SubtitleSearchSettings {
    let providers: Value<string[]> = { value: SUBTITLE_PROVIDERS, source: 'default' };
    try {
      const stored = JSON.parse(this.db.getSetting('subs_providers') || 'null');
      if (Array.isArray(stored)) {
        providers = { value: SUBTITLE_PROVIDERS.filter((p) => stored.includes(p)), source: 'ui' };
      } else if (process.env.SUBTITLE_PROVIDERS) {
        const fromEnv = process.env.SUBTITLE_PROVIDERS.split(',').map((p) => p.trim().toLowerCase());
        providers = { value: SUBTITLE_PROVIDERS.filter((p) => fromEnv.includes(p)), source: 'env' };
      }
    } catch {
      // keep the default
    }
    const storedAuto = this.db.getSetting('subs_auto');
    const envAuto = (process.env.SUBTITLE_SEARCH_AUTO || '').trim().toLowerCase();
    const auto: Value<boolean> =
      storedAuto !== null
        ? { value: storedAuto === '1', source: 'ui' }
        : envAuto
          ? { value: ['1', 'true', 'yes', 'on'].includes(envAuto), source: 'env' }
          : { value: false, source: 'default' };
    return {
      providers,
      napisy24Username: this.text('napisy24Username'),
      napisy24Password: this.secret('napisy24Password'),
      opensubtitlesApiKey: this.secret('opensubtitlesApiKey'),
      opensubtitlesUsername: this.text('opensubtitlesUsername'),
      opensubtitlesPassword: this.secret('opensubtitlesPassword'),
      auto,
      intervalHours: this.subtitleNumber('intervalHours'),
      delayHours: this.subtitleNumber('delayHours'),
      maxPerRun: this.subtitleNumber('maxPerRun'),
      candidates: this.subtitleNumber('candidates'),
      minConfidence: this.subtitleNumber('minConfidence'),
    };
  }

  subtitleCredentials(): SubtitleCredentials {
    return {
      napisy24Username: this.text('napisy24Username').value,
      napisy24Password: this.text('napisy24Password').value,
      opensubtitlesApiKey: this.text('opensubtitlesApiKey').value,
      opensubtitlesUsername: this.text('opensubtitlesUsername').value,
      opensubtitlesPassword: this.text('opensubtitlesPassword').value,
    };
  }

  private updateSubtitleSearch(update: SubtitleSearchUpdate): void {
    if (update.providers !== undefined) {
      this.db.setSetting(
        'subs_providers',
        update.providers === null
          ? null
          : JSON.stringify(SUBTITLE_PROVIDERS.filter((p) => update.providers?.includes(p))),
      );
    }
    for (const field of Object.keys(SUBTITLE_STRINGS) as Array<keyof SubtitleCredentials>) {
      const value = update[field];
      if (value === undefined) {
        continue;
      }
      if (value !== null && typeof value !== 'string') {
        throw new Error(`${field} must be text`);
      }
      // Empty or null goes back to the environment variable (if any).
      this.db.setSetting(SUBTITLE_STRINGS[field][0], value === null || value.trim() === '' ? null : value.trim());
    }
    if (update.auto !== undefined) {
      this.db.setSetting('subs_auto', update.auto === null ? null : update.auto ? '1' : '0');
    }
    for (const field of Object.keys(SUBTITLE_NUMBERS) as Array<keyof typeof SUBTITLE_NUMBERS>) {
      const value = update[field];
      if (value === undefined) {
        continue;
      }
      const [key, , min, max] = SUBTITLE_NUMBERS[field];
      if (value === null) {
        this.db.setSetting(key, null);
        continue;
      }
      const n = Number(value);
      if (!Number.isInteger(n) || n < min || n > max) {
        throw new Error(`${field} must be a whole number between ${min} and ${max}`);
      }
      this.db.setSetting(key, String(n));
    }
  }

  snapshot(): SettingsSnapshot {
    return {
      schedule: this.schedule(),
      engineTimeoutMinutes: this.number(
        'engine_timeout_minutes',
        envMinutes('SYNC_ENGINE_TIMEOUT_MS'),
        DEFAULT_ENGINE_TIMEOUT_MIN,
      ),
      claudesynchroTimeoutMinutes: this.number(
        'claudesynchro_timeout_minutes',
        envMinutes('CLAUDESYNCHRO_TIMEOUT_MS'),
        DEFAULT_CLAUDESYNCHRO_TIMEOUT_MIN,
      ),
      maxFailures: this.number('max_failures', envInt('ENGINE_MAX_FAILURES'), DEFAULT_MAX_FAILURES),
      engines: this.storedEngines()
        ? { value: ALL_ENGINES.filter((e) => this.storedEngines()?.includes(e)), source: 'ui' }
        : { value: envEngines(), source: process.env.INCLUDE_ENGINES ? 'env' : 'default' },
      subtitleSearch: this.subtitleSearch(),
    };
  }

  /** Validates and stores an update. `null` for a number resets it to the environment/default value. */
  update(update: SettingsUpdate): void {
    if (update.subtitleSearch) {
      this.updateSubtitleSearch(update.subtitleSearch);
    }
    if (update.schedule) {
      const { mode, time } = update.schedule;
      if (mode === 'daily') {
        if (!time || !TIME_RE.test(time)) {
          throw new Error('Time must be HH:MM (24h)');
        }
        this.db.setSetting('schedule_mode', 'daily');
        this.db.setSetting('schedule_time', time);
      } else if (mode === 'disabled') {
        this.db.setSetting('schedule_mode', 'disabled');
      } else if (mode === 'env') {
        this.db.setSetting('schedule_mode', null);
        this.db.setSetting('schedule_time', null);
      } else {
        throw new Error(`Unknown schedule mode: ${String(mode)}`);
      }
    }
    if (update.engines !== undefined) {
      if (update.engines === null) {
        this.db.setSetting('engines', null);
      } else {
        const engines = ALL_ENGINES.filter((e) => update.engines?.includes(e));
        if (engines.length === 0) {
          throw new Error('Pick at least one engine');
        }
        this.db.setSetting('engines', JSON.stringify(engines));
      }
      setEngineOverride(this.storedEngines());
    }
    const numbers: Array<[keyof SettingsUpdate, string, number, number]> = [
      ['engineTimeoutMinutes', 'engine_timeout_minutes', 1, 24 * 60],
      ['claudesynchroTimeoutMinutes', 'claudesynchro_timeout_minutes', 1, 24 * 60],
      ['maxFailures', 'max_failures', 1, 100],
    ];
    for (const [field, key, min, max] of numbers) {
      const value = update[field] as number | null | undefined;
      if (value === undefined) {
        continue;
      }
      if (value === null) {
        this.db.setSetting(key, null);
        continue;
      }
      const n = Number(value);
      if (!Number.isInteger(n) || n < min || n > max) {
        throw new Error(`${field} must be a whole number between ${min} and ${max}`);
      }
      this.db.setSetting(key, String(n));
    }
  }
}
