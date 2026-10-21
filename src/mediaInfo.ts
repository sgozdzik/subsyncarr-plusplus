import { basename, dirname, extname, resolve } from 'path';

/** What a video is, guessed from its path (Sonarr/Radarr/Plex naming), for searching subtitles by title. */
export interface MediaGuess {
  kind: 'episode' | 'movie';
  /** Series title for episodes, film title for movies. */
  title: string;
  year: number | null;
  season: number | null;
  episode: number | null;
  imdbId: string | null;
  /** Videos sharing this key share the search title: the series folder, or the movie's folder (or file). */
  titleKey: string;
}

const EPISODE_RE = /(?:^|[^a-z0-9])s(\d{1,2})[ ._-]?e(\d{1,3})(?![0-9])/i;
const CROSS_RE = /(?:^|[^0-9])(\d{1,2})x(\d{2,3})(?![0-9])/i;
const SEASON_DIR_RE = /^(?:season|sezon|series|staffel|saison|temporada|s)[ ._-]*(\d{1,3})$/i;
const SPECIALS_RE = /^specials?$/i;
const YEAR_RE = /(?:^|[^0-9])((?:19|20)\d{2})(?![0-9])/;
const IMDB_RE = /\b(tt\d{7,9})\b/;
const QUALITY_RE =
  /[ ._-](?:2160p|1080p|720p|576p|480p|web[ ._-]?dl|webrip|web|bluray|blu-ray|bdrip|brrip|hdtv|dvdrip|remux|x264|x265|h[ .]?264|h[ .]?265|hevc|proper|repack|extended|unrated)(?:[ ._-]|$)/i;

/** "Show.Name.2019" / "Show Name (2019) {tvdb-123}" -> "Show Name". */
export function cleanTitle(raw: string): string {
  return raw
    .replace(/\{[^}]*\}|\[[^\]]*\]/g, ' ')
    .replace(/\((?:19|20)\d{2}\)/g, ' ')
    .replace(/[._]+/g, ' ')
    .replace(/\s+-\s*$/, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function yearOf(text: string): number | null {
  const m = text.match(/\(((?:19|20)\d{2})\)/) || text.match(YEAR_RE);
  return m ? parseInt(m[1], 10) : null;
}

function isRoot(dir: string, roots: string[]): boolean {
  const target = resolve(dir);
  return roots.some((root) => resolve(root) === target) || dirname(target) === target;
}

/** Movie title from a file or folder name: everything before the year or the first quality tag. */
function movieTitle(name: string): { title: string; year: number | null } {
  const year = yearOf(name);
  let cut = name.length;
  const parenYear = name.search(/\((?:19|20)\d{2}\)/);
  const plainYear = name.search(/[ ._(](?:19|20)\d{2}(?:[ ._)]|$)/);
  for (const index of [parenYear, plainYear, name.search(QUALITY_RE)]) {
    if (index > 0 && index < cut) {
      cut = index;
    }
  }
  return { title: cleanTitle(name.slice(0, cut)) || cleanTitle(name), year };
}

export function guessMedia(videoPath: string, roots: string[]): MediaGuess {
  const name = basename(videoPath, extname(videoPath));
  const dir = dirname(videoPath);
  const imdb = videoPath.match(IMDB_RE);
  const imdbId = imdb ? imdb[1] : null;

  const episode = name.match(EPISODE_RE) || name.match(CROSS_RE);
  const dirName = basename(dir);
  const seasonDir = dirName.match(SEASON_DIR_RE);
  if (episode || seasonDir || SPECIALS_RE.test(dirName)) {
    const inSeasonDir = Boolean(seasonDir) || SPECIALS_RE.test(dirName);
    const seriesDir = inSeasonDir ? dirname(dir) : dir;
    const fromFile = episode ? cleanTitle(name.slice(0, episode.index)).replace(/\s(?:19|20)\d{2}$/, '') : '';
    const fromDir = isRoot(seriesDir, roots) ? '' : basename(seriesDir);
    const title = cleanTitle(fromDir) || fromFile || cleanTitle(name);
    const season = episode ? parseInt(episode[1], 10) : seasonDir ? parseInt(seasonDir[1], 10) : 0;
    return {
      kind: 'episode',
      title,
      year: fromDir ? yearOf(fromDir) : null,
      season,
      episode: episode ? parseInt(episode[2], 10) : null,
      imdbId,
      titleKey: isRoot(seriesDir, roots) ? videoPath : seriesDir,
    };
  }

  // A movie in its own folder ("Inception (2010)/Inception (2010) Bluray-1080p.mkv") is named by the folder.
  const ownFolder = !isRoot(dir, roots);
  const fromDir = ownFolder ? movieTitle(dirName) : null;
  const fromFile = movieTitle(name);
  return {
    kind: 'movie',
    title: fromDir?.title || fromFile.title,
    year: fromDir?.year ?? fromFile.year,
    season: null,
    episode: null,
    imdbId,
    titleKey: ownFolder ? dir : videoPath,
  };
}

/** Files that are not the main video: samples, trailers and extras. */
export function isExtraVideo(videoPath: string): boolean {
  const name = basename(videoPath, extname(videoPath)).toLowerCase();
  if (
    /(^|[ ._-])sample($|[ ._-])/.test(name) ||
    /-(trailer|featurette|behindthescenes|deleted|interview|scene|short|other|extra)s?$/.test(name)
  ) {
    return true;
  }
  return videoPath
    .split('/')
    .slice(0, -1)
    .some((part) =>
      /^(extras|featurettes|behind the scenes|deleted scenes|interviews|scenes|shorts|trailers|other|samples?)$/i.test(
        part,
      ),
    );
}
