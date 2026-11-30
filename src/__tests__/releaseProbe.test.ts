import { readFileSync } from 'fs';
import { createServer, Server, Socket } from 'net';
import { AddressInfo } from 'net';
import { join } from 'path';
import { detectMagic, parseMatroska, parseMp4, parseRar } from '../release/containers';
import { NntpPool } from '../release/nntp';
import { contentCandidates, fileNameFromSubject, parseNzb } from '../release/nzb';
import { probeNzb, subtitlesFromNfo, verdictFromTracks } from '../release/probe';
import { decodeYenc, encodeYenc } from '../release/yenc';

const MKV = readFileSync(join(__dirname, 'fixtures/sample.mkv'));
const MP4 = readFileSync(join(__dirname, 'fixtures/sample.mp4'));

// ------------------------------------------------------------ builders

function vint(n: number): Buffer {
  const out: number[] = [];
  do {
    let byte = n % 128;
    n = Math.floor(n / 128);
    if (n > 0) {
      byte |= 0x80;
    }
    out.push(byte);
  } while (n > 0);
  return Buffer.from(out);
}

function rar4(name: string, data: Buffer, opts: { splitBefore?: boolean; stored?: boolean; password?: boolean } = {}) {
  const marker = Buffer.from([0x52, 0x61, 0x72, 0x21, 0x1a, 0x07, 0x00]);
  const main = Buffer.alloc(13);
  main.writeUInt8(0x73, 2);
  main.writeUInt16LE(0x0001, 3); // volume
  main.writeUInt16LE(13, 5);
  const nameBuf = Buffer.from(name, 'latin1');
  const head = Buffer.alloc(32 + nameBuf.length);
  head.writeUInt8(0x74, 2);
  head.writeUInt16LE(0x8000 | 0x0002 | (opts.splitBefore ? 0x0001 : 0) | (opts.password ? 0x0004 : 0), 3);
  head.writeUInt16LE(head.length, 5);
  head.writeUInt32LE(data.length, 7);
  head.writeUInt32LE(data.length, 11);
  head.writeUInt8(2, 15);
  head.writeUInt8(29, 24);
  head.writeUInt8(opts.stored === false ? 0x33 : 0x30, 25);
  head.writeUInt16LE(nameBuf.length, 26);
  nameBuf.copy(head, 32);
  return Buffer.concat([marker, main, head, data]);
}

function rar5Header(type: number, flags: number, body: Buffer, dataSize?: number): Buffer {
  const inner = Buffer.concat([
    vint(type),
    vint(flags | (dataSize !== undefined ? 0x2 : 0)),
    dataSize !== undefined ? vint(dataSize) : Buffer.alloc(0),
    body,
  ]);
  return Buffer.concat([Buffer.alloc(4), vint(inner.length), inner]);
}

function rar5(name: string, data: Buffer, opts: { volume?: number } = {}) {
  const sig = Buffer.from([0x52, 0x61, 0x72, 0x21, 0x1a, 0x07, 0x01, 0x00]);
  const later = (opts.volume ?? 0) > 0;
  const main = rar5Header(
    1,
    0,
    Buffer.concat([vint(0x1 | (later ? 0x2 : 0)), later ? vint(opts.volume!) : Buffer.alloc(0)]),
  );
  const nameBuf = Buffer.from(name, 'utf8');
  const fileBody = Buffer.concat([
    vint(0),
    vint(data.length),
    vint(0),
    vint(0),
    vint(0),
    vint(nameBuf.length),
    nameBuf,
  ]);
  const file = rar5Header(2, 0x10 | (later ? 0x8 : 0), fileBody, data.length);
  return Buffer.concat([sig, main, file, data]);
}

/** An NZB plus an article store for `files` (name -> bytes), split into small articles. */
function post(files: Array<[string, Buffer]>, articleSize = 16 * 1024, subjectName = (n: string) => `"${n}"`) {
  const store = new Map<string, Buffer>();
  let xml = '<?xml version="1.0"?>\n<nzb xmlns="http://www.newzbin.com/DTD/2003/nzb">\n';
  files.forEach(([name, data], f) => {
    xml += `<file poster="x" date="1" subject="[${f + 1}/${files.length}] - ${subjectName(name).replace(/"/g, '&quot;')} yEnc (1/1)"><groups><group>a.b.test</group></groups><segments>\n`;
    for (let i = 0, n = 1; i < Math.max(1, data.length); i += articleSize, n++) {
      const chunk = data.subarray(i, i + articleSize);
      const id = `${f}.${n}@test`;
      store.set(id, encodeYenc(chunk, name, { part: n, begin: i + 1, total: data.length }));
      xml += `<segment bytes="${chunk.length}" number="${n}">${id}</segment>\n`;
    }
    xml += '</segments></file>\n';
  });
  xml += '</nzb>\n';
  const fetched: string[] = [];
  const fetchArticle = async (id: string) => {
    fetched.push(id);
    const body = store.get(id);
    if (!body) {
      throw new Error(`430 no such article ${id}`);
    }
    return body;
  };
  return { xml, fetchArticle, fetched };
}

// ------------------------------------------------------------ tests

describe('yEnc', () => {
  it('decodes what it encodes, including critical bytes', () => {
    const data = Buffer.from(Array.from({ length: 5000 }, (_, i) => (i * 37) % 256));
    expect(decodeYenc(encodeYenc(data)).equals(data)).toBe(true);
  });
});

describe('NZB', () => {
  it('takes file names from quoted subjects and obfuscated ones', () => {
    expect(fileNameFromSubject('[01/45] - "Show.S01E01.part01.rar" yEnc (1/137)')).toBe('Show.S01E01.part01.rar');
    expect(fileNameFromSubject('Show.S01E01.mkv (1/30)')).toBe('Show.S01E01.mkv');
    expect(fileNameFromSubject('[3/9] a8f7d6e5c4b3a2918f7e6d5c4b3a2918 yEnc (1/80)')).toBe(
      'a8f7d6e5c4b3a2918f7e6d5c4b3a2918',
    );
  });

  it('puts the first RAR volume before later ones and par2 files last', () => {
    const { xml } = post([
      ['x.part02.rar', Buffer.alloc(100)],
      ['x.par2', Buffer.alloc(10)],
      ['x.part01.rar', Buffer.alloc(100)],
    ]);
    const names = contentCandidates(parseNzb(xml)).map((f) => f.name);
    expect(names[0]).toBe('x.part01.rar');
    expect(names).not.toContain('x.par2');
  });
});

describe('containers', () => {
  it('lists Matroska subtitle tracks (ffmpeg output)', () => {
    const result = parseMatroska(MKV);
    expect(result.status).toBe('ok');
    if (result.status !== 'ok') {
      return;
    }
    expect(result.tracks.map((t) => [t.language, t.forced, t.text])).toEqual([
      ['eng', false, true],
      ['pol', true, true],
    ]);
    expect(result.audio).toEqual(['eng']);
    // The Polish track is forced only, so it does not count.
    expect(verdictFromTracks(result.tracks)).toBe('no-pl');
    expect(verdictFromTracks(result.tracks.map((t) => ({ ...t, forced: false })))).toBe('pl');
    // Tracks with no language and no name could be anything.
    expect(verdictFromTracks(result.tracks.map((t) => ({ ...t, language: 'und', name: '' })))).toBe('unknown');
  });

  it('asks for more data when the start of the file is cut short', () => {
    expect(parseMatroska(MKV.subarray(0, 40)).status).toBe('need');
  });

  it('lists MP4 subtitle tracks', () => {
    const result = parseMp4(MP4);
    expect(result.status).toBe('ok');
    if (result.status === 'ok') {
      expect(result.tracks[0]).toMatchObject({ language: 'pol', codec: 'tx3g', text: true });
    }
  });

  it('reads RAR4 and RAR5 headers', () => {
    const r4 = parseRar(rar4('Movie.mkv', MKV))!;
    expect(r4.entries[0]).toMatchObject({ name: 'Movie.mkv', stored: true, encrypted: false });
    expect(detectMagic(rar4('Movie.mkv', MKV).subarray(r4.entries[0].dataOffset))).toBe('mkv');
    const r5 = parseRar(rar5('Movie.mkv', MKV))!;
    expect(r5.entries[0]).toMatchObject({ name: 'Movie.mkv', stored: true });
    expect(r5.laterVolume).toBe(false);
    expect(parseRar(rar5('Movie.mkv', MKV, { volume: 3 }))!.laterVolume).toBe(true);
  });
});

describe('probeNzb', () => {
  const plMkv = (() => {
    // The fixture with the Polish track's forced flag cleared (FlagForced 0x55AA 0x81 0x01 -> 0x00).
    const copy = Buffer.from(MKV);
    const at = copy.indexOf(Buffer.from([0x55, 0xaa, 0x81, 0x01]));
    copy[at + 3] = 0x00;
    return copy;
  })();

  it('finds a Polish track in a plain MKV post', async () => {
    const { xml, fetchArticle } = post([['Show.S01E01.1080p.WEB-DL-GRP.mkv', plMkv]]);
    const result = await probeNzb(xml, { fetchArticle });
    expect(result.verdict).toBe('pl');
    expect(result.source).toBe('mkv');
  });

  it('reads through a stored RAR5 volume set with obfuscated names, skipping later volumes', async () => {
    const half = Math.floor(plMkv.length / 2);
    const later = rar5('Movie.mkv', plMkv.subarray(half), { volume: 1 });
    const first = rar5('Movie.mkv', plMkv.subarray(0, half));
    const { xml, fetchArticle, fetched } = post(
      [
        ['0a1b2c3d4e5f', later],
        ['9f8e7d6c5b4a', first],
        ['abc.par2', Buffer.alloc(100)],
      ],
      8 * 1024,
      (n) => n,
    );
    const result = await probeNzb(xml, { fetchArticle });
    expect(result.verdict).toBe('pl');
    // Only a few articles were needed.
    expect(fetched.length).toBeLessThanOrEqual(6);
  });

  it('reports no Polish track in a stored RAR4', async () => {
    const { xml, fetchArticle } = post([['Movie.rar', rar4('Movie.mkv', MKV)]]);
    expect((await probeNzb(xml, { fetchArticle })).verdict).toBe('no-pl');
  });

  it('cannot tell for password-protected or compressed archives, but uses a Polish .srt in the post', async () => {
    const locked = post([['Movie.rar', rar4('Movie.mkv', plMkv, { password: true })]]);
    const lockedResult = await probeNzb(locked.xml, { fetchArticle: locked.fetchArticle });
    expect(lockedResult.verdict).toBe('unknown');
    expect(lockedResult.message).toMatch(/password/);
    const packed = post([
      ['Movie.rar', rar4('Movie.mkv', plMkv, { stored: false })],
      ['Subs/Movie.Polish.srt', Buffer.from('1\n')],
    ]);
    const packedResult = await probeNzb(packed.xml, { fetchArticle: packed.fetchArticle });
    expect(packedResult.verdict).toBe('pl');
    expect(packedResult.source).toBe('files');
  });

  it('reads a video stored in a 7z (copy method), after a small file, and gives up on compressed 7z', async () => {
    const sig = Buffer.from([0x37, 0x7a, 0xbc, 0xaf, 0x27, 0x1c, 0x00, 0x04]);
    const seven = (body: Buffer) => Buffer.concat([sig, Buffer.alloc(24), body, Buffer.alloc(64)]);
    const stored = post(
      [['a1b2c3d4e5', seven(Buffer.concat([Buffer.from('small nfo text\n'), plMkv]))]],
      8 * 1024,
      (n) => n,
    );
    expect((await probeNzb(stored.xml, { fetchArticle: stored.fetchArticle })).verdict).toBe('pl');
    const packed = post([['Movie.7z', seven(Buffer.from(Array.from({ length: 5000 }, (_, i) => (i * 13) % 251)))]]);
    const result = await probeNzb(packed.xml, { fetchArticle: packed.fetchArticle });
    expect(result.verdict).toBe('unknown');
    expect(result.message).toMatch(/compressed or encrypted/);
  });

  it('falls back to MediaInfo in the NFO', async () => {
    const nfo = Buffer.from(
      'General\nFormat : Matroska\n\nText #1\nID : 3\nFormat : PGS\nLanguage : Polish\n\nText #2\nFormat : UTF-8\nLanguage : English\n',
    );
    const { xml, fetchArticle } = post([
      ['Movie.rar', rar4('Movie.mkv', MKV, { password: true })],
      ['Movie.nfo', nfo],
    ]);
    const result = await probeNzb(xml, { fetchArticle });
    expect(result.source).toBe('nfo');
    expect(result.verdict).toBe('pl-image');
  });

  it('reads a "Subtitles:" line from an NFO', () => {
    expect(verdictFromTracks(subtitlesFromNfo('Subtitles....: English, Polish, German')!)).toBe('pl');
    expect(subtitlesFromNfo('Nothing about subs here')).toBeNull();
  });
});

describe('NntpPool', () => {
  let server: Server;
  const articles = new Map<string, Buffer>();

  beforeAll(async () => {
    server = createServer((socket: Socket) => {
      socket.on('error', () => undefined);
      socket.write('200 test server ready\r\n');
      let buf = '';
      socket.on('data', (chunk) => {
        buf += chunk.toString('latin1');
        let nl: number;
        while ((nl = buf.indexOf('\r\n')) >= 0) {
          const line = buf.slice(0, nl);
          buf = buf.slice(nl + 2);
          if (line.startsWith('AUTHINFO USER')) {
            socket.write('381 password required\r\n');
          } else if (line.startsWith('AUTHINFO PASS')) {
            socket.write(line.endsWith(' secret') ? '281 ok\r\n' : '481 bad\r\n');
          } else if (line.startsWith('BODY ')) {
            const id = line.slice(5).replace(/[<>]/g, '');
            const body = articles.get(id);
            if (!body) {
              socket.write('430 no such article\r\n');
              continue;
            }
            // Dot-stuff lines that start with a dot.
            const stuffed = Buffer.from(body.toString('latin1').replace(/(^|\r\n)\./g, '$1..'), 'latin1');
            socket.write(Buffer.concat([Buffer.from('222 0 body\r\n'), stuffed, Buffer.from('.\r\n')]));
          } else if (line === 'QUIT') {
            socket.end('205 bye\r\n');
          }
        }
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  });

  afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())));

  it('logs in, fetches article bodies (dot-stuffed) and reports missing ones', async () => {
    const data = Buffer.from(Array.from({ length: 3000 }, (_, i) => (i * 7 + 4) % 256));
    articles.set('a@x', encodeYenc(data));
    articles.set('dots@x', Buffer.from('.starts with a dot\r\n..two dots\r\n'));
    const port = (server.address() as AddressInfo).port;
    const pool = new NntpPool({
      host: '127.0.0.1',
      port,
      ssl: false,
      username: 'u',
      password: 'secret',
      connections: 2,
    });
    expect(decodeYenc(await pool.body('a@x')).equals(data)).toBe(true);
    expect((await pool.body('<dots@x>')).toString()).toBe('.starts with a dot\r\n..two dots\r\n');
    await expect(pool.body('missing@x')).rejects.toThrow(/430/);
    const results = await Promise.all([pool.body('a@x'), pool.body('a@x'), pool.body('a@x')]);
    expect(results.every((r) => decodeYenc(r).equals(data))).toBe(true);
    pool.close();
    const bad = new NntpPool({ host: '127.0.0.1', port, ssl: false, username: 'u', password: 'nope', connections: 1 });
    await expect(bad.test()).rejects.toThrow(/login refused/);
  });
});
