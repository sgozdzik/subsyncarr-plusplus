import { mkdtempSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { SubsyncarrPlusDatabase } from '../database';
import { distinctGuids, parseNewznabItems, releaseKey, tagTitle } from '../release/newznab';
import { ProbeResult } from '../release/probe';
import { ReleaseCheckService } from '../release/service';
import { ReleaseCheckSettings } from '../release/settings';

function rss(titles: string[]): string {
  const items = titles
    .map(
      (t, i) => `<item>
  <title>${t}</title>
  <guid isPermaLink="true">https://indexer.test/details/${i}</guid>
  <link>https://indexer.test/api?t=get&amp;id=${i}&amp;apikey=k</link>
  <enclosure url="https://indexer.test/api?t=get&amp;id=${i}&amp;apikey=k" length="${1000 + i}" type="application/x-nzb"/>
  <newznab:attr name="category" value="5040"/>
</item>`,
    )
    .join('\n');
  return `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:newznab="http://www.newznab.com/DTD/2010/feeds/attributes/"><channel><title>x</title>
${items}
</channel></rss>`;
}

const result = (verdict: ProbeResult['verdict']): ProbeResult => ({
  verdict,
  source: 'mkv',
  tracks: [],
  audio: [],
  message: verdict,
  bytes: 1000,
});

describe('tagTitle', () => {
  it('puts the token before the release group', () => {
    expect(tagTitle('Show.S01E01.1080p.WEB-DL.DDP5.1.H.264-FLUX', 'PLSUBS')).toBe(
      'Show.S01E01.1080p.WEB-DL.DDP5.1.H.264.PLSUBS-FLUX',
    );
    expect(tagTitle('Movie 2024 1080p BluRay x264-GRP', 'PLSUBS')).toBe('Movie 2024 1080p BluRay x264 PLSUBS-GRP');
    expect(tagTitle('<![CDATA[Show.S01E01.720p-A&B]]>', 'PLPGS')).toBe('<![CDATA[Show.S01E01.720p.PLPGS-A&B]]>');
  });

  it('does not cut WEB-DL apart and does not tag twice', () => {
    expect(tagTitle('Show.S01E01.1080p.WEB-DL', 'PLSUBS')).toBe('Show.S01E01.1080p.WEB-DL.PLSUBS');
    expect(tagTitle('Show.S01E01.PLSUBS-GRP', 'PLSUBS')).toBe('Show.S01E01.PLSUBS-GRP');
  });

  it('reads items with links and attributes', () => {
    const [item] = parseNewznabItems(rss(['A.S01E01-X']));
    expect(item).toMatchObject({
      title: 'A.S01E01-X',
      link: 'https://indexer.test/api?t=get&id=0&apikey=k',
      size: 1000,
    });
    expect(releaseKey('A.S01E01 - X.nzb')).toBe('a.s01e01.x');
  });
});

describe('distinctGuids', () => {
  it('marks every GUID once, plain or CDATA, keeping a fragment readable', () => {
    const xml =
      '<item><guid isPermaLink="true">https://x/details/1</guid></item><item><guid><![CDATA[abc]]></guid></item><item><guid>https://x/d/2#c</guid></item>';
    const once = distinctGuids(xml);
    expect(once).toBe(
      '<item><guid isPermaLink="true">https://x/details/1#pl-check</guid></item><item><guid><![CDATA[abc#pl-check]]></guid></item><item><guid>https://x/d/2#c-pl-check</guid></item>',
    );
    expect(distinctGuids(once)).toBe(once);
  });
});

describe('ReleaseCheckService', () => {
  let db: SubsyncarrPlusDatabase;
  let service: ReleaseCheckService;
  let settings: ReleaseCheckSettings;

  beforeEach(() => {
    db = new SubsyncarrPlusDatabase(join(mkdtempSync(join(tmpdir(), 'sspp-rel-')), 'test.db'));
    settings = new ReleaseCheckSettings(db);
    settings.update({
      enabled: true,
      nntp: { host: 'news.test', username: 'u', password: 'p' },
      sonarr: { url: 'http://sonarr.test', apiKey: 'key' },
      indexers: [{ name: 'geek', url: 'https://indexer.test' }],
      maxPerItem: 2,
    });
    service = new ReleaseCheckService(db, settings);
  });

  afterEach(() => {
    service.close();
    db.close();
    jest.restoreAllMocks();
  });

  /** rank = quality tier (higher is better). */
  function wantedBy(titles: Record<string, { item: string; rank: number; score?: number; original?: string } | null>) {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    jest.spyOn(service as any, 'relevance').mockImplementation(async (...args: unknown[]) => {
      const w = titles[args[1] as string];
      return w
        ? {
            wanted: true,
            label: w.item,
            itemKey: w.item,
            rank: w.rank * 1e6 + (w.score ?? 0),
            tier: w.rank,
            score: w.score ?? 0,
            originalLanguage: w.original ?? 'English',
            reason: 'wanted',
          }
        : { wanted: false, label: '', itemKey: '', rank: 0, tier: 0, score: 0, reason: 'not wanted' };
    });
  }

  it('checks the best quality tier only, likeliest first, tags Polish ones and remembers the answers', async () => {
    wantedBy({
      'Show.S01E01.1080p.WEB-DL-AAA': { item: 'e1', rank: 3 },
      'Show.S01E01.1080p.ATVP.WEB-DL-BBB': { item: 'e1', rank: 3 },
      'Show.S01E01.GERMAN.1080p.WEB-DL-CCC': { item: 'e1', rank: 3 },
      'Show.S01E01.720p.HDTV-DDD': { item: 'e1', rank: 1 },
      'Other.S02E02.1080p.WEB-DL-EEE': null,
    });
    const verdicts: Record<string, ProbeResult['verdict']> = { 0: 'no-pl', 1: 'pl', 2: 'pl', 3: 'pl-image' };
    const probe = jest
      .spyOn(service, 'probeLink')
      .mockImplementation(async (link: string) => result(verdicts[link.match(/id=(\d)/)![1]]));
    const xml = rss([
      'Show.S01E01.1080p.WEB-DL-AAA',
      'Show.S01E01.1080p.ATVP.WEB-DL-BBB',
      'Show.S01E01.GERMAN.1080p.WEB-DL-CCC',
      'Show.S01E01.720p.HDTV-DDD',
      'Other.S02E02.1080p.WEB-DL-EEE',
    ]);
    // One connection: checks run in the order chosen.
    settings.update({ nntp: { connections: 1 } });
    const first = await service.transform('sonarr', 'geek', xml);
    // maxPerItem 2 of the three 1080p releases: Apple first, the German one last (left out); 720p never.
    expect(probe.mock.calls.map((c) => c[0].match(/id=(\d)/)![1])).toEqual(['1', '0']);
    expect(first.stats).toMatchObject({ items: 5, wanted: 4, probed: 2, tagged: 1, pending: 0 });
    const titles = parseNewznabItems(first.xml).map((i) => i.title);
    expect(titles[1]).toBe('Show.S01E01.1080p.ATVP.WEB-DL.PLSUBS-BBB');
    expect(titles.filter((t) => /PLSUBS|PLPGS/.test(t))).toHaveLength(1);
    // The rest of the document is untouched.
    expect(first.xml.replace('.PLSUBS', '').replace(/#pl-check/g, '')).toBe(xml);
    // Our copy of each release has its own GUID, so the backup indexers' copy cannot hide it.
    expect(parseNewznabItems(first.xml).map((i) => i.guid)).toEqual(
      [0, 1, 2, 3, 4].map((i) => `https://indexer.test/details/${i}#pl-check`),
    );

    // Second request: known answers are used, the German 1080p gets its turn, 720p still not.
    const second = await service.transform('sonarr', 'geek', xml);
    expect(probe).toHaveBeenCalledTimes(3);
    expect(second.stats.cached).toBe(2);
    expect(parseNewznabItems(second.xml)[2].title).toBe('Show.S01E01.GERMAN.1080p.WEB-DL.PLSUBS-CCC');
    const third = await service.transform('sonarr', 'geek', xml);
    expect(probe).toHaveBeenCalledTimes(3);
    expect(parseNewznabItems(third.xml)[3].title).toBe('Show.S01E01.720p.HDTV-DDD');
  });

  it('tags releases with text subtitles in another language TXTSUBS, not those with Polish text', async () => {
    wantedBy({
      'Show.S01E01.1080p.WEB-DL-AAA': { item: 'e1', rank: 3 },
      'Show.S01E01.1080p.WEB-DL-BBB': { item: 'e1', rank: 3 },
      'Show.S01E01.1080p.WEB-DL-CCC': { item: 'e1', rank: 3 },
      'Show.S01E01.1080p.WEB-DL-DDD': { item: 'e1', rank: 3 },
    });
    settings.update({ maxPerItem: 4 });
    const track = (language: string, text: boolean, forced = false, name = '') => ({
      language,
      name,
      codec: text ? 'S_TEXT/UTF8' : 'S_HDMV/PGS',
      forced,
      default: false,
      text,
    });
    const tracks = [
      [track('eng', true)],
      [track('pol', true), track('eng', true)],
      [track('pol', false), track('eng', true)],
      [track('eng', true, true), track('eng', false), track('eng', true, false, 'Signs')],
    ];
    const verdicts: ProbeResult['verdict'][] = ['no-pl', 'pl', 'pl-image', 'no-pl'];
    jest.spyOn(service, 'probeLink').mockImplementation(async (link: string) => {
      const i = Number(link.match(/id=(\d)/)![1]);
      return { ...result(verdicts[i]), tracks: tracks[i] };
    });
    const xml = rss([
      'Show.S01E01.1080p.WEB-DL-AAA',
      'Show.S01E01.1080p.WEB-DL-BBB',
      'Show.S01E01.1080p.WEB-DL-CCC',
      'Show.S01E01.1080p.WEB-DL-DDD',
    ]);
    const expected = [
      'Show.S01E01.1080p.WEB-DL.TXTSUBS-AAA',
      'Show.S01E01.1080p.WEB-DL.PLSUBS-BBB',
      'Show.S01E01.1080p.WEB-DL.PLPGS.TXTSUBS-CCC',
      'Show.S01E01.1080p.WEB-DL-DDD',
    ];
    const first = await service.transform('sonarr', 'geek', xml);
    expect(parseNewznabItems(first.xml).map((i) => i.title)).toEqual(expected);
    expect(first.stats).toMatchObject({ tagged: 2, txt: 2 });
    // Known answers keep the tag.
    const again = await service.transform('sonarr', 'geek', xml);
    expect(again.stats.cached).toBe(4);
    expect(parseNewznabItems(again.xml).map((i) => i.title)).toEqual(expected);
  });

  it('tags releases with only Polish sound PLAUDIO, but not those that also have the original', async () => {
    wantedBy({
      'Show.S01E01.MULTi.1080p.WEB-DL-AAA': { item: 'e1', rank: 3 },
      'Show.S01E01.1080p.WEB-DL-BBB': { item: 'e1', rank: 3 },
      'Show.S01E01.PL.1080p.WEB-DL-CCC': { item: 'e1', rank: 3 },
    });
    settings.update({ maxPerItem: 3 });
    jest
      .spyOn(service, 'probeLink')
      .mockImplementation(async (link: string) =>
        link.includes('id=0')
          ? { ...result('pl'), audio: ['pol', 'eng'] }
          : link.includes('id=2')
            ? { ...result('pl'), audio: ['pol', 'pol'] }
            : { ...result('no-pl'), audio: ['eng'] },
      );
    const out = await service.transform(
      'sonarr',
      'geek',
      rss(['Show.S01E01.MULTi.1080p.WEB-DL-AAA', 'Show.S01E01.1080p.WEB-DL-BBB', 'Show.S01E01.PL.1080p.WEB-DL-CCC']),
    );
    // Polish sound next to the original is fine; only Polish sound is not.
    expect(parseNewznabItems(out.xml).map((i) => i.title)).toEqual([
      'Show.S01E01.MULTi.1080p.WEB-DL.PLSUBS-AAA',
      'Show.S01E01.1080p.WEB-DL-BBB',
      'Show.S01E01.PL.1080p.WEB-DL.PLSUBS.PLAUDIO-CCC',
    ]);
    expect(out.stats.audio).toBe(1);
  });

  it('does not tag Polish sound PLAUDIO when the film itself is Polish', async () => {
    wantedBy({ 'Film.2024.PL.1080p.WEB-DL-AAA': { item: 'm1', rank: 3, original: 'Polish' } });
    jest.spyOn(service, 'probeLink').mockResolvedValue({ ...result('no-pl'), audio: ['pol'] });
    const out = await service.transform('radarr', 'geek', rss(['Film.2024.PL.1080p.WEB-DL-AAA']));
    expect(parseNewznabItems(out.xml)[0].title).toBe('Film.2024.PL.1080p.WEB-DL-AAA');
    expect(out.stats.audio).toBe(0);
  });

  it('answers within the time budget and finishes slow checks in the background', async () => {
    wantedBy({ 'Slow.S01E01-X': { item: 'e', rank: 1 } });
    const config = settings.config();
    jest.spyOn(settings, 'config').mockReturnValue({ ...config, budgetSeconds: 0.05 });
    let finish: (r: ProbeResult) => void = () => undefined;
    jest.spyOn(service, 'probeLink').mockImplementation(() => new Promise((resolve) => (finish = resolve)));
    const xml = rss(['Slow.S01E01-X']);
    const answer = await service.transform('sonarr', 'geek', xml);
    expect(answer.stats.pending).toBe(1);
    expect(answer.xml.replace(/#pl-check/g, '')).toBe(xml);
    finish(result('pl'));
    await new Promise((r) => setTimeout(r, 10));
    expect(db.getReleaseProbe('slow.s01e01.x')?.verdict).toBe('pl');
  });

  it('passes results through unchanged when switched off, and errors are retried later', async () => {
    settings.update({ enabled: false });
    const xml = rss(['A.S01E01-X']);
    jest
      .spyOn(global, 'fetch')
      .mockResolvedValue(new Response(xml, { status: 200, headers: { 'content-type': 'application/rss+xml' } }));
    const res = await service.handleIndexerRequest('sonarr', 'geek', { t: 'tvsearch', apikey: 'k' });
    expect(res.body.toString()).toBe(xml);
    const unknown = await service.handleIndexerRequest('sonarr', 'nope', { t: 'caps' });
    expect(unknown.status).toBe(404);

    settings.update({ enabled: true });
    wantedBy({ 'A.S01E01-X': { item: 'e', rank: 1 } });
    const probe = jest.spyOn(service, 'probeLink').mockRejectedValue(new Error('430 no such article'));
    await service.transform('sonarr', 'geek', xml);
    expect(db.getReleaseProbe('a.s01e01.x')?.verdict).toBe('error');
    await service.transform('sonarr', 'geek', xml);
    // Not retried within the hour.
    expect(probe).toHaveBeenCalledTimes(2);
  });

  it('uses the indexer "subs" attribute without downloading anything', async () => {
    const xml = rss(['Movie.2024.1080p-GRP']).replace(
      '<newznab:attr name="category" value="5040"/>',
      '<newznab:attr name="subs" value="English, Polish"/>',
    );
    const probe = jest.spyOn(service, 'probeLink');
    const out = await service.transform('radarr', 'geek', xml);
    expect(probe).not.toHaveBeenCalled();
    expect(parseNewznabItems(out.xml)[0].title).toBe('Movie.2024.1080p.PLSUBS-GRP');
  });

  it('does not trust an indexer "subs" attribute without Polish: the release is checked', async () => {
    wantedBy({ 'Show.S01E01-GRP': { item: 'e', rank: 1 } });
    const xml = rss(['Show.S01E01-GRP']).replace(
      '<newznab:attr name="category" value="5040"/>',
      '<newznab:attr name="subs" value="Turkish"/>',
    );
    const probe = jest.spyOn(service, 'probeLink').mockResolvedValue(result('pl'));
    const out = await service.transform('sonarr', 'geek', xml);
    expect(probe).toHaveBeenCalledTimes(1);
    expect(parseNewznabItems(out.xml)[0].title).toBe('Show.S01E01.PLSUBS-GRP');
  });
});

describe('ArrClient (Radarr)', () => {
  afterEach(() => jest.restoreAllMocks());

  it('leaves out releases in a language the profile does not want', async () => {
    const { ArrClient } = await import('../release/arr');
    const client = new ArrClient('radarr', { url: 'http://radarr.test', apiKey: 'k' });
    const profile = [
      {
        id: 6,
        upgradeAllowed: false,
        minFormatScore: 0,
        language: { id: 1, name: 'English' },
        items: [{ quality: { id: 3 }, allowed: true }],
      },
    ];
    const parse = (languageId: number) => ({
      title: 't',
      parsedMovieInfo: { quality: { quality: { id: 3 } } },
      movie: {
        id: 1,
        title: 'Film',
        year: 2024,
        monitored: true,
        hasFile: false,
        qualityProfileId: 6,
        originalLanguage: { id: 2 },
      },
      languages: [{ id: languageId, name: '' }],
      customFormatScore: 0,
    });
    let language = 2;
    jest.spyOn(global, 'fetch').mockImplementation(
      async (url) =>
        new Response(JSON.stringify(String(url).includes('qualityprofile') ? profile : parse(language)), {
          status: 200,
        }),
    );
    expect((await client.relevance('Film.2024.FRENCH.1080p.WEB-DL-X')).reason).toBe(
      'language not wanted in the profile',
    );
    language = 1;
    expect((await client.relevance('Film.2024.1080p.WEB-DL-X')).wanted).toBe(true);
  });
});

describe('release order', () => {
  it('rates Polish markers, rich services and good groups up, foreign-market releases down', async () => {
    const { plLikelihood, groupStats, releaseGroup } = await import('../release/likelihood');
    expect(releaseGroup('Show.S01E01.1080p.WEB-DL.H.264-NTb')).toBe('ntb');
    expect(releaseGroup('Show.S01E01.1080p.WEB-DL')).toBeNull();
    const groups = groupStats([
      { title: 'A.S01E01-NTb', verdict: 'pl' },
      { title: 'B.S01E01-NTb', verdict: 'pl' },
      { title: 'A.S01E01-LuCY', verdict: 'no-pl' },
      { title: 'B.S01E01-LuCY', verdict: 'no-pl' },
    ]);
    const l = (t: string) => plLikelihood(t, groups);
    expect(l('Show.S01E01.MULTi.1080p.WEB-DL-X')).toBeGreaterThan(l('Show.S01E01.1080p.WEB-DL-X'));
    expect(l('Show.S01E01.1080p.ATVP.WEB-DL-X')).toBeGreaterThan(l('Show.S01E01.1080p.AMZN.WEB-DL-X'));
    expect(l('Show.S01E01.GERMAN.1080p.WEB-DL-X')).toBeLessThan(l('Show.S01E01.1080p.WEB-DL-X'));
    expect(l('Show.S01E01.1080p.WEBRip-NTb')).toBeGreaterThan(l('Show.S01E01.1080p.WEBRip-LuCY'));
    // "max" (HBO Max) as a word, not inside another word
    expect(l('Show.S01E01.1080p.MAX.WEB-DL-X')).toBeGreaterThan(l('Maxwell.S01E01.1080p.WEB-DL-X'));
  });
});

describe('Sonarr/Radarr import webhook', () => {
  it('reads imported paths from Sonarr and Radarr events and maps them to our folders', async () => {
    const { importedPaths, mapToLocal } = await import('../release/webhook');
    expect(
      importedPaths({
        eventType: 'Download',
        series: { title: 'Show', path: '/data/tv/Show' },
        episodeFile: { relativePath: 'Season 01/Show - S01E01.mkv' },
      }),
    ).toEqual(['/data/tv/Show/Season 01/Show - S01E01.mkv']);
    expect(
      importedPaths({
        eventType: 'Download',
        movie: { title: 'Film', folderPath: '/movies/Film (2024)' },
        movieFile: { path: '/movies/Film (2024)/Film.mkv', relativePath: 'Film.mkv' },
      }),
    ).toEqual(['/movies/Film (2024)/Film.mkv']);
    const existing = new Set(['/tv/Show/Season 01/Show - S01E01.mkv', '/movies/Film (2024)/Film.mkv']);
    const exists = (p: string) => existing.has(p);
    expect(mapToLocal('/data/tv/Show/Season 01/Show - S01E01.mkv', ['/movies', '/tv'], exists)).toBe(
      '/tv/Show/Season 01/Show - S01E01.mkv',
    );
    expect(mapToLocal('/movies/Film (2024)/Film.mkv', ['/movies', '/tv'], exists)).toBe('/movies/Film (2024)/Film.mkv');
    expect(mapToLocal('/elsewhere/Nope.mkv', ['/movies', '/tv'], exists)).toBeNull();
  });

  it('queues a search for an imported video without Polish subtitles next to it', async () => {
    const { ArrImportHandler } = await import('../release/importHandler');
    const dir = mkdtempSync(join(tmpdir(), 'sspp-hook-'));
    const video = join(dir, 'Show - S01E01.mkv');
    const withSubs = join(dir, 'Show - S01E02.mkv');
    writeFileSync(video, 'x');
    writeFileSync(withSubs, 'x');
    const prev = process.env.SCAN_PATHS;
    process.env.SCAN_PATHS = dir;
    const queueFind = jest.fn().mockResolvedValue({ runId: 'r1' });
    const library = {
      invalidate: jest.fn(),
      get: jest.fn().mockResolvedValue({
        videos: [
          { path: video, target: 'no' },
          { path: withSubs, target: 'yes' },
        ],
      }),
    };
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const handler = new ArrImportHandler({ queueFind } as any, library as any, 60000);
    expect(handler.receive({ eventType: 'Test' }, 'Sonarr').accepted).toBe(true);
    handler.receive(
      {
        eventType: 'Download',
        series: { title: 'Show', path: '/data/tv/' + dir.split('/').pop() },
        episodeFiles: [{ relativePath: 'Show - S01E01.mkv' }, { relativePath: 'Show - S01E02.mkv' }],
      },
      'Sonarr',
    );
    await handler.process(handler.events[0]);
    process.env.SCAN_PATHS = prev;
    expect(queueFind).toHaveBeenCalledWith([video], { source: 'subtitles-auto' });
    expect(handler.events[0].files.map((f) => f.outcome)).toEqual([
      'search queued (skipped if Polish subtitles are inside the file)',
      'already has Polish subtitles next to it',
    ]);
  });
});

describe('Polish subtitles on the sites (PLSRT)', () => {
  it('matches releases by name, group, then source and service', async () => {
    const { matchLevel } = await import('../release/srtMatch');
    const sub = 'Show.S01E01.1080p.ATVP.WEB-DL.DDP5.1.H.264-NTb';
    expect(matchLevel('Show.S01E01.1080p.ATVP.WEB-DL.DDP5.1.H.264-NTb', sub)).toBe(3);
    expect(matchLevel('Show.S01E01.2160p.ATVP.WEB-DL.DDP5.1.H.265-NTb', sub)).toBe(2);
    expect(matchLevel('Show.S01E01.1080p.WEB.H264-CAKES', sub)).toBe(1);
    expect(matchLevel('Show.S01E01.1080p.NF.WEB-DL.H.264-XYZ', sub)).toBe(0);
    expect(matchLevel('Show.S01E01.1080p.BluRay.x264-XYZ', sub)).toBe(0);
  });
});

describe('ReleaseCheckService with subtitle sites', () => {
  let db: SubsyncarrPlusDatabase;
  let service: ReleaseCheckService;

  beforeEach(() => {
    db = new SubsyncarrPlusDatabase(join(mkdtempSync(join(tmpdir(), 'sspp-srt-')), 'test.db'));
    const settings = new ReleaseCheckSettings(db);
    settings.update({
      enabled: true,
      nntp: { host: 'news.test', username: 'u', password: 'p' },
      sonarr: { url: 'http://sonarr.test', apiKey: 'key' },
      indexers: [{ name: 'geek', url: 'https://indexer.test' }],
    });
    service = new ReleaseCheckService(db, settings);
    const titles = [
      'Show.S01E01.1080p.ATVP.WEB-DL.H.264-NTb',
      'Show.S01E01.1080p.BluRay.x264-XYZ',
      'Show.S01E01.1080p.WEB.H264-CAKES',
    ];
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    jest.spyOn(service as any, 'relevance').mockImplementation(async (...args: unknown[]) => ({
      wanted: titles.includes(args[1] as string),
      label: 'Show S01E01',
      itemKey: 'e1',
      rank: 3e6,
      tier: 3,
      score: 0,
      reason: 'wanted',
      query: { title: 'Show', year: null, season: 1, episode: 1, imdbId: null },
      folder: null,
      airDate: null,
    }));
  });

  afterEach(() => {
    service.close();
    db.close();
    jest.restoreAllMocks();
  });

  it('asks the sites when nothing has Polish inside and tags the matching versions', async () => {
    jest.spyOn(service, 'probeLink').mockResolvedValue(result('no-pl'));
    const lookup = jest.fn().mockResolvedValue({
      candidates: [{ provider: 'napisy24', releases: ['Show.S01E01.1080p.ATVP.WEB-DL.DDP5.1.H.264-NTb'] }],
      errors: {},
    });
    service.subtitleLookup = lookup;
    const xml = rss([
      'Show.S01E01.1080p.ATVP.WEB-DL.H.264-NTb',
      'Show.S01E01.1080p.BluRay.x264-XYZ',
      'Show.S01E01.1080p.WEB.H264-CAKES',
    ]);
    const out = await service.transform('sonarr', 'geek', xml);
    expect(lookup).toHaveBeenCalledTimes(1);
    expect(parseNewznabItems(out.xml).map((i) => i.title)).toEqual([
      'Show.S01E01.1080p.ATVP.WEB-DL.H.264.PLSRT-NTb',
      'Show.S01E01.1080p.BluRay.x264-XYZ',
      'Show.S01E01.1080p.WEB.H264-CAKES',
    ]);
    expect(out.stats.srt).toBe(1);
    // Remembered: the sites are not asked again.
    await service.transform('sonarr', 'geek', xml);
    expect(lookup).toHaveBeenCalledTimes(1);
  });

  it('does not ask the sites when a release has Polish subtitles inside', async () => {
    jest
      .spyOn(service, 'probeLink')
      .mockImplementation(async (link: string) => result(link.includes('id=0') ? 'pl' : 'no-pl'));
    const lookup = jest.fn();
    service.subtitleLookup = lookup;
    const out = await service.transform(
      'sonarr',
      'geek',
      rss(['Show.S01E01.1080p.ATVP.WEB-DL.H.264-NTb', 'Show.S01E01.1080p.WEB.H264-CAKES']),
    );
    expect(lookup).not.toHaveBeenCalled();
    expect(parseNewznabItems(out.xml)[0].title).toBe('Show.S01E01.1080p.ATVP.WEB-DL.H.264.PLSUBS-NTb');
  });
});
