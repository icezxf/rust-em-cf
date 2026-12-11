/**
 * artwork.mjs 自检：日系/欧美共用的图片流水线
 * 运行：node scripts/scrape/lib/artwork.selftest.mjs
 */
import sharp from 'sharp';
import { classifyArtwork, finishArtwork } from './artwork.mjs';

let pass = 0;
let fail = 0;
const eq = (name, got, want) => {
  if (JSON.stringify(got) === JSON.stringify(want)) { pass += 1; }
  else { fail += 1; console.log(`  ✗ ${name}\n     实际 ${JSON.stringify(got)}\n     期望 ${JSON.stringify(want)}`); }
};
const ok = (name, cond) => eq(name, !!cond, true);

const make = (w, h, color = '#336699') => sharp({ create: { width: w, height: h, channels: 3, background: color } }).jpeg().toBuffer();
const dims = async (buf) => { const m = await sharp(buf).metadata(); return [m.width, m.height]; };

// ① 分类：竖版→poster，横版→fanart+thumb
{
  const portrait = await make(600, 900);
  const landscape = await make(1200, 600);
  const byUrl = { p: portrait, l: landscape };
  const art = { poster: null, fanart: null, thumb: null };
  const meta = { images: ['p', 'l'] };
  await classifyArtwork(art, meta, async (u) => byUrl[u] || null, {});
  ok('竖版被选为 poster', art.poster && art.poster.length === portrait.length);
  ok('横版被选为 fanart', art.fanart && art.fanart.length === landscape.length);
  ok('thumb 复用 fanart（QMS thumbData=fanartData）', art.thumb === art.fanart);
}

// ② 竖版太窄（<500）不算 poster
{
  const narrow = await make(300, 450);
  const landscape = await make(1200, 600);
  const art = { poster: null, fanart: null, thumb: null };
  await classifyArtwork(art, { images: ['n', 'l'] }, async (u) => (u === 'n' ? narrow : landscape), {});
  eq('宽度<500 不当作 poster', art.poster, null);
  ok('但横版仍是 fanart', art.fanart && art.fanart.length === landscape.length);
}

// ③ 没有候选图时不炸
{
  const art = { poster: null, fanart: null, thumb: null };
  await classifyArtwork(art, {}, async () => null, {});
  eq('无候选图 → 全部保持 null', [art.poster, art.fanart, art.thumb], [null, null, null]);
}

// ④ 收尾：没有 poster 时从 fanart 裁一张 2:3
{
  const landscape = await make(1600, 900);
  const art = { poster: null, fanart: landscape, thumb: landscape };
  await finishArtwork(art, { resolution: '1080p' }, {}, {});
  ok('从 fanart 裁出了 poster', art.poster);
  const [w, h] = await dims(art.poster);
  ok('裁剪结果接近 2:3', Math.abs(w / h - 2 / 3) < 0.05);
  eq('没有水印档位时不贴水印', await finishArtwork({ poster: landscape, fanart: landscape, thumb: landscape }, { resolution: '1080p' }, {}, {}), []);
}

// ⑤ 收尾：4K 会贴水印（poster/fanart/thumb 都变）
{
  const portrait = await make(600, 900);
  const landscape = await make(1200, 600);
  const art = { poster: portrait, fanart: landscape, thumb: landscape };
  const labels = await finishArtwork(art, { resolution: '4K' }, {}, {});
  eq('4K 水印标签', labels, ['4K']);
  ok('poster 被贴上水印（字节变化）', art.poster.length !== portrait.length);
  ok('fanart 被贴上水印（字节变化）', art.fanart.length !== landscape.length);
  ok('thumb 与 fanart 仍保持同源（不重复处理）', art.thumb === art.fanart);
}

// ⑥ VR 不裁 poster
{
  const landscape = await make(1920, 1080);
  const art = { poster: null, fanart: landscape, thumb: landscape };
  await finishArtwork(art, { resolution: '4K' }, {}, { isVr: true });
  ok('VR 模式不裁剪 poster', !art.poster || art.poster !== landscape);
}

// ⑦ 分辨率档位 5K/6K/7K/8K 都能命中水印图
for (const res of ['5K', '6K', '7K', '8K']) {
  const landscape = await make(1200, 600);
  const art = { poster: await make(600, 900), fanart: landscape, thumb: landscape };
  const labels = await finishArtwork(art, { resolution: res }, {}, {});
  eq(`${res} 水印标签`, labels, [res]);
}

console.log(fail === 0 ? `✓ 全部通过：${pass} 个用例` : `✗ 失败 ${fail} / 共 ${pass + fail}`);
process.exit(fail === 0 ? 0 : 1);
