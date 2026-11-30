import { mkdtempSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { SubsyncarrPlusDatabase } from '../database';
import { parseNewznabItems, releaseKey, tagTitle } from '../release/newznab';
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

  function wantedBy(titles: Record<string, { item: string; rank: number } | null>) {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    jest.spyOn(service as any, 'relevance').mockImplementation(async (...args: unknown[]) => {
      const w = titles[args[1] as string];
      return w
        ? { wanted: true, label: w.item, itemKey: w.item, rank: w.rank, reason: 'wanted' }
        : { wanted: false, label: '', itemKey: '', rank: 0, reason: 'not wanted' };
    });
  }

  it('tags wanted releases with Polish subtitles, leaves the rest, and remembers the answers', async () => {
    wantedBy({
      'Show.S01E01.1080p.WEB-DL-AAA': { item: 'e1', rank: 3 },
      'Show.S01E01.1080p.WEB-DL-BBB': { item: 'e1', rank: 2 },
      'Show.S01E01.720p.HDTV-CCC': { item: 'e1', rank: 1 },
      'Other.S02E02.1080p.WEB-DL-DDD': null,
    });
    const verdicts: Record<string, ProbeResult['verdict']> = { 0: 'pl', 1: 'no-pl', 2: 'pl-image' };
    const probe = jest
      .spyOn(service, 'probeLink')
      .mockImplementation(async (link: string) => result(verdicts[link.match(/id=(\d)/)![1]]));
    const xml = rss([
      'Show.S01E01.1080p.WEB-DL-AAA',
      'Show.S01E01.1080p.WEB-DL-BBB',
      'Show.S01E01.720p.HDTV-CCC',
      'Other.S02E02.1080p.WEB-DL-DDD',
    ]);
    const first = await service.transform('sonarr', 'geek', xml);
    // maxPerItem 2: only the two best-ranked releases of the episode are checked.
    expect(probe).toHaveBeenCalledTimes(2);
    expect(first.stats).toMatchObject({ items: 4, wanted: 3, probed: 2, tagged: 1, pending: 0 });
    const titles = parseNewznabItems(first.xml).map((i) => i.title);
    expect(titles).toEqual([
      'Show.S01E01.1080p.WEB-DL.PLSUBS-AAA',
      'Show.S01E01.1080p.WEB-DL-BBB',
      'Show.S01E01.720p.HDTV-CCC',
      'Other.S02E02.1080p.WEB-DL-DDD',
    ]);
    // The rest of the document is untouched.
    expect(first.xml.replace('.PLSUBS', '')).toBe(xml);

    // Second request (RSS again): known answers are used, the third release gets its turn.
    const second = await service.transform('sonarr', 'geek', xml);
    expect(probe).toHaveBeenCalledTimes(3);
    expect(second.stats.cached).toBe(2);
    expect(parseNewznabItems(second.xml)[2].title).toBe('Show.S01E01.720p.HDTV.PLPGS-CCC');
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
    expect(answer.xml).toBe(xml);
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
