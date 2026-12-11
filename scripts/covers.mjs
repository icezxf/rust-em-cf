#!/usr/bin/env node
/**
 * 拼接封面生成（对齐 rust-em covers.rs）
 *
 * 规则：
 *  - 媒体库：取 3 张海报横向拼成 1200×600
 *  - 类型/标签/合集：取 4 张海报拼 2×2（800×1200），不足 3 张则横向拼接
 *  - 单元格 400×600，JPEG 质量 75
 *  - 只使用顶层条目（Movie/Series）的海报，Season/Episode 不参与
 *
 * 输出：**媒体树** covers/{lib_N,genre_xxx,tag_xxx,boxset_xxx}.jpg
 *      （以前写仓库 meta/covers，媒体树搬到 OneDrive 后跟着挪过去）
 * 类型/标签同时生成库内版本 genre_l{lib}_{名}.jpg，避免跨库混图。
 */
import crypto from 'node:crypto';

const CELL_W = 400;
const CELL_H = 600;
const QUALITY = 75;
const MAX_LIB = 3;   // 媒体库最多 3 张横拼
const MAX_FACET = 4; // 类型/标签/合集最多 4 张

export function sanitizeName(name) {
  return String(name).replace(/[\\/:*?"<>|]/g, '_').trim();
}

/** 从条目列表收集拼接任务（items: {libraryId, type, poster, genres, tags, setName}[]） */
export function collectCoverJobs(items) {
  const jobs = new Map(); // key -> { kind: 'lib'|'facet', paths: string[] }
  const isTopLevel = (t) => !/^(Season|Episode)$/i.test(String(t || ''));
  const push = (key, kind, poster, max) => {
    if (!poster) return;
    if (!jobs.has(key)) jobs.set(key, { kind, paths: [] });
    const j = jobs.get(key);
    if (j.paths.length < max && !j.paths.includes(poster)) j.paths.push(poster);
  };
  const split = (v) => String(v || '').split(' / ').map((x) => x.trim()).filter(Boolean);

  for (const it of items) {
    if (!isTopLevel(it.type)) continue;
    if (!it.poster) continue;
    // 媒体库封面
    if (it.libraryId != null) push(`lib_${it.libraryId}`, 'lib', it.poster, MAX_LIB);
    // 类型 / 标签（全局 + 库内）
    for (const g of split(it.genres)) {
      push(`genre_${sanitizeName(g)}`, 'facet', it.poster, MAX_FACET);
      if (it.libraryId != null) push(`genre_${sanitizeName(`l${it.libraryId}_${g}`)}`, 'facet', it.poster, MAX_FACET);
    }
    for (const t of split(it.tags)) {
      push(`tag_${sanitizeName(t)}`, 'facet', it.poster, MAX_FACET);
      if (it.libraryId != null) push(`tag_${sanitizeName(`l${it.libraryId}_${t}`)}`, 'facet', it.poster, MAX_FACET);
    }
    // 与 API 的 boxsetId(name) 完全一致：boxset_<sha256 hex>
    // （之前用 sanitizeName 生成 boxset_<剧名>，和 API 请求的 boxset_<hash> 对不上，封面永远 404）
    for (const b of split(it.setName)) {
      const h = crypto.createHash('sha256').update(b.trim()).digest('hex');
      push(`boxset_${h}`, 'facet', it.poster, MAX_FACET);
    }
  }
  return jobs;
}

/** 预处理一张图到指定尺寸（cover 裁剪，居中），返回 layer 对象 */
async function prepareLayer(sharp, imgBuf, x, y, w, h) {
  const input = await sharp(imgBuf)
    .resize(w, h, { fit: 'cover', position: 'centre' })
    .toFormat('jpeg', { quality: QUALITY })
    .toBuffer();
  return { input, left: x, top: y };
}

/**
 * 生成所有封面到 outDir；返回 { generated, skipped, failed }
 * 已存在且源图未变的跳过（用 .hash 记录）
 */
// 单次生成期间的源图缓存：只在这一轮有效（跑完清空）
const POSTER_CACHE = new Map();

export async function generateCovers(items, { tree, dir = 'covers' } = {}) {
  if (!tree || typeof tree.write !== 'function') {
    console.log('  [covers] 没有可写的媒体树，跳过封面生成');
    return { generated: 0, skipped: 0, failed: 0, keys: [] };
  }
  let sharp;
  try { sharp = (await import('sharp')).default; }
  catch { console.log('  [covers] 未安装 sharp，跳过封面生成'); return { generated: 0, skipped: 0, failed: 0, keys: [] }; }

  POSTER_CACHE.clear();
  const jobs = collectCoverJobs(items);
  let generated = 0, skipped = 0, failed = 0;
  const written = [];

  const treeRel = (p) => String(p).replace(/^strm\//, '').replace(/^\/+/, '');
  /** 并发读树里的图（每张 0.5~2 秒，串行会拖几分钟），带缓存 */
  const readPosters = async (list, conc = 8) => {
    const out = new Map();
    let i = 0;
    const worker = async () => {
      while (i < list.length) {
        const p = list[i++];
        if (!POSTER_CACHE.has(p)) {
          let b = null;
          try { b = await tree.read(treeRel(p)); } catch { b = null; }
          POSTER_CACHE.set(p, b);
        }
        const b = POSTER_CACHE.get(p);
        if (b) out.set(p, b);
      }
    };
    await Promise.all(Array.from({ length: Math.min(conc, list.length) }, worker));
    return out;
  };

  for (const [key, job] of jobs) {
    const relJpg = `${dir}/${key}.jpg`;
    const relHash = `${dir}/${key}.hash`;
    // ① 先只比哈希（源图路径列表没变就跳过）——这一步不读任何图片，
    //    所以「什么都没变」的轮次几乎零开销；之前先读图再比哈希，每次都要读几百张。
    const hash = job.paths.join('|');
    try {
      const prev = await tree.read(relHash);
      if (prev && prev.toString('utf8') === hash) { skipped++; written.push(key); continue; }
    } catch { /* 读不到就重新生成 */ }
    // ② 需要重做时才读源图（并发 + 缓存）
    const bufs = await readPosters(job.paths);
    if (!bufs.size) continue;
    const paths = [...bufs.keys()];   // 实际读到的源图（读不到的已剔除）

    try {
      let canvasW, canvasH, layout;
      if (job.kind === 'lib') {
        const n = Math.min(paths.length, MAX_LIB);
        canvasW = CELL_W * n; canvasH = CELL_H;
        layout = paths.slice(0, n).map((p, i) => ({ p, x: i * CELL_W, y: 0 }));
      } else {
        const n = Math.min(paths.length, MAX_FACET);
        if (n <= 3) {
          canvasW = CELL_W * n; canvasH = CELL_H;
          layout = paths.slice(0, n).map((p, i) => ({ p, x: i * CELL_W, y: 0 }));
        } else {
          canvasW = CELL_W * 2; canvasH = CELL_H * 2;
          layout = [
            { p: paths[0], x: 0, y: 0 }, { p: paths[1], x: CELL_W, y: 0 },
            { p: paths[2], x: 0, y: CELL_H }, { p: paths[3], x: CELL_W, y: CELL_H },
          ];
        }
      }

      // sharp 是流水线语义：所有图层一次性传入 composite，逐次调用会互相覆盖
      const layers = [];
      for (const cell of layout) {
        const buf = bufs.get(cell.p);
        if (!buf) continue;
        layers.push(await prepareLayer(sharp, buf, cell.x, cell.y, CELL_W, CELL_H));
      }
      const out = await sharp({
        create: { width: canvasW, height: canvasH, channels: 3, background: { r: 20, g: 20, b: 20 } },
      }).composite(layers).jpeg({ quality: QUALITY }).toBuffer();
      await tree.write(relJpg, out);
      await tree.write(relHash, Buffer.from(hash, 'utf8'));
      written.push(key);
      generated++;
    } catch (e) {
      failed++;
      console.warn(`  [covers] 生成失败 ${key}: ${e.message}`);
    }
  }
  // keys 必须包含"已存在但本次跳过"的封面，否则 D1 covers 表会漏掉这些 key，
  // 客户端拿不到库/类型的封面图（表现为"媒体库只显示一张图/没封面"）。
  const allKeys = [...new Set(written)];
  console.log(`  [covers] 生成 ${generated}，跳过 ${skipped}，失败 ${failed}，可用 ${allKeys.length}`);
  return { generated, skipped, failed, keys: allKeys };
}
