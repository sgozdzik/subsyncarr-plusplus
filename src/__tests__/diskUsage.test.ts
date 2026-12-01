import { diskUsage } from '../diagnostics';

const GB = 1024 ** 3;
// bsize 4096: blocks are counted in 4 KiB units.
const fs = (totalGb: number, freeGb: number, reservedGb = 0) => ({
  bsize: 4096,
  blocks: (totalGb * GB) / 4096,
  bfree: ((freeGb + reservedGb) * GB) / 4096,
  bavail: (freeGb * GB) / 4096,
});

describe('diskUsage', () => {
  const filesystems: Record<string, { dev: number; s: ReturnType<typeof fs> }> = {
    '/tv': { dev: 1, s: fs(800, 270) },
    '/movies': { dev: 1, s: fs(800, 270) },
    '/app/data': { dev: 2, s: fs(100, 40, 5) },
  };
  const probe = {
    statfs: (p: string) => filesystems[p].s,
    dev: (p: string) => {
      if (!filesystems[p]) {
        throw new Error('ENOENT');
      }
      return filesystems[p].dev;
    },
  };

  it('merges folders on the same filesystem and lists media first', () => {
    const result = diskUsage(['/tv', '/movies'], ['/app/data'], probe);
    expect(result).toEqual([
      { paths: ['/tv', '/movies'], media: true, totalBytes: 800 * GB, usedBytes: 530 * GB, freeBytes: 270 * GB },
      { paths: ['/app/data'], media: false, totalBytes: 100 * GB, usedBytes: 55 * GB, freeBytes: 40 * GB },
    ]);
  });

  it('marks a shared filesystem as media when app data sits on it too', () => {
    filesystems['/app/data'].dev = 1;
    const result = diskUsage(['/tv'], ['/app/data'], probe);
    expect(result).toHaveLength(1);
    expect(result[0].paths).toEqual(['/tv', '/app/data']);
    expect(result[0].media).toBe(true);
    filesystems['/app/data'].dev = 2;
  });

  it('skips folders that are missing', () => {
    expect(diskUsage(['/nope'], ['/app/data'], probe).map((d) => d.paths)).toEqual([['/app/data']]);
  });
});
