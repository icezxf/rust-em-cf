#!/usr/bin/env node
/**
 * 合并生成封面 + 缩略图：一次打开媒体树、共享源图读取缓存。
 * 两个独立脚本（generate-covers / generate-thumbs）仍保留，供单跑/兼容。
 * 本脚本复用其导出的 generateCovers / generateThumbs，缓存用同一个 imageCache，
 * 避免同一张海报读两次 Graph API。
 */
import crypto from 'node:crypto';
import { d1Query, d1Batch, getSetting } from './lib/d1.mjs';
import { openTreeAsync, resolveMedia } from './lib/tree.mjs';
import { generateCovers, COVERS_DIR } from './generate-covers.mjs';
import { generateThumbs, THUMBS_DIR } from './generate-thumbs.mjs';

const esc = (s) => String(s).replace(/'/g, "''");

async function initMedia() {
  const env = { ...process.env };
  if (!env.MEDIA_BACKEND && !env.MEDIA_ROOT) {
    try {
      const lr = await getSetting('library_root');
      const cfg = typeof lr === 'string' ? JSON.parse(lr) : lr;
      if (cfg && cfg.backend) { env.MEDIA_BACKEND = cfg.backend; env.MEDIA_ROOT = cfg.root || ''; }
    } catch { /* 默认 */ }
  }
  const media = resolveMedia(env);
  const tree = await openTreeAsync({ env });
  console.log(`[media] 后端=${media.backend} root=${media.root || '(盘根)'}`);
  return { env, media, tree };
}

/** 清理媒体树目录里不在 keep 集合里的文件（jpg/hash） */
async function prune(tree, dir, keep) {
  try {
    for (const e of await tree.list(dir).catch(() => [])) {
      if (e.dir) continue;
      const base = String(e.name || '').replace(/\.(jpg|hash)$/i, '');
      const key = base.replace(/_[0-9a-f]{12}$/i, ''); // 兼容 key_hash.jpg 命名
      if (key && !keep.has(key)) { try { await tree.remove(`${dir}/${e.name}`); } catch {} }
    }
  } catch { /* 清理失败不阻塞 */ }
}

/** 写版本表：只有真正重画的 key 更新 mtime，跳过的保留原值 */
async function writeVersions(table, keys, generatedSet) {
  const prevRows = await d1Query(`SELECT key, mtime FROM ${table}`).catch(() => []);
  const prevMtime = new Map((prevRows || []).map((r) => [String(r.key), Number(r.mtime) || 0]));
  const now = Math.floor(Date.now() / 1000);
  const ddl = table === 'covers'
    ? 'CREATE TABLE IF NOT EXISTS covers (key TEXT PRIMARY KEY, mtime INTEGER DEFAULT 0)'
    : "CREATE TABLE IF NOT EXISTS thumbs (key TEXT PRIMARY KEY, filename TEXT DEFAULT '', mtime INTEGER DEFAULT 0)";
  const statements = [ddl, `DELETE FROM ${table}`];
  for (const k of keys) {
    const mt = generatedSet.has(String(k)) ? now : (prevMtime.get(String(k)) ?? now);
    statements.push(`INSERT OR REPLACE INTO ${table} (key, mtime) VALUES ('${esc(k)}', ${mt})`);
  }
  await d1Batch(statements, { chunk: 40 });
  console.log(`[media] ${table} 表已更新（${keys.length} keys）`);
}

export async function main() {
  const { media, tree } = await initMedia();
  const imageCache = new Map();   // ★ 封面与缩略图共享：同一张源图只读一次

  // ---- 封面 ----
  const coverRows = await d1Query(
    "SELECT id, type, poster, genres, tags, set_name, library_id, updated_at FROM items " +
    "WHERE poster IS NOT NULL AND poster != '' AND type IN ('Movie','Series') " +
    "ORDER BY COALESCE(updated_at, 0) DESC, id DESC",
  );
  const coverItems = Array.isArray(coverRows) ? coverRows : (coverRows?.results || []);
  const titleCtx = { libs: new Map(), boxNames: new Map() };
  try {
    for (const l of (await d1Query("SELECT id, name, type FROM libraries")) || []) {
      titleCtx.libs.set(Number(l.id), { name: l.name, type: l.type });
    }
  } catch { /* 无标题也能生成 */ }
  for (const it of coverItems) {
    for (const b of String(it.set_name || '').split(' / ').map((x) => x.trim()).filter(Boolean)) {
      titleCtx.boxNames.set(crypto.createHash('sha256').update(b).digest('hex'), b);
    }
  }
  const coverRes = await generateCovers(coverItems, { tree, dir: COVERS_DIR, titleCtx, media, imageCache });
  await prune(tree, COVERS_DIR, new Set(coverRes.keys.map(String)));
  await writeVersions('covers', coverRes.keys, new Set(coverRes.generatedKeys || []));

  // ---- 缩略图 ----
  const thumbItems = await d1Query(
    "SELECT id, type, poster, thumb_path FROM items " +
    "WHERE (poster IS NOT NULL AND poster != '') OR (thumb_path IS NOT NULL AND thumb_path != '')",
  );
  const persons = await d1Query("SELECT id, thumb FROM persons WHERE thumb IS NOT NULL AND thumb != ''").catch(() => []);
  const thumbRes = await generateThumbs(thumbItems, persons, { tree, media, dir: THUMBS_DIR, imageCache });
  await prune(tree, THUMBS_DIR, new Set(thumbRes.keys.map(String)));
  // 缩略图 filename 列：本脚本用固定 <key>.jpg 命名（generate-thumbs 内部 filename map）
  const prevRows = await d1Query("SELECT key, mtime, filename FROM thumbs").catch(() => []);
  const prevByKey = new Map((prevRows || []).map((r) => [String(r.key), r]));
  const now = Math.floor(Date.now() / 1000);
  const genSet = new Set(thumbRes.generatedKeys || []);
  const stmts = ["CREATE TABLE IF NOT EXISTS thumbs (key TEXT PRIMARY KEY, filename TEXT DEFAULT '', mtime INTEGER DEFAULT 0)", "DELETE FROM thumbs"];
  try { await d1Query("SELECT filename FROM thumbs LIMIT 1"); } catch { stmts.push("ALTER TABLE thumbs ADD COLUMN filename TEXT DEFAULT ''"); }
  for (const k of thumbRes.keys) {
    const prev = prevByKey.get(String(k));
    const mt = genSet.has(String(k)) ? now : (Number(prev?.mtime) || now);
    const fn = thumbRes.filenames?.get(String(k)) || prev?.filename || `${k}.jpg`;
    stmts.push(`INSERT OR REPLACE INTO thumbs (key, filename, mtime) VALUES ('${esc(k)}', '${esc(fn)}', ${mt})`);
  }
  await d1Batch(stmts, { chunk: 40 });

  console.log(`[media] 完成：封面 生成${coverRes.generated}/跳过${coverRes.skipped}；缩略图 生成${thumbRes.generated}/跳过${thumbRes.skipped}；共享缓存 ${imageCache.size} 张`);
  return { coverRes, thumbRes };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().then(() => process.exit(0)).catch((e) => { console.error('[media] 失败:', e); process.exit(1); });
}
