/** 多分片（cd/part/disc）基础名与排序自检 */
import { getBaseStem, cdPartNum } from './media-ext.mjs';

let pass = 0; let fail = 0;
const ok = (c, msg) => { if (c) pass++; else { fail++; console.log('FAIL:', msg); } };

ok(getBaseStem('SSNI-658-4K-cd1') === 'SSNI-658-4K', 'cd1 应去掉后缀');
ok(getBaseStem('SSNI-658-4K-cd10') === 'SSNI-658-4K', 'cd10 也应去掉后缀');
ok(getBaseStem('movie-part2') === 'movie', 'part2 应去掉后缀');
ok(getBaseStem('movie_Disc3') === 'movie', 'Disc3 应去掉后缀');
ok(getBaseStem('ABCD-123') === 'ABCD-123', '不含分片后缀的名字不能改');
ok(getBaseStem('cd1-开头的不动') === 'cd1-开头的不动', 'idx=0 时不动（避免误伤）');

ok(cdPartNum('SSNI-658-4K-cd10') === 10, 'cd10 → 10');
ok(cdPartNum('SSNI-658-4K-cd2') === 2, 'cd2 → 2');
ok(cdPartNum('IPX-398') === 0, '无分片 → 0');

const list = ['SSNI-658-4K-cd10.strm', 'SSNI-658-4K-cd2.strm', 'SSNI-658-4K-cd1.strm'];
list.sort((a, b) => cdPartNum(a) - cdPartNum(b) || a.localeCompare(b));
ok(list[0].endsWith('cd1.strm') && list[1].endsWith('cd2.strm') && list[2].endsWith('cd10.strm'),
  '按数字排序：cd1 < cd2 < cd10（字符串排序会错了）');

console.log(`多分片自检：${pass} 通过 / ${fail} 失败`);
process.exit(fail ? 1 : 0);
