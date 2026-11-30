import { releaseKey } from './newznab';
import { releaseGroup } from './likelihood';

/**
 * Which Usenet releases match the versions Polish subtitles on napisy24 / OpenSubtitles were made
 * for (their "release" names). 3: the same release, 2: the same group, 1: the same source (WEB vs
 * BluRay vs HDTV) and streaming service when both name one, 0: no match.
 */

interface Features {
  key: string;
  group: string | null;
  source: 'web' | 'bluray' | 'hdtv' | 'dvd' | null;
  service: string | null;
}

const SERVICES: Array<[RegExp, string]> = [
  [/(^|[^a-z0-9])(atvp|aptv|atv)([^a-z0-9]|$)/i, 'atvp'],
  [/(^|[^a-z0-9])(nf|netflix)([^a-z0-9]|$)/i, 'nf'],
  [/(^|[^a-z0-9])(amzn|amazon)([^a-z0-9]|$)/i, 'amzn'],
  [/(^|[^a-z0-9])(dsnp|dsny|disney)([^a-z0-9]|$)/i, 'dsnp'],
  [/(^|[^a-z0-9])(hmax|max)([^a-z0-9]|$)/i, 'max'],
  [/(^|[^a-z0-9])(skst|skyshowtime)([^a-z0-9]|$)/i, 'skst'],
  [/(^|[^a-z0-9])(pcok|peacock)([^a-z0-9]|$)/i, 'pcok'],
  [/(^|[^a-z0-9])(hulu)([^a-z0-9]|$)/i, 'hulu'],
];

export function features(name: string): Features {
  const source = /web[ ._-]?(dl|rip)?([^a-z]|$)/i.test(name)
    ? 'web'
    : /blu-?ray|bdrip|brrip|remux|bd25|bd50|bdremux/i.test(name)
      ? 'bluray'
      : /hdtv|pdtv/i.test(name)
        ? 'hdtv'
        : /dvd/i.test(name)
          ? 'dvd'
          : null;
  return {
    key: releaseKey(name),
    group: releaseGroup(name),
    source,
    service: SERVICES.find(([re]) => re.test(name))?.[1] ?? null,
  };
}

export function matchLevel(release: string, subtitleRelease: string): number {
  const r = features(release);
  const s = features(subtitleRelease);
  if (s.key.length >= 8 && (r.key === s.key || r.key.includes(s.key) || s.key.includes(r.key))) {
    return 3;
  }
  if (r.group && s.group && r.group === s.group) {
    return 2;
  }
  if (r.source && s.source && r.source === s.source && (!r.service || !s.service || r.service === s.service)) {
    return 1;
  }
  return 0;
}

/** For each release, its best match level against the subtitle releases. */
export function matchReleases(releases: string[], subtitleReleases: string[]): number[] {
  return releases.map((r) => subtitleReleases.reduce((best, s) => Math.max(best, matchLevel(r, s)), 0));
}
