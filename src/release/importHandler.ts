import { basename } from 'path';
import { getScanConfig } from '../config';
import { Library } from '../library';
import { SubtitleSearchService } from '../subtitleSearch';
import { ArrPayload, WebhookEvent, describe, importedPaths, mapToLocal } from './webhook';

const SETTLE_MS = 15000;
const log = (message: string) => console.log(`[${new Date().toISOString()}] [arr-webhook] ${message}`);

/** Searches subtitles for videos Sonarr/Radarr just imported (Connect → Webhook, On Import / On Upgrade). */
export class ArrImportHandler {
  readonly events: WebhookEvent[] = [];

  constructor(
    private subtitleSearch: SubtitleSearchService,
    private library: Library,
    private settleMs = SETTLE_MS,
  ) {}

  /** Answers at once; the search starts after the import has settled (files moved, extras copied). */
  receive(payload: ArrPayload, source: string): { accepted: boolean; message: string } {
    const event = String(payload?.eventType || '');
    if (event === 'Test') {
      log(`test event from ${source}`);
      this.remember({ at: Date.now(), source, event, title: 'test', files: [] });
      return { accepted: true, message: 'ok' };
    }
    if (event !== 'Download') {
      return { accepted: false, message: `ignored event ${event || '(none)'}` };
    }
    const paths = importedPaths(payload);
    const entry: WebhookEvent = {
      at: Date.now(),
      source,
      event,
      title: describe(payload),
      files: paths.map((arrPath) => ({ arrPath, localPath: null, outcome: 'waiting' })),
    };
    this.remember(entry);
    log(`${source} imported ${entry.title}: ${paths.map((p) => basename(p)).join(', ') || 'no file paths'}`);
    setTimeout(() => {
      this.process(entry).catch((error) => log(`failed: ${error instanceof Error ? error.message : error}`));
    }, this.settleMs).unref?.();
    return { accepted: true, message: `${paths.length} file(s) queued` };
  }

  private remember(event: WebhookEvent) {
    this.events.unshift(event);
    this.events.length = Math.min(this.events.length, 50);
  }

  async process(entry: WebhookEvent): Promise<void> {
    const roots = getScanConfig().includePaths;
    this.library.invalidate();
    const snapshot = await this.library.get(true);
    const toSearch: string[] = [];
    for (const file of entry.files) {
      const local = mapToLocal(file.arrPath, roots);
      file.localPath = local;
      if (!local) {
        file.outcome = 'not found under the scan paths';
        continue;
      }
      const video = snapshot.videos.find((v) => v.path === local);
      if (video && video.target !== 'no') {
        file.outcome = 'already has Polish subtitles next to it';
        continue;
      }
      toSearch.push(local);
      file.outcome = 'search queued (skipped if Polish subtitles are inside the file)';
    }
    if (!toSearch.length) {
      log(`${entry.title}: nothing to search (${entry.files.map((f) => f.outcome).join('; ')})`);
      return;
    }
    // "subtitles-auto": videos with Polish subtitles inside are left alone.
    const result = await this.subtitleSearch.queueFind(toSearch, { source: 'subtitles-auto' });
    log(`${entry.title}: search queued for ${toSearch.length} file(s)${result.runId ? ` (run ${result.runId})` : ''}`);
  }
}
