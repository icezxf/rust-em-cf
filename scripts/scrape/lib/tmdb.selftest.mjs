/**
 * TMDB 搜索词变体自检（无网络）。
 * 中文剧名带全角副标题（「权力的游戏前传：龙族」）直接 zh-CN 搜索会 0 结果，
 * titleSearchVariants 必须产出「原文 / 冒号转空格 / 副标题」三个候选。
 */
import { titleSearchVariants } from './tmdb.mjs';

let pass = 0;
const fails = [];
const eq = (label, got, want) => {
  const g = JSON.stringify(got), w = JSON.stringify(want);
  if (g === w) { pass++; return; }
  fails.push(`${label}\n  期望 ${w}\n  实际 ${g}`);
};

eq('全角冒号剧名', titleSearchVariants('权力的游戏前传：龙族'),
  ['权力的游戏前传：龙族', '权力的游戏前传 龙族', '龙族']);
eq('半角冒号', titleSearchVariants('House: The Dragon'),
  ['House: The Dragon', 'House The Dragon', 'The Dragon']);
eq('无冒号', titleSearchVariants('沙丘2'), ['沙丘2']);
eq('空标题', titleSearchVariants(''), []);
eq('冒号在后不含副标题', titleSearchVariants('龙族：'),
  ['龙族：', '龙族']);
// 「H黑镜」这种前缀单个拉丁字母：追加去前缀候选（实测 TMDB 搜 H黑镜 0 结果，黑镜命中）
eq('前缀单字母去前缀', titleSearchVariants('H黑镜'), ['H黑镜', '黑镜']);
eq('中文季号去季', titleSearchVariants('龙之家族 第三季'), ['龙之家族 第三季', '龙之家族第三季', '龙之家族']);
eq('中文副标题去空格', titleSearchVariants('斯巴达克斯 亚述家族'), ['斯巴达克斯 亚述家族', '斯巴达克斯亚述家族']);

if (fails.length) {
  console.log(`✗ ${fails.length} 个用例失败 / 共 ${pass + fails.length}\n`);
  for (const f of fails) console.log('  ✗ ' + f + '\n');
  process.exit(1);
}
console.log(`✓ 全部通过：${pass} 个用例`);
