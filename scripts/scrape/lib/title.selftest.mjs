/**
 * title.mjs 命名解析自检：重点覆盖「3/4/5 对齐 QMS」的命名规则。
 * 每条断言都来自 QMS helpers/extract.go 的对应行为。
 */
import { parseName, seasonFromName, hasExplicitSeason, extractTmdbId, isSeasonDirName } from './title.mjs';

let pass = 0, fail = 0;
const t = (got, want, msg) => {
  if (String(got) === String(want)) pass++;
  else { fail++; console.log(`FAIL ${msg}\n     得到: ${JSON.stringify(got)}\n     期望: ${JSON.stringify(want)}`); }
};

// ===== 已对齐项（防回归） =====
t(parseName('寒战 (2012)', { kind: 'movie' }).title, '寒战', '规范名 标题(年份)');
t(parseName('寒战 (2012)', { kind: 'movie' }).year, '2012', '规范名年份');
t(parseName('{tmdbid-123}流浪地球').tmdbId, 123, 'TMDB ID');
t(parseName('权力的游戏 S01E02', { kind: 'tv' }).episode, 2, 'S01E02 集号');
// Season N Episode M 必须早于裸 E 匹配，否则季号丢失兜底成第 1 季
{
  const r = parseName('剧中人.2023.Season2.Episode5.720p.mkv', { kind: 'tv' });
  t(r.season, 2, 'Season2.Episode5 季号');
  t(r.episode, 5, 'Season2.Episode5 集号');
  t(r.year, '2023', 'Season2.Episode5 年份');
}
t(seasonFromName('第3季'), 3, '中文季号');
// 中文数字季集（QMS 只认阿拉伯数字，「第三季第三集」原本漏集号）
{
  const r = parseName('龙之家族第三季第三集', { kind: 'tv' });
  t(r.title, '龙之家族', '中文季集 标题');
  t(r.season, 3, '中文季集 季号');
  t(r.episode, 3, '中文季集 集号');
  const r2 = parseName('龙之家族 第三季 第三集', { kind: 'tv' });
  t(r2.season, 3, '中文季集(带空格) 季号');
  t(r2.episode, 3, '中文季集(带空格) 集号');
  const r3 = parseName('龙之家族第十三集', { kind: 'tv' });
  t(r3.episode, 13, '中文数字十三 集号');
}
t(hasExplicitSeason('Show S02E01.mp4'), true, '显式季集');
// 季目录名不能当剧名（parseName('Season 03').title === 'Season' → TMDB 搜到 Open Season 实录）
t(isSeasonDirName('Season 03'), true, '季目录 Season 03');
t(isSeasonDirName('Season 3'), true, '季目录 Season 3');
t(isSeasonDirName('S2'), true, '季目录 S2');
t(isSeasonDirName('第3季'), true, '季目录 第3季');
t(isSeasonDirName('H黑镜'), false, '非季目录 H黑镜');
t(parseName('H黑镜 S03E02.mkv', { kind: 'tv' }).title, 'H黑镜', '剧集文件名取 H黑镜');
t(parseName('美剧 斯巴达克斯 亚述家族.mp4', { kind: 'tv' }).title, '斯巴达克斯 亚述家族', '片源分类前缀剥离');

// ===== 3. SplitTitle 回退分段（QMS extract.go:228-241）=====
// 「.」出现 ≥2 次且没有 ][ 堆叠 → 按 . 切段，丢掉噪声段，取标题
{
  const r = parseName('疯狂的石头.2006.国语中字.mkv', { kind: 'movie' });
  t(r.title, '疯狂的石头', '点分隔回退：取标题首段');
  t(r.year, '2006', '点分隔回退：年份');
}
// 「_」分隔
t(parseName('流浪地球_2019_1080p.mkv', { kind: 'movie' }).title, '流浪地球', '下划线分隔回退');
// 「-」分隔
t(parseName('让子弹飞-2010-蓝光.mkv', { kind: 'movie' }).title, '让子弹飞', '横线分隔回退');
// 「|」分隔（全角 ｜ 已在 toHalfWidth 映射）
t(parseName('阿凡达｜2009｜1080p.mkv', { kind: 'movie' }).title, '阿凡达', '竖线分隔回退');

// ===== 4. 纯中文截断（QMS extract.go:714-781）=====
// 单个 . 且含中文 → 取首段
t(parseName('肖申克的救赎.1994.mkv', { kind: 'movie' }).title, '肖申克的救赎', '单个点+中文取首段');
// 纯中文被切成 ≥3 段 → 取首段
t(parseName('百家讲坛 专题集 历史人物 邱紫华', { kind: 'movie' }).title, '百家讲坛', '纯中文多段取首段');
// 中英混合（含中文+英文，≥2 空格）→ 取首段
t(parseName('疯狂的石头 The Crazy Stone 2006', { kind: 'movie' }).title, '疯狂的石头', '中英混合取首段');

// ===== 5. 年份「1999年」后缀（QMS extract.go:528）=====
{
  const r = parseName('卧虎藏龙 2000年 4K.mkv', { kind: 'movie' });
  t(r.year, '2000', '年份带「年」后缀');
  t(r.title, '卧虎藏龙', '年份年后缀不影响标题');
}


// ===== 防误伤：英文片名带空格不该被截 ====
t(parseName('The Dark Knight (2008)', { kind: 'movie' }).title, 'The Dark Knight', '英文片名多词不截断');
t(parseName('Interstellar.2014.mkv', { kind: 'movie' }).title, 'Interstellar', '英文点分隔去噪不截断');
// 中文片名里的单个点（如「变形金刚4.绝迹重生」）QMS 取首段，确认不误伤规范名
t(parseName('沙丘2 (2024)', { kind: 'movie' }).title, '沙丘2', '规范名中文带数字不受截断影响');

// ===== 发布组/站点前缀（实测黑暗之心 S1/S2 无匹配的根因）=====
{
  const a = parseName('【高清剧集网发布 www.BBHDTV.com】黑暗之心.第二季[全6集][简繁英字幕].Dark.Hearts.S02.1080p.WEB-DL-BlackTV', { kind: 'tv' });
  t(a.title, '黑暗之心', '发布组前缀+全N集+字幕段 标题');
  t(a.season, 2, '发布组前缀 季号');
  const b = parseName('【更多高清电影访问 www.BBSDDS.com】黑暗之心 第一季.Coeurs.Noirs.S01.Complete.1080p', { kind: 'tv' });
  t(b.title, '黑暗之心', '站点访问前缀 标题');
  t(b.season, 1, '站点访问前缀 季号');
}

console.log(`title 自检：${pass} 通过 / ${fail} 失败`);
process.exit(fail ? 1 : 0);
