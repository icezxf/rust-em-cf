/**
 * downloadArtwork 自检：fanart 必须取 meta.fanart（正式图），而不是 backdrops[0]（剧照）。
 * 回归背景：DLDSS-289 曾把 jp-1 剧照(800x602)当 fanart，忽略了 javstash 正式 fanart(2184x1470)。
 */
import { downloadArtwork } from './ops.mjs';

let pass = 0, fail = 0;
const ok = (name, cond) => { if (cond) pass++; else { fail++; console.log(`  ✗ ${name}`); } };

// mock：按 URL 关键字返回带标识的 buffer（内容是 URL 名，不依赖真实图片）
const fetcher = async (url) => Buffer.from('IMG:' + url);

// ① 有 meta.fanart 时，fanart 必须取它，不能取 backdrops[0]
{
  const meta = {
    poster: 'https://x/ps.jpg',
    fanart: 'https://x/formal-fanart.jpg',
    backdrops: ['https://x/still-1.jpg', 'https://x/still-2.jpg'],
    images: [],
  };
  const art = await downloadArtwork(meta, { stillsMax: 5, fetchImage: fetcher });
  ok('fanart 取 meta.fanart 而非 backdrops[0]', art.fanart.toString().includes('formal-fanart'));
  ok('poster 取 meta.poster', art.poster.toString().includes('ps.jpg'));
  ok('stills 用 backdrops 全集', art.stills.length === 2 && art.stills[0].toString().includes('still-1'));
}

// ② 没有 meta.fanart 时，退回 backs[0]（兼容 movie/tv）
{
  const meta = { backdrops: ['https://x/only-back.jpg'], images: [] };
  const art = await downloadArtwork(meta, { stillsMax: 5, fetchImage: fetcher });
  ok('无 meta.fanart 时 fanart 退回 backdrops[0]', art.fanart.toString().includes('only-back'));
}

// ③ meta.fanart 下载失败时，回退到 backdrops 候选
{
  const meta = {
    fanart: 'https://x/broken.jpg',
    backdrops: ['https://x/fallback.jpg'],
    images: [],
  };
  const fetcher2 = async (url) => url.includes('broken') ? null : Buffer.from('IMG:' + url);
  const art = await downloadArtwork(meta, { stillsMax: 3, fetchImage: fetcher2 });
  ok('meta.fanart 失败时回退 backdrops', art.fanart.toString().includes('fallback'));
}

// ④ 什么都不给时不崩
{
  const art = await downloadArtwork({}, { fetchImage: fetcher });
  ok('空 meta 不崩', art.fanart === null && art.poster === null && art.stills.length === 0);
}

console.log(`download-artwork 自检：${pass} 通过 / ${fail} 失败`);
process.exit(fail ? 1 : 0);
