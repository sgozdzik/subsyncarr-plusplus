export interface NzbSegment {
  number: number;
  bytes: number;
  messageId: string;
}

export interface NzbFile {
  subject: string;
  /** File name taken from the subject (may be obfuscated). */
  name: string;
  /** Position in the post ("[3/45]") when the subject has one. */
  index: number | null;
  bytes: number;
  segments: NzbSegment[];
}

export interface Nzb {
  files: NzbFile[];
  meta: Record<string, string>;
}

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };

export function decodeXml(text: string): string {
  return text
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos);/gi, (whole, entity: string) => {
      if (entity[0] === '#') {
        const code = entity[1].toLowerCase() === 'x' ? parseInt(entity.slice(2), 16) : parseInt(entity.slice(1), 10);
        return Number.isFinite(code) ? String.fromCodePoint(code) : whole;
      }
      return ENTITIES[entity.toLowerCase()] ?? whole;
    });
}

const KNOWN_EXT =
  /([^\s"/\\]+?\.(?:mkv|mp4|m4v|avi|ts|m2ts|wmv|rar|r\d{2}|\d{3}|7z|zip|par2|nfo|sfv|nzb|srt|ass|ssa|sub|idx|sup|vtt|jpg|jpeg|png|txt|exe|iso|img|bin))(?=["\s]|$)/i;

export function fileNameFromSubject(subject: string): string {
  const quoted = subject.match(/"([^"]+)"/);
  if (quoted) {
    return quoted[1].trim();
  }
  const known = subject.match(KNOWN_EXT);
  if (known) {
    return known[1];
  }
  // Obfuscated: the longest word-like token.
  const tokens = subject.split(/[\s"]+/).filter((t) => t && !/^\[?\d+\/\d+\]?$/.test(t) && !/^\(\d+\/\d+\)$/.test(t));
  return tokens.sort((a, b) => b.length - a.length)[0] || subject;
}

function attr(tag: string, name: string): string | null {
  const m = tag.match(new RegExp(`\\s${name}\\s*=\\s*("([^"]*)"|'([^']*)')`, 'i'));
  return m ? decodeXml(m[2] ?? m[3] ?? '') : null;
}

export function parseNzb(xml: string): Nzb {
  if (!/<nzb[\s>]/i.test(xml)) {
    throw new Error('not an NZB file');
  }
  const meta: Record<string, string> = {};
  for (const m of xml.matchAll(/<meta\s+type\s*=\s*"([^"]+)"\s*>([\s\S]*?)<\/meta>/gi)) {
    meta[m[1].toLowerCase()] = decodeXml(m[2]).trim();
  }
  const files: NzbFile[] = [];
  for (const m of xml.matchAll(/<file\b([^>]*)>([\s\S]*?)<\/file>/gi)) {
    const subject = attr(m[1], 'subject') ?? '';
    const segments: NzbSegment[] = [];
    for (const s of m[2].matchAll(/<segment\b([^>]*)>([\s\S]*?)<\/segment>/gi)) {
      segments.push({
        number: parseInt(attr(s[1], 'number') ?? '0', 10),
        bytes: parseInt(attr(s[1], 'bytes') ?? '0', 10),
        messageId: decodeXml(s[2]).trim(),
      });
    }
    segments.sort((a, b) => a.number - b.number);
    const index = subject.match(/[[(](\d+)\/(\d+)[\])]/);
    files.push({
      subject,
      name: fileNameFromSubject(subject),
      index: index ? parseInt(index[1], 10) : null,
      bytes: segments.reduce((sum, s) => sum + s.bytes, 0),
      segments,
    });
  }
  if (files.length === 0) {
    throw new Error('NZB has no files');
  }
  return { files, meta };
}

export type FileKind =
  | 'video'
  | 'rar'
  | 'rar-next'
  | 'split'
  | 'archive'
  | 'par2'
  | 'nfo'
  | 'subtitle'
  | 'other'
  | 'unknown';

export function fileKind(name: string): FileKind {
  const n = name.toLowerCase();
  if (/\.(mkv|mp4|m4v|avi|ts|m2ts|wmv)$/.test(n)) {
    return 'video';
  }
  const part = n.match(/\.part0*(\d+)\.rar$/);
  if (part) {
    return part[1] === '1' ? 'rar' : 'rar-next';
  }
  if (/\.rar$/.test(n)) {
    return 'rar';
  }
  if (/\.r\d{2}$/.test(n)) {
    return 'rar-next';
  }
  if (/\.\d{3}$/.test(n)) {
    return 'split';
  }
  if (/\.(7z|zip)(\.\d{3})?$/.test(n)) {
    return 'archive';
  }
  if (/\.par2$/.test(n)) {
    return 'par2';
  }
  if (/\.nfo$/.test(n)) {
    return 'nfo';
  }
  if (/\.(srt|ass|ssa|sub|idx|sup|vtt)$/.test(n)) {
    return 'subtitle';
  }
  if (/\.(sfv|nzb|jpg|jpeg|png|txt|exe|url|md5|sha1|nzb)$/.test(n)) {
    return 'other';
  }
  return 'unknown';
}

/**
 * Files worth reading the first article of, best first: a plain video, the first RAR volume,
 * then (obfuscated posts) the files that make up the bulk of the post, in posting order.
 */
export function contentCandidates(nzb: Nzb): NzbFile[] {
  const byOrder = (a: NzbFile, b: NzbFile) =>
    (a.index ?? 1e9) - (b.index ?? 1e9) || a.name.localeCompare(b.name, undefined, { numeric: true });
  const files = nzb.files.filter((f) => f.segments.length > 0);
  const kinds = files.map((f) => ({ f, kind: fileKind(f.name) }));
  const ordered: NzbFile[] = [];
  const add = (list: NzbFile[]) => list.forEach((f) => !ordered.includes(f) && ordered.push(f));
  add(
    kinds
      .filter((k) => k.kind === 'video')
      .map((k) => k.f)
      .sort((a, b) => b.bytes - a.bytes),
  );
  add(
    kinds
      .filter((k) => k.kind === 'rar')
      .map((k) => k.f)
      .sort((a, b) => b.bytes - a.bytes),
  );
  add(
    kinds
      .filter(
        (k) => (k.kind === 'split' && /\.001$/.test(k.f.name)) || (k.kind === 'archive' && /\.7z$/i.test(k.f.name)),
      )
      .map((k) => k.f)
      .sort(byOrder),
  );
  // Obfuscated names: files that look like volumes of the same size make up the content.
  const unknown = kinds.filter((k) => k.kind === 'unknown' || k.kind === 'rar-next').map((k) => k.f);
  if (unknown.length) {
    const largest = Math.max(...unknown.map((f) => f.bytes));
    add(unknown.filter((f) => f.bytes >= largest * 0.5).sort(byOrder));
  }
  return ordered;
}
