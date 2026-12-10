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

// ===== prune（网盘删除 → 镜像 strm 同步删除）=====
const out2 = fs.mkdtempSync(path.join(os.tmpdir(), 'sync-prune-'));
fs.mkdirSync(path.join(out2, 'd'), { recursive: true });
fs.writeFileSync(path.join(out2, 'd', 'keep.strm'), 'u1');
fs.writeFileSync(path.join(out2, 'd', 'gone.strm'), 'u2');
const removed2 = [];
const tree2 = { '/': [{ name: 'd', isDir: true, ref: 'd1' }], d1: [{ name: 'keep.mkv', isDir: false, size: 10, ref: 'k1' }] };
const ad2 = {
  list: async (ref) => tree2[ref] || [],
  download: async () => Buffer.from('x'),
  playUrl: async () => 'u',
  write: async (rel, content) => { fs.mkdirSync(path.dirname(path.join(out2, rel)), { recursive: true }); fs.writeFileSync(path.join(out2, rel), String(content)); },
  remove: async (rel) => { removed2.push(rel); try { fs.unlinkSync(path.join(out2, rel)); } catch {} },
  isVideo: (_e, ext) => ext === '.mkv',
};
const p1 = await runSync(ad2, { rootRef: '/', outRoot: out2, full: true, prune: true });
ok(removed2.includes('d/gone.strm'), 'prune 应删除网盘上已不存在的 gone.strm');
ok(p1.stats.pruned === 1, `prune 计数应为 1，实际 ${p1.stats.pruned}`);
ok(!removed2.includes('d/keep.strm'), 'keep.strm 不应被删');

// dry-run 只打印不删
fs.writeFileSync(path.join(out2, 'd', 'gone.strm'), 'u2');
const removed3 = [];
const ad3 = { ...ad2, remove: async (rel) => { removed3.push(rel); } };
const p2 = await runSync(ad3, { rootRef: '/', outRoot: out2, full: true, prune: true, pruneDry: true });
ok(removed3.length === 0 && p2.stats.pruned === 1, 'pruneDry 不应真删，但应计数');

// 空列表（115 偶发返回空）→ 一律不删
const tree3 = { '/': [{ name: 'd', isDir: true, ref: 'd1' }], d1: [] };
const removed4 = [];
const ad4 = { ...ad2, list: async (ref) => tree3[ref] || [], remove: async (rel) => { removed4.push(rel); } };
await runSync(ad4, { rootRef: '/', outRoot: out2, full: true, prune: true });
ok(removed4.length === 0, '目录列为空时绝不 prune');

// 源目录完整列出（非空）时，即使一次删多个孤儿也应删除（QMS 信任完整源扫描）。
// 保护只在「源目录列空/列失败」时生效，见上面的 untrustedDirs 测试。
const out3 = fs.mkdtempSync(path.join(os.tmpdir(), 'sync-valve-'));
fs.mkdirSync(path.join(out3, 'd'), { recursive: true });
for (const n of ['a', 'b', 'c', 'd', 'keep']) fs.writeFileSync(path.join(out3, 'd', `${n}.strm`), 'u');
const removed5 = [];
const tree4 = { '/': [{ name: 'd', isDir: true, ref: 'd1' }], d1: [{ name: 'keep.mkv', isDir: false, size: 10, ref: 'k1' }] };
const ad5 = { ...ad2, list: async (ref) => tree4[ref] || [], remove: async (rel) => { removed5.push(rel); } };
await runSync(ad5, { rootRef: '/', outRoot: out3, full: true, prune: true });
ok(removed5.length === 4, `源完整列出时多个孤儿应删除，实际删 ${removed5.length}`);

// 索引驱动 prune：不遍历目标树也能删掉源里已不存在的文件/目录
{
  const out6 = fs.mkdtempSync(path.join(os.tmpdir(), 'sync-idxprune-'));
  const idx6 = { 'd/a.strm': 'A|1|0', 'd/b.nfo': 'B|1|0', 'd2/c.strm': 'C|1|0' };
  const removed6 = [], removedDirs6 = [];
  const ad6 = {
    list: async (ref) => ref === '/' ? [{ name: 'd', isDir: true, ref: 'd1' }]
      : ref === 'd1' ? [{ name: 'a.mkv', isDir: false, size: 1, ref: 'fa', pickcode: 'A', mtime: 0 }] : [],
    isVideo: (_e, ext) => ext === '.mkv',
    playUrl: async () => 'http://x/a.mkv',
    download: async () => Buffer.from('m'),
    write: async () => {},
    remove: async (rel) => { removed6.push(rel); },
    removeDir: async (rel) => { removedDirs6.push(rel); },
  };
  let saved6 = null;
  await runSync(ad6, {
    rootRef: '/', outRoot: out6, prune: true,
    readIndex: async () => ({ ...idx6 }),
    writeIndex: async (o) => { saved6 = o; },
    sigOf: (e) => `${e.pickcode || ''}|${e.size ?? ''}|${e.mtime ?? ''}`,
  });
  ok(removed6.includes('d/b.nfo'), '索引驱动 prune 应删除源里已无的旁挂');
  ok(removed6.includes('d2/c.strm'), '索引驱动 prune 应删除源里已无的 strm（整个目录被删）');
  ok(!removed6.includes('d/a.strm'), '索引驱动 prune 不应删除源里仍在的文件');
  ok(removedDirs6.includes('d2'), '索引驱动 prune 应删除空目录 d2');
  ok(!removedDirs6.includes('d'), '索引驱动 prune 不应删除仍有文件的目录 d');
  ok(Object.keys(saved6 || {}).length === 1 && saved6['d/a.strm'], '索引应在删除后同步清理');
}

// 列目录失败 → 该目录必须标记不可信，索引驱动 prune 不得删它的文件
{
  const out7 = fs.mkdtempSync(path.join(os.tmpdir(), 'sync-listerr-'));
  const idx7 = { 'd/a.strm': 'A|1|0', 'bad/c.strm': 'C|1|0' };
  const removed7 = [];
  const ad7 = {
    // bad 目录列目录抛错（模拟 115 超时）
    list: async (ref) => {
      if (ref === '/') return [{ name: 'd', isDir: true, ref: 'd1' }, { name: 'bad', isDir: true, ref: 'b1' }];
      if (ref === 'b1') throw new Error('The operation was aborted due to timeout');
      if (ref === 'd1') return [{ name: 'a.mkv', isDir: false, size: 1, ref: 'fa', pickcode: 'A', mtime: 0 }];
      return [];
    },
    isVideo: (_e, ext) => ext === '.mkv',
    playUrl: async () => 'http://x/a.mkv',
    download: async () => Buffer.from('m'),
    write: async () => {},
    remove: async (rel) => { removed7.push(rel); },
    removeDir: async () => {},
  };
  await runSync(ad7, {
    rootRef: '/', outRoot: out7, prune: true,
    readIndex: async () => ({ ...idx7 }),
    writeIndex: async () => {},
    sigOf: (e) => `${e.pickcode || ''}|${e.size ?? ''}|${e.mtime ?? ''}`,
  });
  ok(!removed7.includes('bad/c.strm'), '列目录失败的目录，其文件不得被 prune 误删');
}

console.log(`sync-engine 自检：${pass} 通过 / ${fail} 失败`);
process.exit(fail ? 1 : 0);
