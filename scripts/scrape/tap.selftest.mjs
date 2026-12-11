/**
 * 用 jsdom 真跑一遍 scrape.js 的点按逻辑：
 * 模拟手机触摸（pointerdown + 160ms 保持，无移动）与桌面 click，验证动作确实执行。
 */
import fs from 'node:fs';
let JSDOM;
try { ({ JSDOM } = await import('jsdom')); } catch { console.log('跳过：未安装 jsdom（npm i -D jsdom 后可跑）'); process.exit(0); }

const SRC = new URL('../../public/', import.meta.url).pathname.slice(0, -1);
const html = fs.readFileSync(SRC + '/index.html', 'utf8')
  // 去掉真实脚本标签，手动按顺序 eval
  .replace(/<script src="[^"]*"><\/script>/g, '')
  .replace(/<script src="[^"]*<\/script>/g, '');

const dom = new JSDOM(html, { runScripts: 'outside-only', pretendToBeVisual: true, url: 'https://example.test/#scrape' });
const { window } = dom;
const { document } = window;

// ---- 环境桩：japi / toast / localStorage ----
const calls = [];
window.localStorage.setItem('cfem_token', 't');
const mockJapi = async (path, opts) => {
  calls.push([path, (opts && opts.method) || 'GET']);
  if (path.startsWith('/api/scrape/config') && (!opts || opts.method !== 'POST')) {
    return {
      paths: [{ id: 'p1', kind: 'av', driver: '115', name: '测试路径', source: '/片片/测试', dest: '/片片/完成', enabled: true }],
      sources: { javstash: { key: 'k' } },
      gh: { tokenConfigured: true },
    };
  }
  if (path.startsWith('/api/scrape/records')) return { records: [], counts: [], note: '' };
  return {};
};
window.japi = mockJapi;   // app.js 里的同名函数会覆盖全局，所以 eval 之后再挂一次
window.toast = (m, k) => window.__toasts.push([m, k]);
window.__toasts = [];

// ---- 按真实顺序执行两个脚本 ----
const run = (file) => {
  let code = fs.readFileSync(SRC + '/' + file, 'utf8');
  if (file === 'scrape.js') {
    // 注入调试出口（只在测试里做，不改仓库文件）
    code = code.replace('window.initScrape = function () {',
      'window.__dbg = function () { return { tapLog: tapLog.slice(), lastActed: lastActed, watchers: WATCHERS.length, fired: lastFiredAt, paths: cfg.paths.length }; };\n  window.initScrape = function () {');
  }
  return window.eval(code);
};
run('app.js');
window.japi = mockJapi;   // 关键：覆盖 app.js 的同名实现，用我们的假后端
run('scrape.js');

if (typeof window.initScrape !== 'function') {
  console.error('FAIL: window.initScrape 未定义（scrape.js 没跑完）');
  process.exit(1);
}

// 进入刮削页
window.fetch = async () => ({ ok: true, status: 200, text: async () => '{}', json: async () => ({}) });
try {
  window.initScrape();
} catch (e) {
  console.error('initScrape 抛错:', e && e.stack || e);
}
await new Promise((r) => setTimeout(r, 120));

const kinds = document.getElementById('sc-kinds');
const addBtn = kinds.querySelector('[data-add]');
const editBtn = kinds.querySelector('[data-edit]');
const runBtn = kinds.querySelector('[data-runone]');
console.log('卡片渲染:', kinds.children.length, '组；按钮:', !!addBtn, !!editBtn, !!runBtn);
console.log('sc-state:', JSON.stringify(document.getElementById('sc-state').textContent));
console.log('调用:', JSON.stringify(calls));
console.log('kinds 片段:', kinds.innerHTML.replace(/\s+/g, ' ').slice(0, 400));
if (!addBtn) { console.error('FAIL: 没有渲染出 action 按钮'); process.exit(1); }

// ---- 事件工具 ----
function fire(el, type, x = 100, y = 100) {
  const ev = new window.Event(type, { bubbles: true, cancelable: true });
  Object.defineProperty(ev, 'clientX', { value: x });
  Object.defineProperty(ev, 'clientY', { value: y });
  if (type.startsWith('touch') || type === 'touchend' || type === 'touchstart') {
    const t = { clientX: x, clientY: y };
    Object.defineProperty(ev, 'touches', { value: type === 'touchend' ? [] : [t] });
    Object.defineProperty(ev, 'changedTouches', { value: [t] });
  }
  el.dispatchEvent(ev);
  return ev;
}

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
let pass = 0, fail = 0;
const check = (name, ok, extra = '') => { ok ? pass++ : fail++; console.log((ok ? '✓ ' : '✗ ') + name + (extra ? '  ' + extra : '')); };
const dump = (tag) => {
  const st = document.getElementById('sc-state');
  console.log('   ['+tag+'] modals=' + document.querySelectorAll('.modal').length +
    ' sc-state=' + JSON.stringify(st && st.textContent) +
    ' toasts=' + JSON.stringify(window.__toasts.slice(-2)) +
    ' calls=' + JSON.stringify(calls.slice(-3)) +
    ' dbg=' + JSON.stringify(window.__dbg ? window.__dbg() : null));
};

// 1) 手机触摸：pointerdown 后保持 160ms（无移动）→ 应当打开「添加路径」弹层
fire(addBtn, 'pointerdown', 90, 90);
await wait(240);
let modal = document.querySelector('.modal:not(#modal-root)');
check('触摸保持 → 打开添加路径弹层', !!modal);
dump('t1');

// 关掉弹层
if (modal) { modal.remove(); }

// 2) 手机触摸：pointerdown + 明显滑动（150px）→ 不应触发
fire(addBtn, 'pointerdown', 90, 90);
fire(addBtn, 'pointermove', 90, 300);
await wait(240);
modal = document.querySelector('.modal:not(#modal-root)');
check('滑动 → 不触发（不误开弹层）', !modal);
dump('t2');

// 3) 桌面鼠标：mousedown + mouseup（click 序列）→ 打开编辑弹层
fire(editBtn, 'pointerdown', 90, 90);
fire(editBtn, 'pointerup', 90, 90);
await wait(60);
fire(editBtn, 'mousedown', 90, 90);
fire(editBtn, 'mouseup', 90, 90);
await wait(60);
modal = document.querySelector('.modal:not(#modal-root)');
check('鼠标点击 → 打开编辑弹层', !!modal);
dump('t3');
if (modal) { modal.remove(); }

// 4) 触摸抬手路径：pointerdown → pointerup（未到 160ms）也要生效
await wait(320);   // 避开 280ms 去重窗口（模拟两次真实点按的间隔）
fire(runBtn, 'pointerdown', 90, 90);
await wait(20);
fire(runBtn, 'pointerup', 90, 90);
await wait(120);
const triggered = calls.some(([p, m]) => p.startsWith('/api/scrape/trigger') && m === 'POST');
check('快速抬手 → 触发单条刮削（POST /api/scrape/trigger）', triggered, JSON.stringify(calls.slice(-4)));
dump('t4');

// 5) 弹层内按钮：点「保存」不应静默失效
await wait(320);
const modalEl = document.querySelector('.modal:not(#modal-root)');
if (!modalEl) {
  fire(editBtn, 'pointerdown', 90, 90); await wait(240);
}
const m2 = document.querySelector('.modal:not(#modal-root)');
const saveBtn = m2 && m2.querySelector('#pf-save');
check('弹层内保存按钮存在', !!saveBtn);
if (saveBtn) {
  fire(saveBtn, 'pointerdown', 90, 90);
  await wait(240);
  const saved = calls.some(([p, m]) => p === '/api/scrape/config' && m === 'POST');
  check('弹层内保存 → POST /api/scrape/config', saved);
}


// 7) 手指漂移 20px（小于 26px 阈值）→ 仍应算点按（这正是手机上最常见的“点了没反应”）
await wait(320);
const before = document.querySelectorAll('#sc-kinds [data-edit]').length;
fire(addBtn, 'pointerdown', 90, 90);
fire(addBtn, 'pointermove', 106, 104);   // 漂移 ~20px
await wait(240);
check('手指漂移 20px 仍触发', !!document.querySelector('.modal:not(#modal-root)'));
document.querySelectorAll('.modal:not(#modal-root)').forEach((m) => m.remove());

// 8) 「配置数据源」必须走自己的处理函数（不是被“开始”抢走）
await wait(320);
fire(kinds.querySelector('[data-src]'), 'pointerdown', 90, 90);
await wait(240);
const srcModal = document.querySelector('.modal:not(#modal-root)');
const srcTitle = srcModal ? (srcModal.querySelector('.modal-head b') || {}).textContent : '';
check('配置数据源 → 打开数据源弹层', !!srcModal && /数据源/.test(srcTitle || ''), JSON.stringify(srcTitle));
document.querySelectorAll('.modal:not(#modal-root)').forEach((m) => m.remove());

// 9) 「删除」必须走删除处理函数（卡片数减少）
await wait(320);
const pathsBefore = window.__dbg().paths;
fire(kinds.querySelector('[data-del]'), 'pointerdown', 90, 90);
await wait(320);
const pathsAfter = window.__dbg().paths;
check('删除 → cfg.paths 减少 1', pathsAfter === pathsBefore - 1, pathsBefore + '→' + pathsAfter + ' ' + JSON.stringify(window.__dbg().tapLog));

// 10) 点弹层背景板 → 关闭弹层（正常行为，自检不该报错）
await wait(320);
fire(kinds.querySelector('[data-add]'), 'pointerdown', 90, 90);
await wait(240);
const wrap = document.querySelector('.modal:not(#modal-root)');
check('重新打开弹层', !!wrap);
await wait(320);   // 模拟人手间隔，避开 150ms 去重
if (wrap) {
  fire(wrap, 'pointerdown', 5, 5);
  fire(wrap, 'pointerup', 5, 5);
  await wait(120);
}
check('点背景板 → 弹层关闭', !document.querySelector('.modal:not(#modal-root)'));

// 11) 只有原生 click（模拟指针事件不可用的内核）→ 也必须生效
await wait(320);
const editBtn2 = document.querySelectorAll('#sc-kinds [data-edit]')[0];
fire(editBtn2, 'click', 90, 90);
await wait(120);
check('仅原生 click → 打开编辑弹层', !!document.querySelector('.modal:not(#modal-root)'));
document.querySelectorAll('.modal:not(#modal-root)').forEach((m) => m.remove());

// 6) 自检不应在正常点按时报错（#sc-state 不该出现「却没触发动作」）
const st = document.getElementById('sc-state');
check('状态行无失败提示', !(st && st.textContent.includes('却没触发动作')), JSON.stringify(st && st.textContent));

console.log('\n结果：通过 ' + pass + '，失败 ' + fail);
process.exit(fail ? 1 : 0);
