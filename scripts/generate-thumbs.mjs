#!/usr/bin/env node
/**
 * 独立缩略图生成脚本（一键生成，不进 scan，不碰网盘）
 *
 * 不动现有刮削/结构：从 D1 读所有有图的条目 + 演员头像，
 * 从面板媒体根读源图，用 sharp 缩放到「长边 600、保持原比例、quality 90」，
 * 写到媒体根 thumb/<key>.jpg，keys 写回 D1 thumbs 表。
 *
 * Worker 收到 maxWidth<=600 && maxHeight<=600 的图片请求时优先返回 thumb/<key>.jpg，
 * 大图/详情页仍返回原图（清晰度不变）。800+ 的大图请求走原图。
 *
 * 触发：media-images.yml（一键合并生成封面+缩略图）；也可单独 workflow_dispatch。
 */
import crypto from 'node:crypto';
import { d1Query, d1Batch, getSetting } from './lib/d1.mjs';
import { openTreeAsync, resolveMedia } from './lib/tree.mjs';
import { posterTreeRel } from './generate-covers.mjs';

const LONG_EDGE = 600;
const QUALITY = 90;
export const THUMBS_DIR = 'thumb';
const UA = 'Mozilla/5.0 (Linux; Android 13; SM-S918B) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Mobile Safari/537.36';

/** 收集缩略图任务：key -> 源图路径（或 URL）。
 *  key 必须与图片接口 rawId 一致，Worker 才能按 id 找到 thumb/<key>.jpg。 */
export function collectThumbJobs(items, persons) {
  const jobs = new Map();
  const push = (key, p) => {
    if (!key || !p) return;
    if (!jobs.has(key)) jobs.set(key, p);
  };
  for (const it of items) {
    const id = String(it.id);
    // 单集 Primary 用 poster || thumb_path（与 itemDto / images.ts 一致）
    const src = it.poster || (it.type === 'Episode' ? it.thumb_path : '') || '';
    push(id, src);
  }
  for (const p of persons) {
    // 演员头像：图片接口用的是 person_h_<hex>，这里直接取 id 字段
    if (!p.id || !p.thumb) continue;
    push(String(p.id), p.thumb);
  }
  return jobs;
}

async function loadSource(p, tree, media, cache) {
  if (cache.has(p)) return cache.get(p);
  let buf = null;
  try {
    if (/^https?:\/\//i.test(p)) {
      let u;
      try { u = new URL(p); } catch { cache.set(p, null); return null; }
      const r = await fetch(p, {
        headers: { 'User-Agent': UA, 'Accept': 'image/*', 'Referer': u.origin + '/' },
        signal: AbortSignal.timeout(20000),
      });
      if (r.ok) buf = Buffer.from(await r.arrayBuffer());
    } else {
      buf = await tree.read(posterTreeRel(p, media.backend, media.root));
    }
  } catch { buf = null; }
  cache.set(p, buf);
  return buf;
}

export async function generateThumbs(items, persons, { tree, media, dir = THUMBS_DIR, imageCache = null } = {}) {
  let sharp;
  try { sharp = (await import('sharp')).default; }
  catch { console.log('[thumbs] 未安装 sharp，跳过'); return { generated: 0, skipped: 0, failed: 0, keys: [] }; }

  const jobs = collectThumbJobs(items, persons);
  const cache = imageCache || new Map();
  const readFails = [];
  let generated = 0, skipped = 0, failed = 0;
  const written = [];
  const generatedKeys = new Set();
  const entries = [...jobs.entries()];
  let cursor = 0;

  const worker = async () => {
    while (cursor < entries.length) {
      const [key, src] = entries[cursor++];
      const relJpg = `${dir}/${key}.jpg`;
      const relHash = `${dir}/${key}.hash`;
      const hash = `${LONG_EDGE}|${src}`;
      // hash 命中且文件已生成 → 跳过
      try {
        const prev = await tree.read(relHash);
        if (prev && prev.toString('utf8') === hash && await tree.read(relJpg)) {
          skipped++; written.push(key); continue;
        }
      } catch { /* 重新生成 */ }

      const buf = await loadSource(src, tree, media, cache);
      if (!buf) { readFails.push(src); continue; }
      try {
        const meta = await sharp(buf).metadata();
        const w = meta.width || 0, h = meta.height || 0;
        if (!w || !h) throw new Error('无法读取图片尺寸');
        const scale = Math.min(1, LONG_EDGE / Math.max(w, h));
        const tw = Math.max(1, Math.round(w * scale));
        const th = Math.max(1, Math.round(h * scale));
        const out = await sharp(buf).resize(tw, th, { fit: 'fill' }).jpeg({ quality: QUALITY }).toBuffer();
        await tree.write(relJpg, out);
        await tree.write(relHash, Buffer.from(hash, 'utf8'));
        written.push(key); generatedKeys.add(key); generated++;
      } catch (e) {
        failed++;
        console.warn(`[thumbs] 生成失败 ${key}: ${e.message}`);
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(6, entries.length) }, worker));

  const allKeys = [...new Set(written)];
  console.log(`[thumbs] 生成 ${generated}，跳过 ${skipped}，失败 ${failed}，可用 ${allKeys.length}，读不到 ${readFails.length}`);
  if (readFails.length) console.log('[thumbs] 读不到样例:', readFails.slice(0, 5));
  return { generated, skipped, failed, keys: allKeys, generatedKeys: [...generatedKeys] };
}

export async function main() {
  const env = { ...process.env };
  if (!env.MEDIA_BACKEND && !env.MEDIA_ROOT) {
    try {
      const lr = await getSetting('library_root');
      const cfg = typeof lr === 'string' ? JSON.parse(lr) : lr;
      if (cfg && cfg.backend) { env.MEDIA_BACKEND = cfg.backend; env.MEDIA_ROOT = cfg.root || ''; }
    } catch { /* 默认 */ }
  }
  const media = resolveMedia(env);
  console.log(`[thumbs] 媒体根 backend=${media.backend} root=${media.root || '(盘根)'}`);
  const tree = await openTreeAsync({ env });

  const items = await d1Query(
    "SELECT id, type, poster, thumb_path FROM items " +
    "WHERE (poster IS NOT NULL AND poster != '') OR (thumb_path IS NOT NULL AND thumb_path != '')",
  ).catch(() => []);
  const persons = await d1Query(
    "SELECT id, thumb FROM persons WHERE thumb IS NOT NULL AND thumb != ''",
  ).catch(() => []);
  console.log(`[thumbs] 条目 ${items.length}，演员 ${persons.length}`);

  const result = await generateThumbs(items, persons, { tree, media });

  // 清理已失效的缩略图（key 不在本次可用集合里）——参考 covers，注意 tree.list 已分页
  try {
    const keep = new Set(result.keys.map(String));
    const ents = await tree.list(THUMBS_DIR).catch(() => []);
    for (const e of ents) {
      if (e.dir) continue;
      const base = String(e.name).replace(/\.(jpg|hash)$/i, '');
      if (base && !keep.has(base)) { try { await tree.remove(`${THUMBS_DIR}/${e.name}`); } catch {} }
    }
  } catch { /* 清理失败不阻塞 */ }

  // 写回 D1 thumbs 表（key -> mtime，只有真正重画的更新 mtime）
  const prevRows = await d1Query("SELECT key, mtime FROM thumbs").catch(() => []);
  const prevMtime = new Map((prevRows || []).map((r) => [String(r.key), Number(r.mtime) || 0]));
  const generatedSet = new Set(result.generatedKeys || []);
  const now = Math.floor(Date.now() / 1000);
  const esc = (s) => String(s).replace(/'/g, "''");
  // 增量 diff：只写变化的行，不再每次全删全插（之前每天 ~1507 行写入）。
  const statements = [];
  const targetKeys = new Set(result.keys.map(String));
  const delKeys = [...prevMtime.keys()].filter((k) => !targetKeys.has(k));
  for (let i = 0; i < delKeys.length; i += 200) {
    const chunk = delKeys.slice(i, i + 200).map((k) => `'${esc(k)}'`).join(',');
    if (chunk) statements.push(`DELETE FROM thumbs WHERE key IN (${chunk})`);
  }
  let changed = 0;
  for (const k of result.keys) {
    const mt = generatedSet.has(k) ? now : (prevMtime.get(String(k)) ?? now);
    if (prevMtime.get(String(k)) === mt) continue;
    statements.push(`INSERT OR REPLACE INTO thumbs (key, mtime) VALUES ('${esc(k)}', ${mt})`);
    changed++;
  }
  if (statements.length) await d1Batch(statements, { chunk: 40 });
  console.log(`[thumbs] D1 thumbs 增量更新（${result.keys.length} keys，删 ${delKeys.length}，写 ${changed}）`);
  return result;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().then((r) => {
    console.log(`[thumbs] 完成：生成 ${r.generated} / 跳过 ${r.skipped} / 失败 ${r.failed}`);
    process.exit(r.failed ? 1 : 0);
  }).catch((e) => { console.error('[thumbs] 失败:', e); process.exit(1); });
}
