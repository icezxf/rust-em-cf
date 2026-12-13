/**
 * 源码结构守卫：检查所有相对 import 指向的目标文件真实存在。
 *
 * 背景：第七轮审计发现 movie-tv.mjs 的 `./lib/title.mjs`、ops/organize 的
 * `../lib/mediainfo.mjs` 等路径错误 —— 这些文件在运行时才动态 import，
 * TypeScript 检查覆盖不到，结果刮削流程走到那个分支才抛 ERR_MODULE_NOT_FOUND。
 * 本检查在纯静态层把所有相对 import 都验一遍，堵住这一类回归。
 */
import fs from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '../..');
let pass = 0, fail = 0;
const ok = (cond, msg) => { if (cond) pass++; else { fail++; console.log(`FAIL: ${msg}`); } };

function walk(dir, out = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (e.name === 'node_modules' || e.name.startsWith('.')) continue;
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, out);
    else if (/\.(mjs|ts|js)$/.test(e.name)) out.push(p);
  }
  return out;
}

const exts = ['', '.ts', '.mjs', '.js', '/index.ts'];
let checked = 0;
for (const file of [...walk(path.join(ROOT, 'src')), ...walk(path.join(ROOT, 'scripts'))]) {
  if (file.endsWith('import-guard.selftest.mjs')) continue;   // 跳过自己（正则字面量会被自己扫到）
  const src = fs.readFileSync(file, 'utf8');
  const rel = path.relative(ROOT, file);
  // 静态 import / export-from
  for (const m of src.matchAll(/(?:from\s+|import\s*)['"](\.[^'"]+)['"]/g)) {
    checked++;
    const target = path.resolve(path.dirname(file), m[1]);
    ok(exts.some((x) => fs.existsSync(target + x)), `${rel}: import ${m[1]} 目标不存在`);
  }
  // 动态 import('...')
  for (const m of src.matchAll(/import\(['"](\.[^'"]+)['"]\)/g)) {
    checked++;
    const target = path.resolve(path.dirname(file), m[1]);
    ok(exts.some((x) => fs.existsSync(target + x)), `${rel}: 动态 import ${m[1]} 目标不存在`);
  }
}

console.log(`import-guard 自检：检查 ${checked} 个相对 import，${pass} 通过 / ${fail} 失败`);
process.exit(fail ? 1 : 0);
