/**
 * 剧/季元数据写入层级自检（无网络）：确保剧根文件不在 genre 层散落。
 * 2026-12-17 实测 bug：writeShowArt 用 destParts[0] 只取 genre，
 * 把 tvshow.nfo/poster 等写到「Sci-Fi & Fantasy」层，和剧集文件夹同级。
 */
import { showAssetEntries } from '../../lib/show-art.mjs';

let pass = 0, fail = 0;
const t = (got, want, msg) => {
  if (String(got) === String(want)) pass++;
  else { fail++; console.log(`FAIL ${msg}\n   得到 ${got}\n   期望 ${want}`); }
};

const mediaPath = (...p) => p.filter(x => x != null && String(x).trim() !== '').map(x => String(x).replace(/^\/+|\/+$/g, '')).join('/');
const destRoot = '测试/整理后/电视剧';
const destParts = ['Sci-Fi & Fantasy', '权力的游戏前传：龙族 (2022)', 'Season 3'];

// 正确：剧根 = destRoot + destParts 去掉最后一段(季)
const showRel = [destRoot, ...destParts.slice(0, -1)].filter(Boolean).join('/');
t(showRel, '测试/整理后/电视剧/Sci-Fi & Fantasy/权力的游戏前传：龙族 (2022)', '剧根层级含剧名');
t(showRel.includes('Season 3'), false, '剧根不含季目录');
// 反例：旧代码 destParts[0] 只到 genre 层
const wrongRel = [destRoot, destParts[0]].filter(Boolean).join('/');
t(wrongRel === showRel, false, '旧 destParts[0] 会错到 genre 层');

// showAssetEntries 生成的文件名都在剧根这一层（无子路径）
const entries = showAssetEntries({ poster: Buffer.from('x'), fanart: Buffer.from('x'), logo: Buffer.from('x'), seasonPoster: Buffer.from('x'), seasonNumber: 3, seasonNfo: '<season/>' }, '<tvshow/>');
for (const [name] of entries) t(name.includes('/'), false, `剧根文件名无子路径: ${name}`);
t(entries.some(e => e[0] === 'tvshow.nfo'), true, '含 tvshow.nfo');
t(entries.some(e => e[0] === 'season03-poster.jpg'), true, '含 season03-poster.jpg');

if (fail) { console.log(`\n✗ ${fail} 失败 / ${pass + fail}`); process.exit(1); }
console.log(`✓ 全部通过：${pass} 个用例`);
