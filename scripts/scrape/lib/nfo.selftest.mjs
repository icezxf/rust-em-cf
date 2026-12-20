/**
 * 欧美 NFO 对齐 QMS GenerateNFON 自检（无网络、无依赖）。
 *   node scripts/scrape/lib/nfo.selftest.mjs
 * 覆盖：uniqueid=stashdb / oshash / originaltitle / sorttitle /
 *       Genres+ExtraTags 合并（分辨率/HDR/中文字幕）/ 演员 / website。
 */
import { buildNfo } from './nfo.mjs';
import { buildExtraTags } from './av-meta.mjs';

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) pass++; else { fail++; console.log('FAIL:', m); } };
const grab = (x, re) => { const r = x.match(re); return r ? r[1] : ''; };

const m = {
  code: 'Blacked-20240115', kind: 'west',
  title: '场景标题', originalTitle: 'Scene Title',
  plot: '中文简介', plotOriginal: 'English plot',
  date: '2024-01-15', rating: 0,
  tags: ['Anal', 'Blowjob'], extraTags: [],
  resolution: '4K', isHDR: true, hasChineseSub: true, isUncensored: false,
  actors: [{ name: 'Alice', thumb: '' }, { name: 'Bob', thumb: '' }],
  oshash: 'abc123def456', urls: ['https://stashdb.org/scenes/xxx'], studio: 'Blacked',
};
// 模拟 west.mjs 里 buildNfo 前的处理
const extra = buildExtraTags(m, {}).filter((t) => t !== '有码');  // 欧美不过滤出「有码」（QMS buildExtraTagsN 口径）
m.tags = [...new Set([...m.tags, ...extra])];
const x = buildNfo(m, { root: 'movie' });

// QMS nfo_en.go GenerateNFON 关键字段
ok(grab(x, /<uniqueid type="(\w+)" default="true">/) === 'stashdb', '欧美 uniqueid 应为 stashdb');
ok(x.includes('<uniqueid type="oshash" default="false">abc123def456</uniqueid>'), 'oshash uniqueid 应有');
ok(grab(x, /<originaltitle>(.*?)<\/originaltitle>/) === 'Scene Title', 'originaltitle 应为原文标题');
ok(grab(x, /<sorttitle>(.*?)<\/sorttitle>/) === 'Blacked-20240115', 'sorttitle 应为番号');
ok(grab(x, /<num>(.*?)<\/num>/) === 'Blacked-20240115', 'num 应为番号');
const genres = (x.match(/<genre>/g) || []).length;
const tags = (x.match(/<tag>/g) || []).length;
// 标准 Emby：genre 与 tag 独立；AV/欧美无正式 genre，故 genre=0，tag=标签总数。
ok(genres === 0 && tags === m.tags.length, `genre 应为0、tag应=标签总数(${m.tags.length})，实际 ${genres}/${tags}`);
ok(x.includes('4K') && x.includes('HDR') && x.includes('中文字幕'), 'ExtraTags(4K/HDR/中文字幕)应进 NFO');
ok(!x.includes('有码') && !x.includes('无码'), '欧美 pathCfg 默认 extraTags 不含 有码/无码（buildExtraTags 口径：isUncensored 才写无码，否则有码）');
ok((x.match(/<actor>/g) || []).length === 2, '演员应有 2 个');
ok(x.includes('<set><name>共演</name></set>') === false, 'sets 未设置时不应自动写共演（QMS 由 sets 字段控制）');
ok(x.includes('<website>https://stashdb.org/scenes/xxx</website>'), 'website 应输出 urls');

// 翻译后：title 中文、originaltitle 英文，uniqueid 仍 stashdb
{
  const m2 = { ...m, title: '翻译标题', originalTitle: 'Scene Title' };
  const x2 = buildNfo(m2, { root: 'movie' });
  ok(grab(x2, /<title>(.*?)<\/title>/) === '翻译标题' && grab(x2, /<originaltitle>(.*?)<\/originaltitle>/) === 'Scene Title',
    '翻译后 title=译文、originaltitle=原文');
  ok(grab(x2, /<uniqueid type="(\w+)" default="true">/) === 'stashdb', '翻译后 uniqueid 仍 stashdb');
}

console.log(`nfo(欧美) 自检：${pass} 通过 / ${fail} 失败`);
process.exit(fail ? 1 : 0);
