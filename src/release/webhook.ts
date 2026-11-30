import { existsSync } from 'fs';
import { join, posix } from 'path';

/**
 * Sonarr/Radarr "Connect → Webhook" (On Import, On Upgrade): the imported video is searched for
 * Polish subtitles right away instead of waiting for the automatic search (Bazarr's job).
 */

export interface WebhookEvent {
  at: number;
  source: string;
  event: string;
  title: string;
  files: Array<{ arrPath: string; localPath: string | null; outcome: string }>;
}

interface ArrPayload {
  eventType?: string;
  instanceName?: string;
  series?: { title?: string; path?: string };
  episodes?: Array<{ seasonNumber?: number; episodeNumber?: number }>;
  episodeFile?: { path?: string; relativePath?: string };
  episodeFiles?: Array<{ path?: string; relativePath?: string }>;
  movie?: { title?: string; year?: number; folderPath?: string; path?: string };
  movieFile?: { path?: string; relativePath?: string };
}

/** Video paths (as Sonarr/Radarr see them) from an import event. */
export function importedPaths(payload: ArrPayload): string[] {
  const paths: string[] = [];
  const add = (file: { path?: string; relativePath?: string } | undefined, folder: string | undefined) => {
    if (!file) {
      return;
    }
    if (file.path) {
      paths.push(file.path);
    } else if (file.relativePath && folder) {
      paths.push(posix.join(folder, file.relativePath));
    }
  };
  add(payload.episodeFile, payload.series?.path);
  (payload.episodeFiles || []).forEach((f) => add(f, payload.series?.path));
  add(payload.movieFile, payload.movie?.folderPath || payload.movie?.path);
  return [...new Set(paths)];
}

/**
 * Sonarr/Radarr may mount the library elsewhere (/data/tv/Show/... vs /tv/Show/...): the longest
 * tail of the path that exists under one of our scan roots wins.
 */
export function mapToLocal(
  arrPath: string,
  roots: string[],
  exists: (p: string) => boolean = existsSync,
): string | null {
  const parts = arrPath.split('/').filter(Boolean);
  for (let i = 0; i < parts.length; i++) {
    const rest = parts.slice(i).join('/');
    for (const root of roots) {
      const candidate = i === 0 && arrPath.startsWith(root + '/') ? arrPath : join(root, rest);
      if (exists(candidate)) {
        return candidate;
      }
    }
  }
  return null;
}

export function describe(payload: ArrPayload): string {
  if (payload.series) {
    const eps = (payload.episodes || [])
      .map((e) => `S${String(e.seasonNumber ?? 0).padStart(2, '0')}E${String(e.episodeNumber ?? 0).padStart(2, '0')}`)
      .join(',');
    return `${payload.series.title ?? '?'} ${eps}`.trim();
  }
  if (payload.movie) {
    return `${payload.movie.title ?? '?'}${payload.movie.year ? ` (${payload.movie.year})` : ''}`;
  }
  return '';
}

export type { ArrPayload };
