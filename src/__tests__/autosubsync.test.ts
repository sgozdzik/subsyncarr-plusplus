import * as helpers from '../helpers';
import { generateAutosubsyncSubtitles } from '../generateAutosubsyncSubtitles';

describe('autosubsync', () => {
  afterEach(() => jest.restoreAllMocks());

  const failed = (stderr: string) =>
    jest.spyOn(helpers, 'runEngineCommand').mockResolvedValue({ success: false, message: 'exit code 1', stderr });

  it('reports a poor fit (subtitles that need cuts) as skipped, not as a failure', async () => {
    failed('\nWARNING: low quality of fit. Wrong subtitle file?\n');
    const result = await generateAutosubsyncSubtitles('/nope/a.pl.srt', '/nope/a.mkv', { timeoutMs: 1000 });
    expect(result).toMatchObject({ success: true, skipped: true });
    expect(result.message).toMatch(/could not fit/);
  });

  it('still reports other errors as failures', async () => {
    failed('Traceback: boom');
    const result = await generateAutosubsyncSubtitles('/nope/a.pl.srt', '/nope/a.mkv', { timeoutMs: 1000 });
    expect(result).toMatchObject({ success: false });
  });
});
