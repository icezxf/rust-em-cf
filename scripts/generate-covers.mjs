#!/usr/bin/env node
/**
 * 独立封面生成脚本（一键生成，不进 scan）
 *
 * 与历史 covers.mjs 同款样式（A 方案，横拼/2×2，无文字）：
 *  - 媒体库：最多 3 张海报横拼 1200×600
 *  - 类型/标签/合集：最多 4 张拼 2×2（800×1200），≤3 张横拼
 *  - 单元格 400×600，JPEG 质量 75，只取顶层 Movie/Series 海报
 *
 * 数据源与产物都在「面板设置的媒体根」内（当前 OneDrive strmcf）：
 *  - 源图：items.poster（如 strm/115/.../poster.jpg）→ 去掉 strm/ 前缀从媒体根树读
 *  - 产物：媒体根 covers/<key>.jpg + .hash
 *  - keys：写回 D1 covers 表，供 Worker DTO 判断是否给客户端图片 tag
 *
 * 触发：GitHub Actions workflow_dispatch（covers.yml），不干扰 scan。
 * 环境：CF_D1_* / CLOUDFLARE_* + 面板媒体根（MEDIA_BACKEND/MEDIA_ROOT 或 library_root）。
 */
import crypto from 'node:crypto';
import { d1Query, d1Exec, d1Batch, getSetting } from './lib/d1.mjs';
import { openTreeAsync, resolveMedia } from './lib/tree.mjs';

const CELL_W = 400, CELL_H = 600, QUALITY = 75;
const MAX_LIB = 3, MAX_FACET = 4;
const COVERS_DIR = 'covers';

export function sanitizeName(name) {
  return String(name).replace(/[\\/:*?"<>|]/g, '_').trim();
}

/** 收集拼接任务：key -> { kind, paths } */
export function collectCoverJobs(items) {
  const jobs = new Map();
  const push = (key, kind, poster, max) => {
    if (!poster) return;
    if (!jobs.has(key)) jobs.set(key, { kind, paths: [] });
    const j = jobs.get(key);
    if (j.paths.length < max && !j.paths.includes(poster)) j.paths.push(poster);
  };
  const split = (v) => String(v || '').split(' / ').map((x) => x.trim()).filter(Boolean);
  for (const it of items) {
    if (!/^(Movie|Series)$/i.test(String(it.type || ''))) continue;
    if (!it.poster) continue;
    if (it.library_id != null) push(`lib_${it.library_id}`, 'lib', it.poster, MAX_LIB);
    for (const g of split(it.genres)) {
      push(`genre_${sanitizeName(g)}`, 'facet', it.poster, MAX_FACET);
      if (it.library_id != null) push(`genre_${sanitizeName(`l${it.library_id}_${g}`)}`, 'facet', it.poster, MAX_FACET);
    }
    for (const t of split(it.tags)) {
      push(`tag_${sanitizeName(t)}`, 'facet', it.poster, MAX_FACET);
      if (it.library_id != null) push(`tag_${sanitizeName(`l${it.library_id}_${t}`)}`, 'facet', it.poster, MAX_FACET);
    }
    // 与 API boxsetId(name) 完全一致：boxset_<sha256>
    for (const b of split(it.set_name)) {
      const h = crypto.createHash('sha256').update(b.trim()).digest('hex');
      push(`boxset_${h}`, 'facet', it.poster, MAX_FACET);
    }
  }
  return jobs;
}

/** items.poster（strm/...）→ 媒体根内相对路径 */
export function posterTreeRel(p) {
  let rel = String(p || '').replace(/^strm\//, '').replace(/^\/+/, '');
  // strm/onedrive/strmcf/... 这种：面板根就是 strmcf，去掉 onedrive/strmcf 前缀
  if (rel.startsWith('onedrive/strmcf/')) rel = rel.slice('onedrive/strmcf/'.length);
  return rel;
}

async function prepareLayer(sharp, imgBuf, x, y, w, h) {
  const input = await sharp(imgBuf)
    .resize(w, h, { fit: 'cover', position: 'centre' })
    .toFormat('jpeg', { quality: QUALITY })
    .toBuffer();
  return { input, left: x, top: y };
}

/** 生成所有封面到媒体树 covers/，返回统计 */
export async function generateCovers(items, { tree, dir = COVERS_DIR } = {}) {
  if (!tree || typeof tree.write !== 'function') {
    console.log('[covers] 没有可写的媒体树，跳过');
    return { generated: 0, skipped: 0, failed: 0, keys: [] };
  }
  let sharp;
  try { sharp = (await import('sharp')).default; }
  catch { console.log('[covers] 未安装 sharp，跳过'); return { generated: 0, skipped: 0, failed: 0, keys: [] }; }

  const jobs = collectCoverJobs(items);
  const posterCache = new Map();
  const readFails = [];
  const UA = 'Mozilla/5.0 (Linux; Android 13; SM-S918B) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Mobile Safari/537.36';
  /** 取一张源图：https 外链直接下载（VR/AV 库的海报是 theporndb 等外链），
   *  其余走媒体根树（items.poster 形如 strm/115/...）。结果进内存缓存。 */
  const loadPoster = async (p) => {
    if (posterCache.has(p)) return posterCache.get(p);
    let buf = null;
    try {
      if (/^https?:\/\//i.test(p)) {
        const u = new URL(p);
        const r = await fetch(p, {
          headers: { 'User-Agent': UA, 'Accept': 'image/*', 'Referer': u.origin + '/' },
          signal: AbortSignal.timeout(20000),
        });
        if (r.ok) buf = Buffer.from(await r.arrayBuffer());
      } else {
        buf = await tree.read(posterTreeRel(p));
      }
    } catch { buf = null; }
    if (!buf) readFails.push(p);
    posterCache.set(p, buf);
    return buf;
  };

  let generated = 0, skipped = 0, failed = 0;
  const written = [];
  const generatedKeys = new Set();
  const processJob = async (key, job) => {
    const relJpg = `${dir}/${key}.jpg`;
    const relHash = `${dir}/${key}.hash`;
    const hash = job.paths.join('|');
    try {
      const prev = await tree.read(relHash);
      if (prev && prev.toString('utf8') === hash) { skipped++; written.push(key); return; }
    } catch { /* 重新生成 */ }

    const pairs = [];
    for (const p of job.paths) {
      const buf = await loadPoster(p);   // 已缓存的几乎零成本
      if (buf) pairs.push(buf);
    }
    if (!pairs.length) return;

    try {
      let canvasW, canvasH, layout;
      if (job.kind === 'lib') {
        const n = Math.min(pairs.length, MAX_LIB);
        canvasW = CELL_W * n; canvasH = CELL_H;
        layout = pairs.slice(0, n).map((buf, i) => ({ buf, x: i * CELL_W, y: 0 }));
      } else {
        const n = Math.min(pairs.length, MAX_FACET);
        if (n <= 3) {
          canvasW = CELL_W * n; canvasH = CELL_H;
          layout = pairs.slice(0, n).map((buf, i) => ({ buf, x: i * CELL_W, y: 0 }));
        } else {
          canvasW = CELL_W * 2; canvasH = CELL_H * 2;
          layout = [
            { buf: pairs[0], x: 0, y: 0 }, { buf: pairs[1], x: CELL_W, y: 0 },
            { buf: pairs[2], x: 0, y: CELL_H }, { buf: pairs[3], x: CELL_W, y: CELL_H },
          ];
        }
      }
      const layers = await Promise.all(layout.map((c) => prepareLayer(sharp, c.buf, c.x, c.y, CELL_W, CELL_H)));
      const out = await sharp({
        create: { width: canvasW, height: canvasH, channels: 3, background: { r: 20, g: 20, b: 20 } },
      }).composite(layers).jpeg({ quality: QUALITY }).toBuffer();
      await tree.write(relJpg, out);
      await tree.write(relHash, Buffer.from(hash, 'utf8'));
      written.push(key);
      generatedKeys.add(key);
      generated++;
    } catch (e) {
      failed++;
      console.warn(`[covers] 生成失败 ${key}: ${e.message}`);
    }
  };

  // 并发处理 job：串行 1781 个封面要 23 分钟（接近 25 分钟超时），并发 6 路写 OneDrive
  const entries = [...jobs.entries()];
  let cursor = 0;
  const worker = async () => {
    while (cursor < entries.length) {
      const [key, job] = entries[cursor++];
      await processJob(key, job);
    }
  };
  await Promise.all(Array.from({ length: Math.min(6, entries.length) }, worker));

  const allKeys = [...new Set(written)];
  console.log(`[covers] 生成 ${generated}，跳过 ${skipped}，失败 ${failed}，可用 ${allKeys.length}，源图读不到 ${readFails.length}`);
  if (readFails.length) console.log('[covers] 读不到的源图样例:', readFails.slice(0, 5));
  return { generated, skipped, failed, keys: allKeys, generatedKeys: [...generatedKeys] };
}

/** 从 D1 查顶层有海报条目 + 建树 */
export async function main() {
  // 媒体根：优先环境变量（Actions 注入），否则读面板 library_root
  const env = { ...process.env };
  if (!env.MEDIA_BACKEND && !env.MEDIA_ROOT) {
    try {
      const lr = await getSetting('library_root');
      const cfg = typeof lr === 'string' ? JSON.parse(lr) : lr;
      if (cfg && cfg.backend) { env.MEDIA_BACKEND = cfg.backend; env.MEDIA_ROOT = cfg.root || ''; }
    } catch { /* 用默认 */ }
  }
  const media = resolveMedia(env);
  console.log(`[covers] 媒体根后端=${media.backend} root=${media.root || '(盘根)'}`);
  const tree = await openTreeAsync({ env });

  // 只取顶层有海报的条目；按 updated_at 倒序（=最近同步的片优先）：
  // 库内容变化（新片进来）时，选样的前 N 张会变 → hash 变 → 封面重算（原来按 D1 无序
  // 返回的前 N 张，新片永远进不了选样，点「生成封面」也不会变）。
  const rows = await d1Query(
    "SELECT id, type, poster, genres, tags, set_name, library_id, updated_at FROM items " +
    "WHERE poster IS NOT NULL AND poster != '' AND type IN ('Movie','Series') " +
    "ORDER BY COALESCE(updated_at, 0) DESC, id DESC",
  );
  const items = Array.isArray(rows) ? rows : (rows?.results || []);
  console.log(`[covers] 顶层海报条目 ${items.length}`);
  const result = await generateCovers(items, { tree, dir: COVERS_DIR });

  // 写回 D1 covers 表：重建 keys + 清理媒体树里失效的封面
  const keep = new Set(result.keys.map((k) => String(k)));
  try {
    const ents = await tree.list(COVERS_DIR).catch(() => []);
    for (const e of ents) {
      if (e.dir) continue;
      const base = String(e.name || '').replace(/\.(jpg|hash)$/i, '');
      if (base && !keep.has(base)) { try { await tree.remove(`${COVERS_DIR}/${e.name}`); } catch {} }
    }
  } catch { /* 清理失败不阻塞 */ }

  // mtime 作为封面版本（DTO tag / Worker 缓存键带它）：只有真正重画的 key 才更新，
  // 跳过的保留原值，避免每次跑完所有封面 tag 都变、客户端白白重新下载。
  const prevRows = await d1Query("SELECT key, mtime FROM covers").catch(() => []);
  const prevMtime = new Map((prevRows || []).map((r) => [String(r.key), Number(r.mtime) || 0]));
  const generatedSet = new Set(result.generatedKeys || []);
  const now = Math.floor(Date.now() / 1000);
  const esc = (s) => String(s).replace(/'/g, "''");
  const statements = ['CREATE TABLE IF NOT EXISTS covers (key TEXT PRIMARY KEY, mtime INTEGER DEFAULT 0)', 'DELETE FROM covers'];
  for (const k of result.keys) {
    const mt = generatedSet.has(k) ? now : (prevMtime.get(String(k)) ?? now);
    statements.push(`INSERT OR REPLACE INTO covers (key, mtime) VALUES ('${esc(k)}', ${mt})`);
  }
  await d1Batch(statements, { chunk: 40 });
  console.log(`[covers] D1 covers 表已更新（${result.keys.length} keys）`);
  return result;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().then((r) => {
    console.log(`[covers] 完成：生成 ${r.generated} / 跳过 ${r.skipped} / 失败 ${r.failed}`);
    process.exit(r.failed ? 1 : 0);
  }).catch((e) => { console.error('[covers] 失败:', e); process.exit(1); });
}
