import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runSync } from './sync-engine.mjs';

let pass = 0, fail = 0;
const ok = (c, msg) => { if (c) { pass++; } else { fail++; console.log('FAIL:', msg); } };

const out = fs.mkdtempSync(path.join(os.tmpdir(), 'sync-engine-'));
const written = new Map();
const removed = [];

const tree = {
  '/': [
    { name: 'a.mkv', isDir: false, size: 100, ref: 'f1' },
    { name: 'a.srt', isDir: false, size: 10, ref: 'f2' },
    { name: '.hidden', isDir: false, size: 10, ref: 'f3' },
    { name: 'big.nfo', isDir: false, size: 25 * 1024 * 1024, ref: 'f4' },
    { name: 'sub', isDir: true, ref: 'd1' },
  ],
  d1: [{ name: 'b.mp4', isDir: false, size: 100, ref: 'f5' }],
};
const adapter = {
  list: async (ref) => tree[ref] || [],
  download: async (e) => Buffer.from(`bytes-${e.name}`),
  playUrl: async (e, rel) => `https://x/play?p=${encodeURIComponent(rel)}`,
  write: async (rel, content) => { written.set(rel, String(content)); fs.mkdirSync(path.dirname(path.join(out, rel)), { recursive: true }); fs.writeFileSync(path.join(out, rel), content); },
  remove: async (rel) => { removed.push(rel); },
  isVideo: (e, ext) => ext === '.mkv' || ext === '.mp4',
};

const r1 = await runSync(adapter, { rootRef: '/', outRoot: out, full: false, state: {} });
ok(r1.stats.downloaded === 2, `首次应生成 2 个 strm，实际 ${r1.stats.downloaded}`);
ok(r1.stats.copied === 1, `旁挂应复制 1 个（srt），实际 ${r1.stats.copied}`);
ok(written.has('a.strm') && written.get('a.strm').includes('play?p=a.mkv'), 'strm 内容应是播放地址');
ok(written.has('sub/b.strm'), '子目录也应生成 strm');
ok(!written.has('.hidden'), '点文件应跳过');
ok(!written.has('big.nfo'), '超大文件应跳过');

const r2 = await runSync(adapter, { rootRef: '/', outRoot: out, full: false, state: r1.stateNext });
ok(r2.stats.skipped === 3, `二次应跳过 3 个（两集 + 字幕），实际 ${r2.stats.skipped}`);

const r3 = await runSync(adapter, { rootRef: '/', outRoot: out, full: false, state: { f1: 'old/a.strm' } });
ok(removed.includes('old/a.strm'), '改名后应删除旧 strm');

console.log(`sync-engine 自检：${pass} 通过 / ${fail} 失败`);
process.exit(fail ? 1 : 0);
