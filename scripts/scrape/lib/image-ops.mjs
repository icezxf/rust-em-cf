/** 图片处理（sharp）：fanart 右侧裁 2:3 竖版海报 + 角标合成（QMS 口径简化版） */
import sharp from 'sharp';

/** 从横版 fanart 右侧裁 2:3 竖版（QMS cropPosterFromFanart 同口径） */
export async function cropPosterFromFanart(buf) {
  try {
    const img = sharp(buf);
    const meta = await img.metadata();
    const W = meta.width || 0, H = meta.height || 0;
    const targetW = Math.floor((H * 2) / 3);
    if (!W || !H || targetW >= W) return null;
    const out = await sharp(buf)
      .extract({ left: W - targetW, top: 0, width: targetW, height: H })
      .jpeg({ quality: 92 })
      .toBuffer();
    return out;
  } catch { return null; }
}

/**
 * 在封面左上角叠加角标（分辨率 / 无码 / 流出 / 破解 / 字幕）
 * 用 SVG 文字直接合成，避免额外图床依赖。
 */
export async function addBadges(buf, labels = []) {
  const list = labels.filter(Boolean);
  if (!list.length) return buf;
  try {
    const meta = await sharp(buf).metadata();
    const W = meta.width || 800;
    const fontSize = Math.max(18, Math.round(W * 0.045));
    const padX = Math.round(fontSize * 0.45);
    const gap = Math.round(fontSize * 0.4);
    let x = padX, y = padX;
    const svgParts = [];
    for (const label of list) {
      const w = Math.round(fontSize * (String(label).length * 0.75) + padX * 2);
      const h = Math.round(fontSize * 1.5);
      svgParts.push(
        `<rect x="${x}" y="${y}" rx="${Math.round(h * 0.18)}" width="${w}" height="${h}" fill="rgba(0,0,0,0.62)"/>` +
        `<text x="${x + padX}" y="${y + h * 0.72}" font-family="DejaVu Sans, sans-serif" font-size="${fontSize}" fill="#fff">${label}</text>`,
      );
      x += w + gap;
      if (x > W * 0.8) { x = padX; y += h + gap; }
    }
    const svg = `<svg width="${W}" height="${meta.height || 1000}" xmlns="http://www.w3.org/2000/svg">${svgParts.join('')}</svg>`;
    return await sharp(buf).composite([{ input: Buffer.from(svg), top: 0, left: 0 }]).jpeg({ quality: 92 }).toBuffer();
  } catch { return buf; }
}

/** 由 height 推分辨率角标（QMS Watermark*K 口径） */
export function resolutionBadge(height) {
  const h = Number(height) || 0;
  if (h >= 4320) return '8K';
  if (h >= 3780) return '7K';
  if (h >= 3240) return '6K';
  if (h >= 2700) return '5K';
  if (h >= 2000) return '4K';
  return '';
}

/** QMS resizePosterToMin：等比放大到 >=minW x minH（默认 500x750），已够则不处理 */
export async function resizeToMin(buf, minW = 500, minH = 750) {
  try {
    const m = await sharp(buf).metadata();
    const w = m.width || 0, h = m.height || 0;
    if (!w || !h || (w >= minW && h >= minH)) return buf;
    const scale = Math.max(minW / w, minH / h);
    return await sharp(buf)
      .resize(Math.round(w * scale), Math.round(h * scale), { kernel: sharp.kernel.lanczos3 })
      .jpeg({ quality: 92 })
      .toBuffer();
  } catch { return buf; }
}

/**
 * 能不能当 poster：QMS minPosterWidth=500，且必须竖版。
 * 用途：downloadArtwork 会先用 provider 的 meta.poster 填一个值（MetaTube 常常只有
 * 147x200 的 thumb_url），如果不校验，它会「占位」把 DMM 兜底和 fanart 裁剪全挡掉，
 * 最后被 resizeToMin 放大 3.75 倍 → 糊图。
 */
export async function isUsablePoster(buf, minW = 500) {
  if (!buf) return false;
  try {
    const m = await sharp(buf).metadata();
    const w = m.width || 0, h = m.height || 0;
    return h > w && w >= minW;
  } catch { return false; }
}

/* ---------- DMM 取图（QMS 口径：按尺寸判定，不按字节大小） ---------- */

/**
 * DMM 的 content_id 是「标签 + 5 位数字」（ipx00398 / ssni00658）。
 * 我们手里的番号是 IPX-398，直接去横线会得到 ipx398 —— pl.jpg 两种写法都有，
 * 但 jp-N.jpg 只认补零形式，所以必须归一化（并保留未补零写法做兜底）。
 */
function dmmContentIds(code) {
  const s = String(code || '').trim().toLowerCase().replace(/[-_\s]/g, '');
  const m = s.match(/^([a-z]+)(\d+)/);
  if (!m) return s ? [s] : [];
  const label = m[1];
  const digits = m[2];
  const padded = label + digits.padStart(5, '0');
  const plain = label + digits;
  return padded === plain ? [padded] : [padded, plain];
}

async function fetchDmmBuf(url) {
  try {
    const r = await fetch(url, {
      headers: { 'User-Agent': 'Mozilla/5.0', Referer: 'https://www.dmm.co.jp/' },
      signal: AbortSignal.timeout(20000),
    });
    if (!r.ok) return null;
    const buf = Buffer.from(await r.arrayBuffer());
    return buf.length > 1024 && buf[0] === 0xff && buf[1] === 0xd8 ? buf : null;
  } catch { return null; }
}

async function jpegSize(buf) {
  try {
    const { default: sharp } = await import('sharp');
    const m = await sharp(buf).metadata();
    return { width: Number(m.width) || 0, height: Number(m.height) || 0 };
  } catch { return null; }
}

/**
 * DMM 取图：
 *   ps.jpg / jp-1.jpg 竖版 → poster（要求 height>width 且 width>=500）
 *   pl.jpg 横版 → fanart（实测 ps 只有 147x200，pl 是 800x538）
 */
export async function fetchDmmImage(code, want, isVr = false) {
  const ids = dmmContentIds(code);
  if (!ids.length) return null;
  // 严格照 QMS：
  //   · dmmCoverCandidates 只生成 ps.jpg 两个 host（mono / digital），raw 是去横线不补零的写法
  //   · poster 兜底只要求「宽度 >= 500」，在候选里挑面积最大的（不强制竖版，也不试 pl.jpg）
  //   · fanart 才用 pl.jpg（且必须是横版）
  const names = want === 'fanart' ? ['pl.jpg'] : ['ps.jpg'];
  let best = null;
  let bestArea = 0;
  for (const raw of ids) {
    for (const b of [
      `https://awsimgsrc.dmm.com/dig/mono/movie/${raw}/${raw}`,
      `https://awsimgsrc.dmm.com/dig/digital/video/${raw}/${raw}`,
    ]) {
      for (const n of names) {
        const buf = await fetchDmmBuf(`${b}${n}`);
        if (!buf) continue;
        const dim = await jpegSize(buf);
        if (!dim || !dim.width || !dim.height) continue;
        if (want === 'fanart') {
          if (dim.width > dim.height) return buf;
          continue;
        }
        if (dim.width < 500) continue;                 // QMS dmmMinWidth
        const area = dim.width * dim.height;
        if (area > bestArea) { best = buf; bestArea = area; }
      }
    }
    if (best) break;
  }
  return best;
}

/** DMM poster 兜底（QMS：只用 ps.jpg 候选，宽度 >=500 才接受） */
export async function fetchDmmPoster(code, isVr = false) {
  return fetchDmmImage(code, 'poster', isVr);
}

/**
 * QMS scanner.go:871-899：VR 专用 DMM jp-1 兜底（ps.jpg → jp-1.jpg）
 * 条件与 QMS 一致：宽度 >= 500 且竖版（H > W）；失败静默返回 null。
 */
export async function fetchDmmJp1Poster(code) {
  const ids = dmmContentIds(code);
  if (!ids.length) return null;
  for (const raw of ids) {
    for (const b of [
      `https://awsimgsrc.dmm.com/dig/mono/movie/${raw}/${raw}`,
      `https://awsimgsrc.dmm.com/dig/digital/video/${raw}/${raw}`,
    ]) {
      const buf = await fetchDmmBuf(`${b}jp-1.jpg`);
      if (!buf) continue;
      const dim = await jpegSize(buf);
      if (dim && dim.width >= 500 && dim.height > dim.width) return buf;
    }
  }
  return null;
}

/** DMM pl.jpg 横版包装图当 fanart */
export async function fetchDmmFanart(code) {
  return fetchDmmImage(code, 'fanart');
}

/**
 * DMM 剧照（QMS downloadDMMPreviews 同款 URL）：
 *   digital: https://awsimgsrc.dmm.co.jp/pics_dig/digital/video/{cid}/{cid}jp-{i}.jpg
 *   mono:    https://awsimgsrc.dmm.com/dig/mono/movie/{cid}/{cid}jp-{i}.jpg
 * 从 1 开始，遇到下载失败就停（QMS 也是 break）。
 */
export async function fetchDmmPreviews(code, max = 15) {
  const ids = dmmContentIds(code);
  const limit = Math.max(0, Math.min(Number(max) || 0, 30));
  if (!ids.length || !limit) return [];
  for (const raw of ids) {
    const out = [];
    for (const base of [
      `https://awsimgsrc.dmm.co.jp/pics_dig/digital/video/${raw}/${raw}`,
      `https://awsimgsrc.dmm.com/dig/mono/movie/${raw}/${raw}`,
    ]) {
      for (let i = 1; i <= limit; i += 1) {
        const buf = await fetchDmmBuf(`${base}jp-${i}.jpg`);
        if (!buf) break;               // QMS: 失败即止，不跳过继续
        out.push(buf);
      }
      if (out.length) break;           // digital 拿到就不再试 mono
    }
    if (out.length) return out.slice(0, limit);
  }
  return [];
}
