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

// ⑧ OneDrive 模式：镜像在远端（outRoot 本地不存在），只靠 listLocal 回调提供镜像清单。
//    这是 sync-openlist 在 TREE.kind!=='repo' 时的真实场景 ——
//    以前它用 fs.existsSync/readdirSync 判存，恒 false → 每轮全量重下且 prune 永不生效。
//    引擎本身用 listLocal 抽象，这里证明：只要提供正确的 listLocal，远端镜像也能正确增量。
{
  const tree = {
    '/': [
      { name: 'a.mkv', isDir: false, size: 10, ref: 'a' },
      { name: 'poster.jpg', isDir: false, size: 1, ref: 'p' },
    ],
  };
  // 远端镜像已有 a.strm + poster.jpg + 一个孤儿 old.strm；内容相同
  const remoteMirror = { '': { files: ['a.strm', 'poster.jpg', 'old.strm'], dirs: [] } };
  const onWrite = [], onRemove = [];
  const ad = mkAdapter({ tree, mirror: remoteMirror, onWrite, onRemove });
  // 真实的远端 adapter 必须提供 readText（115 的 TREE 适配器就有）：
  // 引擎靠它读回 strm 内容，内容相同才跳过写入；没有它就会每轮全量重写。
  ad.readText = async (rel) => rel === 'a.strm' ? 'http://play/a.mkv' : null;
  // outRoot 指向一个绝对不存在的路径：模拟 OneDrive 无本地副本
  await runSync(ad, { rootRef: '/', outRoot: '/definitely/not/a/local/path', prune: true });
  ok(onWrite.length === 0, '远端镜像已有的文件不应重写（不因本地不存在而全量重下）');
  ok(onRemove.includes('old.strm'), '远端镜像的孤儿仍应被 prune（不能因本地不存在而永不清理）');
}

// ⑨ verifyDirBeforePrune：复核判定清单不完整时，整个目录都不删。
//    这是「115/139 分页截断 → 残缺清单喂给 prune → 误删镜像」的兜底。
{
  const tree = { '/': [{ name: 'a.mkv', isDir: false, size: 1, ref: 'a' }] };
  const mirror = { '': { files: ['a.strm', 'ghost.strm'], dirs: [] } };
  const onRemove = [], onRemoveVerify = [];
  await runSync(mkAdapter({ tree, mirror, onRemove }), { rootRef: '/', outRoot: '/x', prune: true, verifyDirBeforePrune: async () => false });
  ok(onRemove.length === 0, '复核拒绝时不得删任何文件');
  await runSync(mkAdapter({ tree, mirror, onRemove: onRemoveVerify }), { rootRef: '/', outRoot: '/x', prune: true, verifyDirBeforePrune: async () => true });
  ok(onRemoveVerify.includes('ghost.strm'), '复核通过时正常 prune');
}

// ⑩ 没有待删项时不应调用 verifyDirBeforePrune。
//    复核是一次源盘 API 调用（115 是 1 QPS）；以前每个目录都无条件复核，
//    700 个目录 × 1s ≈ 12 分钟纯等待，而这些目录往往一个文件都不用删。
{
  const tree = { '/': [{ name: 'a.mkv', isDir: false, size: 1, ref: 'a' }] };
  const mirror = { '': { files: ['a.strm'], dirs: [] } };   // 镜像与源完全一致，无待删项
  let verifyCalls = 0;
  const onRemove = [];
  await runSync(mkAdapter({ tree, mirror, onRemove }), {
    rootRef: '/', outRoot: '/x', prune: true,
    verifyDirBeforePrune: async () => { verifyCalls++; return true; },
  });
  ok(verifyCalls === 0, '没有待删项时不应调用 verifyDirBeforePrune（省掉每目录一次 API）');
  ok(onRemove.length === 0, '没有待删项时不该删任何东西');
}

// ⑪ 有待删项时仍必须复核（安全语义不能丢）
{
  const tree = { '/': [{ name: 'a.mkv', isDir: false, size: 1, ref: 'a' }] };
  const mirror = { '': { files: ['a.strm', 'ghost.strm'], dirs: [] } };
  let verifyCalls = 0;
  const onRemove = [];
  await runSync(mkAdapter({ tree, mirror, onRemove }), {
    rootRef: '/', outRoot: '/x', prune: true,
    verifyDirBeforePrune: async () => { verifyCalls++; return true; },
  });
  ok(verifyCalls === 1, '有待删项时必须复核一次');
  ok(onRemove.includes('ghost.strm'), '复核通过后正常删除');
}

// ⑫ isFreshRemote 命中（签名没变）→ 不调 readText、不写（省 3937 次 OneDrive 读）
{
  const tree = { '/': [{ name: 'a.mkv', isDir: false, size: 10, ref: 'a' }] };
  const mirror = { '': { files: ['a.strm'], dirs: [] } };
  const onWrite = [];
  let readCalls = 0;
  const ad = mkAdapter({ tree, mirror, onWrite });
  ad.isFreshRemote = () => true;
  ad.readText = async () => { readCalls++; return 'http://play/a.mkv'; };
  const r = await runSync(ad, { rootRef: '/', outRoot: '/x' });
  ok(r.stats.skipped === 1 && readCalls === 0 && onWrite.length === 0,
    '签名命中时不应读/写 OneDrive（旧行为是每轮 readText 比对）');
}

// ⑬ isFreshRemote 未命中 → 仍走 readText 比对（原有行为不变）
{
  const tree = { '/': [{ name: 'a.mkv', isDir: false, size: 10, ref: 'a' }] };
  const mirror = { '': { files: ['a.strm'], dirs: [] } };
  const onWrite = [];
  let readCalls = 0;
  const ad = mkAdapter({ tree, mirror, onWrite });
  ad.isFreshRemote = () => false;
  ad.readText = async () => { readCalls++; return 'http://play/a.mkv'; };
  const r = await runSync(ad, { rootRef: '/', outRoot: '/x' });
  ok(readCalls === 1 && r.stats.skipped === 1 && onWrite.length === 0,
    '签名未命中时仍读内容比对（内容一致则不写）');
}

// ⑭ verifyDirBeforePrune 必须收到「当前目录」的 ref（不是 rootRef）
//    以前传的是 rootRef：复核永远在比较根目录（必然一致）→ 子目录的清单漏项保护失效，
//    子目录里被清单漏掉的文件会被当多余真删掉 → 下一轮又写回 → 删了又写循环。
{
  const tree = {
    '/': [{ name: 'sub', isDir: true, ref: 'subRef' }],
    subRef: [{ name: 'a.mkv', isDir: false, size: 1, ref: 'a' }],
  };
  const mirror = { '': { files: [], dirs: ['sub'] }, sub: { files: ['a.strm', 'ghost.strm'], dirs: [] } };
  const gotRefs = [];
  const onRemove = [];
  const ad = mkAdapter({ tree, mirror, onRemove });
  await runSync(ad, {
    rootRef: '/', outRoot: '/x', prune: true,
    verifyDirBeforePrune: async (relDir, ref) => { gotRefs.push(ref); return true; },
  });
  ok(gotRefs.includes('subRef'), 'verify 应收到子目录自身的 ref（不是 rootRef）');
  ok(!gotRefs.includes('/'), 'verify 不应收到根 ref（根目录没有待删项）');
}

// ⑮ 同名不同扩展的视频（a.mp4 + a.mkv）都映射到 a.strm —— 只能处理一个
//    （不然两个文件交替写同一个 strm，签名永远命中不了，每轮重写）
{
  const tree = { '/': [
    { name: 'a.mp4', isDir: false, size: 100, ref: 'mp4' },
    { name: 'a.mkv', isDir: false, size: 50, ref: 'mkv' },
  ] };
  const mirror = { '': { files: [], dirs: [] } };
  const writes = [];
  const ad = mkAdapter({ tree, mirror });
  ad.isVideo = (_e, ext) => ext === '.mp4' || ext === '.mkv';   // mkAdapter 默认只认 .mkv
  ad.write = async (rel, content) => { writes.push([rel, content]); };
  await runSync(ad, { rootRef: '/', outRoot: '/x' });
  const strm = writes.filter(([r]) => r === 'a.strm');
  ok(strm.length === 1, '同名多扩展只应写一个 a.strm');
  ok(strm.length === 1 && String(strm[0][1]).includes('a.mp4'), '应保留体积较大的 a.mp4（丢弃 a.mkv）');
}

console.log(`sync-engine 自检：${pass} 通过 / ${fail} 失败`);
process.exit(fail ? 1 : 0);
