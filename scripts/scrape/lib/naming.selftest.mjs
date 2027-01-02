/**
 * 识别 + 命名 自检（无网络、无依赖）。
 *   node scripts/scrape/lib/selftest.mjs
 * 覆盖：parseName（方括号堆叠/全角/季集识别）+ buildNames（QMS 模板口径 / 回退）。
 * 改了 title.mjs 或 naming.mjs 必须跑，退出码非 0 表示有用例失败。
 */
import { parseName, seasonFromName, hasExplicitSeason, extractTmdbId } from './title.mjs';
import { buildNames, episodeCompanions, classifyResolution, parseCategoryRules, pickCategory } from './naming.mjs';
import { mediainfoJson, parseMediainfo } from '../../lib/mediainfo.mjs';

let pass = 0;
const fails = [];
const eq = (label, got, want) => {
  // want 是普通对象时只比较它列出的键（便于只断言关心的字段）
  const plain = (o) => o && typeof o === 'object' && !Array.isArray(o);
  const target = plain(want) ? Object.fromEntries(Object.keys(want).map((k) => [k, got ? got[k] : undefined])) : got;
  const g = JSON.stringify(target);
  const w = JSON.stringify(want);
  if (g === w) { pass++; return; }
  fails.push(`${label}\n     期望 ${w}\n     实际 ${g}`);
};
const pick = (o, keys) => keys.reduce((a, k) => ({ ...a, [k]: o[k] }), {});

/* ---------- 1. 识别 parseName ---------- */
const movieCases = [
  ['1917.mkv', { title: '1917', year: '1917' }],
  ['2012.mkv', { title: '2012', year: '2012' }],
  ['沙丘2.mkv', { title: '沙丘2', year: '' }],
  ['流浪地球2.mkv', { title: '流浪地球2', year: '' }],
  ['10 Cloverfield Lane.mkv', { title: '10 Cloverfield Lane', year: '' }],
  ['寒战 (2012).mkv', { title: '寒战', year: '2012' }],
  ['寒战 (2012) 1080p BluRay x264 DTS-HD MA 5.1.mkv', { title: '寒战', year: '2012' }],
  ['沙丘2 2024 2160p UHD HDR10 DDP5.1.mkv', { title: '沙丘2', year: '2024' }],
  ['第二十条 2024 4K HDR10 国语中字.mkv', { title: '第二十条', year: '2024' }],
  ['[FRDS][寒战][2012][1080p][BluRay].mkv', { title: '寒战', year: '2012' }],
  ['【字幕组】【沙丘2】【2024】【2160p】.mkv', { title: '沙丘2', year: '2024' }],
  ['[FRDS] 寒战 (2012).mkv', { title: '寒战', year: '2012' }],
  ['[HDSky][流浪地球2][2023][2160p][HDR].mkv', { title: '流浪地球2', year: '2023' }],
  ['【人人影视】沙丘2.2024.4K.HDR.mp4', { title: '沙丘2', year: '2024' }],
  ['[Group][Coco][2017][1080p][BluRay].mkv', { title: 'Coco', year: '2017' }],
  ['寒战(2012)(1080p)(BluRay)(x264).mkv', { title: '寒战', year: '2012' }],
  ['（飘花）（寒战）（2012）（1080p）.mkv', { title: '寒战', year: '2012' }],
  // QMS RemovePreExlucde 移植的正则 + 《》取值条件
  ['沙丘2 《幕后花絮》 2024 2160p.mkv', { title: '沙丘2', year: '2024' }],
  ['《沙丘2》.mkv', { title: '沙丘2', year: '' }],
  ['《我爱我家》 1993.mkv', { title: '我爱我家', year: '1993' }],
  ['[CCTV6-HD] 寒战 (2012).mkv', { title: '寒战', year: '2012' }],
  ['公众号:手机软件资源局 寒战 (2012).mkv', { title: '寒战', year: '2012' }],
  ['【公众号：手机软件资源局】沙丘2 2024.mkv', { title: '沙丘2', year: '2024' }],
  ['寒战 (2012) - HDSky.mkv', { title: '寒战', year: '2012' }],
  ['第二十条 2024 4K 24fps HDR.mkv', { title: '第二十条', year: '2024' }],
  ['流浪地球2 2023 DDP5.1 H.265.mkv', { title: '流浪地球2', year: '2023' }],
];
for (const [input, want] of movieCases) {
  eq(`parseName movie ${input}`, pick(parseName(input, { kind: 'movie' }), ['title', 'year']), want);
}

const tvCases = [
  ['龙族_S03E03_4K_HDR.mkv', { title: '龙族', season: 3, episode: 3 }],
  ['[字幕组] 龙族 - 03 [1080p].mkv', { title: '龙族', season: 1, episode: 3 }],
  ['龙族 第3季 第3集.mkv', { title: '龙族', season: 3, episode: 3 }],
  ['龙族 Season 3 Episode 3.mkv', { title: '龙族', season: 3, episode: 3 }],
  ['龙族 3x03.mkv', { title: '龙族', season: 3, episode: 3 }],
  ['龙族 03.mkv', { title: '龙族', season: 1, episode: 3 }],
  ['House.of.the.Dragon.S03E03.mkv', { title: 'House of the Dragon', season: 3, episode: 3 }],
  ['[字幕组][龙族][03][1080p].mkv', { title: '龙族', season: 1, episode: 3 }],
  ['【字幕组】【龙族】【S03E03】【2160p】.mkv', { title: '龙族', season: 3, episode: 3 }],
  ['[FRDS][龙族][2019][S03E03][1080p][BluRay].mkv', { title: '龙族', season: 3, episode: 3 }],
  ['【人人影视】【龙族】【第3季】【第3集】【2160p】.mkv', { title: '龙族', season: 3, episode: 3 }],
  ['龙族 S03E03 24fps.mkv', { title: '龙族', season: 3, episode: 3 }],
  ['龙族 第3季 第3集 日本.mkv', { title: '龙族', season: 3, episode: 3 }],
];
for (const [input, want] of tvCases) {
  eq(`parseName tv ${input}`, pick(parseName(input, { kind: 'tv' }), ['title', 'season', 'episode']), want);
}

/* ---------- 1c. 文件名里的 TMDB ID ---------- */
eq('tmdbid 花括号', extractTmdbId('[FRDS][寒战][tmdbid-98357].mkv')?.id, 98357);
eq('tmdbid 方括号等号', extractTmdbId('寒战 [tmdbid=98357].mkv')?.id, 98357);
eq('tmdbid 全角括号', extractTmdbId('【tmdb-1399】龙族.mkv')?.id, 1399);
eq('tmdbid 无标记', extractTmdbId('寒战 (2012).mkv'), null);
eq('tmdbid 不影响标题', parseName('寒战 {tmdbid=98357} (2012).mkv', { kind: 'movie' }).title, '寒战');

/* ---------- 1b. 季号来源 ---------- */
const seasonCases = [
  ['Season 3', 3], ['Season 03', 3], ['season1', 1], ['第3季', 3], ['S03', 3],
  ['权力的游戏前传：龙族', null], ['2022', null],
];
for (const [input, want] of seasonCases) eq(`seasonFromName ${input}`, seasonFromName(input), want);
eq('hasExplicitSeason S03E03', hasExplicitSeason('龙族_S03E03_4K.mkv'), true);
eq('hasExplicitSeason 第3季第3集', hasExplicitSeason('龙族 第3季 第3集.mkv'), true);
eq('hasExplicitSeason 裸集号', hasExplicitSeason('03.mkv'), false);

/* ---------- 2. 命名 buildNames ---------- */
const names = (kind, meta, pathCfg = {}, sourceName = '', isDir = false) =>
  buildNames({ kind, meta, pathCfg, sourceName, isDir });

// 电影：片名 (年份)/片名 (年份).mkv
eq('naming movie 有年份', names('movie', { title: '寒战', date: '2012-11-08' }, {}, '[FRDS][寒战][2012][1080p].mkv'),
  { folderName: '寒战 (2012)', fileBase: '寒战 (2012)' });
eq('naming movie 无年份不留空括号', names('movie', { title: '沙丘2' }, {}, '沙丘2.mkv'),
  { folderName: '沙丘2', fileBase: '沙丘2' });
eq('naming movie 全角冒号保留', names('movie', { title: '寒战：冷战', date: '2012-11-08' }, {}, '寒战 (2012).mkv'),
  { folderName: '寒战：冷战 (2012)', fileBase: '寒战：冷战 (2012)' });
eq('naming movie 标题里的斜杠压成下划线', names('movie', { title: 'What/If', date: '2019-05-24' }, {}, 'x.mkv'),
  { folderName: 'What_If (2019)', fileBase: 'What_If (2019)' });
eq('naming movie 无标题回退源目录名', names('movie', { date: '2012' }, {}, '无标题 (2012).mkv'),
  { folderName: '无标题 (2012)', fileBase: '无标题 (2012)' });

// 剧集：剧名 (年份)/Season N/剧名 - S01E02 - 第 2 集.mkv
eq('naming tv 集文件名（QMS 默认模板）',
  names('tv', { title: '扫毒风暴', date: '2025-07-12', season: 1, episode: 2 }, {}, '[FRDS][扫毒风暴][S01E02][1080p].mkv'),
  { folderName: '扫毒风暴 (2025)', fileBase: '扫毒风暴 - S01E02 - 第 2 集', seasonDir: 'Season 1' });
eq('naming tv 多季',
  names('tv', { title: '龙族', date: '2022-08-19', season: 3, episode: 2 }, {}, '龙族_S03E02_4K.mkv'),
  { folderName: '龙族 (2022)', fileBase: '龙族 - S03E02 - 第 2 集', seasonDir: 'Season 3' });
eq('naming tv 缺集号时不留「第 集」',
  names('tv', { title: '龙族', date: '2022-08-19', season: 3 }, {}, '龙族 第3季.mkv'),
  { folderName: '龙族 (2022)', fileBase: '龙族', seasonDir: 'Season 3' });
eq('naming 集旁挂文件跟基名', episodeCompanions('龙族 - S03E02 - 第 2 集'),
  { nfo: '龙族 - S03E02 - 第 2 集.nfo', still: '龙族 - S03E02 - 第 2 集.jpg', mediainfo: '龙族 - S03E02 - 第 2 集-mediainfo.json' });

// 模板覆盖
eq('naming 自定义模板', names('movie', { title: '寒战', date: '2012-11-08' }, { folderTemplate: '{original_title}', fileTemplate: '{title}.{year}' }, '寒战.mkv'),
  { folderName: '寒战', fileBase: '寒战.2012' });
eq('naming 电影用季集变量=空值回退', names('movie', { title: '寒战', date: '2012-11-08' }, { fileTemplate: '{season_episode}' }, '寒战.mkv'),
  { fileBase: '寒战' });
// 电影没填单文件模板时：文件名沿用目录模板（面板只显示一个命名模板）
eq('naming 电影文件名跟目录模板', names('movie', { title: '寒战', date: '2012-11-08', resolution: '4K' }, { folderTemplate: '{title} {year} {resolution}' }, 'x.mkv'),
  { folderName: '寒战 2012 4K', fileBase: '寒战 2012 4K' });

// 新语法子集（QMS Pongo2 里命名会用到的部分）
const hz = { title: '寒战', date: '2012-11-08' };
const noYear = { title: '沙丘2' };
const tvMeta = { title: 'dragon', date: '2022-08-19', season: 3, episode: 3 };
const tplName = (tpl, meta, kind = 'movie') =>
  names(kind, meta, { folderTemplate: tpl }, `${meta.title || 'x'}.mkv`).folderName;
eq('template if 有值', tplName('{% if year %}{title} ({year}){% else %}{title}{% endif %}', hz), '寒战 (2012)');
eq('template if 无值走 else', tplName('{% if year %}{title} ({year}){% else %}{title}{% endif %}', noYear), '沙丘2');
eq('template if not', tplName('{% if not year %}{title}{% endif %}', noYear), '沙丘2');
eq('template elif 季号', tplName('{% if season_number == "3" %}{{ title }} S3{% elif season_number == "1" %}{{ title }} S1{% else %}{{ title }}{% endif %}', tvMeta, 'tv'), 'dragon S3');
eq('template 嵌套 if', tplName('{% if title %}{% if year %}{title} ({year}){% else %}{title}{% endif %}{% endif %}', hz), '寒战 (2012)');
eq('template 过滤器 upper', tplName('{{ title|upper }}', tvMeta, 'tv'), 'DRAGON');
eq('template 过滤器 default', tplName('{{ year|default:"未知年份" }}', noYear), '未知年份');
eq('template and 条件', tplName('{% if year and title %}{title} ({year}){% endif %}', hz), '寒战 (2012)');
eq('template for 整块跳过', tplName('{% for x in y %}{title}{% endfor %}片名', hz), '片名');

// 模板写法兼容：{{var}} 与 {var} 等价
eq('naming 双花括号模板', names('movie', { title: '寒战', date: '2012-11-08' }, { folderTemplate: '{{title}} ({{ year }})' }, '寒战.mkv'),
  { folderName: '寒战 (2012)' });

// AV/欧美：旧行为不变（{code} 默认、文件名跟目录、/ 压成 _）
eq('naming av 默认模板（无演员）', names('av', { code: 'ABC-123' }, {}, 'ABC-123.mp4'),
  { folderName: '未知演员/ABC-123', fileBase: 'ABC-123' });
eq('naming av 多层模板分层', names('av', { code: 'ABC-123', actors: ['某演员'] }, { folderTemplate: '{actor}/{code}' }, 'ABC-123.mp4'),
  { folderName: '某演员/ABC-123', fileBase: 'ABC-123' });

/* ---------- 2b. 二级分类规则（影视）---------- */
{
  const rules = parseCategoryRules('动画: 16\n日本动画: 16 | ja\n国产剧: | zh\n其他: *');
  eq('分类规则解析条数', rules.length, 4);
  eq('分类规则 流派ID', rules[0].genres, [16]);
  eq('分类规则 流派+语言', rules[1].langs, ['ja']);
  eq('分类规则 默认兜底', rules[3].default, true);
  eq('pickCategory 流派命中', pickCategory(rules, { genreIds: [16] }, 'movie'), '动画');
  eq('pickCategory 流派+语言同时命中', pickCategory(rules, { genreIds: [16], language: 'ja' }, 'movie'), '日本动画');
  eq('pickCategory 仅语言命中', pickCategory(rules, { countries: ['zh'] }, 'tv'), '国产剧');
  eq('pickCategory 都不中走默认', pickCategory(rules, { genreIds: [99] }, 'movie'), '其他');
  eq('pickCategory 无规则返回空', pickCategory([], { genreIds: [16] }, 'movie'), '');
}

/* ---------- 结果 ---------- */
if (fails.length) {
  console.log(`✗ ${fails.length} 个用例失败 / 共 ${pass + fails.length} 个\n`);
  for (const f of fails) console.log('  ✗ ' + f + '\n');
  process.exit(1);
}
// 分辨率：必须与 QMS probe.go:502 classifyResolution 完全一致（max(w,h) 分级）
for (const [w, h, want] of [[7680,3840,'8K'],[7168,3584,'7K'],[5760,2880,'6K'],[4800,2400,'5K'],
  [3840,2160,'4K'],[4320,2160,'4K'],[2560,1440,'2K'],[1920,1080,'1080p'],[1280,720,'720p'],
  [854,480,'480p'],[720,576,'720p']]) {
  eq(`classifyResolution(${w}x${h})`, classifyResolution(w, h), want);
}
// VR 左右分屏：宽度是主体，必须按宽判定（欧美之前只看高度会判低一档）
eq('classifyResolution(7680x3840) VR', classifyResolution(7680, 3840), '8K');
eq('classifyResolution(3840x1920) VR', classifyResolution(3840, 1920), '4K');

// mediainfo 写入/解析必须只有一套（否则各流程写法漂移 → Emby 读不到媒体信息）
{
  const info = [{ MediaSourceInfo: { RunTimeTicks: 1234567, Size: 999, MediaStreams: [{ Type: 'Video', Height: 2160 }] } }];
  const fromProbe = mediainfoJson({ info, oshash: 'abc123' });   // probeAndBuild 的返回值
  eq('mediainfoJson 传 probe 返回值时不带 oshash', fromProbe.includes('oshash'), false);
  eq('mediainfoJson 传 probe 返回值保留 MediaSourceInfo', fromProbe.includes('MediaSourceInfo'), true);
  eq('mediainfoJson 直接传 info', mediainfoJson(info).includes('MediaSourceInfo'), true);
  eq('parseMediainfo 标准格式', parseMediainfo(fromProbe)?.RunTimeTicks, 1234567);
  eq('parseMediainfo 旧包装格式兼容', parseMediainfo(JSON.stringify({ info, oshash: 'x' }))?.RunTimeTicks, 1234567);
  eq('parseMediainfo 空数据', parseMediainfo(''), null);
}

console.log(`✓ 全部通过：${pass} 个用例`);
