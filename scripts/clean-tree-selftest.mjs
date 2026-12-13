/**
 * 清理 OneDrive 媒体根目录下历史遗留的 _tree_selftest_* 空目录。
 *
 * 背景：tree.selftest.mjs 用 repo 后端跑，但历史上有环境把 MEDIA_BACKEND=onedrive
 * 传进去，于是测试目录建到了 OneDrive；清理只用 fs.rmSync 删本地，删不掉远端，
 * 结果累积了 150+ 个「_tree_selftest_x/a/b/」空目录链。
 *
 * 用法（先 apply-layout-env 注入 ONEDRIVE_* 凭据）：
 *   node scripts/clean-tree-selftest.mjs            # dry-run：只列出
 *   node scripts/clean-tree-selftest.mjs --apply    # 真正删除（只删确认为空的测试目录）
 */
import { openTree } from './lib/tree.mjs';

const APPLY = process.argv.includes('--apply');
const tree = openTree({ backend: 'onedrive' });
const root = await tree.list('');
const targets = root.filter((x) => x.dir && /^_tree_selftest_\d+$/.test(x.name));
console.log(`发现 ${targets.length} 个 _tree_selftest_* 目录${APPLY ? '（执行删除）' : '（dry-run）'}`);

let removed = 0;
let skipped = 0;
for (const d of targets) {
  // 只删「a/b 为空、且根目录下只有 a」的目录，避免误删任何有内容的同名目录
  const top = await tree.list(d.name).catch(() => []);
  const safe = top.length === 1 && top[0].dir && top[0].name === 'a';
  let safeDeep = false;
  if (safe) {
    const mid = await tree.list(`${d.name}/a`).catch(() => []);
    safeDeep = mid.length === 1 && mid[0].dir && mid[0].name === 'b'
      && (await tree.list(`${d.name}/a/b`).catch(() => [])).length === 0;
  }
  if (!safeDeep) { skipped++; console.log(`  ⚠ 跳过（结构不符/非空）: ${d.name}`); continue; }
  if (APPLY) {
    // 从叶子往根删：b → a → 根目录
    const okB = await tree.remove(`${d.name}/a/b`);
    const okA = await tree.remove(`${d.name}/a`);
    const okR = await tree.remove(d.name);
    if (okB && okA && okR) { removed++; console.log(`  ✓ 删除 ${d.name}`); }
    else { skipped++; console.log(`  ⚠ 部分删除失败: ${d.name} (b=${okB} a=${okA} root=${okR})`); }
  } else {
    removed++;
  }
}
console.log(`${APPLY ? '已删除' : '待删除'} ${removed} 个，跳过 ${skipped} 个`);
