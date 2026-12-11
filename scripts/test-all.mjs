#!/usr/bin/env node
/**
 * 跑所有自检：**唯一入口**
 *
 * 约定：所有自检文件都命名为 `*.selftest.mjs`，放在被测模块旁边。
 * 新增自检只要按这个命名放进去，不用改这里、也不用改 CI。
 *
 * 用法：
 *   node scripts/test-all.mjs           # 全跑
 *   node scripts/test-all.mjs --quiet   # 只输出失败项与总计
 *
 * 退出码：全部通过 0，有失败 1（CI 用这个判定）
 */
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const ROOT = path.resolve(import.meta.dirname, '..');
const QUIET = process.argv.includes('--quiet');

/** 递归找 *.selftest.mjs（跳过 node_modules） */
function findTests(dir) {
  const out = [];
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (e.name === 'node_modules' || e.name.startsWith('.')) continue;
    const p = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...findTests(p));
    else if (e.name.endsWith('.selftest.mjs')) out.push(p);
  }
  return out;
}

const tests = findTests(path.join(ROOT, 'scripts')).sort();
if (!tests.length) {
  console.log('没找到任何 *.selftest.mjs');
  process.exit(1);
}

let failed = 0;
const lines = [];
for (const file of tests) {
  const rel = path.relative(ROOT, file);
  const t0 = Date.now();
  try {
    const out = execFileSync(process.execPath, ['--no-network-family-autoselection', file], {
      cwd: ROOT, encoding: 'utf8', timeout: 180000, stdio: ['ignore', 'pipe', 'pipe'],
    });
    const last = out.trim().split('\n').pop() || 'ok';
    const ms = Date.now() - t0;
    lines.push(`  ✓ ${rel.padEnd(46)} ${String(ms).padStart(5)}ms  ${last.slice(0, 40)}`);
  } catch (e) {
    failed += 1;
    const msg = String((e.stdout || '') + (e.stderr || '') || e.message).trim().split('\n').slice(-4).join('\n      ');
    lines.push(`  ✗ ${rel}\n      ${msg}`);
  }
}

if (!QUIET) console.log(lines.join('\n'));
else if (failed) console.log(lines.filter((l) => l.includes('✗')).join('\n'));

console.log(`\n自检：${tests.length - failed}/${tests.length} 通过${failed ? `，${failed} 个失败` : ''}`);
process.exit(failed ? 1 : 0);
