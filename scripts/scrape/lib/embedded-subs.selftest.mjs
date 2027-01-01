/**
 * 内嵌中文字幕识别 自检（无网络、无依赖）。
 *   node scripts/scrape/lib/embedded-subs.selftest.mjs
 * 覆盖：中文语言码 / 标题 / 显示名；外挂流排除；probeAndBuild 包装对象与 Emby 数组入参。
 * 改了 mediainfo.mjs 的 embeddedSubtitles 必须跑，退出码非 0 表示有用例失败。
 */
import { embeddedSubtitles, isChineseSubtitleStream, mediaStreamsOf } from '../../lib/mediainfo.mjs';

let pass = 0;
const fails = [];
const eq = (label, got, want) => {
  const g = JSON.stringify(got), w = JSON.stringify(want);
  if (g === w) { pass++; return; }
  fails.push(`${label}\n     期望 ${w}\n     实际 ${g}`);
};
const sub = (o) => ({ Type: 'Subtitle', ...o });
const info = (...streams) => [{ MediaSourceInfo: { MediaStreams: [{ Type: 'Video' }, ...streams] } }];
const zh = (...streams) => embeddedSubtitles(info(...streams)).zh;

// 语言码
eq('chi', zh(sub({ Language: 'chi' })), 1);
eq('zho', zh(sub({ Language: 'zho' })), 1);
eq('zh-CN', zh(sub({ Language: 'zh-CN' })), 1);
eq('chs', zh(sub({ Language: 'chs' })), 1);
eq('cht', zh(sub({ Language: 'cht' })), 1);
// 标题 / 显示名
eq('Title 简体', zh(sub({ Language: 'und', Title: '简体' })), 1);
eq('Title 简体中文', zh(sub({ Language: 'und', Title: '简体中文' })), 1);
eq('DisplayLanguage Chinese', zh(sub({ DisplayLanguage: 'Chinese' })), 1);
eq('DisplayTitle 中文 (SRT)', zh(sub({ DisplayTitle: '中文 (SRT)' })), 1);
eq('Title Mandarin', zh(sub({ Title: 'Mandarin' })), 1);
eq('Title SC', zh(sub({ Title: 'SC' })), 1);
// 非中文
eq('eng', zh(sub({ Language: 'eng', Title: 'English' })), 0);
eq('jpn', zh(sub({ Language: 'jpn', Title: '日本語' })), 0);
eq('und 无标题', zh(sub({ Language: 'und' })), 0);
// 混合字幕轨
eq('mixed total', embeddedSubtitles(info(sub({ Language: 'eng' }), sub({ Language: 'chi' }))).total, 2);
eq('mixed zh', embeddedSubtitles(info(sub({ Language: 'eng' }), sub({ Language: 'chi' }))).zh, 1);
// 外挂流不算内嵌
eq('external', zh(sub({ Language: 'chi', IsExternal: true })), 0);
// 无字幕轨
eq('no subtitle streams', embeddedSubtitles(info()).total, 0);
// probeAndBuild 包装对象 { info } 也能识别
eq('probe wrapper', embeddedSubtitles({ info: info(sub({ Language: 'chi' })), oshash: 'x' }).zh, 1);
// 非字幕类型不参与
eq('audio stream named chinese', isChineseSubtitleStream({ Type: 'Audio', Language: 'chi' }), false);
// 直接传单个 MediaSourceInfo
eq('single source info', embeddedSubtitles(info(sub({ Language: 'chi' }))[0]).zh, 1);
// 空值安全
eq('null safe', embeddedSubtitles(null).total, 0);
eq('streams count', mediaStreamsOf(info()).length, 1);

if (fails.length) {
  console.log(`✗ ${fails.length} 个用例失败 / 共 ${pass + fails.length} 个\n`);
  for (const f of fails) console.log('  ✗ ' + f);
  process.exit(1);
}
console.log(`✓ 全部通过：${pass} 个用例`);
