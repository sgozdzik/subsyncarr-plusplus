import { basename } from 'path';
import { ArrConfig } from './arr';

/**
 * Tells Jellyfin about new subtitle files right away (instead of waiting for its library scan).
 * Jellyfin mounts the library elsewhere, so each path is offered under every Jellyfin library folder
 * of the right type, preferring folders named like ours (/tv → /data/tv).
 */

interface VirtualFolder {
  Name?: string;
  CollectionType?: string;
  Locations?: string[];
}

const TIMEOUT_MS = 10000;

export function jellyfinPaths(
  file: string,
  roots: string[],
  folders: VirtualFolder[],
  kind: 'movie' | 'episode' | null,
): string[] {
  const root = roots.filter((r) => file.startsWith(`${r}/`)).sort((a, b) => b.length - a.length)[0];
  if (!root) {
    return [];
  }
  const rest = file.slice(root.length + 1);
  const wanted = kind === 'movie' ? 'movies' : kind === 'episode' ? 'tvshows' : null;
  const locations = folders
    .filter((f) => !wanted || !f.CollectionType || f.CollectionType === wanted || f.CollectionType === 'mixed')
    .flatMap((f) => f.Locations || [])
    .map((l) => l.replace(/\/+$/, ''));
  const sameName = locations.filter((l) => basename(l) === basename(root));
  return [...new Set((sameName.length ? sameName : locations).map((l) => `${l}/${rest}`))];
}

export class JellyfinNotifier {
  readonly events: Array<{ at: number; file: string; ok: boolean; message: string }> = [];

  constructor(
    private config: () => ArrConfig,
    private roots: () => string[],
  ) {}

  get configured(): boolean {
    const c = this.config();
    return Boolean(c.url && c.apiKey);
  }

  private async call(path: string, init: RequestInit = {}): Promise<Response> {
    const c = this.config();
    const response = await fetch(`${c.url.replace(/\/+$/, '')}/${path}`, {
      ...init,
      headers: {
        Authorization: `MediaBrowser Client="Subsyncarr++", Token="${c.apiKey}"`,
        'X-Emby-Token': c.apiKey,
        'Content-Type': 'application/json',
        ...(init.headers || {}),
      },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!response.ok) {
      throw new Error(`Jellyfin ${path}: HTTP ${response.status}`);
    }
    return response;
  }

  async test(): Promise<{ ok: boolean; message: string }> {
    if (!this.configured) {
      return { ok: false, message: 'Set the URL and API key first' };
    }
    try {
      const info = (await (await this.call('System/Info')).json()) as { ServerName?: string; Version?: string };
      const folders = (await (await this.call('Library/VirtualFolders')).json()) as VirtualFolder[];
      return {
        ok: true,
        message: `${info.ServerName || 'Jellyfin'} ${info.Version || ''}, libraries: ${folders
          .map((f) => `${f.Name} (${(f.Locations || []).join(', ')})`)
          .join('; ')}`,
      };
    } catch (error) {
      return { ok: false, message: error instanceof Error ? error.message : String(error) };
    }
  }

  /** Fire and forget: failures are only logged. */
  notify(file: string, kind: 'movie' | 'episode' | null): void {
    if (!this.configured) {
      return;
    }
    this.send(file, kind).catch(() => undefined);
  }

  private async send(file: string, kind: 'movie' | 'episode' | null): Promise<void> {
    const remember = (ok: boolean, message: string) => {
      this.events.unshift({ at: Date.now(), file, ok, message });
      this.events.length = Math.min(this.events.length, 30);
      console.log(`[${new Date().toISOString()}] [jellyfin] ${basename(file)}: ${message}`);
    };
    try {
      const folders = (await (await this.call('Library/VirtualFolders')).json()) as VirtualFolder[];
      const paths = jellyfinPaths(file, this.roots(), folders, kind);
      if (!paths.length) {
        remember(false, 'no Jellyfin library folder for it');
        return;
      }
      await this.call('Library/Media/Updated', {
        method: 'POST',
        body: JSON.stringify({ Updates: paths.map((Path) => ({ Path, UpdateType: 'Created' })) }),
      });
      remember(true, `told Jellyfin (${paths.join(', ')})`);
    } catch (error) {
      remember(false, error instanceof Error ? error.message : String(error));
    }
  }
}
