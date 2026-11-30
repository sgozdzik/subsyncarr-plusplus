import { basename, dirname, join } from 'path';
import { existsSync } from 'fs';
import { EngineOptions, ProcessingResult, runEngineCommand } from './helpers';

export function autosubsyncOutputPath(srtPath: string): string {
  return join(dirname(srtPath), `${basename(srtPath, '.srt')}.autosubsync.srt`);
}

export async function generateAutosubsyncSubtitles(
  srtPath: string,
  videoPath: string,
  options: EngineOptions,
): Promise<ProcessingResult> {
  const outputPath = autosubsyncOutputPath(srtPath);

  // Check if synced subtitle already exists
  if (!options.force && existsSync(outputPath)) {
    return {
      success: true,
      message: `Skipping ${outputPath} - already processed`,
      skipped: true,
    };
  }

  const result = await runEngineCommand(
    'autosubsync',
    'autosubsync',
    [videoPath, srtPath, outputPath],
    outputPath,
    options,
  );
  // autosubsync models one offset and one speed change only. Subtitles that need cuts (another cut of
  // the video, ads removed) make it refuse with "low quality of fit": a limit of the engine, not an
  // error, and the other engines handle such files.
  if (!result.success && !result.cancelled && /low quality of fit/i.test(result.stderr || '')) {
    return {
      ...result,
      success: true,
      skipped: true,
      message:
        'autosubsync could not fit these subtitles (it handles one shift only, these need cuts); other engines are used',
    };
  }
  return result;
}
