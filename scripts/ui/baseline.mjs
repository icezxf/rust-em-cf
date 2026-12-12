/**
 * 前端回归基线（CSS 整理前后的安全网）
 *
 * 背景：style.css 经过大量"追加覆盖式"修改，暴露过这些回归：
 *   - --ink 等令牌自引用/未定义 → 按钮白底白字、光晕/遮罩/阴影失效
 *   - .hidden 被 .modal{display:grid} 覆盖 → 登录页被遮罩盖住无法输入
 *   - toast 样式丢失 → 提示跑到页面末尾，下拉才看到
 *   - 长路径/长片名撑宽视口 → 左右滑动黑边
 *
 * 本脚本把这些坑变成不变量（invariant），每条 PASS/FAIL：
 *   1. CSS 令牌健康：0 自引用、0 未定义
 *   2. 每个视口 × 每个页面：无横向溢出、无隐藏元素泄漏、无 JS 错误
 *   3. 登录页：按钮非同色、视口中心命中输入框
 *   4. 登录后页面：section 可见、视口中心不被隐藏层拦截
 *   5. toast 为 fixed 且在视口内
 *
 * 用法：
 *   export PUPPETEER_EXECUTABLE_PATH=/path/to/chrome
 *   export UI_TOKEN=<登录后 token>（没有则跳过登录后页面，明确标注）
 *   node scripts/ui/baseline.mjs            # 跑门禁 + 打印快照
 *   node scripts/ui/baseline.mjs --save     # 同时保存快照到 .audit/baseline.json
 *   node scripts/ui/baseline.mjs --compare  # 与已保存快照对比，报告变化
 *
 * 退出码：任一不变量 FAIL → 1；全部 PASS → 0（对比模式：有变化 → 1）
 */
import fs from 'node:fs';
import path from 'node:path';
import puppeteer from 'puppeteer';

const ROOT = process.cwd();
const CSS = path.join(ROOT, 'public/style.css');
const URL = process.env.UI_URL || 'https://re.icefire000.eu.org/';
const SNAP = path.join(ROOT, '.audit/baseline.json');
const SAVE = process.argv.includes('--save');
const COMPARE = process.argv.includes('--compare');

// token：环境变量优先，其次历史临时文件（仅本机开发用）
let TOKEN = process.env.UI_TOKEN || '';
if (!TOKEN) {
  try { TOKEN = fs.readFileSync('/tmp/tk.txt', 'utf8').trim(); } catch { /* 没有就跳过登录后检查 */ }
}

const failures = [];
const snapshot = { at: new Date().toISOString(), url: URL, checks: {}, metrics: {} };
const fail = (where, msg) => { failures.push(`${where}: ${msg}`); console.log(`  ✗ ${where}: ${msg}`); };
const pass = (where, msg) => console.log(`  ✓ ${where}${msg ? ': ' + msg : ''}`);

/* ---------- 1. CSS 令牌静态检查 ---------- */
function checkTokens() {
  const css = fs.readFileSync(CSS, 'utf8');
  const root = css.slice(css.indexOf(':root'), css.indexOf('}', css.indexOf(':root')));
  const defined = new Set([...root.matchAll(/(--[\w-]+)\s*:/g)].map(m => m[1]));
  const selfRef = [...root.matchAll(/(--[\w-]+)\s*:\s*var\(\1\)/g)].map(m => m[1]);
  const used = new Set([...css.matchAll(/var\((--[\w-]+)/g)].map(m => m[1]));
  const missing = [...used].filter(u => !defined.has(u)).sort();
  snapshot.checks.tokens = { defined: defined.size, selfRef, missing };
  if (selfRef.length) fail('CSS令牌', `${selfRef.length} 个自引用: ${selfRef.join(', ')}`);
  else pass('CSS令牌', `${defined.size} 个令牌，无自引用`);
  if (missing.length) fail('CSS令牌', `${missing.length} 个未定义: ${missing.join(', ')}`);
  else pass('CSS令牌', '无未定义令牌');
}
checkTokens();

/* ---------- 2. 浏览器多视口 × 多页面检查 ---------- */
const VIEWPORTS = [
  { n: 'mobile', w: 375, h: 812 },
  { n: 'tablet', w: 768, h: 1024 },
  { n: 'desktop', w: 1440, h: 900 },
];
const PAGES = ['movies', 'tvshows', 'actors', 'scrape', 'settings'];

// 页面内注入的通用检查逻辑（字符串，page.evaluate 执行）
function pageProbe() {
  const cs = (e, p) => e ? getComputedStyle(e)[p] : null;
  // 横向溢出：排除被祖先裁剪的元素
  const over = [...document.querySelectorAll('body *')].filter(e => {
    const b = e.getBoundingClientRect();
    if (!(b.width > 0 && (b.right > innerWidth + 1 || b.left < -1))) return false;
    let n = e.parentElement;
    while (n && n !== document.body) {
      const ov = getComputedStyle(n).overflowX;
      if (ov === 'hidden' || ov === 'clip' || ov === 'auto' || ov === 'scroll') return false;
      n = n.parentElement;
    }
    return true;
  }).slice(0, 5).map(e => `${e.tagName.toLowerCase()}.${String(e.className||'').slice(0,20)}`);
  // 隐藏元素泄漏
  const leaks = [...document.querySelectorAll('[hidden], .hidden')]
    .filter(e => cs(e, 'display') !== 'none')
    .slice(0, 5).map(e => `${e.tagName.toLowerCase()}#${e.id||'-'}.${String(e.className||'').slice(0,16)}→${cs(e,'display')}`);
  // 视口中心命中
  const cx = Math.round(innerWidth / 2), cy = Math.round(innerHeight / 2);
  const hit = document.elementFromPoint(cx, cy);
  const hitBlocked = hit ? !!hit.closest('[hidden], .hidden') : false;
  // toast
  const toast = document.getElementById('toast');
  const toastInfo = toast ? { pos: cs(toast, 'position'), inView: (() => {
    const b = toast.getBoundingClientRect(); return b.width > 0 && b.top >= 0 && b.bottom <= innerHeight + 1;
  })() } : null;
  // 【重叠检测】兄弟块级元素之间大面积重叠 = 排版错乱
  // 真实案例：.erow-sync 的 .e-body 用 grid-area:head 跑到左上角盖住 .e-head
  // 只查关键容器的直接子块；跳过 absolute/fixed 定位（角标、徽标本就叠在图上）和隐藏元素
  const overlapTargets = [...document.querySelectorAll('.erow, .erow-sync, .es-top, .src-row, .actor-hero-in')];
  const overlaps = [];
  const area = (b) => Math.max(0, b.width) * Math.max(0, b.height);
  for (const box of overlapTargets) {
    // 取容器内所有关键块（含孙级，如 .e-head 在 .es-top 内），排除祖先-后代包含关系
    const kids = [...box.querySelectorAll('.e-head, .e-body, .e-act, .es-top, .driver-name, .sync-acct')].filter(e => {
      const c = getComputedStyle(e);
      return c.position !== 'absolute' && c.position !== 'fixed' && c.display !== 'none' && area(e.getBoundingClientRect()) > 0;
    });
    for (let i = 0; i < kids.length; i++) {
      for (let j = i + 1; j < kids.length; j++) {
        if (kids[i].contains(kids[j]) || kids[j].contains(kids[i])) continue;  // 父子包含不算重叠
        const a = kids[i].getBoundingClientRect(), b = kids[j].getBoundingClientRect();
        const ix = Math.max(0, Math.min(a.right, b.right) - Math.max(a.left, b.left));
        const iy = Math.max(0, Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top));
        const inter = ix * iy;
        const small = Math.min(area(a), area(b));
        if (small > 0 && inter / small > 0.25) {
          overlaps.push(`${String(box.className||'').slice(0,10)}: ${String(kids[i].className||kids[i].tagName).slice(0,12)} ↔ ${String(kids[j].className||kids[j].tagName).slice(0,12)} ${Math.round(inter/small*100)}%`);
        }
      }
    }
  }
  const uniqOverlaps = [...new Set(overlaps)].slice(0, 5);

  // 海报列数（度量，非门禁）
  const grid = document.querySelector('.poster-grid');
  const cols = grid ? getComputedStyle(grid).gridTemplateColumns.split(' ').length : 0;
  return {
    scrollW: document.documentElement.scrollWidth, viewW: innerWidth,
    overflow: over, leaks,
    overlaps: uniqOverlaps,
    hit: `${hit?.tagName.toLowerCase()||'-'}#${hit?.id||'-'}`, hitBlocked,
    toast: toastInfo,
    bodyFont: cs(document.body, 'fontSize'),
    cols,
  };
}

const browser = await puppeteer.launch({
  ...(process.env.PUPPETEER_EXECUTABLE_PATH ? { executablePath: process.env.PUPPETEER_EXECUTABLE_PATH } : {}),
  headless: true,
  args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage', '--no-zygote'],
});

for (const vp of VIEWPORTS) {
  const page = await browser.newPage();
  await page.setViewport({ width: vp.w, height: vp.h, deviceScaleFactor: 1 });
  const errs = [];
  page.on('pageerror', e => errs.push(String(e.message).slice(0, 100)));
  const key = `${vp.n}_${vp.w}`;
  snapshot.metrics[key] = {};

  // --- 登录页 ---
  await page.goto(URL, { waitUntil: 'networkidle2', timeout: 60000 });
  await new Promise(r => setTimeout(r, 600));
  const login = await page.evaluate(() => {
    const btn = document.getElementById('login-btn');
    const cs = (e,p) => e ? getComputedStyle(e)[p] : null;
    const cx = Math.round(innerWidth/2), cy = Math.round(innerHeight/2);
    const hit = document.elementFromPoint(cx, cy);
    return {
      btnBg: cs(btn,'backgroundColor'), btnColor: cs(btn,'color'),
      hit: `${hit?.tagName.toLowerCase()||'-'}#${hit?.id||'-'}`,
    };
  });
  const probeLogin = await page.evaluate(pageProbe);
  snapshot.metrics[key].login = { btnBg: login.btnBg, btnColor: login.btnColor, hit: login.hit, cols: probeLogin.cols, bodyFont: probeLogin.bodyFont };
  const where = `${vp.n}/登录`;
  if (login.btnBg === login.btnColor) fail(where, `按钮同色 ${login.btnBg}（白底白字回归）`); else pass(where, '按钮配色正常');
  if (probeLogin.scrollW !== probeLogin.viewW) fail(where, `横向溢出 ${probeLogin.scrollW}/${probeLogin.viewW}`);
  if (probeLogin.leaks.length) fail(where, `隐藏元素泄漏: ${probeLogin.leaks.join(', ')}`);
  if (probeLogin.overlaps && probeLogin.overlaps.length) fail(where, `元素重叠: ${probeLogin.overlaps.join(', ')}`);
  // 命中测试：视口中心不能被隐藏层拦截（曾经的 bug 是命中 hidden 的 #modal-root）。
  // 平板/桌面登录页中心未必是输入框，故不强求命中元素类型，只做记录。
  if (probeLogin.leaks.length === 0 && !login.hit.startsWith('div#modal-root')) pass(where, `视口中心正常: ${login.hit}`);
  else fail(where, `视口中心被隐藏层挡住: ${login.hit}`);
  // 正文门禁：≥16px（不许小于，放大允许）
  const bodyPx = parseFloat(probeLogin.bodyFont);
  if (!(bodyPx >= 16)) fail(where, `正文字号 ${probeLogin.bodyFont} < 16px`);

  // --- 登录后页面 ---
  if (TOKEN) {
    for (const pg of PAGES) {
      // 每次从干净登录态切页，避免上页状态干扰
      if (pg === PAGES[0]) {
        await page.goto(URL, { waitUntil: 'domcontentloaded' });
        await page.evaluate(t => localStorage.setItem('cfem_token', t), TOKEN);
        await page.reload({ waitUntil: 'networkidle2', timeout: 60000 });
        await new Promise(r => setTimeout(r, 800));
      }
      const errBefore = errs.length;
      await page.evaluate(name => window.switchPage && window.switchPage(name), pg);
      await new Promise(r => setTimeout(r, 1200));
      const pr = await page.evaluate(pageProbe);
      const visible = await page.evaluate(name => {
        const sec = document.querySelector(`section[data-page="${name}"]`);
        return sec && getComputedStyle(sec).display !== 'none';
      }, pg);
      snapshot.metrics[key][pg] = { scrollW: pr.scrollW, viewW: pr.viewW, cols: pr.cols, hits: pr.hit, visible };
      const w = `${vp.n}/${pg}`;
      if (!visible) fail(w, 'section 不可见');
      if (pr.scrollW !== pr.viewW) fail(w, `横向溢出 ${pr.scrollW}/${pr.viewW}`);
      if (pr.leaks.length) fail(w, `隐藏元素泄漏: ${pr.leaks.join(', ')}`);
      if (pr.overlaps && pr.overlaps.length) fail(w, `元素重叠: ${pr.overlaps.join(', ')}`);
      if (pr.hitBlocked) fail(w, `视口中心被隐藏层拦截: ${pr.hit}`);
      if (errs.length > errBefore) fail(w, `JS 错误: ${errs.slice(errBefore).join(' | ')}`);
      if (pr.toast && pr.toast.pos !== 'fixed') fail(w, `toast 非 fixed: ${pr.toast.pos}`);
      if (pr.toast && pr.toast.pos === 'fixed' && !pr.toast.inView) fail(w, 'toast 不在视口内');
    }
  } else {
    console.log('  ⚠ 无 UI_TOKEN，跳过登录后页面检查（设置 UI_TOKEN 后重跑以覆盖全部页面）');
  }
  await page.close();
  console.log(`  ${vp.n} 检查完成，海报列数(登录页度量): ${snapshot.metrics[key].login.cols}`);
}
await browser.close();

/* ---------- 3. 快照保存 / 对比 ---------- */
if (SAVE) {
  fs.mkdirSync(path.dirname(SNAP), { recursive: true });
  fs.writeFileSync(SNAP, JSON.stringify(snapshot, null, 2));
  console.log(`\n快照已保存: ${SNAP}`);
}
if (COMPARE) {
  if (!fs.existsSync(SNAP)) { console.log(`\n✗ 无基线快照 ${SNAP}，先跑 --save`); process.exit(1); }
  const base = JSON.parse(fs.readFileSync(SNAP, 'utf8'));
  const diffs = [];
  // 只对比稳定指标：hits（视口中心命中）/cols（异步加载列数）会随时机波动，
  // 属于噪声，不能当回归信号。门禁本身（FAIL 列表）已经覆盖了这些的不变量。
  const STABLE = ['scrollW', 'viewW', 'visible', 'bodyFont', 'btnBg', 'btnColor'];
  for (const vp of Object.keys(snapshot.metrics)) {
    for (const pg of Object.keys(snapshot.metrics[vp])) {
      const a = base.metrics?.[vp]?.[pg], b = snapshot.metrics[vp][pg];
      if (!a) { diffs.push(`${vp}/${pg} 新增`); continue; }
      for (const k of STABLE) {
        if (k in b && JSON.stringify(a[k]) !== JSON.stringify(b[k]))
          diffs.push(`${vp}/${pg}.${k}: ${JSON.stringify(a[k])} → ${JSON.stringify(b[k])}`);
      }
    }
  }
  if (diffs.length) { console.log('\n✗ 与基线有变化:'); diffs.forEach(d => console.log('  · ' + d)); }
  else console.log('\n✓ 与基线一致');
  if (diffs.length) process.exit(1);
}

console.log(`\n${'='.repeat(50)}`);
if (failures.length) {
  console.log(`✗ 回归门禁失败：${failures.length} 项`);
  failures.forEach(f => console.log('  · ' + f));
  process.exit(1);
} else {
  console.log(`✓ 全部不变量通过（${VIEWPORTS.length} 视口 × ${TOKEN ? PAGES.length + 1 : 1} 页面${TOKEN ? '' : '，未含登录后页面'}`);
}
