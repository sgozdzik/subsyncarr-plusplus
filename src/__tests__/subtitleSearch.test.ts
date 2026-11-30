import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { setEngineOverride } from '../engines';
import * as helpers from '../helpers';
import { Library } from '../library';
import { guessMedia, isExtraVideo } from '../mediaInfo';
import { StateManager } from '../stateManager';
import { SubtitleSearchService, nextSearchTime } from '../subtitleSearch';

const HOUR = 3600000;
const DAY = 24 * HOUR;
const SRT = '1\n00:00:01,000 --> 00:00:02,000\nx\n';

function tempDir(): string {
  return mkdtempSync(join(tmpdir(), 'sspp-subs-'));
}

function touch(path: string, content = 'x'): void {
  mkdirSync(join(path, '..'), { recursive: true });
  writeFileSync(path, content);
}

describe('guessMedia', () => {
  const roots = ['/tv', '/movies'];

  it('reads Sonarr folders: series title and year from the folder, season and episode from the file', () => {
    expect(
      guessMedia(
        '/tv/Breaking Bad (2008) {imdb-tt0903747}/Season 01/Breaking Bad - S01E02 - Cat in the Bag WEBDL-720p.mkv',
        roots,
      ),
    ).toEqual({
      kind: 'episode',
      title: 'Breaking Bad',
      year: 2008,
      season: 1,
      episode: 2,
      imdbId: 'tt0903747',
      titleKey: '/tv/Breaking Bad (2008) {imdb-tt0903747}',
    });
  });

  it('reads scene names and 1x05 numbering, with or without a season folder', () => {
    expect(guessMedia('/tv/The.Office.US.S03E05.720p.WEB.h264-GRP.mkv', roots)).toMatchObject({
      kind: 'episode',
      title: 'The Office US',
      season: 3,
      episode: 5,
      titleKey: '/tv/The.Office.US.S03E05.720p.WEB.h264-GRP.mkv',
    });
    expect(guessMedia('/tv/Show Name/Show.Name.2019.1x05.HDTV.avi', roots)).toMatchObject({
      title: 'Show Name',
      season: 1,
      episode: 5,
      titleKey: '/tv/Show Name',
    });
    expect(guessMedia('/tv/Show/Specials/Show - S00E01 - Christmas.mkv', roots)).toMatchObject({
      title: 'Show',
      season: 0,
      episode: 1,
    });
  });

  it('reads Radarr folders and loose movie files', () => {
    expect(guessMedia('/movies/Inception (2010)/Inception (2010) Bluray-1080p.mkv', roots)).toEqual({
      kind: 'movie',
      title: 'Inception',
      year: 2010,
      season: null,
      episode: null,
      imdbId: null,
      titleKey: '/movies/Inception (2010)',
    });
    expect(guessMedia('/movies/The.Matrix.1999.1080p.BluRay.x264-GRP.mkv', roots)).toMatchObject({
      kind: 'movie',
      title: 'The Matrix',
      year: 1999,
      titleKey: '/movies/The.Matrix.1999.1080p.BluRay.x264-GRP.mkv',
    });
  });

  it('recognises samples and extras', () => {
    expect(isExtraVideo('/movies/Film (2020)/Film (2020)-sample.mkv')).toBe(true);
    expect(isExtraVideo('/movies/Film (2020)/Featurettes/Making of.mkv')).toBe(true);
    expect(isExtraVideo('/movies/Film (2020)/Film (2020)-trailer.mp4')).toBe(true);
    expect(isExtraVideo('/movies/Film (2020)/Film (2020).mkv')).toBe(false);
  });
});

describe('nextSearchTime', () => {
  const now = 1_000 * DAY;
  it('searches new videos often and old ones rarely', () => {
    expect(nextSearchTime(now, now - HOUR, 0, 6)).toBe(now + 6 * HOUR);
    expect(nextSearchTime(now, now - 5 * DAY, 0, 6)).toBe(now + DAY);
    expect(nextSearchTime(now, now - 30 * DAY, 0, 6)).toBe(now + 7 * DAY);
    expect(nextSearchTime(now, now, now - 200 * DAY, 6)).toBe(now + 30 * DAY);
    // Never more often than the automatic search runs.
    expect(nextSearchTime(now, now - 5 * DAY, 0, 48)).toBe(now + 48 * HOUR);
  });
});

describe('subtitle search settings', () => {
  let state: StateManager;
  const envKeys = ['NAPISY24_USERNAME', 'NAPISY24_PASSWORD', 'SUBTITLE_SEARCH_DELAY_HOURS', 'SUBTITLE_SEARCH_AUTO'];

  beforeEach(() => {
    envKeys.forEach((k) => delete process.env[k]);
    state = new StateManager(join(tempDir(), 'test.db'));
  });

  afterEach(() => {
    state.close();
    envKeys.forEach((k) => delete process.env[k]);
  });

  it('has defaults for side-by-side use with Bazarr', () => {
    const s = state.settings.subtitleSearch();
    expect(s.auto).toEqual({ value: false, source: 'default' });
    expect(s.delayHours.value).toBe(24);
    expect(s.providers.value).toEqual(['napisy24', 'napiprojekt', 'opensubtitles']);
    expect(s.napisy24Password).toEqual({ set: false, source: 'default' });
  });

  it('never returns passwords, keeps them when not sent, and falls back to the environment', () => {
    process.env.NAPISY24_USERNAME = 'envuser';
    process.env.NAPISY24_PASSWORD = 'envpass';
    expect(state.settings.subtitleSearch().napisy24Username).toEqual({ value: 'envuser', source: 'env' });
    expect(state.settings.subtitleSearch().napisy24Password).toEqual({ set: true, source: 'env' });

    state.settings.update({ subtitleSearch: { napisy24Username: 'me', napisy24Password: 's3cret' } });
    expect(JSON.stringify(state.settings.snapshot())).not.toContain('s3cret');
    expect(state.settings.subtitleCredentials()).toMatchObject({ napisy24Username: 'me', napisy24Password: 's3cret' });

    state.settings.update({ subtitleSearch: { napisy24Username: 'me2' } });
    expect(state.settings.subtitleCredentials().napisy24Password).toBe('s3cret');

    state.settings.update({ subtitleSearch: { napisy24Username: null, napisy24Password: '' } });
    expect(state.settings.subtitleCredentials()).toMatchObject({
      napisy24Username: 'envuser',
      napisy24Password: 'envpass',
    });
  });

  it('validates numbers (0 hours of waiting is allowed) and stores the switch', () => {
    state.settings.update({ subtitleSearch: { delayHours: 0, auto: true, providers: ['napisy24', 'bogus'] } });
    const s = state.settings.subtitleSearch();
    expect(s.delayHours).toEqual({ value: 0, source: 'ui' });
    expect(s.auto).toEqual({ value: true, source: 'ui' });
    expect(s.providers.value).toEqual(['napisy24']);
    expect(() => state.settings.update({ subtitleSearch: { minConfidence: 0 } })).toThrow();
    expect(() => state.settings.update({ subtitleSearch: { candidates: 2.5 } })).toThrow();
    state.settings.update({ subtitleSearch: { auto: null, delayHours: null } });
    expect(state.settings.subtitleSearch().auto.source).toBe('default');
    expect(state.settings.subtitleSearch().delayHours.value).toBe(24);
  });
});

describe('videos without subtitles', () => {
  let root: string;
  let state: StateManager;
  let library: Library;
  let service: SubtitleSearchService;

  beforeEach(() => {
    root = tempDir();
    const season = join(root, 'Show (2020)', 'Season 01');
    touch(join(season, 'Show - S01E01.mkv'));
    touch(join(season, 'Show - S01E01.pl.srt'), SRT);
    touch(join(season, 'Show - S01E02.mkv'));
    touch(join(season, 'Show - S01E02.en.srt'), SRT);
    touch(join(season, 'Show - S01E03.mkv'));
    touch(join(season, 'Show - S01E03.srt'), SRT);
    touch(join(season, 'Show - S01E04.mkv'));
    touch(join(season, 'Show - S01E04.pl.claudesynchro.srt'), SRT);
    touch(join(season, 'Show - S01E04-sample.mkv'));
    process.env.SCAN_PATHS = root;
    delete process.env.INCLUDE_ENGINES;
    delete process.env.SUBTITLE_SEARCH_DELAY_HOURS;
    setEngineOverride(null);
    state = new StateManager(join(tempDir(), 'test.db'));
    library = new Library(state);
    service = new SubtitleSearchService(state, library);
  });

  afterEach(() => {
    state.close();
    rmSync(root, { recursive: true, force: true });
  });

  it('knows which videos have subtitles in the search language', async () => {
    const snapshot = await library.get();
    const target = Object.fromEntries(snapshot.videos.map((v) => [v.name, v.target]));
    expect(target).toEqual({
      'Show - S01E01.mkv': 'yes',
      'Show - S01E02.mkv': 'no',
      'Show - S01E03.mkv': 'untagged',
      // A sync engine's output is not a subtitle of its own.
      'Show - S01E04.mkv': 'no',
    });
    expect(snapshot.files.map((f) => f.name).sort()).toEqual([
      'Show - S01E01.pl.srt',
      'Show - S01E02.en.srt',
      'Show - S01E03.srt',
    ]);
  });

  it('waits for the configured delay before searching automatically, newest first', async () => {
    state.settings.update({ subtitleSearch: { auto: true, delayHours: 2 } });
    const list = await service.listVideos();
    const missing = list.videos.filter((v) => v.target === 'no');
    expect(missing.map((v) => v.state?.status)).toEqual(['wanted', 'wanted']);
    const firstSeen = missing[0].state!.first_seen;
    expect(missing[0].autoAt).toBe(firstSeen + 2 * HOUR);
    expect(list.auto).toMatchObject({ enabled: true, due: 0, waiting: 2 });
    expect(service.targetPath(missing[0].path)).toBe(missing[0].path.replace(/\.mkv$/, '.pl.srt'));
    expect(missing[0].query).toMatchObject({ title: 'Show', year: 2020, season: 1 });

    state.settings.update({ subtitleSearch: { delayHours: 0 } });
    expect((await service.listVideos()).auto).toMatchObject({ due: 2, waiting: 0 });
  });

  it('uses a saved search title for the whole series', async () => {
    const seriesDir = join(root, 'Show (2020)');
    service.setTitle(seriesDir, { title: 'Pokaz', year: '', imdbId: '903747' });
    const list = await service.listVideos();
    const episode = list.videos.find((v) => v.name === 'Show - S01E02.mkv')!;
    expect(episode.query).toEqual({ title: 'Pokaz', year: 2020, season: 1, episode: 2, imdbId: 'tt0903747' });
    service.setTitle(seriesDir, { title: 'Pokaz', imdbId: 'https://www.imdb.com/title/tt0903747/' });
    expect((await service.listVideos()).videos[0].query.imdbId).toBe('tt0903747');
    expect(() => service.setTitle('/etc', { title: 'x' })).toThrow();
  });

  it('searches again when downloaded subtitles are deleted, without the deleted candidate', async () => {
    await library.get();
    const video = join(root, 'Show (2020)', 'Season 01', 'Show - S01E02.mkv');
    const db = state.getDatabase();
    db.updateSubtitleSearchState(video, {
      status: 'found',
      subtitle_path: video.replace(/\.mkv$/, '.pl.srt'),
      candidate_key: 'napisy24:123',
      best_confidence: 0.9,
    });
    const list = await service.listVideos();
    const row = list.videos.find((v) => v.path === video)!;
    expect(row.state?.status).toBe('wanted');
    expect(row.rejected).toBe(1);
    expect(db.getRejectedCandidates(video)[0]).toMatchObject({
      candidate_key: 'napisy24:123',
      message: 'deleted after download',
    });

    service.reset(video);
    expect(db.getRejectedCandidates(video)).toEqual([]);
  });
  it('lists weak matches for review and looks for better ones without losing the current subtitles', async () => {
    await library.get();
    const video = join(root, 'Show (2020)', 'Season 01', 'Show - S01E01.mkv');
    const db = state.getDatabase();
    db.ensureSubtitleSearchStates([video]);
    db.updateSubtitleSearchState(video, {
      status: 'found',
      subtitle_path: video.replace(/\.mkv$/, '.pl.srt'),
      candidate_key: 'napisy24:1',
      best_confidence: 0.69,
      last_message: 'napisy24 X · confidence 69% · ref: embedded track #2 (en) · 17 cut(s)',
    });
    const review = async () => (await service.listVideos()).videos.find((v) => v.path === video)!.review;
    expect(await review()).toBe('weak');
    service.setReviewed(video, true);
    expect(await review()).toBe('ok');
    service.setReviewed(video, false);
    expect(await review()).toBe('weak');

    const item = {
      video,
      target: video.replace(/\.mkv$/, '.pl.srt'),
      query: { title: 'Show', year: 2020, season: 1, episode: 1, imdbId: null },
      ignoreEmbedded: true,
      improve: { below: 0.69, current: 'napisy24:1' },
    };
    const answer = (json: object) =>
      jest.spyOn(helpers, 'runProcess').mockResolvedValueOnce({
        code: 0,
        stdout: JSON.stringify(json),
        stderr: '',
        timedOut: false,
        cancelled: false,
      });
    const run = answer({
      status: 'not_found',
      message: 'No candidate matched the video (best 50% opensubtitles:9, minimum 70%)',
      tried: [{ key: 'opensubtitles:9', status: 'rejected', confidence: 0.5 }],
    });
    const none = await service.findForRun(item, { timeoutMs: 1000 });
    const args = run.mock.calls[0][1];
    expect(args).toContain('--replace');
    expect(args[args.indexOf('--accept-confidence') + 1]).toBe('0.7');
    expect(args[args.indexOf('--exclude') + 1].split(',')).toContain('napisy24:1');
    expect(none).toMatchObject({ success: true, skipped: true });
    let st = db.getSubtitleSearchState(video)!;
    expect(st).toMatchObject({ status: 'found', best_confidence: 0.69, candidate_key: 'napisy24:1' });
    expect(st.last_message).toMatch(/^No better subtitles: .*kept the current ones \(69%\)/);
    expect(await review()).toBe('weak');

    answer({
      status: 'found',
      message: 'napisy24 Y · confidence 95%',
      output: item.target,
      confidence: 0.95,
      chosen: { provider: 'napisy24', id: '2', releases: ['Y'] },
      tried: [{ key: 'napisy24:2', status: 'chosen', confidence: 0.95 }],
    });
    expect(await service.findForRun(item, { timeoutMs: 1000 })).toMatchObject({ success: true });
    st = db.getSubtitleSearchState(video)!;
    expect(st).toMatchObject({ status: 'found', best_confidence: 0.95, candidate_key: 'napisy24:2' });
    expect(await review()).toBeNull();
    jest.restoreAllMocks();
  });
});
