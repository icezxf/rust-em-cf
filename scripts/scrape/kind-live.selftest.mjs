/**
 * all 模式 KIND 活绑定自检（无网络）。
 * 回归 bug：开始刮削(kind=all)时，子模块 import 的 KIND 一直是 "all"，
 * buildNames(kind='all') 不当 isScreenMedia → 影视剧被按 AV 模板命名成演员名。
 * 修法：cmdKind 每轮 setKind(kind) 更新 cli.KIND 活绑定。
 */
import { KIND, setKind } from './lib/cli.mjs';
import { buildNames } from './lib/naming.mjs';

let pass = 0;
const fails = [];
const eq = (label, got, want) => {
  if (JSON.stringify(got) === JSON.stringify(want)) { pass++; return; }
  fails.push(`${label}\n  期望 ${JSON.stringify(want)}\n  实际 ${JSON.stringify(got)}`);
};

const pathCfg = { folderTemplate: '', fileTemplate: '', secondary: true };
const sourceName = '丹尼尔·克雷格, 迈克尔·格雷格·威尔逊.mkv';
const meta = { title: '成为詹姆斯·邦德：丹尼尔·克雷格的故事', date: '2021-10-08',
  actors: [{ name: '丹尼尔·克雷格' }, { name: '迈克尔·格雷格·威尔逊' }] };

// setKind 更新活绑定，所有 import 方都看到
setKind('movie');
eq('setKind movie 生效', (await import('./lib/cli.mjs')).KIND, 'movie');
setKind('tv');
eq('setKind tv 生效', (await import('./lib/cli.mjs')).KIND, 'tv');

// 用当前 KIND 命名影视剧：应是电影名，不是演员名
const nameWith = (kind) => buildNames({ kind, meta, pathCfg, sourceName, isDir: true }).folderName;
eq('movie 命名=电影名', nameWith(KIND === 'tv' ? 'tv' : 'movie'), '成为詹姆斯·邦德：丹尼尔·克雷格的故事 (2021)');
eq('tv 命名=电影名', nameWith('tv'), '成为詹姆斯·邦德：丹尼尔·克雷格的故事 (2021)');
// 反例锁定 bug：kind='all' 会走 AV 模板、结果≠电影名（证明为何必须 setKind）
eq('all 不等于正确命名(反例)', nameWith('all') === '成为詹姆斯·邦德：丹尼尔·克雷格的故事 (2021)', false);

if (fails.length) {
  console.log(`✗ ${fails.length} 个用例失败 / 共 ${pass + fails.length}\n`);
  for (const f of fails) console.log('  ✗ ' + f + '\n');
  process.exit(1);
}
console.log(`✓ 全部通过：${pass} 个用例`);
