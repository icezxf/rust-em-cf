/**
 * 封面水印（QMS watermark.go 移植）
 *
 * QMS 用的是**贴图**而不是文字角标：`backend/internal/avscrape/*.png`
 * （4k/5k/6k/7k/8k/字幕/无码/流出/破解，共 9 张，已原样拷到 data/watermark/）。
 *
 * 规则（与 QMS 逐条一致）：
 *   · 分辨率水印：只看 r.Resolution（= max(w,h) 分级），从高到低只打一个
 *   · 字幕：HasChineseSub 或标签里含「字幕/中字」
 *   · 破解 / 流出 / 无码：标签包含即打
 *   · 布局：左上角起，水平排列，超出换行；padding = 宽/高 * 15/1000
 *   · 宽度：宽 * widthPercent%（默认 15，上限 50），最小 max(宽*5%, 60px)
 */
import fs from 'node:fs';
import path from 'node:path';
import sharp from 'sharp';

const DATA = path.resolve(import.meta.dirname, '../data/watermark');

/** QMS buildWatermarks：返回 [{png, label}] */
export function buildWatermarks(meta = {}, cfg = {}) {
  const on = (k) => (cfg[k] === undefined ? true : !(cfg[k] === false || cfg[k] === '0' || cfg[k] === 0));
  const items = [];
  const res = String(meta.resolution || '').toUpperCase();
  // 分辨率：从高到低，只打一个
  for (const [label, png] of [['8K', '8k.png'], ['7K', '7k.png'], ['6K', '6k.png'], ['5K', '5k.png'], ['4K', '4k.png']]) {
    if (on(`watermark${label}`) && res === label) { items.push({ png, label }); break; }
  }
  const tagText = (meta.tags || []).join(',');
  if (on('watermarkSubtitle') && (meta.hasChineseSub || /字幕|中字/.test(tagText))) items.push({ png: '字幕.png', label: '字幕' });
  if (on('watermarkCrack') && /破解/.test(tagText)) items.push({ png: '破解.png', label: '破解' });
  if (on('watermarkLeak') && /流出/.test(tagText)) items.push({ png: '流出.png', label: '流出' });
  if (on('watermarkUncensored') && (meta.isUncensored || /无码|無碼/.test(tagText))) items.push({ png: '无码.png', label: '无码' });
  return items;
}

/**
 * 把水印贴到图片上（QMS applyWatermark 等价实现）。
 * @param {Buffer} buf 原图
 * @param {Array<{png:string,label:string}>} items
 * @param {number} widthPercent 水印宽度占图片宽度的百分比，<=0 用 15
 * @returns {Promise<Buffer>} 打水印后的 JPEG；失败返回原图
 */
export async function applyWatermark(buf, items = [], widthPercent = 15) {
  if (!buf || !items.length) return buf;
  try {
    const meta = await sharp(buf).metadata();
    const w = meta.width || 0;
    const h = meta.height || 0;
    if (!w || !h) return buf;

    const padX = Math.floor((w * 15) / 1000);
    const padY = Math.floor((h * 15) / 1000);
    let curX = padX;
    let curY = padY;

    let pct = Number(widthPercent) || 15;
    if (pct <= 0) pct = 15;
    if (pct > 50) pct = 50;
    const minW = Math.max(Math.floor((w * 5) / 100), 60);

    const composites = [];
    for (const it of items) {
      let png;
      try { png = fs.readFileSync(path.join(DATA, it.png)); } catch { continue; }
      const wmMeta = await sharp(png).metadata();
      const wmW = wmMeta.width || 0;
      if (!wmW) continue;
      const targetW = Math.max(Math.floor((w * pct) / 100), minW);
      const targetH = Math.max(1, Math.round(((wmMeta.height || 1) * targetW) / wmW));
      const scaled = await sharp(png).resize(targetW, targetH, { fit: 'fill' }).png().toBuffer();
      composites.push({ input: scaled, left: curX, top: curY });
      curX += targetW + Math.floor(padX / 2);
      if (curX + targetW > w - padX) { curX = padX; curY += targetH + Math.floor(padY / 2); }
    }
    if (!composites.length) return buf;
    return await sharp(buf).composite(composites).jpeg({ quality: 92 }).toBuffer();
  } catch {
    return buf;
  }
}
