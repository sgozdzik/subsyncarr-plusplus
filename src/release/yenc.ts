/**
 * yEnc decoding of one Usenet article body (already dot-unstuffed, CRLF line endings).
 * Header lines (=ybegin, =ypart, =yend) are skipped; everything else is data.
 */
export function decodeYenc(body: Buffer): Buffer {
  const out = Buffer.allocUnsafe(body.length);
  let o = 0;
  let i = 0;
  let started = false;
  while (i < body.length) {
    // One line at a time
    let end = body.indexOf(0x0a, i);
    if (end < 0) {
      end = body.length;
    }
    let lineEnd = end;
    if (lineEnd > i && body[lineEnd - 1] === 0x0d) {
      lineEnd--;
    }
    if (body[i] === 0x3d /* = */ && body[i + 1] === 0x79 /* y */) {
      const keyword = body.toString('latin1', i + 2, Math.min(lineEnd, i + 8));
      if (keyword.startsWith('begin')) {
        started = true;
      } else if (keyword.startsWith('end')) {
        break;
      }
      i = end + 1;
      continue;
    }
    if (started) {
      for (let j = i; j < lineEnd; j++) {
        let c = body[j];
        if (c === 0x3d && j + 1 < lineEnd) {
          j++;
          c = (body[j] - 64) & 0xff;
        }
        out[o++] = (c - 42) & 0xff;
      }
    }
    i = end + 1;
  }
  return out.subarray(0, o);
}

/** Encodes data as one yEnc article (used by tests and the fake server). */
export function encodeYenc(
  data: Buffer,
  name = 'file.bin',
  part?: { part: number; begin: number; total: number },
): Buffer {
  const lines: Buffer[] = [];
  const header = part
    ? `=ybegin part=${part.part} line=128 size=${part.total} name=${name}\r\n=ypart begin=${part.begin} end=${part.begin + data.length - 1}\r\n`
    : `=ybegin line=128 size=${data.length} name=${name}\r\n`;
  lines.push(Buffer.from(header, 'latin1'));
  let line: number[] = [];
  const flush = () => {
    lines.push(Buffer.from(line), Buffer.from('\r\n'));
    line = [];
  };
  for (let k = 0; k < data.length; k++) {
    const c = (data[k] + 42) & 0xff;
    const critical = c === 0x00 || c === 0x0a || c === 0x0d || c === 0x3d || (c === 0x2e && line.length === 0);
    if (critical) {
      line.push(0x3d, (c + 64) & 0xff);
    } else {
      line.push(c);
    }
    if (line.length >= 128) {
      flush();
    }
  }
  if (line.length) {
    flush();
  }
  lines.push(Buffer.from(`=yend size=${data.length}${part ? ` part=${part.part}` : ''}\r\n`, 'latin1'));
  return Buffer.concat(lines);
}
