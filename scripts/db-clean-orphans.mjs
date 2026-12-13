/**
 * 清理「孤儿数据」：user_data / play_history 里指向已不存在条目的行。
 *
 * 背景：没有外键兜底，扫描器删失效条目时不会自动清关联数据。
 * 而 Series/Season 的 id 是「路径哈希」（删了重建会复用同一个 id），
 * 孤儿会让旧的收藏/进度**静默附着**到重建后的新条目上。
 *
 * 安全规则：
 *   - 只处理「纯数字 id」（item_id GLOB '[0-9-]*'）
 *   - 保护虚拟 id：person_*（收藏演员）、studio_*（收藏工作室）
 *   - boxset_favorites 不动（它的 boxset_id 永远是 boxset_<hash>，不会成孤儿）
 *
 * 用法：
 *   node scripts/db-clean-orphans.mjs            # dry-run：只报告
 *   node scripts/db-clean-orphans.mjs --apply    # 真正删除
 */
import { d1Query, d1Exec } from './lib/d1.mjs';

const APPLY = process.argv.includes('--apply');
const REAL = "item_id GLOB '[0-9-]*' AND item_id <> '' AND item_id NOT LIKE 'person_%' AND item_id NOT LIKE 'studio_%'";
const NOT_EXIST = (t) => `NOT EXISTS (SELECT 1 FROM items i WHERE CAST(i.id AS TEXT) = ${t}.item_id)`;

const targets = [
  ['user_data', 'user_data'],
  ['play_history', 'play_history'],
];

console.log(`=== 孤儿数据清理 ${APPLY ? '[APPLY 写入]' : '[dry-run 只读]'} ===\n`);
let total = 0;
for (const [label, table] of targets) {
  const rows = await d1Query(`SELECT COUNT(*) n FROM ${table} WHERE ${REAL} AND ${NOT_EXIST(table)}`);
  const n = Number(rows[0]?.n ?? 0);
  total += n;
  console.log(`  ${label.padEnd(14)} 孤儿 ${n} 行`);
  if (n) {
    const sample = await d1Query(
      `SELECT user_id, item_id FROM ${table} WHERE ${REAL} AND ${NOT_EXIST(table)} LIMIT 5`,
    );
    sample.forEach((r) => console.log(`      user=${r.user_id} item_id=${r.item_id}`));
  }
}

// 顺便报告一下「垃圾 id」（非数字、非虚拟前缀），但不自动删——可能是别的功能在用
const junk = await d1Query(
  "SELECT item_id, COUNT(*) n FROM user_data WHERE item_id NOT GLOB '[0-9-]*' AND item_id NOT LIKE 'person_%' AND item_id NOT LIKE 'studio_%' GROUP BY item_id LIMIT 5",
);
if (junk.length) {
  console.log('\n  可疑非数字 id（不自动删，请人工确认）:');
  junk.forEach((r) => console.log(`      item_id=${JSON.stringify(r.item_id)} × ${r.n}`));
}

console.log(`\n合计待清理 ${total} 行。`);
if (!APPLY) {
  console.log('（dry-run 结束，未写任何数据。确认后加 --apply）');
  process.exit(0);
}

console.log('\n执行删除…');
for (const [label, table] of targets) {
  const n = await d1Exec(`DELETE FROM ${table} WHERE ${REAL} AND ${NOT_EXIST(table)}`);
  console.log(`  ✓ ${label} 删除 ${n} 行`);
}

const after = await d1Query(
  `SELECT (SELECT COUNT(*) FROM user_data WHERE ${REAL} AND ${NOT_EXIST('user_data')}) +
          (SELECT COUNT(*) FROM play_history WHERE ${REAL} AND ${NOT_EXIST('play_history')}) AS n`,
);
console.log(`\n复核：剩余孤儿 ${after[0]?.n ?? '?'} 行`);
