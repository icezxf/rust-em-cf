/** sync-engine 自检：两边对比的最小正确性（QMS 同款：源侧列一遍，镜像侧列一遍） */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runSync } from './sync-engine.mjs';

let pass = 0, fail = 0;
const ok = (cond, msg) => { if (cond) { pass++; } else { fail++; console.log(`FAIL: ${msg}`); } };

/** 构造一个内存 mirror：mirror = { 'relDir': {files:[], dirs:[]} } */
function mkAdapter({ tree, mirror, onWrite = [], onRemove = [], onRemoveDir = [], failListRef = null }) {
  return {
    list: async (ref) => {
      if (failListRef && ref === failListRef) throw new Error('list failed (模拟超时)');
      return tree[ref] || [];
    },
    isVideo: (_e, ext) => ext === '.mkv',
    playUrl: async (_e, rel) => `http://play/${encodeURIComponent(rel)}`,
    download: async (e) => Buffer.from(`sidecar:${e.name}`),
    write: async (rel) => { onWrite.push(rel); },
    remove: async (rel) => { onRemove.push(rel); },
    removeDir: async (rel) => { onRemoveDir.push(rel); },
    listLocal: async (rel) => (mirror[rel] ? { files: [...mirror[rel].files], dirs: [...mirror[rel].dirs] } : null),
  };
}

// ① 源有、镜像没有 → 写 strm（视频）/ 原样复制（旁挂）
{
  const tree = { '/': [{ name: 'a.mkv', isDir: false, size: 10, ref: 'a' }, { name: 'a.nfo', isDir: false, size: 1, ref: 'n' }] };
  const mirror = { '': { files: [], dirs: [] } };
  const onWrite = [];
  await runSync(mkAdapter({ tree, mirror, onWrite }), { rootRef: '/', outRoot: '/nonexistent', prune: true });
  ok(onWrite.includes('a.strm'), '视频应生成 a.strm');
  ok(onWrite.includes('a.nfo'), '旁挂应原样同步 a.nfo');
}

// ② 镜像多出来的文件 → 删；源里有的 → 留
{
  const tree = { '/': [{ name: 'a.mkv', isDir: false, size: 10, ref: 'a' }] };
  const mirror = { '': { files: ['a.strm', 'old.strm', 'old.nfo', 'poster.jpg'], dirs: [] } };
  const onRemove = [];
  await runSync(mkAdapter({ tree, mirror, onRemove }), { rootRef: '/', outRoot: '/nonexistent', prune: true });
  ok(onRemove.includes('old.strm'), '镜像多余 strm 应删除');
  ok(onRemove.includes('old.nfo'), '镜像多余旁挂应删除');
  ok(onRemove.includes('poster.jpg'), '源里没有的 poster.jpg 也应删除（原样同步原则）');
  ok(!onRemove.includes('a.strm'), '源里有的 a.strm 不应删除');
}

// ③ 镜像多出来的目录 → 整目录删
{
  const tree = { '/': [{ name: 'keep', isDir: true, ref: 'k' }], k: [{ name: 'v.mkv', isDir: false, size: 1, ref: 'v' }] };
  const mirror = { '': { files: [], dirs: ['keep', 'gone'] }, keep: { files: ['v.strm'], dirs: [] } };
  const onRemoveDir = [];
  await runSync(mkAdapter({ tree, mirror, onRemoveDir }), { rootRef: '/', outRoot: '/nonexistent', prune: true });
  ok(onRemoveDir.includes('gone'), '源里没有的目录应删除');
  ok(!onRemoveDir.includes('keep'), '源里有的目录不应删除');
}

// ④ 镜像目录列不到（null）→ 该目录一律不删
{
  const tree = { '/': [{ name: 'a.mkv', isDir: false, size: 10, ref: 'a' }] };
  const ad = mkAdapter({ tree, mirror: {} });   // listLocal 全部返回 null
  const onRemove = [];
  ad.remove = async (rel) => { onRemove.push(rel); };
  await runSync(ad, { rootRef: '/', outRoot: '/nonexistent', prune: true });
  ok(onRemove.length === 0, '镜像列不到时不得删除任何文件');
}

// ⑤ 源列目录失败 → 不动（不写也不删）
{
  const tree = { '/': [{ name: 'bad', isDir: true, ref: 'b' }, { name: 'ok.mkv', isDir: false, size: 1, ref: 'o' }] };
  const mirror = { '': { files: ['ok.strm'], dirs: ['bad'] }, bad: { files: ['x.strm'], dirs: [] } };
  const onRemove = [], onWrite = [];
  await runSync(mkAdapter({ tree, mirror, onRemove, onWrite, failListRef: 'b' }), { rootRef: '/', outRoot: '/nonexistent', prune: true });
  ok(!onRemove.includes('bad/x.strm'), '源目录列失败时不得删除它的镜像文件');
}

// ⑥ pruneDry：只打印不删
{
  const tree = { '/': [{ name: 'a.mkv', isDir: false, size: 10, ref: 'a' }] };
  const mirror = { '': { files: ['a.strm', 'old.strm'], dirs: [] } };
  const onRemove = [];
  await runSync(mkAdapter({ tree, mirror, onRemove }), { rootRef: '/', outRoot: '/nonexistent', prune: true, pruneDry: true });
  ok(onRemove.length === 0, 'pruneDry 不应真的删除');
}

// ⑦ 多层嵌套：深层孤儿也要删
{
  const tree = { '/': [{ name: 'd', isDir: true, ref: 'd' }], d: [{ name: 'e', isDir: true, ref: 'e' }], e: [{ name: 'v.mkv', isDir: false, size: 1, ref: 'v' }] };
  const mirror = { '': { files: [], dirs: ['d'] }, d: { files: ['z.nfo'], dirs: ['e'] }, 'd/e': { files: ['v.strm', 'junk.nfo'], dirs: [] } };
  const onRemove = [];
  await runSync(mkAdapter({ tree, mirror, onRemove }), { rootRef: '/', outRoot: '/nonexistent', prune: true });
  ok(onRemove.includes('d/z.nfo'), '中间层孤儿应删除');
  ok(onRemove.includes('d/e/junk.nfo'), '深层孤儿应删除');
  ok(!onRemove.includes('d/e/v.strm'), '深层应有的保留');
}

console.log(`sync-engine 自检：${pass} 通过 / ${fail} 失败`);
process.exit(fail ? 1 : 0);
