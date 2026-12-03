#!/usr/bin/env node
/* 前端静态审计：node scripts/audit-frontend.cjs（在项目根运行） */
const fs = require("fs");
const path = require("path");

const root = path.join(__dirname, "..");   // 脚本在 scripts/ 下，项目根是上一层
const html = fs.readFileSync(path.join(root, "public/index.html"), "utf8");
const js = fs.readFileSync(path.join(root, "public/app.js"), "utf8");
const css = fs.readFileSync(path.join(root, "public/style.css"), "utf8");

let fail = 0;

// 1) JS 语法检查
try {
  new Function(js);
  console.log("[OK] app.js 语法检查通过 (new Function)");
} catch (e) {
  fail++;
  console.log("[FAIL] app.js 语法错误: " + e.message);
}

// 2) HTML id vs $("literal")
const htmlIds = new Set([...html.matchAll(/\bid="([^"]+)"/g)].map((m) => m[1]));
const jsIds = new Set([...js.matchAll(/\$\("([^"\n]+)"\)/g)].map((m) => m[1]));
// 动态生成的 id（由代码在创建元素时注入），不算缺失
const dynamic = new Set([
  "toast", "qr-copy", "tv-back", "ep-play-first", "actor-menu",
  "actor-hero", "actor-hero-photo", "actor-avatar-panel", "actor-avatar-grid",
  "actor-avatar-state", "avp-state", "avp-grid", "dp-crumb", "dp-list",
  "dp-pick-current", "dp-back", "dp-done", "lb-name", "lb-type", "lb-paths",
  "lb-browse", "lb-browser", "lb-err", "lb-ok", "lb-up", "lb-pickcur",
  "nu-name", "nu-pass", "nu-err", "nu-ok", "eu-name", "eu-pass", "eu-state",
  "eu-save", "acc-name-input", "acc-app-input", "acc-ok", "ren-to", "ren-ok",
  "ol-d-name", "ol-d-addr", "ol-d-user", "ol-d-pass", "ol-d-err", "ol-d-ok",
  "m-f-genres", "m-f-tags", "m-f-years", "m-f-rating", "m-f-count", "m-f-reset", "m-f-done",
  "t-f-genres", "t-f-tags", "t-f-years", "t-f-rating", "t-f-count", "t-f-reset", "t-f-done",
  "v115-qr-box", "d139-qr-box", "m-more-wrap", "t-more-wrap",
]);
const missing = [...jsIds].filter((id) => !htmlIds.has(id) && !dynamic.has(id));
if (missing.length) { fail++; console.log("[FAIL] 缺失 DOM id: " + missing.join(", ")); }
else console.log("[OK] DOM id 审计通过 (0 缺失)");

// 3) function 定义 vs 调用
const defs = new Set([...js.matchAll(/\bfunction\s+([A-Za-z_$][\w$]*)\s*\(/g)].map((m) => m[1]));
const calls = new Set([...js.matchAll(/\b([A-Za-z_$][\w$]*)\s*\(/g)].map((m) => m[1]));
const builtins = new Set([
  "if", "for", "while", "switch", "catch", "function", "return", "typeof", "new",
  "Number", "String", "Boolean", "Array", "Object", "Map", "Set", "Date", "Math",
  "JSON", "Promise", "Error", "encodeURIComponent", "decodeURIComponent", "parseInt",
  "parseFloat", "isNaN", "setTimeout", "clearTimeout", "requestAnimationFrame",
  "fetch", "alert", "confirm", "prompt", "history", "localStorage", "console",
  "Intl", "RegExp", "Symbol", "BigInt", "Reflect", "Proxy", "await", "async",
]);
const undef = [...calls].filter((n) => !defs.has(n) && !builtins.has(n) && !js.includes("const " + n) && !js.includes("let " + n) && !js.includes("var " + n));
if (undef.length) console.log("[WARN] 可能被误判为未定义的调用: " + undef.join(", "));
else console.log("[OK] 函数调用审计通过 (0 未定义)");

// 4) CSS 花括号平衡
let depth = 0, bad = false;
for (const c of css) { if (c === "{") depth++; else if (c === "}") { depth--; if (depth < 0) bad = true; } }
if (bad || depth !== 0) { fail++; console.log("[FAIL] CSS 花括号不平衡: depth=" + depth); }
else console.log("[OK] CSS 花括号平衡");

// 5) DOM 桩顶层执行（抓掉丢失的函数 / ReferenceError）
{
  const noop = () => {};
  const stubEl = () => ({
    classList: { toggle: noop, contains: () => true, add: noop, remove: noop },
    style: {}, dataset: {}, options: [], children: [], childElementCount: 0,
    value: "", textContent: "", innerHTML: "", checked: false, disabled: false,
    appendChild: noop, insertAdjacentHTML: noop, remove: noop, focus: noop,
    querySelector: () => stubEl(), querySelectorAll: () => [],
    addEventListener: noop, removeEventListener: noop, setAttribute: noop,
    closest: () => null, contains: () => false,
  });
  const ids = new Set([...html.matchAll(/\bid="([^"]+)"/g)].map((m) => m[1]));
  global.document = {
    getElementById: (id) => (ids.has(id) ? stubEl() : null),
    querySelector: () => stubEl(),
    querySelectorAll: () => [],
    createElement: () => stubEl(),
    body: stubEl(),
    addEventListener: noop, removeEventListener: noop,
  };
  global.window = { addEventListener: noop, innerWidth: 400, innerHeight: 800 };
  global.location = { hash: "" };
  global.history = { replaceState: noop };
  global.localStorage = { getItem: () => null, setItem: noop, removeItem: noop };
  global.fetch = noop;
  global.navigator = { clipboard: null };
  global.requestAnimationFrame = noop;
  try {
    new Function(js)();
    console.log("[OK] DOM 桩顶层执行通过 (0 ReferenceError)");
  } catch (e) {
    fail++;
    console.log("[FAIL] DOM 桩顶层执行失败: " + e.message);
  }
}

// 6) HTML 主要标签配平（div/section/details）
for (const tag of ["div", "section", "details", "nav", "main", "aside"]) {
  const open = (html.match(new RegExp("<" + tag + "\\b", "g")) || []).length;
  const close = (html.match(new RegExp("</" + tag + ">", "g")) || []).length;
  if (open !== close) { fail++; console.log("[FAIL] <" + tag + "> 不配平: " + open + " open / " + close + " close"); }
}
if (!fail) console.log("[OK] HTML 主要标签配平");

// 检查：同步函数被当 Promise 用（xxx().catch 但 xxx 非 async）——曾导致
// "Cannot read properties of undefined (reading 'catch')"
{
  const asyncFns = new Set([...js.matchAll(/async function ([A-Za-z_$][\w$]*)/g)].map((m) => m[1]));
  const syncFns = new Set([...js.matchAll(/(?:^|\n)function ([A-Za-z_$][\w$]*)/g)].map((m) => m[1]));
  const bad = [];
  for (const m of js.matchAll(/([A-Za-z_$][\w$]*)\([^()]*\)\.catch\(/g)) {
    const n = m[1];
    if (syncFns.has(n) && !asyncFns.has(n)) bad.push(n);
  }
  const uniq = [...new Set(bad)];
  if (uniq.length) fail("同步函数被当 Promise 用: " + uniq.join(", "));
  else console.log("[OK] 所有 .catch() 目标均为 async");
}

// 检查：CSS 令牌自引用 / 引用了未定义的令牌
{
  const rootMatch = css.match(/:root\s*\{([\s\S]*?)\}/);
  const root = rootMatch ? rootMatch[1] : "";
  // 令牌也可能定义在组件选择器上（如 --ctl-h 定义在 .lib-bar），全文件扫描
  const defined = new Set([...css.matchAll(/(--[\w-]+)\s*:/g)].map((m) => m[1]));
  const selfRef = [];
  for (const m of root.matchAll(/(--[\w-]+)\s*:\s*([^;]+);/g)) {
    if (m[2].includes("var(" + m[1] + ")")) selfRef.push(m[1]);
  }
  const used = new Set([...css.matchAll(/var\((--[\w-]+)/g)].map((m) => m[1]));
  const undefinedVars = [...used].filter((v) => !defined.has(v));
  if (selfRef.length) fail("CSS 令牌自引用（值为 var(自身)，等于没定义）: " + selfRef.join(", "));
  else console.log("[OK] CSS 令牌无自引用");
  if (undefinedVars.length) console.log("[WARN] 引用了未定义的令牌: " + undefinedVars.join(", "));
  else console.log("[OK] 所有 var(--x) 都有定义");
}

console.log("\n行数: index.html=" + html.split("\n").length +
  ", app.js=" + js.split("\n").length + ", style.css=" + css.split("\n").length);
console.log(fail ? "审计失败: " + fail + " 项" : "审计全部通过");
process.exit(fail ? 1 : 0);
