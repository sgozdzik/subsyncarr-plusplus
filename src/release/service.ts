import { ReleaseProbeRow, SubsyncarrPlusDatabase } from '../database';
import { ArrClient, ArrKind, Relevance } from './arr';
import { SubtitleTrack, isFullTextTrack, polishAudioOnly } from './containers';
import { getScanConfig } from '../config';
import { GroupStats, groupStats, plLikelihood } from './likelihood';
import { matchReleases } from './srtMatch';
import { mapToLocal } from './webhook';
import { TOKENS, NewznabItem, distinctGuids, parseNewznabItems, releaseKey, rewriteTitles } from './newznab';
import { NntpPool } from './nntp';
import { ProbeResult, Verdict, probeNzb, subtitlesFromIndexer, verdictFromTracks } from './probe';
import { ReleaseCheckSettings } from './settings';

const SEARCH_TYPES = new Set(['search', 'tvsearch', 'movie', 'movie-search', 'tv-search']);
const UPSTREAM_TIMEOUT_MS = 90000;
const NZB_TIMEOUT_MS = 20000;
/** Errors (network, missing articles) are tried again after this long; real answers are kept. */
const ERROR_RETRY_MS = 60 * 60 * 1000;
const RELEVANCE_TTL_MS = 30 * 60 * 1000;
const KEEP_DAYS = 90;

export interface UpstreamResponse {
  status: number;
  contentType: string;
  body: Buffer;
}

export interface StoredProbe extends Omit<ReleaseProbeRow, 'tracks' | 'audio'> {
  tracks: SubtitleTrack[];
  audio: string[];
}

interface RequestStats {
  /** Releases tagged because Polish subtitles on the sites were made for that version. */
  srt?: number;
  /** Releases tagged TXTSUBS (text subtitles in another language). */
  txt?: number;
  /** Releases tagged PLAUDIO (only Polish sound, no original track). */
  audio?: number;
  items: number;
  wanted: number;
  probed: number;
  tagged: number;
  cached: number;
  pending: number;
}

const log = (message: string) => console.log(`[${new Date().toISOString()}] [release-check] ${message}`);

function day(now = Date.now()): string {
  return new Date(now).toISOString().slice(0, 10);
}

/** Runs at most `limit` tasks at once. */
class Limiter {
  private running = 0;
  private queue: Array<() => void> = [];

  constructor(public limit: number) {}

  async run<T>(task: () => Promise<T>): Promise<T> {
    while (this.running >= this.limit) {
      await new Promise<void>((resolve) => this.queue.push(resolve));
    }
    this.running++;
    try {
      return await task();
    } finally {
      this.running--;
      this.queue.shift()?.();
    }
  }
}

export class ReleaseCheckService {
  private pool: NntpPool | null = null;
  private probeLimiter = new Limiter(4);
  private inflight = new Map<string, Promise<StoredProbe>>();
  private relevanceCache = new Map<string, { at: number; value: Relevance }>();
  private clients: Partial<Record<ArrKind, { key: string; client: ArrClient }>> = {};
  private lastRequests: Array<{
    at: number;
    arr: string;
    indexer: string;
    type: string;
    stats: RequestStats;
    ms: number;
  }> = [];
  /** RSS polls where nothing was wanted: counted, not listed (they would push real searches out). */
  private quietPolls = { count: 0, since: Date.now(), lastAt: 0, items: 0 };

  constructor(
    private db: SubsyncarrPlusDatabase,
    public settings: ReleaseCheckSettings,
  ) {
    const cleanup = () => {
      const removed = this.db.deleteReleaseProbes(Date.now() - KEEP_DAYS * 86400000);
      if (removed) {
        log(`removed ${removed} checks older than ${KEEP_DAYS} days`);
      }
    };
    setTimeout(cleanup, 10000).unref?.();
    setInterval(cleanup, 86400000).unref?.();
  }

  // ------------------------------------------------------------ helpers

  private nntp(): NntpPool {
    const config = this.settings.config().nntp;
    if (!config.host) {
      throw new Error('Usenet server is not set up');
    }
    const fresh = new NntpPool(config);
    if (!this.pool || this.pool.configKey !== fresh.configKey) {
      this.pool?.close();
      this.pool = fresh;
      this.probeLimiter.limit = config.connections;
    }
    return this.pool;
  }

  /** Hunted items ("sonarr:e12", "radarr:m3") -> until when they count as wanted. */
  private hunting = new Map<string, number>();

  /**
   * Makes the next searches for these items check releases even though they have a file: used
   * when looking for a release with Polish subtitles to replace a video that has none.
   */
  hunt(kind: ArrKind, keys: string[], ms = 10 * 60 * 1000): void {
    const until = Date.now() + ms;
    keys.forEach((k) => this.hunting.set(`${kind}:${k}`, until));
    this.relevanceCache.clear();
  }

  arr(kind: ArrKind): ArrClient {
    const config = this.settings.config()[kind];
    const key = `${config.url}|${config.apiKey}`;
    const cached = this.clients[kind];
    if (cached && cached.key === key) {
      return cached.client;
    }
    const client = new ArrClient(kind, config);
    client.hunted = (item) => (this.hunting.get(`${kind}:${item}`) ?? 0) > Date.now();
    this.clients[kind] = { key, client };
    this.relevanceCache.clear();
    return client;
  }

  private async relevance(kind: ArrKind, title: string): Promise<Relevance> {
    const cacheKey = `${kind}|${title}`;
    const cached = this.relevanceCache.get(cacheKey);
    if (cached && Date.now() - cached.at < RELEVANCE_TTL_MS) {
      return cached.value;
    }
    const value = await this.arr(kind).relevance(title);
    this.relevanceCache.set(cacheKey, { at: Date.now(), value });
    if (this.relevanceCache.size > 5000) {
      const oldest = [...this.relevanceCache.entries()].sort((a, b) => a[1].at - b[1].at).slice(0, 1000);
      oldest.forEach(([k]) => this.relevanceCache.delete(k));
    }
    return value;
  }

  /** Looks up subtitles on napisy24 / OpenSubtitles (set by the server; absent in tests). */
  subtitleLookup:
    | ((
        query: {
          title: string;
          year: number | null;
          season: number | null;
          episode: number | null;
          imdbId: string | null;
        },
        folder: string | null,
      ) => Promise<{ candidates: Array<{ provider: string; releases?: string[] }>; errors: Record<string, string> }>)
    | null = null;

  private srtCache = new Map<
    string,
    { at: number; ttl: number; releases: string[] | null; running?: Promise<string[] | null> }
  >();
  private srtLimiter = new Limiter(2);
  readonly lookups: Array<{ at: number; label: string; found: number; releases: string[]; message: string }> = [];

  /** Release names Polish subtitles on the sites were made for (remembered: 1 h for new episodes, else a day). */
  private subtitleReleases(itemKey: string, relevance: Relevance): Promise<string[] | null> {
    const cached = this.srtCache.get(itemKey);
    if (cached?.running) {
      return cached.running;
    }
    if (cached && Date.now() - cached.at < cached.ttl) {
      return Promise.resolve(cached.releases);
    }
    const lookup = this.subtitleLookup;
    if (!lookup || !relevance.query) {
      return Promise.resolve(null);
    }
    const fresh = relevance.airDate && Date.now() - relevance.airDate < 3 * 86400000;
    const ttl = fresh ? 3600000 : 86400000;
    const folder = relevance.folder ? mapToLocal(relevance.folder, getScanConfig().includePaths) : null;
    const running = this.srtLimiter
      .run(() => lookup(relevance.query!, folder))
      .then(({ candidates, errors }) => {
        const found = candidates.filter((c) => c.provider !== 'napiprojekt');
        const releases = [...new Set(found.flatMap((c) => c.releases || []))];
        const message = Object.keys(errors).length
          ? `errors: ${Object.entries(errors)
              .map(([p, e]) => `${p}: ${e}`)
              .join('; ')}`
          : '';
        this.lookups.unshift({
          at: Date.now(),
          label: relevance.label,
          found: found.length,
          releases: releases.slice(0, 20),
          message,
        });
        this.lookups.length = Math.min(this.lookups.length, 50);
        log(
          `subtitle sites for ${relevance.label}: ${found.length} Polish subtitle(s)${releases.length ? ` for ${releases.slice(0, 5).join(', ')}` : ''}${message ? ` (${message})` : ''}`,
        );
        this.srtCache.set(itemKey, { at: Date.now(), ttl, releases });
        return releases;
      })
      .catch((error) => {
        log(`subtitle sites for ${relevance.label} failed: ${error instanceof Error ? error.message : error}`);
        this.srtCache.set(itemKey, { at: Date.now(), ttl: 10 * 60000, releases: null });
        return null;
      });
    if (this.srtCache.size > 5000) {
      this.srtCache.clear();
    }
    this.srtCache.set(itemKey, { at: Date.now(), ttl, releases: null, running });
    return running;
  }

  private groupCache: { at: number; value: Map<string, GroupStats> } | null = null;

  /** Polish-subtitle rate per release group from the checks so far (refreshed every 10 minutes). */
  private groupStats(): Map<string, GroupStats> {
    if (!this.groupCache || Date.now() - this.groupCache.at > 10 * 60 * 1000) {
      this.groupCache = { at: Date.now(), value: groupStats(this.db.getRecentReleaseProbes(5000)) };
    }
    return this.groupCache.value;
  }

  /** Best quality tier seen for a wanted episode/movie in recent searches (so a lower tier is not checked). */
  private tiers = new Map<string, { at: number; tier: number }>();

  private knownTier(itemKey: string): number {
    const known = this.tiers.get(itemKey);
    return known && Date.now() - known.at < RELEVANCE_TTL_MS ? known.tier : -1;
  }

  private stored(key: string): StoredProbe | null {
    const row = this.db.getReleaseProbe(key);
    if (!row) {
      return null;
    }
    if (row.verdict === 'error' && Date.now() - row.created_at > ERROR_RETRY_MS) {
      return null;
    }
    return { ...row, tracks: JSON.parse(row.tracks || '[]'), audio: JSON.parse(row.audio || '[]') };
  }

  private save(
    key: string,
    meta: { title: string; indexer: string | null; arr: string | null; label: string | null },
    result: Omit<ProbeResult, 'verdict'> & { verdict: Verdict | 'error' },
    ms: number,
  ): StoredProbe {
    const row: ReleaseProbeRow = {
      key,
      title: meta.title,
      indexer: meta.indexer,
      arr: meta.arr,
      label: meta.label,
      verdict: result.verdict,
      source: result.source,
      message: result.message.slice(0, 1000),
      tracks: JSON.stringify(result.tracks),
      audio: JSON.stringify(result.audio),
      bytes: result.bytes,
      duration_ms: Math.round(ms),
      created_at: Date.now(),
    };
    this.db.saveReleaseProbe(row);
    return { ...row, tracks: result.tracks, audio: result.audio };
  }

  // ------------------------------------------------------------ probing

  /** Downloads the NZB and reads the start of the video. Counts the NZB download for the indexer. */
  async probeLink(link: string, indexer: string | null): Promise<ProbeResult> {
    const config = this.settings.config();
    if (indexer) {
      const used = this.db.countNzbDownload(day(), indexer, 0);
      if (used >= config.nzbPerDay) {
        throw new Error(`daily limit of ${config.nzbPerDay} NZB downloads for ${indexer} reached`);
      }
    }
    const pool = this.nntp();
    const response = await fetch(link, { signal: AbortSignal.timeout(NZB_TIMEOUT_MS), redirect: 'follow' });
    if (indexer) {
      this.db.countNzbDownload(day(), indexer, 1);
    }
    if (!response.ok) {
      throw new Error(`NZB download: HTTP ${response.status}`);
    }
    const xml = await response.text();
    return probeNzb(xml, {
      fetchArticle: (id) => pool.body(id),
      maxBytes: config.maxMegabytes * 1024 * 1024,
    });
  }

  /** Checks one release once; concurrent requests for the same release share the work. */
  private probeItem(item: NewznabItem, meta: { indexer: string; arr: ArrKind; label: string }): Promise<StoredProbe> {
    const key = releaseKey(item.title);
    const running = this.inflight.get(key);
    if (running) {
      return running;
    }
    const task = this.probeLimiter
      .run(async () => {
        const started = Date.now();
        try {
          const result = await this.probeLink(item.link, meta.indexer);
          log(
            `${item.title}: ${result.verdict} (${result.message}; ${Math.round(result.bytes / 1024)} KB, ${Date.now() - started} ms)`,
          );
          return this.save(key, { title: item.title, ...meta }, result, Date.now() - started);
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          log(`${item.title}: error: ${message}`);
          return this.save(
            key,
            { title: item.title, ...meta },
            { verdict: 'error', source: 'none', tracks: [], audio: [], message, bytes: 0 },
            Date.now() - started,
          );
        }
      })
      .finally(() => this.inflight.delete(key));
    this.inflight.set(key, task);
    return task;
  }

  // ------------------------------------------------------------ proxy

  upstreamFor(indexer: string): string | null {
    return this.settings.config().indexers.find((i) => i.name === indexer.toLowerCase())?.url ?? null;
  }

  /** Forwards a newznab request; search results get the Polish-subtitle token in titles. */
  async handleIndexerRequest(arr: ArrKind, indexer: string, query: Record<string, string>): Promise<UpstreamResponse> {
    const base = this.upstreamFor(indexer);
    if (!base) {
      return newznabError(404, 300, `Unknown indexer "${indexer}": add it on the Releases page`);
    }
    const url = `${base.replace(/\/+$/, '')}/api?${new URLSearchParams(query).toString()}`;
    let upstream: UpstreamResponse;
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS), redirect: 'follow' });
      upstream = {
        status: response.status,
        contentType: response.headers.get('content-type') || 'application/xml',
        body: Buffer.from(await response.arrayBuffer()),
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      log(`${arr}/${indexer}: upstream failed: ${message}`);
      return newznabError(502, 900, `Indexer unreachable: ${message}`);
    }
    const type = (query.t || '').toLowerCase();
    const config = this.settings.config();
    if (
      !config.enabled ||
      !SEARCH_TYPES.has(type) ||
      upstream.status !== 200 ||
      !/xml|rss/i.test(upstream.contentType) ||
      query.o === 'json'
    ) {
      return upstream;
    }
    const started = Date.now();
    try {
      const xml = upstream.body.toString('utf8');
      const { xml: rewritten, stats } = await this.transform(arr, indexer, xml);
      const ms = Date.now() - started;
      const rss = !(query.q || query.tvdbid || query.imdbid || query.tmdbid || query.tvmazeid);
      if (rss && !stats.wanted && !stats.tagged) {
        this.quietPolls.count++;
        this.quietPolls.lastAt = started;
        this.quietPolls.items += stats.items;
      } else {
        this.lastRequests.unshift({ at: started, arr, indexer, type: rss ? `${type} (RSS)` : type, stats, ms });
        this.lastRequests.length = Math.min(this.lastRequests.length, 50);
      }
      if (stats.wanted || stats.tagged) {
        log(
          `${arr}/${indexer} ${type}: ${stats.items} releases, ${stats.wanted} wanted, ${stats.probed} checked now, ${stats.cached} known, ${stats.pending} still running, ${stats.tagged} tagged${stats.txt ? `, ${stats.txt} TXTSUBS` : ''} (${ms} ms)`,
        );
      }
      return { ...upstream, body: Buffer.from(rewritten, 'utf8') };
    } catch (error) {
      // Never stand in the way: pass the indexer's answer through unchanged.
      log(
        `${arr}/${indexer}: check failed, passing results through: ${error instanceof Error ? error.message : error}`,
      );
      return upstream;
    }
  }

  async transform(arr: ArrKind, indexer: string, xml: string): Promise<{ xml: string; stats: RequestStats }> {
    const config = this.settings.config();
    const items = parseNewznabItems(xml);
    const stats: RequestStats = { items: items.length, wanted: 0, probed: 0, tagged: 0, cached: 0, pending: 0 };
    const verdicts = new Map<number, Verdict>();
    // Releases with a full text subtitle track (any language): synced against it, without Whisper.
    const textSubs = new Set<number>();
    // Releases with only Polish sound (dubbing, voice-over, no original track): scored down.
    const polishAudio = new Set<number>();
    // What Sonarr/Radarr say about each release (wanted, item, original language).
    const relevance = new Map<number, Relevance>();
    const deadline = Date.now() + config.budgetSeconds * 1000;
    const client = this.arr(arr);

    // 1. Answers already known, or given by the indexer itself.
    const unknown: number[] = [];
    const knownIndexes: number[] = [];
    items.forEach((item, index) => {
      const known = this.stored(releaseKey(item.title));
      if (known && known.verdict !== 'error') {
        verdicts.set(index, known.verdict as Verdict);
        if (known.tracks.some(isFullTextTrack)) {
          textSubs.add(index);
        }
        if (polishAudioOnly(known.audio)) {
          polishAudio.add(index);
        }
        stats.cached++;
        knownIndexes.push(index);
        return;
      }
      // Some indexers send a "subs" attribute, but it can be incomplete (NZBgeek lists one, seemingly
      // random, language): trust it only when it names Polish, otherwise look inside.
      const fromIndexer = item.attrs.subs ? subtitlesFromIndexer(item.attrs.subs) : [];
      const indexerVerdict = verdictFromTracks(fromIndexer);
      if (indexerVerdict === 'pl' || indexerVerdict === 'pl-image') {
        const tracks = fromIndexer;
        const verdict = indexerVerdict;
        verdicts.set(index, verdict);
        knownIndexes.push(index);
        this.save(
          releaseKey(item.title),
          { title: item.title, indexer, arr, label: null },
          { verdict, source: 'indexer', tracks, audio: [], message: `indexer: ${item.attrs.subs}`, bytes: 0 },
          0,
        );
        return;
      }
      if (item.link) {
        unknown.push(index);
      }
    });

    // 2. Which of the rest Sonarr/Radarr would want, best first per episode/movie.
    const srt = new Set<number>();
    if ((unknown.length || knownIndexes.length) && client.configured && Date.now() < deadline) {
      const limiter = new Limiter(4);
      // Known releases too (answers are cached): they show which quality tier is on offer.
      await Promise.all(
        [...unknown, ...knownIndexes].map((index) =>
          limiter.run(async () => {
            try {
              relevance.set(index, await this.relevance(arr, items[index].title));
            } catch (error) {
              log(`${arr} parse failed for ${items[index].title}: ${error instanceof Error ? error.message : error}`);
            }
          }),
        ),
      );
      for (const index of [...unknown, ...knownIndexes]) {
        const r = relevance.get(index);
        if (r?.wanted && r.tier > this.knownTier(r.itemKey)) {
          if (this.tiers.size > 5000) {
            this.tiers.clear();
          }
          this.tiers.set(r.itemKey, { at: Date.now(), tier: r.tier });
        }
      }
      const wanted = unknown.filter((index) => relevance.get(index)?.wanted);
      stats.wanted = wanted.length;
      // Sonarr/Radarr pick the best quality first and use custom format scores only within it, so
      // only releases in the best quality tier on offer are worth checking (a quality group in the
      // profile is one tier). Within it, the likeliest to have Polish subtitles go first.
      const groups = this.groupStats();
      const likelihood = new Map(wanted.map((index) => [index, plLikelihood(items[index].title, groups)]));
      const byItem = new Map<string, number[]>();
      wanted.forEach((index) => {
        const key = relevance.get(index)!.itemKey;
        byItem.set(key, [...(byItem.get(key) || []), index]);
      });
      const order = (a: number, b: number) =>
        likelihood.get(b)! - likelihood.get(a)! ||
        relevance.get(b)!.score - relevance.get(a)!.score ||
        items[b].size - items[a].size;
      const chosen: number[] = [];
      for (const [key, list] of byItem) {
        const best = Math.max(
          list.reduce((m, i) => Math.max(m, relevance.get(i)!.tier), -1),
          this.knownTier(key),
        );
        const top = list.filter((index) => relevance.get(index)!.tier >= best);
        top.sort(order);
        chosen.push(...top.slice(0, config.maxPerItem));
      }
      chosen.sort(order);
      const toProbe = chosen.slice(0, config.maxPerRequest);

      // 3. Check them, waiting at most until the deadline; slower checks finish in the background.
      if (toProbe.length && config.nntp.host) {
        const tasks = toProbe.map((index) =>
          this.probeItem(items[index], { indexer, arr, label: relevance.get(index)!.label }).then((probe) => {
            if (probe.verdict !== 'error') {
              verdicts.set(index, probe.verdict as Verdict);
              if (probe.tracks.some(isFullTextTrack)) {
                textSubs.add(index);
              }
              if (polishAudioOnly(probe.audio)) {
                polishAudio.add(index);
              }
            }
            stats.probed++;
          }),
        );
        const timeLeft = Math.max(0, deadline - Date.now());
        let timer: NodeJS.Timeout | undefined;
        await Promise.race([
          Promise.allSettled(tasks),
          new Promise<void>((resolve) => (timer = setTimeout(resolve, timeLeft))),
        ]);
        clearTimeout(timer);
        stats.pending = toProbe.length - stats.probed;
      }

      // 4. An episode/movie with no Polish text track inside its releases: ask the subtitle sites
      // (once per episode/movie, remembered) which versions Polish subtitles were made for.
      if (this.subtitleLookup) {
        const perItem = new Map<string, number[]>();
        [...unknown, ...knownIndexes]
          .filter((index) => relevance.get(index)?.wanted)
          .forEach((index) => {
            const key = relevance.get(index)!.itemKey;
            perItem.set(key, [...(perItem.get(key) || []), index]);
          });
        const jobs: Array<Promise<void>> = [];
        for (const [key, list] of perItem) {
          if (list.some((index) => verdicts.get(index) === 'pl')) {
            continue;
          }
          jobs.push(
            this.subtitleReleases(key, relevance.get(list[0])!).then((subtitleReleases) => {
              if (!subtitleReleases || !subtitleReleases.length) {
                return;
              }
              const levels = matchReleases(
                list.map((index) => items[index].title),
                subtitleReleases,
              );
              const best = Math.max(...levels);
              if (best >= 1) {
                list.forEach((index, n) => levels[n] === best && srt.add(index));
              }
            }),
          );
        }
        if (jobs.length) {
          let timer: NodeJS.Timeout | undefined;
          await Promise.race([
            Promise.allSettled(jobs),
            new Promise<void>((resolve) => (timer = setTimeout(resolve, Math.max(0, deadline - Date.now())))),
          ]);
          clearTimeout(timer);
        }
      }
    }

    const tokens = new Map<number, string[]>();
    verdicts.forEach((verdict, index) => {
      if (verdict === 'pl' || verdict === 'pl-image') {
        tokens.set(index, [TOKENS[verdict]]);
      }
    });
    srt.forEach((index) => tokens.set(index, [...(tokens.get(index) || []), TOKENS.srt]));
    stats.tagged = tokens.size;
    stats.srt = srt.size;
    stats.txt = 0;
    textSubs.forEach((index) => {
      if (verdicts.get(index) !== 'pl') {
        tokens.set(index, [...(tokens.get(index) || []), TOKENS.txt]);
        stats.txt!++;
      }
    });
    // Only when the original is known not to be Polish: Polish sound is the original of a Polish film.
    const dubbed = [...polishAudio].filter((index) => {
      const original = relevance.get(index)?.originalLanguage;
      return Boolean(original) && original !== 'Polish';
    });
    stats.audio = dubbed.length;
    dubbed.forEach((index) => tokens.set(index, [...(tokens.get(index) || []), TOKENS.audio]));
    return { xml: distinctGuids(rewriteTitles(xml, items, tokens)), stats };
  }

  // ------------------------------------------------------------ UI

  overview() {
    const since = Date.now() - 7 * 86400000;
    const counts = Object.fromEntries(this.db.releaseProbeCounts(since).map((r) => [r.verdict, r.n]));
    const config = this.settings.config();
    return {
      settings: this.settings.snapshot(),
      counts7d: counts,
      nzbToday: Object.fromEntries(config.indexers.map((i) => [i.name, this.db.countNzbDownload(day(), i.name, 0)])),
      requests: this.lastRequests,
      quietPolls: this.quietPolls,
      lookups: this.lookups,
      recent: this.db.getRecentReleaseProbes(200).map((r) => ({
        ...r,
        tracks: JSON.parse(r.tracks || '[]'),
        audio: JSON.parse(r.audio || '[]'),
      })),
    };
  }

  async test(what: string): Promise<{ ok: boolean; message: string }> {
    if (what === 'usenet') {
      const config = this.settings.config().nntp;
      if (!config.host) {
        return { ok: false, message: 'Set the server first' };
      }
      try {
        await new NntpPool({ ...config, connections: 1 }).test();
        return { ok: true, message: `Logged in to ${config.host}` };
      } catch (error) {
        return { ok: false, message: error instanceof Error ? error.message : String(error) };
      }
    }
    if (what === 'sonarr' || what === 'radarr') {
      const client = this.arr(what);
      if (!client.configured) {
        return { ok: false, message: 'Set the URL and API key first' };
      }
      try {
        const status = await client.status();
        return { ok: true, message: `${status.appName || what} ${status.version}` };
      } catch (error) {
        return { ok: false, message: error instanceof Error ? error.message : String(error) };
      }
    }
    if (what === 'jellyfin') {
      if (!this.jellyfinTest) {
        return { ok: false, message: 'Not available' };
      }
      return this.jellyfinTest();
    }
    throw new Error(`Unknown test: ${what}`);
  }

  /** Set by the server: checks the Jellyfin connection. */
  jellyfinTest: (() => Promise<{ ok: boolean; message: string }>) | null = null;

  /** Manual check of one NZB link (from the Releases page). Not stored. */
  async probeManual(link: unknown): Promise<ProbeResult & { ms: number }> {
    if (typeof link !== 'string' || !/^https?:\/\//.test(link)) {
      throw new Error('link must be an http(s) URL of an NZB');
    }
    const started = Date.now();
    const result = await this.probeLink(link, null);
    return { ...result, ms: Date.now() - started };
  }

  forget(key: unknown): number {
    if (key === undefined || key === null || key === '') {
      return this.db.deleteReleaseProbes(null);
    }
    if (typeof key !== 'string') {
      throw new Error('key must be text');
    }
    const row = this.db.getReleaseProbe(key);
    if (!row) {
      return 0;
    }
    this.db.saveReleaseProbe({ ...row, verdict: 'error', created_at: 0 });
    return 1;
  }

  close() {
    this.pool?.close();
  }
}

function newznabError(status: number, code: number, description: string): UpstreamResponse {
  const safe = description.replace(/[<>&"]/g, ' ');
  return {
    status,
    contentType: 'application/xml; charset=utf-8',
    body: Buffer.from(`<?xml version="1.0" encoding="UTF-8"?>\n<error code="${code}" description="${safe}"/>\n`),
  };
}
