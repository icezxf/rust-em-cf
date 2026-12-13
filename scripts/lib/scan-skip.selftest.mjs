/** scan-skip 自检：增量跳过判定的正确性（这是"变化会不会被永久漏掉"的唯一闸门） */
import { canSkipItem } from './scan-skip.mjs';

let pass = 0, fail = 0;
const ok = (cond, msg) => { if (cond) { pass++; } else { fail++; console.log(`FAIL: ${msg}`); } };

const base = { full: false, old: { type: 'Movie', mtime: 100, url: 'http://a', parts: 0 }, mtime: 100, curUrl: 'http://a', miStale: false, partsCount: 1 };

// ① 完全没变化 → 跳过
ok(canSkipItem(base) === true, '无变化应跳过');

// ② Mtime 没变但播放地址变了 → 必须重扫（同步重新签链、换 CDN 的场景）
ok(canSkipItem({ ...base, curUrl: 'http://b' }) === false, 'URL 变了必须重扫');

// ③ mtime 变大 → 重扫
ok(canSkipItem({ ...base, mtime: 200 }) === false, 'mtime 变新必须重扫');

// ④ 库里没有这条 → 重扫
ok(canSkipItem({ ...base, old: null }) === false, '新条目必须扫');

// ⑤ 全量模式一律不跳过
ok(canSkipItem({ ...base, full: true }) === false, '全量模式不跳过');

// ⑥ Series/Season 不参与跳过（它们的 strm_path 不是真实文件）
ok(canSkipItem({ ...base, old: { ...base.old, type: 'Series' } }) === false, 'Series 不跳过');
ok(canSkipItem({ ...base, old: { ...base.old, type: 'Season' } }) === false, 'Season 不跳过');

// ⑦ 旁挂新增（mediainfo 有了但库里 media_streams 空）→ 重扫
ok(canSkipItem({ ...base, miStale: true }) === false, 'mediainfo 变新必须重扫');

// ⑧ 多分片条目不跳过
ok(canSkipItem({ ...base, partsCount: 2 }) === false, '多分片不跳过');

// ⑨ 旧行 url 为空（历史数据）→ 重扫一次以自愈
ok(canSkipItem({ ...base, old: { ...base.old, url: '' } }) === false, '旧行无 url 应重扫自愈');

// ⑩ parts 数量与当前不一致 → 重扫
ok(canSkipItem({ ...base, old: { ...base.old, parts: 2 }, partsCount: 1 }) === false, 'parts 数不一致应重扫');

console.log(`scan-skip 自检：${pass} 通过 / ${fail} 失败`);
process.exit(fail ? 1 : 0);
