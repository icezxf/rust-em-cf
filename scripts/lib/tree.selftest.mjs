/**
 * 媒体库树自检（repo 后端，本地可跑）：
 *   node scripts/lib/tree.selftest.mjs
 * OneDrive 后端要真实凭据（apply-layout-env.mjs 从 D1 注入）
 */
import { openTree } from './tree.mjs';

// 参数名必须是 backend（以前写 target，openTree 不认识 → 回退到 resolveMedia(env)：
// CI 里 apply-layout-env 注入了 MEDIA_BACKEND=onedrive，于是这个自检实际在连 OneDrive
// 跑 10 秒，还依赖真实凭据；本地没有凭据则直接失败）
const tree = openTree({ backend: 'repo' });
const dir = `_tree_selftest_${Date.now()}`;
let pass = 0;
const ok = (cond, label) => { if (cond) pass++; else { console.error(`✗ ${label}`); process.exitCode = 1; } };

await tree.write(`${dir}/a/b/c.strm`, 'https://example.com/x.m3u8\n');
ok(await tree.exists(`${dir}/a/b/c.strm`), '写入后 exists');
ok((await tree.read(`${dir}/a/b/c.strm`)).toString().startsWith('https://'), '读回内容一致');
ok((await tree.stat(`${dir}/a/b/c.strm`)).size > 0, 'stat 有大小');
const rootList = await tree.list(dir);
ok(rootList.length === 1 && rootList[0].dir && rootList[0].name === 'a', 'list 顶层目录');
const deep = await tree.list(`${dir}/a/b`);
ok(deep.length === 1 && !deep[0].dir && deep[0].name === 'c.strm', 'list 深层文件');
ok((await tree.list('__不存在__')).length === 0, 'list 不存在返回空');
ok(await tree.remove(`${dir}/a/b/c.strm`), 'remove');
ok(!(await tree.exists(`${dir}/a/b/c.strm`)), '删除后 exists=false');

// 清理：必须用 tree.remove() 从叶子往根删，不能用 fs.rmSync ——
// 历史上这里只删本地，若环境把后端切到 OneDrive，就会在媒体根留下
// 「_tree_selftest_x/a/b/」空目录链（实测曾累积 152 个，已一次性清掉）。
for (const rel of [`${dir}/a/b`, `${dir}/a`, dir]) {
  try { await tree.remove(rel); } catch { /* 清理失败不阻塞自检结果 */ }
}
console.log(pass >= 8 ? `✓ 媒体库树（repo）自检通过：${pass} 项` : '自检未全部通过');
