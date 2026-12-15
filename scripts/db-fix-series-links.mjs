/**
 * 自愈：剧集层级 Series 的 id 与当前 stableId 算法不符导致的断链。
 *
 * 背景：提交 f1a1b63 把 id 算法从 stableId(`series:${key}`) 改成
 * stableId(`series:${lib.id}:${key}`)（加 library_id 防跨库撞 PK）。
 * upsertItem 的 ON CONFLICT(library_id,strm_path) 不更新 id → 老 Series 行保留旧 id，
 * 而新写的 Season/Episode 用新算法算 series_id/parent_id → 两者对不上：
 * Emby 里 Series.ChildCount=0、/Shows/{id}/Seasons 空、集不挂季。
 *
 * 修法（幂等）：
 *   对每个 Series 行，用当前算法重算 id；若不符、且
 *     - 没有任何子项/用户数据引用旧 id
 *     - 新 id 空闲
 *   则把该行 id 改成新 id。Season/Episode 已经引用新 id，改完即挂上。
 * 不满足条件的跳过（打印原因），绝不覆盖真实数据。
 *
 * 用法：
 *   node scripts/db-fix-series-links.mjs            # dry-run 只报告
 *   node scripts/db-fix-series-links.mjs --apply    # 真正写入
 */
import { d1Query, d1Batch } from './lib/d1.mjs';

const APPLY = process.argv.includes('--apply');
function hashStr(s) { let h = 0; for (let i = 0; i < s.length; i++) h = ((h << 5) - h + s.charCodeAt(i)) | 0; return h; }
const stableId = (key) => -Math.abs(hashStr(key)) || -1;

console.log(`=== 剧集层级 id 自愈 ${APPLY ? '[APPLY 写入]' : '[dry-run 只读]'} ===\n`);

// 同时处理 Series 和 Season（两者都受 f1a1b63 的 id 算法变更影响）
const series = await d1Query("SELECT id, library_id, strm_path, title FROM items WHERE type IN ('Series','Season')");
const statements = [];
let fixed = 0;

for (const s of series) {
  const isSeason = String(s.strm_path || '').startsWith('season:');
  // season:<key>:<季号> —— 季号在最后一段，key 含冒号路径（这里路径本身不含冒号）
  let key, want;
  if (isSeason) {
    const raw = String(s.strm_path || '').replace(/^season:/, '');
    const idx = raw.lastIndexOf(':');
    key = raw.slice(0, idx);
    const seasonNum = raw.slice(idx + 1);
    want = stableId(`season:${s.library_id}:${key}:${seasonNum}`);
  } else {
    key = String(s.strm_path || '').replace(/^series:/, '');
    want = stableId(`series:${s.library_id}:${key}`);
  }
  if (!key) continue;
  if (want === Number(s.id)) continue;   // 已是新算法，跳过

  // 安全检查：新 id 不能被占用
  const occupied = await d1Query(`SELECT COUNT(*) n FROM items WHERE id=${want}`);
  if (Number(occupied[0]?.n ?? 0) > 0) {
    console.log(`  ⚠ 跳过「${String(s.title).slice(0, 30)}」：新 id ${want} 已被占用`);
    continue;
  }
  // 季/集若还引用旧 id（旧算法），改 Series id 会断它们的父链 → 跳过让人工判断。
  // 用户数据（收藏/进度）引用旧 id 则一起迁移到新 id，避免丢失。
  const itemsRef = await d1Query(
    `SELECT COUNT(*) n FROM items WHERE series_id=${s.id} OR parent_id=${s.id}`,
  );
  if (Number(itemsRef[0]?.n ?? 0) > 0) {
    console.log(`  ⚠ 跳过「${String(s.title).slice(0, 30)}」：旧 id ${s.id} 仍被 ${itemsRef[0].n} 个季/集引用（那些还是旧算法，需人工确认）`);
    continue;
  }

  console.log(`  ✓ 「${String(s.title).slice(0, 30)}」: id ${s.id} → ${want}（库 ${s.library_id}）`);
  statements.push(`UPDATE items SET id=${want} WHERE id=${s.id} AND library_id=${s.library_id}`);
  statements.push(`UPDATE user_data SET item_id='${want}' WHERE item_id='${s.id}'`);
  statements.push(`UPDATE play_history SET item_id='${want}' WHERE item_id='${s.id}'`);
  fixed += 1;
}

if (!fixed) {
  console.log('\n没有需要修复的断链。');
  process.exit(0);
}
if (!APPLY) {
  console.log(`\n[dry-run] 将执行 ${fixed} 条修复语句。确认后加 --apply。`);
  process.exit(0);
}
await d1Batch(statements, { chunk: 40 });
console.log(`\n✓ 已修复 ${fixed} 条断链。`);
