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

