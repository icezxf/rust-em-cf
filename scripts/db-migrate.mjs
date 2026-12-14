/**
 * D1 索引/重复数据迁移（审计第四轮遗留的 6 项）。
 *
 * 默认 dry-run：只读取、只报告「会清理多少重复行、会建哪些索引」，绝不写库。
 * 加 --apply 才真正执行：清掉有害旧索引 + 建 12 个新索引（ensureSchema 不会自动建，见脚本内注释）。
 *
 * 用法（在 /tmp/rxw 下）：
 *   node scripts/db-migrate.mjs              # dry-run
 *   node scripts/db-migrate.mjs --apply      # 真正执行
 */
import { d1Query, d1Exec } from './lib/d1.mjs';

const APPLY = process.argv.includes('--apply');
const q = (v) => "'" + String(v ?? '').replace(/'/g, "''") + "'";

let problems = 0;
function report(title, rows, fixSql) {
  const n = rows.length || Number(rows[0]?.n ?? 0) || 0;
  console.log(`${n > 0 ? '⚠' : '✓'} ${title}: ${n}${rows[0]?.n !== undefined ? '' : ' 组'}`);
  if (n > 0) { problems++; console.log('    ' + fixSql); }
}

async function count(sql) {
  try { return await d1Query(sql); } catch (e) { return [{ n: -1, err: e.message }]; }
}

console.log(`=== D1 迁移 ${APPLY ? '[APPLY 模式：会写库]' : '[dry-run：只读]'} ===\n`);

// ① scrape_items：唯一键 (driver, src_id) 建在会为空的 src_id 上 —— 所有拿不到 fid 的行 (driver,'') 互相覆盖
const dupScrape = await count(`
  SELECT driver, src_id, COUNT(*) n, GROUP_CONCAT(id) ids
    FROM scrape_items GROUP BY driver, src_id HAVING n > 1 ORDER BY n DESC LIMIT 10`);
report('scrape_items 重复 (driver,src_id)', dupScrape,
  '保留每组 id 最小行，删除其余；然后把唯一索引换成 (driver,path_id,src_id)');

// ② libraries：path 无唯一约束，重复保存会建同目录两行，按 local_dir 取回任意一行
const dupLib = await count(`
  SELECT path, COUNT(*) n, GROUP_CONCAT(id) ids
    FROM libraries GROUP BY path HAVING n > 1 ORDER BY n DESC LIMIT 10`);
report('libraries 重复 path', dupLib, '保留 id 最小行，再建 UNIQUE(path)');

// ③ persons：name UNIQUE 区分大小写/空格，lower(trim(name)) 查不到/unique 失效
const dupPerson = await count(`
  SELECT lower(trim(name)) k, COUNT(*) n, GROUP_CONCAT(id) ids
    FROM persons GROUP BY k HAVING n > 1 ORDER BY n DESC LIMIT 10`);
report('persons 规范化后重名', dupPerson, '保留 id 最小行，再建 UNIQUE(lower(trim(name)))');

// ④ play_history：同一 (user,item) 多条 ended_at=0（两台设备同时播）
const dupPlay = await count(`
  SELECT user_id, item_id, COUNT(*) n
    FROM play_history WHERE ended_at = 0 GROUP BY user_id, item_id HAVING n > 1 LIMIT 10`);
report('play_history 并行进行中记录', dupPlay, '保留 id 最大行，其余关掉；再建部分唯一索引');

// ⑤ scrape_records：无 (path_id,batch_id,src_id) 唯一约束，重复跑会重复行
const dupRecords = await count(`
  SELECT path_id, batch_id, src_id, COUNT(*) n
    FROM scrape_records GROUP BY path_id, batch_id, src_id HAVING n > 1 LIMIT 10`);
report('scrape_records 重复', dupRecords, '保留 id 最小行，再建唯一索引');

// ⑥ 索引存在性
const indexes = await count(`SELECT name FROM sqlite_master WHERE type='index' AND name LIKE 'idx_%' OR name LIKE 'ux_%'`);
const have = new Set(indexes.map((x) => x.name));
const want = [
  'idx_items_lib_type_mtime', 'idx_items_mtime', 'idx_items_updated',
  'idx_items_series_type', 'idx_items_strm_path', 'idx_items_set_name',
  'ux_play_history_open', 'idx_play_cache_expires', 'idx_auth_log_ts',
  'ux_libraries_path', 'ux_persons_norm', 'ux_scrape_items_path',
  'idx_items_lib_type_title', 'idx_items_lib_mtime', 'idx_items_lib_sortname',
];
console.log('\n索引状态:');
for (const name of want) {
  const ok = have.has(name);
  if (!ok) problems++;
  console.log(`  ${ok ? '✓' : '✗'} ${name}${ok ? '' : '  ← 需要新建'}`);
}

console.log(`\n总计: ${problems} 项需要处理。`);
if (!APPLY) {
  console.log('\n（dry-run 结束，未写任何数据。确认后加 --apply 执行。）');
  process.exit(0);
}

console.log('\n=== 开始执行迁移 ===');
// 注意：ensureSchema 只在「写库失败」时才作为兼容逻辑触发；线上表都已存在，
// 所以 schema.ts 里新增的索引不会自动建 —— 必须由本脚本显式执行（全部 IF NOT EXISTS，幂等）。
const steps = [
  ['DROP INDEX IF EXISTS idx_scrape_items_src',
    '删除有害旧唯一索引 (driver,src_id) —— src_id 会为空导致元数据互相覆盖'],
  ['CREATE UNIQUE INDEX IF NOT EXISTS ux_scrape_items_path ON scrape_items (driver, path_id, src_id)', 'ux_scrape_items_path'],
  ['CREATE UNIQUE INDEX IF NOT EXISTS ux_libraries_path ON libraries(path)', 'ux_libraries_path'],
  ['CREATE UNIQUE INDEX IF NOT EXISTS ux_persons_norm ON persons(lower(trim(name)))', 'ux_persons_norm'],
  ['CREATE UNIQUE INDEX IF NOT EXISTS ux_play_history_open ON play_history(user_id, item_id) WHERE ended_at = 0', 'ux_play_history_open'],
  ['CREATE UNIQUE INDEX IF NOT EXISTS ux_scrape_records_batch ON scrape_records(path_id, batch_id, src_id)', 'ux_scrape_records_batch'],
  ['CREATE INDEX IF NOT EXISTS idx_items_lib_type_mtime ON items(library_id, type, mtime DESC)', 'idx_items_lib_type_mtime'],
  // 列表排序：面板 ORDER BY title / Emby 的 COALESCE 表达式排序（否则每次翻页排全库）
  ['CREATE INDEX IF NOT EXISTS idx_items_lib_type_title ON items(library_id, type, title)', 'idx_items_lib_type_title'],
  ['CREATE INDEX IF NOT EXISTS idx_items_lib_mtime ON items(library_id, COALESCE(mtime,0) DESC)', 'idx_items_lib_mtime'],
  ["CREATE INDEX IF NOT EXISTS idx_items_lib_sortname ON items(library_id, COALESCE(NULLIF(sort_title,''),title))", 'idx_items_lib_sortname'],
  ['CREATE INDEX IF NOT EXISTS idx_items_mtime ON items(mtime DESC)', 'idx_items_mtime'],
  ['CREATE INDEX IF NOT EXISTS idx_items_updated ON items(updated_at DESC)', 'idx_items_updated'],
  ['CREATE INDEX IF NOT EXISTS idx_items_series_type ON items(series_id, type, season_number, episode_number)', 'idx_items_series_type'],
  ['CREATE INDEX IF NOT EXISTS idx_items_strm_path ON items(strm_path)', 'idx_items_strm_path'],
  ['CREATE INDEX IF NOT EXISTS idx_items_set_name ON items(set_name)', 'idx_items_set_name'],
  ['CREATE INDEX IF NOT EXISTS idx_play_cache_expires ON play_cache(expires)', 'idx_play_cache_expires'],
  ['CREATE INDEX IF NOT EXISTS idx_auth_log_ts ON auth_log(ts)', 'idx_auth_log_ts'],
];
for (const [sql, label] of steps) {
  try {
    const n = await d1Exec(sql);
    console.log(`  ✓ ${label}（影响 ${n} 行）`);
  } catch (e) {
    console.error(`  ✗ ${label} 失败: ${e.message}`);
    console.error('    后续步骤已停止；已执行的步骤不会回滚（D1 DDL 不支持事务回滚）。');
    process.exit(1);
  }
}
console.log('\n=== 迁移完成 ===');
