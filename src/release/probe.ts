import {
  ParseResult,
  SubtitleTrack,
  detectMagic,
  isFullPolish,
  isPolish,
  parseMatroska,
  parseMp4,
  parseRar,
  rarVideoEntry,
} from './containers';
import { Nzb, NzbFile, contentCandidates, fileKind, parseNzb } from './nzb';
import { decodeYenc } from './yenc';

/**
 * pl: a full Polish text subtitle track (or a Polish .srt in the post);
 * pl-image: only picture-based Polish subtitles (PGS/VobSub);
 * no-pl: the track list was read and has no full Polish track;
 * unknown: could not tell (password, compressed archive, missing articles, ...).
 */
export type Verdict = 'pl' | 'pl-image' | 'no-pl' | 'unknown';

export interface ProbeResult {
  verdict: Verdict;
  /** Where the answer came from. */
  source: 'mkv' | 'mp4' | 'nfo' | 'files' | 'indexer' | 'none';
  tracks: SubtitleTrack[];
  audio: string[];
  message: string;
  /** Bytes downloaded from Usenet (article bodies). */
  bytes: number;
}

export interface ProbeOptions {
  /** Raw (yEnc) body of one article. */
  fetchArticle: (messageId: string) => Promise<Buffer>;
  /** Stop after this many bytes of article bodies. */
  maxBytes?: number;
  /** Content files to try (obfuscated posts may need a few). */
  maxCandidates?: number;
}

const DEFAULT_MAX_BYTES = 6 * 1024 * 1024;
const EBML_MAGIC = Buffer.from([0x1a, 0x45, 0xdf, 0xa3]);
/** How far into a 7z archive to look for the start of the video. */
const SEVEN_ZIP_SCAN = 256 * 1024;

export function verdictFromTracks(tracks: SubtitleTrack[]): Verdict {
  const full = tracks.filter(isFullPolish);
  if (full.some((t) => t.text)) {
    return 'pl';
  }
  if (full.length) {
    return 'pl-image';
  }
  // Tracks without a language or a name (re-encodes often drop them) may be Polish: cannot tell.
  return tracks.some((t) => ['und', ''].includes(t.language) && !t.name) ? 'unknown' : 'no-pl';
}

function describeTracks(tracks: SubtitleTrack[]): string {
  if (!tracks.length) {
    return 'no subtitle tracks';
  }
  const langs = tracks.map(
    (t) => `${t.language}${t.forced ? ' (forced)' : ''}${t.text ? '' : ' (image)'}${t.name ? ` "${t.name}"` : ''}`,
  );
  return `${tracks.length} subtitle track(s): ${langs.slice(0, 12).join(', ')}${langs.length > 12 ? ', …' : ''}`;
}

/** Reads a file of the post from its start, article by article, until `minBytes` are available. */
class FileReader {
  private data = Buffer.alloc(0);
  private next = 0;

  constructor(
    private file: NzbFile,
    private budget: { left: number; used: number },
    private fetchArticle: (id: string) => Promise<Buffer>,
  ) {}

  get bytes(): Buffer {
    return this.data;
  }

  /** False when the file has no more articles or the download budget is spent. */
  async ensure(minBytes: number): Promise<boolean> {
    while (this.data.length < minBytes) {
      if (this.next >= this.file.segments.length || this.budget.left <= 0) {
        return false;
      }
      const segment = this.file.segments[this.next++];
      const raw = await this.fetchArticle(segment.messageId);
      this.budget.left -= raw.length;
      this.budget.used += raw.length;
      const decoded = decodeYenc(raw);
      this.data = this.data.length ? Buffer.concat([this.data, decoded]) : decoded;
    }
    return true;
  }
}

type ReadOutcome =
  | { kind: 'result'; result: ParseResult }
  | { kind: 'skip'; reason: string }
  | { kind: 'stop'; reason: string };

async function readVideo(reader: FileReader, offset: number): Promise<ReadOutcome> {
  if (!(await reader.ensure(offset + 64))) {
    return { kind: 'stop', reason: 'not enough data' };
  }
  const magic = detectMagic(reader.bytes.subarray(offset));
  if (magic !== 'mkv' && magic !== 'mp4') {
    return { kind: 'stop', reason: `video inside is not MKV/MP4 (${magic})` };
  }
  for (let round = 0; round < 12; round++) {
    const view = reader.bytes.subarray(offset);
    const result = magic === 'mkv' ? parseMatroska(view) : parseMp4(view);
    if (result.status !== 'need') {
      return { kind: 'result', result };
    }
    if (!(await reader.ensure(offset + result.bytes))) {
      return { kind: 'stop', reason: 'track list is further into the file than the download limit' };
    }
  }
  return { kind: 'stop', reason: 'track list not found' };
}

async function readCandidate(reader: FileReader): Promise<ReadOutcome> {
  if (!(await reader.ensure(1))) {
    return { kind: 'skip', reason: 'no data' };
  }
  const magic = detectMagic(reader.bytes);
  if (magic === 'mkv' || magic === 'mp4') {
    return readVideo(reader, 0);
  }
  if (magic === 'rar4' || magic === 'rar5') {
    let info = parseRar(reader.bytes);
    if (info && !info.headersEncrypted && info.entries.length === 0 && (await reader.ensure(reader.bytes.length + 1))) {
      info = parseRar(reader.bytes);
    }
    if (!info) {
      return { kind: 'skip', reason: 'damaged RAR' };
    }
    if (info.headersEncrypted) {
      return { kind: 'stop', reason: 'archive is password-protected' };
    }
    if (info.laterVolume) {
      return { kind: 'skip', reason: 'not the first RAR volume' };
    }
    const entry = rarVideoEntry(info);
    if (!entry) {
      return { kind: 'skip', reason: 'RAR without files' };
    }
    if (entry.encrypted) {
      return { kind: 'stop', reason: 'archive is password-protected' };
    }
    if (!entry.stored) {
      return { kind: 'stop', reason: 'archive is compressed (not "store")' };
    }
    return readVideo(reader, entry.dataOffset);
  }
  if (magic === '7z') {
    // A 7z made with "copy" (-mx0) stores the files as they are right after the 32-byte start
    // header (its index is at the end). The video may follow a small file, so look a little further.
    await reader.ensure(SEVEN_ZIP_SCAN); // a short archive: scan what there is
    const limit = Math.min(reader.bytes.length, SEVEN_ZIP_SCAN);
    for (
      let at = reader.bytes.indexOf(EBML_MAGIC, 32);
      at >= 0 && at < limit;
      at = reader.bytes.indexOf(EBML_MAGIC, at + 1)
    ) {
      if (parseMatroska(reader.bytes.subarray(at, at + 4096)).status !== 'unsupported') {
        return readVideo(reader, at);
      }
    }
    const ftyp = reader.bytes.indexOf('ftyp', 36);
    if (ftyp >= 0 && ftyp < limit) {
      return readVideo(reader, ftyp - 4);
    }
    return {
      kind: 'stop',
      reason: `7z archive is compressed or encrypted (data starts ${reader.bytes.subarray(32, 48).toString('hex')})`,
    };
  }
  if (magic === 'zip') {
    return { kind: 'stop', reason: 'zip archives are not supported' };
  }
  return { kind: 'skip', reason: `not a video or archive (${magic})` };
}

// ---------------------------------------------------------------- other sources

const PL_FILE = /(^|[._\-\s[(])(pl|pol|polish|polski|napisy)([._\-\s\])]|$)/i;

/** Polish subtitle files posted next to the video (Subs/Movie.pl.srt). */
export function polishSubtitleFiles(nzb: Nzb): SubtitleTrack[] {
  return nzb.files
    .filter((f) => fileKind(f.name) === 'subtitle' && PL_FILE.test(f.name.replace(/\.[a-z0-9]+$/i, '')))
    .map((f) => ({
      language: 'pol',
      name: f.name,
      codec: f.name.split('.').pop() || '',
      forced: /forced/i.test(f.name),
      default: false,
      text: /\.(srt|ass|ssa|vtt)$/i.test(f.name),
    }));
}

/** Subtitle languages from a MediaInfo dump or a "Subtitles: ..." line in an NFO. Null: the NFO does not say. */
export function subtitlesFromNfo(text: string): SubtitleTrack[] | null {
  const tracks: SubtitleTrack[] = [];
  let found = false;
  for (const block of text.split(/\r?\n[ \t]*\r?\n/)) {
    if (!/^\s*Text(\s*#\s*\d+)?\s*$/im.test(block.split(/\r?\n/)[0] || '')) {
      continue;
    }
    found = true;
    const field = (name: string) => {
      const m = block.match(new RegExp(`^\\s*${name}\\s*[.:]+\\s*(.+)$`, 'im'));
      return m ? m[1].trim() : '';
    };
    const language = field('Language');
    const title = field('Title');
    const format = field('Format');
    tracks.push({
      language: /polish|polski/i.test(language) ? 'pol' : language.toLowerCase() || 'und',
      name: title,
      codec: format,
      forced: /^yes/i.test(field('Forced')) || /forced/i.test(title),
      default: /^yes/i.test(field('Default')),
      text: !/PGS|VobSub|DVB|HDMV/i.test(format),
    });
  }
  if (found) {
    return tracks;
  }
  const line = text.match(/^[^\S\r\n]*sub(?:title)?s?[^\S\r\n]*(?:\.{2,}|:|=)[^\S\r\n]*(.+)$/im);
  if (line) {
    return line[1]
      .split(/[,/|]+/)
      .map((s) => s.trim())
      .filter(Boolean)
      .map((lang) => ({
        language: /polish|polski|^pl$|^pol$/i.test(lang) ? 'pol' : lang.toLowerCase(),
        name: lang,
        codec: '',
        forced: /forced/i.test(lang),
        default: false,
        text: true,
      }));
  }
  return null;
}

/** The "subs" attribute some indexers send ("English, Polish"). */
export function subtitlesFromIndexer(subs: string): SubtitleTrack[] {
  return subs
    .split(/[,/|]+/)
    .map((s) => s.trim())
    .filter(Boolean)
    .map((lang) => ({
      language: /polish|polski|^pl$|^pol$/i.test(lang) ? 'pol' : lang.toLowerCase(),
      name: lang,
      codec: '',
      forced: /forced/i.test(lang),
      default: false,
      text: true,
    }));
}

// ---------------------------------------------------------------- main

export async function probeNzb(nzbXml: string, options: ProbeOptions): Promise<ProbeResult> {
  const nzb = parseNzb(nzbXml);
  const budget = { left: options.maxBytes ?? DEFAULT_MAX_BYTES, used: 0 };
  const externalPl = polishSubtitleFiles(nzb);
  const notes: string[] = [];
  const done = (r: Omit<ProbeResult, 'bytes'>): ProbeResult => ({ ...r, bytes: budget.used });

  const candidates = contentCandidates(nzb).slice(0, options.maxCandidates ?? 4);
  for (const file of candidates) {
    if (budget.left <= 0) {
      notes.push('download limit reached');
      break;
    }
    const reader = new FileReader(file, budget, options.fetchArticle);
    let outcome: ReadOutcome;
    try {
      outcome = await readCandidate(reader);
    } catch (error) {
      notes.push(`${file.name}: ${error instanceof Error ? error.message : String(error)}`);
      continue;
    }
    if (outcome.kind === 'skip') {
      notes.push(`${file.name}: ${outcome.reason}`);
      continue;
    }
    if (outcome.kind === 'stop') {
      notes.push(outcome.reason);
      break;
    }
    const result = outcome.result;
    if (result.status === 'ok') {
      const tracks = [...result.tracks, ...externalPl];
      return done({
        verdict: verdictFromTracks(tracks),
        source: externalPl.length && !result.tracks.some(isPolish) ? 'files' : result.container,
        tracks,
        audio: result.audio,
        message: describeTracks(result.tracks) + (externalPl.length ? ` + ${externalPl.length} Polish file(s)` : ''),
      });
    }
    notes.push(result.status === 'unsupported' ? result.reason : 'not enough data');
    break;
  }

  if (externalPl.length) {
    return done({
      verdict: verdictFromTracks(externalPl),
      source: 'files',
      tracks: externalPl,
      audio: [],
      message: `Polish subtitle file(s) in the post: ${externalPl.map((t) => t.name).join(', ')}`,
    });
  }

  // Fall back to the NFO (MediaInfo or a "Subtitles:" line).
  const nfo = nzb.files.find((f) => fileKind(f.name) === 'nfo' && f.segments.length && f.bytes < 512 * 1024);
  if (nfo) {
    try {
      const reader = new FileReader(nfo, { left: 1024 * 1024, used: 0 }, options.fetchArticle);
      await reader.ensure(nfo.bytes);
      budget.used += reader.bytes.length;
      const tracks = subtitlesFromNfo(reader.bytes.toString('latin1'));
      if (tracks) {
        return done({
          verdict: verdictFromTracks(tracks),
          source: 'nfo',
          tracks,
          audio: [],
          message: `NFO: ${describeTracks(tracks)}${notes.length ? ` (${notes.join('; ')})` : ''}`,
        });
      }
    } catch (error) {
      notes.push(`NFO: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  return done({
    verdict: 'unknown',
    source: 'none',
    tracks: [],
    audio: [],
    message: notes.length ? notes.join('; ') : 'no video found in the post',
  });
}
