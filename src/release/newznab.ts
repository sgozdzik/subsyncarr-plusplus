import { decodeXml } from './nzb';

/** One <item> of a newznab search result, with the offsets needed to rewrite its title in place. */
export interface NewznabItem {
  title: string;
  /** Offsets of the raw title text (between <title> and </title>) in the document. */
  titleStart: number;
  titleEnd: number;
  guid: string;
  /** NZB download link (enclosure, else link). */
  link: string;
  size: number;
  attrs: Record<string, string>;
}

/**
 * txt: no Polish text track, but a full text track in another language (a sync reference, no Whisper);
 * audio: only Polish sound (dubbing / voice-over, no original track), scored down.
 */
export const TOKENS = { pl: 'PLSUBS', 'pl-image': 'PLPGS', srt: 'PLSRT', txt: 'TXTSUBS', audio: 'PLAUDIO' } as const;

export function parseNewznabItems(xml: string): NewznabItem[] {
  const items: NewznabItem[] = [];
  const itemRe = /<item\b[^>]*>([\s\S]*?)<\/item>/gi;
  let m: RegExpExecArray | null;
  while ((m = itemRe.exec(xml))) {
    const bodyStart = m.index + m[0].indexOf('>') + 1;
    const body = m[1];
    const title = /<title\b[^>]*>([\s\S]*?)<\/title>/i.exec(body);
    if (!title) {
      continue;
    }
    const titleStart = bodyStart + title.index + title[0].indexOf('>') + 1;
    const attrs: Record<string, string> = {};
    for (const a of body.matchAll(/<(?:newznab|torznab):attr\s+name="([^"]+)"\s+value="([^"]*)"\s*\/?>/gi)) {
      attrs[a[1].toLowerCase()] = decodeXml(a[2]);
    }
    const enclosure = /<enclosure\b[^>]*\burl="([^"]+)"/i.exec(body);
    const link = /<link>([\s\S]*?)<\/link>/i.exec(body);
    const guid = /<guid\b[^>]*>([\s\S]*?)<\/guid>/i.exec(body);
    const length = /<enclosure\b[^>]*\blength="(\d+)"/i.exec(body);
    items.push({
      title: decodeXml(title[1]).trim(),
      titleStart,
      titleEnd: titleStart + title[1].length,
      guid: guid ? decodeXml(guid[1]).trim() : '',
      link: decodeXml((enclosure?.[1] ?? link?.[1] ?? '').trim()),
      size: parseInt(attrs.size ?? length?.[1] ?? '0', 10) || 0,
      attrs,
    });
  }
  return items;
}

/**
 * Puts the token before the release group ("Show.S01E01.1080p.WEB-DL.PLSUBS-GRP"), where Sonarr's
 * and Radarr's parsers ignore it (checked against both: language, quality and group are unchanged).
 */
export function tagTitle(raw: string, token: string): string {
  const cdata = /^(\s*<!\[CDATA\[)([\s\S]*?)(\]\]>\s*)$/.exec(raw);
  if (cdata) {
    return cdata[1] + tagTitle(cdata[2], token) + cdata[3];
  }
  if (new RegExp(`(^|[^A-Za-z0-9])${token}([^A-Za-z0-9]|$)`).test(raw)) {
    return raw;
  }
  const trimmed = raw.replace(/\s+$/, '');
  const tail = raw.slice(trimmed.length);
  const sep = trimmed.includes(' ') && !trimmed.includes('.') ? ' ' : '.';
  const group = /-([^-.\s[\]()]{1,30})$/.exec(trimmed);
  // "WEB-DL", "WEB-Rip" at the end are not a group: keep them whole.
  if (group && !/^(dl|rip|hd|uhd|sd|ma|hr|x|audio|dub|sub|subs)$/i.test(group[1])) {
    return `${trimmed.slice(0, group.index)}${sep}${token}${trimmed.slice(group.index)}${tail}`;
  }
  return `${trimmed}${sep}${token}${tail}`;
}

/** Replaces item titles (by item index) and returns the new document. */
export function rewriteTitles(xml: string, items: NewznabItem[], tokens: Map<number, string | string[]>): string {
  if (!tokens.size) {
    return xml;
  }
  let out = '';
  let last = 0;
  items.forEach((item, index) => {
    const token = tokens.get(index);
    if (!token) {
      return;
    }
    const list = Array.isArray(token) ? token : [token];
    out +=
      xml.slice(last, item.titleStart) +
      list.reduce((title, t) => tagTitle(title, t), xml.slice(item.titleStart, item.titleEnd));
    last = item.titleEnd;
  });
  return out + xml.slice(last);
}

/**
 * Sonarr and Radarr keep one result per GUID across indexers. The backup indexers point at the same
 * sites without this proxy and answer sooner, so their untagged copy won and hid PLSUBS/TXTSUBS.
 * A fixed marker on our GUIDs keeps both copies; the custom format scores then pick the tagged one.
 */
export const GUID_MARKER = 'pl-check';

export function distinctGuids(xml: string): string {
  return xml.replace(/(<guid\b[^>]*>)([\s\S]*?)(<\/guid>)/gi, (whole, open: string, value: string, close: string) => {
    if (value.includes(GUID_MARKER)) {
      return whole;
    }
    const mark = (v: string) => `${v}${v.includes('#') ? '-' : '#'}${GUID_MARKER}`;
    const cdata = /^(\s*<!\[CDATA\[)([\s\S]*?)(\]\]>\s*)$/.exec(value);
    if (cdata) {
      return `${open}${cdata[1]}${mark(cdata[2].trim())}${cdata[3]}${close}`;
    }
    const trimmed = value.trim();
    return trimmed ? `${open}${mark(trimmed)}${close}` : whole;
  });
}

/** Key under which a release's check is remembered (same release on two indexers shares it). */
export function releaseKey(title: string): string {
  return title
    .toLowerCase()
    .replace(/\.(nzb|mkv|mp4)$/, '')
    .replace(/[^a-z0-9]+/g, '.')
    .replace(/^\.+|\.+$/g, '');
}
