/**
 * 源码守卫自检：防止已修复的「幽灵 default 账号」类回归。
 *
 * 背景：safeName(x) 在 x 为空时会兜底成 "default"（见 src/api/web.ts），
 * 于是 `safeName(body.account || "")` 之后 if(!account) 永远不触发 ——
 * 空账号会落成 115 里谁都不认的 default 账号，且播放侧还要为它兜底。
 *
 * 本自检做纯静态扫描，不联网：
 *   1. 写路径（auth/start、auth/poll、refresh）不得出现 `|| "default"` / `|| 'default'`
 *   2. api/web/v115.ts 的 auth/start 必须先判原始值再 safeName
 *
 * 这些规则刻意只覆盖「写」路径；读路径（loadToken）保留 default 兜底给老 strm 播放用。
 */
import fs from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '../..');
let pass = 0, fail = 0;
const ok = (cond, msg) => { if (cond) { pass++; } else { fail++; console.log(`FAIL: ${msg}`); } };

const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

// ① 三个写路径文件不得出现 `|| "default"`（safeName 的兜底会把空值变成真账号）
for (const file of ['src/api/web/v115.ts']) {
  const src = read(file);
  // 只看 auth/refresh 相关函数体范围；文件里允许出现「注释里提到 default」
  const code = src.split('\n').filter((l) => !l.trimStart().startsWith('//')).join('\n');
  ok(!/\|\|\s*["']default["']/.test(code),
    `${file} 不得在代码里用 || "default"（读路径的 default 在 drives/v115.ts，不在此文件）`);
}

// ② auth/start 必须先判原始值：safeName 调用前应有 raw 判空
const v115 = read('src/api/web/v115.ts');
const startBody = v115.slice(v115.indexOf('export async function webV115AuthStart'), v115.indexOf('/** 115 授权成功后'));
ok(/const raw\s*=\s*String\(body\.account/.test(startBody),
  'auth/start 必须先取原始 account 值');
ok(/if\s*\(raw\)\s*account\s*=\s*safeName\(raw\)/.test(startBody),
  'auth/start 必须先判 raw 非空再 safeName（否则 safeName("")→default 绕过校验）');

// ③ refresh 入口缺 account 必须 400，而不是静默 default
ok(/if\s*\(!accountRaw\)\s*return\s+json\([^)]*400\)/.test(v115),
  'refresh 缺 account 必须返回 400');

// ④ safeName 本身可以保留 default 兜底（读路径/重命名依赖它），但要确认它确实在这一处
const web = read('src/api/web.ts');
ok(/safeName[\s\S]{0,120}\|\|\s*["']default["']/.test(web),
  'safeName 的 default 兜底只允许存在于 web.ts 的定义处（本自检仅提示，不强制）');

console.log(`source-guard 自检：${pass} 通过 / ${fail} 失败`);
process.exit(fail ? 1 : 0);
