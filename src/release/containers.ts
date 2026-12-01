/**
 * Just enough of RAR (4 and 5), Matroska and MP4 to list the subtitle tracks of a video
 * from the first few hundred kilobytes of a release.
 */

export interface SubtitleTrack {
  /** ISO 639-2 (Matroska "Language") or BCP 47 tag, lower case; Matroska's default is "eng". */
  language: string;
  name: string;
  codec: string;
  forced: boolean;
  default: boolean;
  /** Text subtitles (SRT/ASS/WebVTT/tx3g) as opposed to pictures (PGS/VobSub). */
  text: boolean;
}

export type ParseResult =
  | { status: 'ok'; container: 'mkv' | 'mp4'; tracks: SubtitleTrack[]; audio: string[] }
  /** More data is needed: at least `bytes` bytes from the start of the video. */
  | { status: 'need'; bytes: number }
  | { status: 'unsupported'; reason: string };

export type Magic = 'mkv' | 'mp4' | 'rar4' | 'rar5' | '7z' | 'zip' | 'par2' | 'unknown';

const RAR4_SIG = Buffer.from([0x52, 0x61, 0x72, 0x21, 0x1a, 0x07, 0x00]);
const RAR5_SIG = Buffer.from([0x52, 0x61, 0x72, 0x21, 0x1a, 0x07, 0x01, 0x00]);

export function detectMagic(data: Buffer): Magic {
  if (data.length >= 4 && data.readUInt32BE(0) === 0x1a45dfa3) {
    return 'mkv';
  }
  if (data.length >= 8 && data.toString('latin1', 4, 8) === 'ftyp') {
    return 'mp4';
  }
  if (data.length >= 8 && data.subarray(0, 8).equals(RAR5_SIG)) {
    return 'rar5';
  }
  if (data.length >= 7 && data.subarray(0, 7).equals(RAR4_SIG)) {
    return 'rar4';
  }
  if (data.length >= 6 && data.toString('latin1', 0, 2) === '7z' && data[2] === 0xbc && data[3] === 0xaf) {
    return '7z';
  }
  if (data.length >= 4 && data.readUInt32LE(0) === 0x04034b50) {
    return 'zip';
  }
  if (data.length >= 8 && data.toString('latin1', 0, 8) === 'PAR2\0PKT') {
    return 'par2';
  }
  return 'unknown';
}

// ---------------------------------------------------------------- RAR

export interface RarEntry {
  name: string;
  /** Stored without compression: the file's bytes appear as they are. */
  stored: boolean;
  encrypted: boolean;
  /** Continued from the previous volume (this is not where the file starts). */
  splitBefore: boolean;
  /** Offset of the file's data in this volume. */
  dataOffset: number;
  packedSize: number;
}

export interface RarInfo {
  version: 4 | 5;
  /** Headers are encrypted: nothing can be read without the password. */
  headersEncrypted: boolean;
  /** True when the archive says it is not the first volume. */
  laterVolume: boolean;
  entries: RarEntry[];
}

const VIDEO_NAME = /\.(mkv|mp4|m4v|avi|ts|m2ts|wmv)$/i;

function readVint(data: Buffer, offset: number): { value: number; length: number } | null {
  let value = 0;
  let multiplier = 1;
  for (let i = 0; i < 10; i++) {
    if (offset + i >= data.length) {
      return null;
    }
    const byte = data[offset + i];
    value += (byte & 0x7f) * multiplier;
    multiplier *= 128;
    if ((byte & 0x80) === 0) {
      return { value, length: i + 1 };
    }
  }
  return null;
}

export function parseRar(data: Buffer): RarInfo | null {
  if (data.subarray(0, 8).equals(RAR5_SIG)) {
    return parseRar5(data);
  }
  if (data.subarray(0, 7).equals(RAR4_SIG)) {
    return parseRar4(data);
  }
  return null;
}

function parseRar4(data: Buffer): RarInfo {
  const info: RarInfo = { version: 4, headersEncrypted: false, laterVolume: false, entries: [] };
  let pos = 7;
  while (pos + 7 <= data.length) {
    const type = data[pos + 2];
    const flags = data.readUInt16LE(pos + 3);
    const headSize = data.readUInt16LE(pos + 5);
    if (headSize < 7) {
      break;
    }
    if (type === 0x73) {
      // Main header
      if (flags & 0x0080) {
        info.headersEncrypted = true;
        break;
      }
      pos += headSize;
      continue;
    }
    if (type === 0x74) {
      if (pos + 32 > data.length) {
        break;
      }
      let packed = data.readUInt32LE(pos + 7);
      const method = data[pos + 25];
      const nameSize = data.readUInt16LE(pos + 26);
      let nameStart = pos + 32;
      if (flags & 0x0100) {
        if (pos + 40 > data.length) {
          break;
        }
        packed += data.readUInt32LE(pos + 32) * 0x100000000;
        nameStart = pos + 40;
      }
      const rawName = data.subarray(nameStart, Math.min(nameStart + nameSize, data.length));
      const zero = rawName.indexOf(0);
      const name = (zero >= 0 ? rawName.subarray(0, zero) : rawName).toString('latin1');
      info.entries.push({
        name,
        stored: method === 0x30,
        encrypted: (flags & 0x0004) !== 0,
        splitBefore: (flags & 0x0001) !== 0,
        dataOffset: pos + headSize,
        packedSize: packed,
      });
      if (flags & 0x0001) {
        info.laterVolume = true;
      }
      pos += headSize + packed;
      continue;
    }
    if (type === 0x7b) {
      break; // end of archive
    }
    // Other blocks: skip the header and, when present, the data that follows it.
    const addSize = flags & 0x8000 && pos + 11 <= data.length ? data.readUInt32LE(pos + 7) : 0;
    pos += headSize + addSize;
  }
  return info;
}

function parseRar5(data: Buffer): RarInfo {
  const info: RarInfo = { version: 5, headersEncrypted: false, laterVolume: false, entries: [] };
  let pos = 8;
  while (pos + 6 <= data.length) {
    const size = readVint(data, pos + 4);
    if (!size || size.value === 0) {
      break;
    }
    const headerStart = pos + 4 + size.length;
    const headerEnd = headerStart + size.value;
    let p = headerStart;
    const typeV = readVint(data, p);
    if (!typeV) {
      break;
    }
    p += typeV.length;
    const flagsV = readVint(data, p);
    if (!flagsV) {
      break;
    }
    p += flagsV.length;
    const headerFlags = flagsV.value;
    let extraSize = 0;
    let dataSize = 0;
    if (headerFlags & 0x1) {
      const v = readVint(data, p);
      if (!v) {
        break;
      }
      extraSize = v.value;
      p += v.length;
    }
    if (headerFlags & 0x2) {
      const v = readVint(data, p);
      if (!v) {
        break;
      }
      dataSize = v.value;
      p += v.length;
    }
    const type = typeV.value;
    if (type === 4) {
      info.headersEncrypted = true;
      break;
    }
    if (type === 1) {
      const archiveFlags = readVint(data, p);
      if (archiveFlags && archiveFlags.value & 0x2) {
        // Volume number present: only later volumes have it.
        const volume = readVint(data, p + archiveFlags.length);
        if (volume && volume.value > 0) {
          info.laterVolume = true;
        }
      }
    } else if (type === 2 && headerEnd <= data.length) {
      const fileFlags = readVint(data, p);
      if (!fileFlags) {
        break;
      }
      p += fileFlags.length;
      const unpacked = readVint(data, p);
      if (!unpacked) {
        break;
      }
      p += unpacked.length;
      const attributes = readVint(data, p);
      if (!attributes) {
        break;
      }
      p += attributes.length;
      if (fileFlags.value & 0x2) {
        p += 4;
      }
      if (fileFlags.value & 0x4) {
        p += 4;
      }
      const compression = readVint(data, p);
      if (!compression) {
        break;
      }
      p += compression.length;
      const hostOs = readVint(data, p);
      if (!hostOs) {
        break;
      }
      p += hostOs.length;
      const nameLength = readVint(data, p);
      if (!nameLength) {
        break;
      }
      p += nameLength.length;
      const name = data.toString('utf8', p, Math.min(p + nameLength.value, data.length));
      // Extra area records: an encryption record (type 1) means a password is needed.
      let encrypted = false;
      let e = headerEnd - extraSize;
      while (extraSize && e < headerEnd) {
        const recSize = readVint(data, e);
        if (!recSize) {
          break;
        }
        const recType = readVint(data, e + recSize.length);
        if (recType && recType.value === 1) {
          encrypted = true;
        }
        e += recSize.length + recSize.value;
      }
      const splitBefore = (headerFlags & 0x8) !== 0;
      if (splitBefore) {
        info.laterVolume = true;
      }
      info.entries.push({
        name,
        stored: ((compression.value >> 7) & 0x7) === 0,
        encrypted,
        splitBefore,
        dataOffset: headerEnd,
        packedSize: dataSize,
      });
    } else if (type === 5) {
      break;
    }
    pos = headerEnd + dataSize;
  }
  return info;
}

/** The entry holding the video: a video name, else the largest entry. */
export function rarVideoEntry(info: RarInfo): RarEntry | null {
  const videos = info.entries.filter((e) => VIDEO_NAME.test(e.name));
  const pool = videos.length ? videos : info.entries;
  return pool.sort((a, b) => b.packedSize - a.packedSize)[0] ?? null;
}

// ---------------------------------------------------------------- Matroska

const ID = {
  EBML: 0x1a45dfa3,
  Segment: 0x18538067,
  SeekHead: 0x114d9b74,
  Seek: 0x4dbb,
  SeekID: 0x53ab,
  SeekPosition: 0x53ac,
  Tracks: 0x1654ae6b,
  TrackEntry: 0xae,
  TrackType: 0x83,
  CodecID: 0x86,
  Name: 0x536e,
  Language: 0x22b59c,
  LanguageBCP47: 0x22b59d,
  FlagDefault: 0x88,
  FlagForced: 0x55aa,
  Cluster: 0x1f43b675,
};

interface Element {
  id: number;
  /** Offset of the element's data. */
  start: number;
  /** -1 when the size is unknown (live streams; only for Segment/Cluster). */
  size: number;
}

function readId(data: Buffer, pos: number): { id: number; length: number } | null {
  if (pos >= data.length) {
    return null;
  }
  const first = data[pos];
  let length = 1;
  while (length <= 4 && !(first & (0x80 >> (length - 1)))) {
    length++;
  }
  if (length > 4 || pos + length > data.length) {
    return null;
  }
  let id = 0;
  for (let i = 0; i < length; i++) {
    id = id * 256 + data[pos + i];
  }
  return { id, length };
}

function readSize(data: Buffer, pos: number): { size: number; length: number } | null {
  if (pos >= data.length) {
    return null;
  }
  const first = data[pos];
  let length = 1;
  while (length <= 8 && !(first & (0x80 >> (length - 1)))) {
    length++;
  }
  if (length > 8 || pos + length > data.length) {
    return null;
  }
  let size = first & (0xff >> length);
  let allOnes = size === 0xff >> length;
  for (let i = 1; i < length; i++) {
    size = size * 256 + data[pos + i];
    allOnes = allOnes && data[pos + i] === 0xff;
  }
  return { size: allOnes ? -1 : size, length };
}

function readElement(data: Buffer, pos: number): Element | null {
  const id = readId(data, pos);
  if (!id) {
    return null;
  }
  const size = readSize(data, pos + id.length);
  if (!size) {
    return null;
  }
  return { id: id.id, start: pos + id.length + size.length, size: size.size };
}

function children(data: Buffer, start: number, end: number): Element[] {
  const out: Element[] = [];
  let pos = start;
  while (pos < end) {
    const el = readElement(data, pos);
    if (!el || el.size < 0) {
      break;
    }
    out.push(el);
    pos = el.start + el.size;
  }
  return out;
}

function uint(data: Buffer, el: Element): number {
  let value = 0;
  for (let i = 0; i < el.size; i++) {
    value = value * 256 + data[el.start + i];
  }
  return value;
}

function text(data: Buffer, el: Element): string {
  return data
    .toString('utf8', el.start, el.start + el.size)
    .replace(/\0+$/, '')
    .trim();
}

const TEXT_CODECS = /^(S_TEXT\/|S_SSA|S_ASS|S_KATE|D_WEBVTT)/i;

function parseTracks(data: Buffer, start: number, end: number): { tracks: SubtitleTrack[]; audio: string[] } {
  const tracks: SubtitleTrack[] = [];
  const audio: string[] = [];
  for (const entry of children(data, start, end)) {
    if (entry.id !== ID.TrackEntry) {
      continue;
    }
    let type = 0;
    let codec = '';
    let name = '';
    let language = 'eng';
    let bcp47 = '';
    let forced = false;
    let isDefault = true;
    for (const field of children(data, entry.start, entry.start + entry.size)) {
      switch (field.id) {
        case ID.TrackType:
          type = uint(data, field);
          break;
        case ID.CodecID:
          codec = text(data, field);
          break;
        case ID.Name:
          name = text(data, field);
          break;
        case ID.Language:
          language = text(data, field).toLowerCase() || 'eng';
          break;
        case ID.LanguageBCP47:
          bcp47 = text(data, field).toLowerCase();
          break;
        case ID.FlagForced:
          forced = uint(data, field) === 1;
          break;
        case ID.FlagDefault:
          isDefault = uint(data, field) === 1;
          break;
      }
    }
    const lang = bcp47 || language;
    if (type === 0x11) {
      tracks.push({ language: lang, name, codec, forced, default: isDefault, text: TEXT_CODECS.test(codec) });
    } else if (type === 0x02) {
      audio.push(lang);
    }
  }
  return { tracks, audio };
}

export function parseMatroska(data: Buffer): ParseResult {
  const header = readElement(data, 0);
  if (!header || header.id !== ID.EBML || header.size < 0) {
    return { status: 'unsupported', reason: 'not a Matroska file' };
  }
  const segment = readElement(data, header.start + header.size);
  if (!segment) {
    return { status: 'need', bytes: data.length + 4096 };
  }
  if (segment.id !== ID.Segment) {
    return { status: 'unsupported', reason: 'no Matroska segment' };
  }
  const segmentEnd = segment.size < 0 ? Infinity : segment.start + segment.size;
  let tracksPosition: number | null = null;
  let pos = segment.start;
  while (pos < segmentEnd) {
    const el = readElement(data, pos);
    if (!el) {
      return { status: 'need', bytes: Math.max(pos + 64 * 1024, data.length + 4096) };
    }
    if (el.id === ID.Tracks) {
      if (el.size < 0) {
        return { status: 'unsupported', reason: 'Tracks with unknown size' };
      }
      if (el.start + el.size > data.length) {
        return { status: 'need', bytes: el.start + el.size };
      }
      return { status: 'ok', container: 'mkv', ...parseTracks(data, el.start, el.start + el.size) };
    }
    if (el.id === ID.SeekHead && el.size >= 0 && el.start + el.size <= data.length) {
      for (const seek of children(data, el.start, el.start + el.size)) {
        if (seek.id !== ID.Seek) {
          continue;
        }
        let seekId = 0;
        let seekPos = -1;
        for (const f of children(data, seek.start, seek.start + seek.size)) {
          if (f.id === ID.SeekID) {
            seekId = uint(data, f);
          } else if (f.id === ID.SeekPosition) {
            seekPos = uint(data, f);
          }
        }
        if (seekId === ID.Tracks && seekPos >= 0) {
          tracksPosition = segment.start + seekPos;
        }
      }
    }
    if (el.id === ID.Cluster || el.size < 0) {
      // Media data started before the tracks: jump to where the SeekHead says they are.
      if (tracksPosition !== null && tracksPosition > pos) {
        if (tracksPosition + 16 > data.length) {
          return { status: 'need', bytes: tracksPosition + 64 * 1024 };
        }
        pos = tracksPosition;
        continue;
      }
      return { status: 'unsupported', reason: 'no track list before the media data' };
    }
    pos = el.start + el.size;
    if (pos > data.length) {
      // Skipping a large element (attachments, ...): the track list may come after it.
      const target = tracksPosition !== null && tracksPosition >= pos ? tracksPosition + 64 * 1024 : pos + 64 * 1024;
      return { status: 'need', bytes: target };
    }
  }
  return { status: 'unsupported', reason: 'no track list' };
}

// ---------------------------------------------------------------- MP4

interface Box {
  type: string;
  start: number;
  end: number;
}

function boxes(data: Buffer, start: number, end: number): Box[] {
  const out: Box[] = [];
  let pos = start;
  while (pos + 8 <= end) {
    let size = data.readUInt32BE(pos);
    const type = data.toString('latin1', pos + 4, pos + 8);
    let header = 8;
    if (size === 1) {
      if (pos + 16 > end) {
        break;
      }
      size = Number(data.readBigUInt64BE(pos + 8));
      header = 16;
    } else if (size === 0) {
      size = end - pos;
    }
    if (size < header) {
      break;
    }
    out.push({ type, start: pos + header, end: pos + size });
    pos += size;
  }
  return out;
}

function mp4Language(packed: number): string {
  if (!packed || packed === 0x7fff) {
    return 'und';
  }
  return String.fromCharCode(((packed >> 10) & 0x1f) + 0x60, ((packed >> 5) & 0x1f) + 0x60, (packed & 0x1f) + 0x60);
}

export function parseMp4(data: Buffer): ParseResult {
  let pos = 0;
  for (;;) {
    if (pos + 8 > data.length) {
      return { status: 'need', bytes: pos + 64 * 1024 };
    }
    let size = data.readUInt32BE(pos);
    const type = data.toString('latin1', pos + 4, pos + 8);
    if (size === 1 && pos + 16 <= data.length) {
      size = Number(data.readBigUInt64BE(pos + 8));
    }
    if (size < 8) {
      return { status: 'unsupported', reason: 'damaged MP4' };
    }
    if (type === 'moov') {
      if (pos + size > data.length) {
        return { status: 'need', bytes: pos + size };
      }
      return parseMoov(data, pos + 8, pos + size);
    }
    if (type === 'mdat') {
      return { status: 'unsupported', reason: 'MP4 index (moov) is at the end of the file' };
    }
    pos += size;
  }
}

function parseMoov(data: Buffer, start: number, end: number): ParseResult {
  const tracks: SubtitleTrack[] = [];
  const audio: string[] = [];
  for (const trak of boxes(data, start, end).filter((b) => b.type === 'trak')) {
    const mdia = boxes(data, trak.start, trak.end).find((b) => b.type === 'mdia');
    if (!mdia) {
      continue;
    }
    const inner = boxes(data, mdia.start, mdia.end);
    const hdlr = inner.find((b) => b.type === 'hdlr');
    const mdhd = inner.find((b) => b.type === 'mdhd');
    const elng = inner.find((b) => b.type === 'elng');
    if (!hdlr || hdlr.start + 12 > hdlr.end) {
      continue;
    }
    const handler = data.toString('latin1', hdlr.start + 8, hdlr.start + 12);
    let language = 'und';
    if (mdhd) {
      const version = data[mdhd.start];
      const offset = mdhd.start + (version === 1 ? 32 : 20);
      if (offset + 2 <= mdhd.end) {
        language = mp4Language(data.readUInt16BE(offset));
      }
    }
    if (elng && elng.start + 4 < elng.end) {
      language =
        data
          .toString('utf8', elng.start + 4, elng.end)
          .replace(/\0+$/, '')
          .toLowerCase() || language;
    }
    const name = data
      .toString('utf8', hdlr.start + 24, hdlr.end)
      .replace(/\0+$/, '')
      .trim();
    if (['sbtl', 'subt', 'text', 'clcp'].includes(handler)) {
      const minf = inner.find((b) => b.type === 'minf');
      let codec = handler;
      if (minf) {
        const stbl = boxes(data, minf.start, minf.end).find((b) => b.type === 'stbl');
        const stsd = stbl && boxes(data, stbl.start, stbl.end).find((b) => b.type === 'stsd');
        if (stsd && stsd.start + 16 <= stsd.end) {
          codec = data.toString('latin1', stsd.start + 12, stsd.start + 16);
        }
      }
      tracks.push({
        language,
        name,
        codec,
        forced: /forced/i.test(name),
        default: false,
        text: !/^(mp4s)$/.test(codec),
      });
    } else if (handler === 'soun') {
      audio.push(language);
    }
  }
  return { status: 'ok', container: 'mp4', tracks, audio };
}

// ---------------------------------------------------------------- Polish

const POLISH_LANG = /^(pol|pl)(-|$)/;
const POLISH_NAME = /\b(polish|polski|polskie|pol|pl)\b/i;
const FORCED_NAME = /\b(forced|wymuszone|signs|napisy\s+obce)\b/i;

export function isPolish(track: Pick<SubtitleTrack, 'language' | 'name'>): boolean {
  return (
    POLISH_LANG.test(track.language) ||
    /\b(polish|polski|polskie)\b/i.test(track.name) ||
    (['und', ''].includes(track.language) && POLISH_NAME.test(track.name))
  );
}

/**
 * Only Polish sound (dubbing or voice-over) and no other track, so no original sound to switch to.
 * Polish next to the original is fine.
 */
export function polishAudioOnly(audio: string[]): boolean {
  return audio.length > 0 && audio.every((language) => POLISH_LANG.test(language));
}

/** A full text track in any language (not just the forced lines): usable as a sync reference. */
export function isFullTextTrack(track: SubtitleTrack): boolean {
  return track.text && !track.forced && !FORCED_NAME.test(track.name);
}

/** A full Polish track: not just the forced lines (signs, foreign dialogue). */
export function isFullPolish(track: SubtitleTrack): boolean {
  return isPolish(track) && !track.forced && !FORCED_NAME.test(track.name);
}
