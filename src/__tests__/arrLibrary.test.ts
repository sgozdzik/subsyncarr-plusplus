import { ArrClient } from '../release/arr';
import {
  otherMarket,
  pickReplacement,
  plService,
  polishOriginal,
  rankReleases,
  releaseTag,
  toRelease,
} from '../release/arrLibrary';
import { jellyfinPaths } from '../release/jellyfin';

const release = (title: string, extra: Record<string, unknown> = {}) =>
  toRelease({ guid: title, indexerId: 1, title, customFormatScore: 0, ...extra } as never);

describe('releases with Polish subtitles', () => {
  it('reads the tag our release check put in the title', () => {
    expect(releaseTag('Show.S01E01.1080p.WEB-DL.PLSUBS-NTb')).toBe('PLSUBS');
    expect(releaseTag('Show.S01E01.1080p.WEB-DL.PLPGS-NTb')).toBe('PLPGS');
    expect(releaseTag('Show.S01E01.1080p.WEB-DL.PLSRT-NTb')).toBe('PLSRT');
    expect(releaseTag('Show.S01E01.1080p.WEB-DL-PLSUBSX')).toBeNull();
  });

  it('only replaces with full Polish text, and only when the existing file is the only objection', () => {
    const list = [
      release('A.1080p.WEB-DL-X', { customFormatScore: 99 }),
      release('B.1080p.WEB-DL.PLPGS-X', { customFormatScore: 70 }),
      release('C.1080p.WEB-DL.PLSUBS-X', { customFormatScore: 52, rejections: ['Size too large'] }),
      release('D.2160p.WEB-DL.PLSUBS-X', {
        customFormatScore: 51,
        rejections: [
          { reason: 'Existing file on disk is of equal or higher preference' },
          'Not an upgrade for existing episode file(s)',
        ],
      }),
    ];
    expect(pickReplacement(list)?.title).toBe('D.2160p.WEB-DL.PLSUBS-X');
    expect(rankReleases(list).map((r) => r.title[0])).toEqual(['D', 'C', 'B', 'A']);
    expect(pickReplacement(list.slice(0, 3))).toBeNull();
  });

  it('judges another language market by the original language', () => {
    const french = release('Film.2024.FRENCH.1080p.WEB.PLSUBS-X', { languages: [{ name: 'French' }] });
    // Radarr reads GERMAN.DL as German and the original (English) as a second track.
    const german = release('Film.2024.GERMAN.DL.1080p.WEB.PLSUBS-Y', {
      languages: [{ name: 'German' }, { name: 'English' }],
    });
    const plain = release('Film.2024.1080p.WEB.PLSUBS-Z', { languages: [{ name: 'Unknown' }] });
    expect([french, german, plain].map((r) => otherMarket(r, 'French'))).toEqual([false, true, false]);
    expect([french, german, plain].map((r) => otherMarket(r, 'English'))).toEqual([true, true, false]);
    // A French film: its FRENCH release is the original and is not pushed down.
    expect(pickReplacement([german, french], 'French')?.title).toBe('Film.2024.FRENCH.1080p.WEB.PLSUBS-X');
    expect(polishOriginal({ originalLanguage: 'Polish' })).toBe(true);
    expect(polishOriginal({ originalLanguage: 'English' })).toBe(false);
  });

  it('prefers the original-language release when scores tie', () => {
    const list = [
      release('Show.S04E09.GERMAN.DL.1080p.WEB.h264.PLSUBS-SAUERKRAUT', { customFormatScore: 52, size: 4.3e9 }),
      release('Show.S04E09.1080p.ATVP.WEB-DL.DDP5.1.H.264.PLSUBS-NTb', { customFormatScore: 52, size: 3.9e9 }),
    ];
    expect(pickReplacement(list)?.title).toBe('Show.S04E09.1080p.ATVP.WEB-DL.DDP5.1.H.264.PLSUBS-NTb');
  });

  it('knows which services usually carry Polish subtitles', () => {
    expect(plService('Apple TV+')).toBe('Apple TV+');
    expect(plService('HBO Max')).toBe('Max');
    expect(plService('BBC One')).toBeNull();
    expect(plService(null)).toBeNull();
  });
});

describe('hunting in the arr client', () => {
  afterEach(() => jest.restoreAllMocks());

  it('treats a hunted episode as wanted although it has a file and upgrades are off', async () => {
    const client = new ArrClient('sonarr', { url: 'http://sonarr.test', apiKey: 'k' });
    const profile = [
      { id: 1, upgradeAllowed: false, minFormatScore: 0, items: [{ quality: { id: 3 }, allowed: true }] },
    ];
    const parse = {
      title: 't',
      parsedEpisodeInfo: { quality: { quality: { id: 3 } } },
      series: { id: 5, title: 'Show', monitored: true, qualityProfileId: 1 },
      episodes: [{ id: 42, seasonNumber: 1, episodeNumber: 2, hasFile: true, monitored: true }],
      customFormatScore: 0,
    };
    jest
      .spyOn(global, 'fetch')
      .mockImplementation(
        async (url) =>
          new Response(JSON.stringify(String(url).includes('qualityprofile') ? profile : parse), { status: 200 }),
      );
    expect((await client.relevance('Show.S01E02.1080p.WEB-DL-X')).wanted).toBe(false);
    client.hunted = (key) => key === 'e42';
    expect((await client.relevance('Show.S01E02.1080p.WEB-DL-X')).wanted).toBe(true);
  });
});

describe('Jellyfin paths', () => {
  const folders = [
    { Name: 'Shows', CollectionType: 'tvshows', Locations: ['/data/tv', '/data/kids-tv'] },
    { Name: 'Movies', CollectionType: 'movies', Locations: ['/media/films'] },
  ];

  it('prefers the Jellyfin folder named like our scan path', () => {
    expect(jellyfinPaths('/tv/Show/Season 1/e.pl.srt', ['/tv', '/movies'], folders, 'episode')).toEqual([
      '/data/tv/Show/Season 1/e.pl.srt',
    ]);
  });

  it('offers every folder of the right type when no name matches', () => {
    expect(jellyfinPaths('/movies/Film (2020)/f.pl.srt', ['/tv', '/movies'], folders, 'movie')).toEqual([
      '/media/films/Film (2020)/f.pl.srt',
    ]);
    expect(jellyfinPaths('/elsewhere/x.srt', ['/tv'], folders, null)).toEqual([]);
  });
});
