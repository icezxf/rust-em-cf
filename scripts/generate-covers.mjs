#!/usr/bin/env node
/**
 * 独立封面生成脚本（一键生成，不进 scan）
 *
 * 版式：
 *  - 媒体库（lib_）：Lux 风 1280×720（3×3/2行/单行自适应，带标题）
 *  - 类型/标签（genre_/tag_）：方形 800×800，无文字，3×2 完整海报拼接（≤4 张 2×2）
 *  - 合集（boxset_）：竖版 2:3 800×1200，单张主海报完整显示（无拼接、无多余文字）
 *  - 背景为模糊压暗的首张海报，海报圆角留缝、contain 不裁切
 *
 * 数据源与产物都在「面板设置的媒体根」内：
 *  - 源图：items.poster（如 strm/115/.../poster.jpg）→ 去掉 strm/ 前缀从媒体根树读
 *  - 产物：媒体根 covers/<key>.jpg + .hash
 *  - keys：写回 D1 covers 表，供 Worker DTO 判断是否给客户端图片 tag
 *
 * 触发：media-images.yml（一键合并生成封面+缩略图）；也可单独 workflow_dispatch。
 * 环境：CF_D1_* / CLOUDFLARE_* + 面板媒体根（MEDIA_BACKEND/MEDIA_ROOT 或 library_root）。
 */
import crypto from 'node:crypto';
import { d1Query, d1Exec, d1Batch, getSetting, setSetting } from './lib/d1.mjs';
import { openTreeAsync, resolveMedia } from './lib/tree.mjs';

const CELL_W = 400, CELL_H = 600, QUALITY = 75;
const MAX_LIB = 9, MAX_FACET = 6;   // 类型/标签 3×2=6 张；合集只用前 4 张
export const COVERS_DIR = 'covers';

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

/** items.poster（strm/... 或 strm/<backend>/<root>/...）→ 媒体根内相对路径。
 *  后端/根从面板配置传入，换库根也能正确定位源图。 */
export function posterTreeRel(p, backend = '', root = '') {
  let rel = String(p || '').replace(/^strm\//, '').replace(/^\/+/, '');
  // 面板根是 OneDrive 时，镜像路径可能带 onedrive/<root>/ 前缀（历史写入口径）
  const b = String(backend || '').trim();
  const r = String(root || '').trim();
  if (b === 'onedrive' && r && rel.startsWith(`${b}/${r}/`)) {
    rel = rel.slice(`${b}/${r}/`.length);
  }
  return rel;
}

/* ---------- Lux 风封面渲染（复刻 library_covers.rs 的 1280×720 布局） ---------- */
const COVER_W = 1280, COVER_H = 720;
const SC = COVER_W / 1920;                 // Lux 设计稿 1920 宽 → 1280
const sd = (v) => Math.max(1, Math.round(v * SC));
const sf = (v) => v * SC;
const CJK_RE = /[\u2e80-\u9fff\uf900-\ufaff\uff00-\uffef]/;

function xmlEsc(s) {
  return String(s || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}
function wrapTitle(text, fontSize, maxWidth) {
  const lines = [];
  let cur = '', w = 0;
  for (const ch of String(text || '')) {
    const cw = CJK_RE.test(ch) ? fontSize : fontSize * 0.56;
    if (cur && w + cw > maxWidth) { lines.push(cur); cur = ''; w = 0; }
    cur += ch; w += cw;
  }
  if (cur) lines.push(cur);
  return lines.slice(0, 3);
}
/** 圆角卡片（SVG clipPath + 内嵌 base64 图片） */
async function cardPng(sharp, buf, w, h, radius) {
  const jpg = await sharp(buf).resize(w, h, { fit: 'cover', position: 'centre' }).jpeg({ quality: 88 }).toBuffer();
  const b64 = jpg.toString('base64');
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}">` +
    `<defs><clipPath id="c"><rect width="${w}" height="${h}" rx="${radius}" ry="${radius}"/></clipPath></defs>` +
    `<image href="data:image/jpeg;base64,${b64}" width="${w}" height="${h}" clip-path="url(#c)"/></svg>`;
  return await sharp(Buffer.from(svg)).png().toBuffer();
}
/** 背景渐变：从第一张海报取主色，左 3/5 暗、右 +1/5 亮（Lux 同款） */
async function gradientBg(sharp, buf) {
  let c = { r: 60, g: 60, b: 70 };
  try { const st = await sharp(buf).stats(); if (st.dominant) c = st.dominant; } catch { /* 默认色 */ }
  const left = [Math.round(c.r * 0.6), Math.round(c.g * 0.6), Math.round(c.b * 0.6)];
  const right = [Math.min(255, Math.round(c.r * 1.2)), Math.min(255, Math.round(c.g * 1.2)), Math.min(255, Math.round(c.b * 1.2))];
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${COVER_W}" height="${COVER_H}">` +
    `<defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="0">` +
    `<stop offset="0" stop-color="rgb(${left.join(',')})"/><stop offset="1" stop-color="rgb(${right.join(',')})"/>` +
    `</linearGradient></defs><rect width="${COVER_W}" height="${COVER_H}" fill="url(#g)"/></svg>`;
  return await sharp(Buffer.from(svg)).png().toBuffer();
}
/** 文字层：标题（带投影）+ 副标题 + 左侧强调条 */
function textLayerSvg(title, subtitle, o) {
  if (!title && !subtitle) return '';
  const lines = title ? wrapTitle(title, o.titleSize, o.maxW) : [];
  const lineH = Math.round(o.titleSize * 1.15);
  const ff = 'Noto Sans CJK SC, Noto Sans SC, Source Han Sans SC, sans-serif';
  let svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${COVER_W}" height="${COVER_H}">`;
  if (subtitle) svg += `<rect x="${o.barX}" y="${o.barY}" width="${o.barW}" height="${o.barH}" fill="#ffffff" opacity="0.85"/>`;
  for (let i = 0; i < lines.length; i++) {
    const y = o.titleY + i * lineH;
    svg += `<text x="${o.titleX}" y="${y + 6}" font-family="${ff}" font-weight="700" font-size="${o.titleSize}" fill="#000" fill-opacity="0.45">${xmlEsc(lines[i])}</text>`;
    svg += `<text x="${o.titleX}" y="${y}" font-family="${ff}" font-weight="700" font-size="${o.titleSize}" fill="#ffffff">${xmlEsc(lines[i])}</text>`;
  }
  if (subtitle) {
    svg += `<text x="${o.subtitleX}" y="${o.subtitleY}" font-family="${ff}" font-size="${o.subtitleSize}" fill="#e8e8e8">${xmlEsc(subtitle)}</text>`;
  }
  svg += '</svg>';
  return svg;
}
/** 通用 Lux 版式：按海报数决定 行/列，卡片放大铺满画布（行数=ceil(n/3)） */
async function renderLuxCover(sharp, bufs, title, subtitle) {
  const n = bufs.length;
  const rows = Math.max(1, Math.ceil(n / 3));
  const cols = Math.ceil(n / rows);
  const gap = -20;
  const cos16 = Math.cos(16 * Math.PI / 180), sin16 = Math.sin(16 * Math.PI / 180);
  const K = 410 / 610;                            // 卡片宽高比
  let cardH;
  if (rows === 1) {
    // 单行：完整显示（整张卡片含旋转包围盒都放进画布）
    const hByHeight = (COVER_H) / (rows * cos16 + K * sin16);
    const hByWidth = (COVER_W / cols) / (rows * sin16 + K * cos16);
    cardH = Math.min(hByHeight, hByWidth);
  } else {
    // 2/3 行：照 Lux 的卡片尺寸（407 高）——2 行上下各裁约 50px，观感和 3 行一致
    cardH = Math.round(610 * (COVER_W / 1920));
  }
  let cardW = cardH * K;
  if (rows >= 3) {
    const avail = COVER_W - 233;
    if (cols * cardW > avail) { cardW = avail / cols; cardH = cardW / K; }
  }
  const radius = Math.max(10, Math.round(cardW * 0.113));
  const bg = await gradientBg(sharp, bufs[0]);
  const cards = bufs.slice(0, n).slice();
  for (let i = cards.length - 1; i > 0; i--) {   // Lux shuffle
    const j = Math.floor(Math.random() * (i + 1));
    [cards[i], cards[j]] = [cards[j], cards[i]];
  }
  const x0 = Math.round((COVER_W - cols * cardW) / 2);
  const layers = [];
  const colLayers = [];
  for (let col = 0; col < cols; col++) {
    const group = cards.slice(col * rows, col * rows + rows);
    if (!group.length) continue;
    const pngs = await Promise.all(group.map((buf) => cardPng(sharp, buf, Math.round(cardW), Math.round(cardH), radius)));
    const stackH = Math.round(pngs.length * cardH + (pngs.length - 1) * gap);
    const stacked = await sharp({ create: { width: Math.round(cardW), height: stackH, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0 } } })
      .composite(pngs.map((png, row) => ({ input: png, left: 0, top: Math.round(row * (cardH + gap)) })))
      .png().toBuffer();
    const rotated = await sharp(stacked).rotate(16, { background: { r: 0, g: 0, b: 0, alpha: 0 } }).png().toBuffer();
    const rm = await sharp(rotated).metadata();
    colLayers.push({ png: rotated, rw: rm.width || 0, rh: rm.height || 0, col });
  }
  if (rows === 1) {
    // 单行：完整显示，按旋转后的包围盒居中
    const totalW = colLayers.reduce((a, c) => a + c.rw, 0);
    let cursor = Math.round((COVER_W - totalW) / 2);
    for (const c of colLayers) {
      const x = cursor, y = Math.round((COVER_H - c.rh) / 2);
      cursor += c.rw;
      layers.push({ input: c.png, left: x, top: y });
    }
  } else {
    // 2/3 行：照 Lux —— 列按卡片宽度紧贴（左右连起来）、整体靠右（左边留给标题）
    let xx0 = x0;
    if (rows === 2 && colLayers.length) {
      // 2 行：右对齐到画布右边（最后一列旋转后包围盒右缘贴 1280，可轻微溢出）
      xx0 = COVER_W - ((cols - 1) * cardW + colLayers[colLayers.length - 1].rw);
    }
    for (const c of colLayers) {
      const x = Math.round(xx0 + c.col * cardW);
      const y = Math.round(-0.33 * cardH - c.col * 0.13 * cardH);
      const rw = c.rw, rh = c.rh;
      const cx0 = Math.max(0, -x), cy0 = Math.max(0, -y);
      const cx1 = Math.min(rw, COVER_W - x), cy1 = Math.min(rh, COVER_H - y);
      if (cx1 <= cx0 || cy1 <= cy0) continue;
      let input = c.png;
      if (cx0 > 0 || cy0 > 0 || cx1 < rw || cy1 < rh) {
        input = await sharp(c.png).extract({ left: cx0, top: cy0, width: cx1 - cx0, height: cy1 - cy0 }).png().toBuffer();
      }
      layers.push({ input, left: x + cx0, top: y + cy0 });
    }
  }
  const text = textLayerSvg(title, subtitle, {
    titleX: sd(96), titleY: sd(416), titleSize: sf(240), maxW: sd(960),
    subtitleX: sd(140), subtitleY: sd(646), subtitleSize: sf(100),
    barX: sd(113), barY: sd(646), barW: sd(20), barH: sd(100),
  });
  if (text) layers.push({ input: Buffer.from(text), left: 0, top: 0 });
  return await sharp(bg).composite(layers).jpeg({ quality: QUALITY }).toBuffer();
}
/* ---------- 类型/标签/合集：无文字、完整海报拼接 ---------- */
/** 模糊压暗背景：取第一张海报铺满画布，模糊+压暗（圆角海报间的缝隙也好看） */
async function collageBg(sharp, buf, W, H) {
  try {
    const base = await sharp(buf).resize(W, H, { fit: 'cover' }).blur(Math.max(10, Math.round(W / 45))).modulate({ brightness: 0.5 }).jpeg({ quality: 70 }).toBuffer();
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}"><rect width="${W}" height="${H}" fill="#000" opacity="0.22"/></svg>`;
    return await sharp(base).composite([{ input: Buffer.from(svg) }]).png().toBuffer();
  } catch {
    return await sharp({ create: { width: W, height: H, channels: 3, background: { r: 18, g: 18, b: 22 } } }).png().toBuffer();
  }
}
/** 完整海报（contain，不裁切）+ 圆角 */
async function roundedPoster(sharp, buf, w, h, radius, cropTop = 0) {
  let img = sharp(buf);
  if (cropTop > 0) {
    const meta = await img.metadata();
    const ih = meta.height || 0, iw = meta.width || 0;
    if (ih > 0) {
      const cut = Math.round(ih * cropTop);
      img = sharp(await sharp(buf).extract({ left: 0, top: cut, width: iw, height: ih - cut }).toBuffer());
    }
  }
  const jpg = await img.resize(w, h, {
    fit: 'contain', background: { r: 20, g: 20, b: 24, alpha: 1 },
  }).jpeg({ quality: 90 }).toBuffer();
  const b64 = jpg.toString('base64');
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}">` +
    `<defs><clipPath id="c"><rect width="${w}" height="${h}" rx="${radius}" ry="${radius}"/></clipPath></defs>` +
    `<image href="data:image/jpeg;base64,${b64}" width="${w}" height="${h}" clip-path="url(#c)"/></svg>`;
  return await sharp(Buffer.from(svg)).png().toBuffer();
}
/** 按数量决定网格：类型/标签方形 800×800（3×2），合集竖版 800×1200（2×2） */
function collageGrid(n, boxset) {
  if (n <= 1) return { cols: 1, rows: 1 };
  if (boxset) return n === 2 ? { cols: 2, rows: 1 } : { cols: 2, rows: 2 };
  if (n === 2) return { cols: 2, rows: 1 };
  if (n <= 4) return { cols: 2, rows: 2 };
  return { cols: 3, rows: 2 };
}
export async function renderPosterCollage(sharp, bufs, key = '') {
  const boxset = String(key).startsWith('boxset_');
  const W = 800, H = boxset ? 1200 : 800;
  // 合集：2×2 拼接 4 张海报；裁掉每张海报顶部 12%（AV 海报标题在顶部）去字，
  // 再 contain 到圆角格子，避免文字堆叠、又保持拼接的丰富感。
  const list = bufs.slice(0, boxset ? 4 : 6);
  const { cols, rows } = collageGrid(list.length, boxset);
  const pad = Math.round(W * 0.02);
  const gap = Math.round(W * 0.016);
  // cell 固定 2:3：先按宽算，再按高收窄，最后按宽收拢
  let cellW = Math.floor((W - pad * 2 - gap * (cols - 1)) / cols);
  let cellH = Math.floor(cellW * 1.5);
  const availH = H - pad * 2 - gap * (rows - 1);
  if (cellH * rows > availH) {
    cellH = Math.floor(availH / rows);
    cellW = Math.floor(cellH / 1.5);
  }
  if (cellW * cols > W - pad * 2 - gap * (cols - 1)) {
    cellW = Math.floor((W - pad * 2 - gap * (cols - 1)) / cols);
    cellH = Math.floor(cellW * 1.5);
  }
  const radius = Math.max(8, Math.round(W * 0.016));
  const bg = await collageBg(sharp, list[0], W, H);
  const gridW = cols * cellW + gap * (cols - 1);
  const gridH = rows * cellH + gap * (rows - 1);
  const x0 = Math.round((W - gridW) / 2);
  const y0 = Math.round((H - gridH) / 2);
  const layers = [];
  for (let i = 0; i < list.length; i++) {
    const col = i % cols, row = Math.floor(i / cols);
    const tile = await roundedPoster(sharp, list[i], cellW, cellH, radius, boxset ? 0.12 : 0);
    layers.push({ input: tile, left: x0 + col * (cellW + gap), top: y0 + row * (cellH + gap) });
  }
  return await sharp(bg).composite(layers).jpeg({ quality: 82 }).toBuffer();
}

export async function renderCover(sharp, bufs, { title, subtitle }) {
  return await renderLuxCover(sharp, bufs, title, subtitle);
}
function titleOfJob(key, job, ctx) {
  if (!ctx) return { title: '', subtitle: '' };
  if (key.startsWith("lib_")) {
    const info = ctx.libs.get(Number(key.slice(4)));
    const t = info && info.type === "movies" ? "Movies" : info && info.type === "tvshows" ? "Series" : "Media";
    return { title: info ? info.name : "", subtitle: t };
  }
  if (key.startsWith("genre_")) return { title: key.replace(/^genre_(?:l\d+_)?/, ""), subtitle: "Genre" };
  if (key.startsWith("tag_")) return { title: key.replace(/^tag_(?:l\d+_)?/, ""), subtitle: "Tag" };
  if (key.startsWith("boxset_")) return { title: ctx.boxNames.get(key.slice(7)) || "", subtitle: "Collection" };
  return { title: "", subtitle: "" };
}

export async function generateCovers(items, { tree, dir = COVERS_DIR, titleCtx = null, media = {}, imageCache = null } = {}) {
  if (!tree || typeof tree.write !== 'function') {
    console.log('[covers] 没有可写的媒体树，跳过');
    return { generated: 0, skipped: 0, failed: 0, keys: [] };
  }
  let sharp;
  try { sharp = (await import('sharp')).default; }
  catch { console.log('[covers] 未安装 sharp，跳过'); return { generated: 0, skipped: 0, failed: 0, keys: [] }; }

  const jobs = collectCoverJobs(items);
  const posterCache = imageCache || new Map();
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
        buf = await tree.read(posterTreeRel(p, media.backend, media.root));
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
    const isFacet = /^(genre_|tag_|boxset_)/.test(key);
    const hash = `${isFacet ? 'pgrid3' : 'lux7'}|${job.paths.join('|')}`;   // 版式版本要进 hash：改样式/改选样都要重画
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
      const t = titleOfJob(key, job, titleCtx);
      const out = isFacet ? await renderPosterCollage(sharp, pairs, key) : await renderCover(sharp, pairs, t);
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

  // 封面标题信息：库名/类型（副标题）、合集名（boxset hash → name）
  const titleCtx = { libs: new Map(), boxNames: new Map() };
  try {
    const libs = await d1Query("SELECT id, name, type FROM libraries");
    for (const l of (libs || [])) titleCtx.libs.set(Number(l.id), { name: l.name, type: l.type });
  } catch { /* 无标题也能生成 */ }
  for (const it of items) {
    for (const b of String(it.set_name || "").split(" / ").map((x) => x.trim()).filter(Boolean)) {
      titleCtx.boxNames.set(crypto.createHash("sha256").update(b).digest("hex"), b);
    }
  }

  const result = await generateCovers(items, { tree, dir: COVERS_DIR, titleCtx, media });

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
  // 增量 diff：只写变化的行，不再每次全删全插（之前每天 ~1758 行写入）。
  const statements = [];
  const targetKeys = new Set(result.keys.map(String));
  const delKeys = [...prevMtime.keys()].filter((k) => !targetKeys.has(k));
  for (let i = 0; i < delKeys.length; i += 200) {
    const chunk = delKeys.slice(i, i + 200).map((k) => `'${esc(k)}'`).join(',');
    if (chunk) statements.push(`DELETE FROM covers WHERE key IN (${chunk})`);
  }
  let changed = 0;
  for (const k of result.keys) {
    const mt = generatedSet.has(k) ? now : (prevMtime.get(String(k)) ?? now);
    if (prevMtime.get(String(k)) === mt) continue;
    statements.push(`INSERT OR REPLACE INTO covers (key, mtime) VALUES ('${esc(k)}', ${mt})`);
    changed++;
  }
  if (statements.length) await d1Batch(statements, { chunk: 40 });
  // 同步写单行快照：Worker 读 1 行代替 covers 全表 1757 行/次
  try {
    const map = {};
    for (const k of result.keys) map[k] = generatedSet.has(k) ? now : (prevMtime.get(String(k)) ?? now);
    await setSetting('covers_map', JSON.stringify(map));
  } catch { /* 快照失败不影响 covers 表 */ }
  console.log(`[covers] D1 covers 增量更新（${result.keys.length} keys，删 ${delKeys.length}，写 ${changed}）`);
  return result;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().then((r) => {
    console.log(`[covers] 完成：生成 ${r.generated} / 跳过 ${r.skipped} / 失败 ${r.failed}`);
    process.exit(r.failed ? 1 : 0);
  }).catch((e) => { console.error('[covers] 失败:', e); process.exit(1); });
}
