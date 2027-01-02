/* ============================================================
   Rust-Em CF 管理端 · 干净重写版 v3
   分区：工具函数 → 认证/路由 → 首页 → 演员 → 设置 → 启动
   ============================================================ */

// ===== 工具函数 =====
const TOKEN_KEY = "cfem_token";
const homeCache = new Map();   // scope -> { at, data }，切页时复用，最多 30s
const state = {
  token: localStorage.getItem(TOKEN_KEY) || "",
  user: null,
  libraries: [],
  page: "movies",
  libId: 0,
  level: "library",
  parentTitle: "",
  nav: [],          // 剧集下钻栈 [{id, title, level}]
  items: [],
  total: 0,
  offset: 0,
};

const $ = (id) => document.getElementById(id);
const hidden = (el, v = true) => { if (el) el.classList.toggle("hidden", v); };
const esc = (v) => String(v == null ? "" : v).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const isAdmin = () => Boolean(state.user && state.user.isAdmin === true);

/** 统一请求：401/403 都必须先 logout（显示登录页/隐藏 app）再抛错 */
let authGeneration = 0;   // 每次登录/登出 +1，用来丢弃旧 token 时代的飞行请求

async function api(path, options = {}) {
  const headers = Object.assign({}, options.headers || {});
  const usedToken = state.token;
  const gen = authGeneration;
  if (usedToken) headers.Authorization = "Bearer " + usedToken;
  if (options.body) headers["Content-Type"] = "application/json";
  // 超时保护：Worker 卡住时 fetch 可以挂很久，界面表现为骨架屏永久转圈，
  // 用户分不清「慢」和「死」。默认 20s，可由调用方覆盖。
  const ctrl = typeof AbortController === "function" ? new AbortController() : null;
  const timeoutMs = Number(options.timeoutMs) || 20000;
  // timeoutMs 是我们自己的选项，不能透传给 fetch
  const { timeoutMs: _tmo, ...fetchOpts } = options;
  const timer = ctrl ? setTimeout(() => ctrl.abort(), timeoutMs) : 0;
  let r;
  try {
    r = await fetch(path, Object.assign({}, fetchOpts, { headers, signal: ctrl ? ctrl.signal : fetchOpts.signal }));
  } catch (e) {
    if (timer) clearTimeout(timer);
    if (e && (e.name === "AbortError" || /abort/i.test(String(e.message || "")))) {
      throw new Error("请求超时（" + Math.round(timeoutMs / 1000) + "s），请检查网络后重试");
    }
    throw e;
  } finally {
    if (timer) clearTimeout(timer);
  }
  if (r.status === 401 || r.status === 403) {
    // 竞态保护：如果期间已经重新登录（代际变了），旧请求的 403 不能踢掉新会话
    if (gen === authGeneration && usedToken === state.token && usedToken) {
      logout("会话已失效，请重新登录");
    }
    throw new Error("会话已失效");
  }
  return r;
}

/** JSON 请求：解析失败/非 2xx 都归一为 {error} 或抛错 */
async function japi(path, options = {}) {
  const r = await api(path, options);
  const text = await r.text();
  let data;
  try { data = JSON.parse(text); } catch { data = null; }
  if (!r.ok) {
    const msg = (data && (data.error || data.message)) || ("HTTP " + r.status);
    throw new Error(msg);
  }
  if (!data || typeof data !== "object") throw new Error("响应格式错误");
  return data;
}

function toast(msg, tone = "info") {
  let el = $("toast");
  if (!el) {
    el = document.createElement("div");
    el.id = "toast";
    el.className = "toast";
    // 读屏器需要 live region 才能播报；错误用 assertive 立即打断
    el.setAttribute("role", "status");
    el.setAttribute("aria-live", "polite");
    el.setAttribute("aria-atomic", "true");
    document.body.appendChild(el);
  }
  el.setAttribute("aria-live", tone === "err" ? "assertive" : "polite");
  el.textContent = msg;
  el.className = "toast show " + (tone === "err" ? "err" : tone === "ok" ? "ok" : "");
  clearTimeout(toast._t);
  toast._t = setTimeout(() => { el.className = "toast"; }, 4500);
}
// 刮削子模块（scrape.js）通过 window.toast 显示提示；不挂出去它就只能 console.log
window.toast = toast;

// 头像兜底：加载失败或被返回 1×1 占位时，换成「无头像」，避免看起来"有头像却刷不出来"
function fallbackActorImg(img) {
  if (!img || img.dataset.fb === "1") return;
  img.dataset.fb = "1";
  const box = img.parentElement;
  if (!box) return;
  // 注意：加载失败 ≠ 没有头像。
  // 「无头像」筛选只认 D1 里 thumb 是否为空（服务端 hasThumb），
  // 这里只做显示兜底，不改 hasThumb，否则筛选会失真。
  img.remove();
  const no = document.createElement("div");
  no.className = "noimg";
  no.textContent = "加载失败";
  no.title = "D1 里有头像记录，但图片没能加载出来";
  box.prepend(no);
}
const isActorImg = (el) => !!el && el.tagName === "IMG" && (!!el.closest(".actor-photo") || el.id === "actor-hero-photo");
document.addEventListener("error", (e) => { if (isActorImg(e.target)) fallbackActorImg(e.target); }, true);
document.addEventListener("load", (e) => {
  const img = e.target;
  if (isActorImg(img) && img.naturalWidth <= 1) fallbackActorImg(img);
}, true);

/**
 * 手机端问题排查用：任何未捕获的 JS 错误都直接画在屏幕顶部。
 * 以前这类错误只进控制台，手机上根本看不到，表现就是「点了没反应」。
 * 提示可点关闭；同一条只报一次，避免刷屏。
 */
const errSeen = new Set();
function showFatal(msg) {
  const text = String(msg || "").slice(0, 300);
  if (!text || errSeen.has(text)) return;
  errSeen.add(text);
  let box = document.getElementById("js-err");
  if (!box) {
    box = document.createElement("div");
    box.id = "js-err";
    box.style.cssText = "position:fixed;left:8px;right:8px;top:8px;z-index:9999;background:#3a1113;color:#ffd9d9;" +
      "border:1px solid #f87171;border-radius:10px;padding:10px 12px;font-size:13px;line-height:1.5;" +
      "box-shadow:0 8px 24px rgba(0,0,0,.5)";
    box.addEventListener("click", () => box.remove());
    document.body.appendChild(box);
  }
  const line = document.createElement("div");
  line.textContent = "脚本报错：" + text;
  line.style.marginBottom = "6px";
  box.appendChild(line);
  const tip = document.createElement("div");
  let ver = "?";
  try { ver = PANEL_VERSION; } catch { ver = "?"; }   // 早期错误时 PANEL_VERSION 还没初始化
  tip.textContent = "（点这里关闭）面板版本 " + ver;
  tip.style.cssText = "opacity:.7;font-size:12px";
  box.appendChild(tip);
}
window.showFatal = showFatal;
window.addEventListener("error", (ev) => {
  const f = String((ev && ev.filename) || "").split("/").pop();
  showFatal((ev && ev.message) || "未知错误" + (f ? " @" + f + ":" + (ev.lineno || 0) : ""));
});
window.addEventListener("unhandledrejection", (ev) => {
  const r = ev && ev.reason;
  showFatal("未处理的异步异常：" + ((r && r.message) || r || ""));
});

let activeModalClose = null;

/** 统一弹层：头部/内容/底部 + Esc + 遮罩 + 关闭按钮 */
function openModal(title, bodyHtml, footHtml = "", onClose = null) {
  const box = $("modal-body");
  if (!box) return { q: () => null, qa: () => [], close: () => {} };
  box.innerHTML =
    '<div class="modal-head"><b>' + esc(title) + '</b>' +
    '<button class="btn-ghost small" data-modal-x type="button">关闭</button></div>' +
    '<div class="modal-content">' + bodyHtml + '</div>' +
    (footHtml ? '<div class="modal-foot">' + footHtml + '</div>' : "");
  const content = box.querySelector(".modal-content");
  if (content) {
    // 老弹窗是裸 <label class="flabel">+<input> 平铺（label 一行、输入一行）。
    // 自动把紧邻的 label+控件包进 .field，让统一 CSS 把它们排成同行，少滚动。
    const nodes = [...content.children];
    for (let i = 0; i < nodes.length - 1; i++) {
      const el = nodes[i], nx = nodes[i + 1];
      if (el.classList?.contains("flabel") &&
          (nx.matches?.("input,select,textarea") || nx.classList?.contains("row-inline"))) {
        const wrap = document.createElement("div");
        wrap.className = "field";
        el.parentNode.insertBefore(wrap, el);
        wrap.appendChild(el);
        wrap.appendChild(nx);
      }
    }
    // 全是字段的表单弹窗启用宽屏两列（>2 个字段时）
    if (content.querySelectorAll(":scope > .field, :scope > .field-row").length >= 2) {
      content.classList.add("form-grid");
    }
  }
  const root = $("modal-root");
  root.setAttribute("role", "dialog");
  root.setAttribute("aria-modal", "true");
  const prevFocus = document.activeElement;
  hidden(root, false);
  // 焦点陷阱：Tab 只在弹窗内循环；打开时把焦点送进来
  const focusables = () => Array.from(
    root.querySelectorAll('button, [href], input, select, textarea, [tabindex]:not([tabindex="-1"])'),
  ).filter((el) => !el.disabled && el.offsetParent !== null);
  const focusFirst = () => {
    const list = focusables();
    if (list.length) list[0].focus(); else root.focus();
  };
  const onTrapKey = (e) => {
    if (e.key !== "Tab") return;
    const list = focusables();
    if (!list.length) return;
    const first = list[0];
    const last = list[list.length - 1];
    if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
    else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
  };
  document.addEventListener("keydown", onTrapKey);
  setTimeout(focusFirst, 0);
  let settled = false;
  const close = () => {
    if (root.classList.contains("hidden")) return;
    document.removeEventListener("keydown", onTrapKey);
    hidden(root, true);
    root.removeAttribute("aria-modal");
    if (prevFocus && typeof prevFocus.focus === "function") prevFocus.focus();
    if (!settled) { settled = true; if (onClose) onClose(); }
  };
  const q = (sel) => box.querySelector(sel);
  const qa = (sel) => Array.from(box.querySelectorAll(sel));
  q("[data-modal-x]").onclick = close;
  // 弹窗刚打开时，真机触摸的补发 click 会落在遮罩上，把刚弹出的确认框立刻关掉
  // （askConfirm 因此 resolve(false)，表现为「点了开始没反应」）。
  // 打开后 400ms 内忽略遮罩点击；确认/取消按钮不受影响。
  const openedAt = Date.now();
  $("modal-root").onclick = (e) => {
    if (e.target === $("modal-root") && Date.now() - openedAt > 400) close();
  };
  activeModalClose = close;
  return { q, qa, close, settle: (value) => { if (settled) return; settled = true; if (onClose) onClose(value); } };
}
function closeModal() { if (activeModalClose) activeModalClose(); else hidden($("modal-root"), true); }

/** Promise 版确认弹窗，避免浏览器原生 confirm 在部分 WebView 不显示 */
function askConfirm(title, text) {
  return new Promise((resolve) => {
    const m = openModal(title,
      '<p class="hint">' + esc(text) + '</p>',
      '<button class="btn-primary small" data-ok type="button">确认</button>' +
      '<button class="btn-ghost small" data-cancel type="button">取消</button>',
      (v) => resolve(v === true));
    const done = (v) => { m.settle(v); m.close(); };
    m.q("[data-ok]").onclick = () => done(true);
    m.q("[data-cancel]").onclick = () => done(false);
  });
}

/** 把文本渲染成二维码：优先 qrcode.min.js 的 SVG，失败退化成可复制链接 */
function loadQrcode() {
  return new Promise((resolve, reject) => {
    if (window.QRCode) return resolve(window.QRCode);
    const tag = document.createElement("script");
    tag.src = "/qrcode.min.js";
    tag.onload = () => resolve(window.QRCode);
    tag.onerror = reject;
    document.head.appendChild(tag);
  });
}
async function renderQr(boxId, text) {
  try { await loadQrcode(); } catch { /* renderQr 内已有复制链接兜底 */ }
  const box = $(boxId);
  if (!box) return;
  box.innerHTML = "";

  const showLink = (why) => {
    box.innerHTML =
      '<div class="hint">二维码生成失败' + (why ? "：" + esc(String(why).slice(0, 60)) : "") + '，请复制链接扫码：</div>' +
      '<div class="hint mono" style="word-break:break-all">' + esc(text) + '</div>' +
      '<div class="btn-row"><button class="btn-ghost small" id="qr-copy" type="button">复制链接</button></div>';
    const b = $("qr-copy");
    if (b) b.onclick = () => {
      if (navigator.clipboard) navigator.clipboard.writeText(text).then(() => { b.textContent = "已复制"; }).catch(() => {});
    };
  };
  const Q = window.QRCode;
  try {
    if (Q && typeof Q.toString === "function") {
      Q.toString(text, { type: "svg", margin: 1, width: 200, errorCorrectionLevel: "M" }, (err, svg) => {
        if (err || !svg) { showLink(err && (err.message || err)); return; }
        box.innerHTML = '<div style="background:#fff;padding:10px;border-radius:10px;display:inline-block;max-width:100%;line-height:0">' + svg + '</div>';
        const el = box.querySelector("svg");
        if (el) { el.setAttribute("width", "200"); el.setAttribute("height", "200"); el.style.cssText = "display:block;width:200px;height:200px"; }
      });
      return;
    }
  } catch (e) { showLink(e.message); return; }
  showLink("二维码库未加载");
}

// ===== 认证 / 路由 =====
async function login() {
  const le = $("login-error");
  if (le) le.textContent = "";
  try {
    const r = await fetch("/api/login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username: $("username").value, password: $("password").value }),
    });
    let d = {};
    try { d = await r.json(); } catch { /* ignore */ }
    if (!r.ok) throw new Error(d.error || "登录失败");
    if (!d.token || !d.user || d.user.isAdmin !== true) throw new Error("仅管理员账号可以进入管理端");
    authGeneration++;
    state.token = d.token;
    state.user = d.user;
    localStorage.setItem(TOKEN_KEY, d.token);
    await showApp();
    if (isAdmin()) toast("欢迎回来，" + (d.user.username || "管理员"), "ok");
  } catch (e) {
    // showApp 可能在隐藏登录页之后抛错；统一回登录页，绝不留下空白 app
    logout(e.message || "登录失败");
  }
}

function logout(reason) {
  // 诊断：把触发来源记到 console + login-error，便于定位「不停重新登录」
  try { console.warn("[auth] logout:", reason || "(无原因)", new Error().stack); } catch { /* ignore */ }
  authGeneration++;
  state.token = "";
  state.user = null;
  try { localStorage.removeItem(TOKEN_KEY); } catch { /* ignore */ }
  // 铁律：任何情况下先恢复登录页，再隐藏 app
  hidden($("login"), false);
  hidden($("app"), true);
  closeModal();
  // 清运行期缓存：否则换账号/会话过期重登后，演员页仍显示上一个会话的数据
  // （initActors 首行是 "if (actorsAll.length) ... return"，不清就永远不重拉）
  actorsAll = []; actorsView = []; actorSel.clear(); actorsMap = new Map();
  authPollGen++;   // 作废还在跑的扫码轮询
  if (reason) { const le = $("login-error"); if (le) le.textContent = reason; }
}

/**
 * 铁律：先拿到并校验 /api/config 的 user 且 isAdmin===true，
 * 全部通过后才允许隐藏登录页。任何异常都停在登录页。
 */
async function showApp() {
  // 捕获本次会话代际：任何 await 之后若代际已变（用户重新登录过），
  // 说明这次 showApp 属于旧会话，绝不能再用 logout() 踢掉新会话。
  const myGen = authGeneration;
  const myToken = state.token;
  const stillCurrent = () => myGen === authGeneration && myToken === state.token;
  if (!myToken) { logout(); return; }
  let cfg;
  try {
    cfg = await japi("/api/config");
  } catch (e) {
    if (stillCurrent()) logout(e.message);
    return;
  }
  if (!stillCurrent()) return;             // 期间已重新登录，丢弃本次结果
  if (!cfg || !cfg.user || cfg.user.isAdmin !== true) {
    if (stillCurrent()) logout("仅管理员账号可以进入管理端");
    return;
  }
  state.user = cfg.user;

  // 校验通过后才切换界面 —— 不存在「登录页已隐藏但 app 无内容」的中间态
  hidden($("login"), true);
  hidden($("app"), false);

  document.querySelectorAll("[data-nav]").forEach((b) => {
    b.onclick = () => switchPage(b.dataset.nav);
  });

  try { await loadLibraries(); }
  catch (e) { if (stillCurrent()) toast("媒体库加载失败：" + (e.message || ""), "err"); }
  if (!stillCurrent()) return;
  if (!state.libraries.length) {
    toast("还没有媒体库，请到设置页添加", "err");
  }

  let page = "movies";
  try {
    const hash = (location.hash || "").replace(/^#\/?/, "");
    const saved = localStorage.getItem("dsh_page") || "";
    const valid = ["movies", "tvshows", "actors", "scrape", "settings"];
    if (valid.indexOf(hash) >= 0) page = hash;
    else if (valid.indexOf(saved) >= 0) page = saved;
  } catch { /* ignore */ }
  switchPage(page);
}

async function loadLibraries() {
  const d = await japi("/api/libraries");
  state.libraries = d.libraries || [];
}

/** 设置页的手风琴：同一时间只展开一个 details，避免移动端堆到 2000px */
function initSettingsAccordion() {
  const sec = document.querySelector('section[data-page="settings"]');
  if (!sec || sec._accordionReady) return;
  sec._accordionReady = true;
  // toggle 事件不冒泡也不走捕获，必须绑在 details 自己身上
  sec.querySelectorAll('details').forEach((d) => {
    d.addEventListener('toggle', () => {
      // toggle 派发时 DOM 的 open 状态可能还没稳定，延后一拍再互斥
      setTimeout(() => {
        if (!d.open) return;
        const isSub = d.classList.contains('sub-panel');
        // 一级面板之间互斥；二级子面板各自独立（方便同时配 115 和 139）
        const scope = isSub ? d.parentElement : sec;
        for (const other of scope.querySelectorAll(':scope > details[open]')) {
          if (other !== d && other.classList.contains('sub-panel') === isSub) other.open = false;
        }
      }, 0);
    });
  });
}

function switchPage(page) {
  if (["movies", "tvshows", "actors", "scrape", "settings"].indexOf(page) < 0) return;
  if (page === "settings") initSettingsAccordion();
  state.page = page;
  try {
    localStorage.setItem("dsh_page", page);
    if (location.hash !== "#" + page) history.replaceState(null, "", "#" + page);
  } catch { /* ignore */ }
  document.querySelectorAll("[data-nav]").forEach((b) => b.classList.toggle("active", b.dataset.nav === page));
  document.querySelectorAll("[data-page]").forEach((p) => p.classList.toggle("visible", p.dataset.page === page));

  if (page === "movies" || page === "tvshows") openFirstLib(page);
  else if (page === "actors") initActors().catch((e) => toast(e.message, "err"));
  else if (page === "scrape") openScrape();
  else if (page === "settings") loadSettings().catch((e) => toast(e.message, "err"));
}

/**
 * 刮削页入口：initScrape 由 scrape.js 提供。
 * 手机网络抖动时 <script src="/scrape.js"> 会加载失败（且是最后一个请求，最容易被丢），
 * 以前这里只写 `if (typeof initScrape === "function")` —— 加载失败就静默跳过，
 * 页面看着正常但模块内所有按钮都没绑事件，表现为「点什么都没反应」。
 * 现在：发现没就绪就动态补加载一次，失败给明确提示。
 */
let scrapeLoading = false;
function openScrape() {
  const run = () => {
    try { initScrape(); } catch (e) {
      const st = $("sc-state");
      if (st) st.textContent = "刮削模块初始化失败：" + (e.message || e);
      toast("刮削模块初始化失败：" + (e.message || e), "err");
    }
  };
  if (typeof initScrape === "function") { run(); return; }
  if (scrapeLoading) return;
  scrapeLoading = true;
  const st = $("sc-state");
  if (st) st.textContent = "刮削脚本没加载上，正在重新加载…";
  const tag = document.createElement("script");
  tag.src = "/scrape.js?v=" + PANEL_VERSION + "&retry=" + Date.now();
  tag.onload = () => {
    scrapeLoading = false;
    if (typeof initScrape === "function") { if (st) st.textContent = ""; run(); }
    else if (st) st.textContent = "刮削脚本加载完了但仍不可用，请刷新页面";
  };
  tag.onerror = () => {
    scrapeLoading = false;
    if (st) st.textContent = "刮削脚本加载失败（网络问题），请下拉刷新重试";
    toast("刮削脚本加载失败，请刷新重试", "err");
  };
  document.body.appendChild(tag);
}

// ---------- 播放历史 ----------
function relTime(ts) {
  if (!ts) return "—";
  const diff = Math.max(0, Math.floor(Date.now() / 1000) - Number(ts));
  if (diff < 60) return "刚刚";
  if (diff < 3600) return Math.floor(diff / 60) + " 分钟前";
  if (diff < 86400) return Math.floor(diff / 3600) + " 小时前";
  return Math.floor(diff / 86400) + " 天前";
}

function fmtMinutes(m) {
  const n = Number(m) || 0;
  if (n < 60) return n + " 分钟";
  const h = Math.floor(n / 60), r = n % 60;
  return r ? h + " 小时 " + r + " 分" : h + " 小时";
}

async function loadHistory() {
  const box = $("history-users"), st = $("history-state");
  if (!box) return;
  if (st) st.textContent = "加载中…";
  try {
    const d = await japi("/api/history?days=7");
    const users = d.users || [], recent = d.recent || [], total = d.total || {};
    if ($("hist-range")) $("hist-range").textContent = (total.plays || 0) + " 次 · " + fmtMinutes(total.minutes);
    // 每个用户一个可折叠行：标题=名字+次数+时长+最后播放，展开=该用户的播放记录
    box.innerHTML = users.length ? users.map((u) => {
      const mine = recent.filter((r) => r.user === u.name);
      const rows = mine.length ? mine.map((r) =>
        '<div class="erow hist-record">' +
          '<div class="e-head"><span class="e-name hist-name" title="' + esc(r.item || ("#" + r.itemId)) + '">' + esc(r.item || ("#" + r.itemId)) + '</span>' +
          (r.completed ? '<span class="estate neutral">已看完</span>' : '') + '</div>' +
          '<div class="e-meta">' +
            '<span>实看 ' + esc(fmtMinutes(r.minutes)) + '</span>' +
            '<span>看到 ' + esc(r.positionMinutes || 0) + ' 分</span>' +
            '<span>' + esc(relTime(r.at)) + '</span>' +
            (r.client || r.device ? '<span>' + esc([r.client, r.device].filter(Boolean).join(' / ')) + '</span>' : '') +
          '</div>' +
        '</div>').join('') : '<div class="hint">暂无记录</div>';
      return '<details class="hist-user">' +
        '<summary><span class="e-name">' + esc(u.name) + '</span>' +
        '<span class="e-count">' + esc(u.plays) + ' 次</span>' +
        '<span class="e-count">' + esc(fmtMinutes(u.minutes)) + '</span>' +
        '<span class="e-meta">' + esc(relTime(u.lastAt)) + '</span></summary>' +
        rows + '</details>';
    }).join('') : '<div class="hint">近 ' + (d.days || 7) + ' 天没有播放记录</div>';
    // 点击片名展开/收起完整标题（长日文/中文片名两行截断时有用）
    if (!box.dataset.histClick) {
      box.dataset.histClick = "1";
      box.addEventListener("click", (ev) => {
        const rec = ev.target.closest(".hist-record");
        if (rec) rec.classList.toggle("expanded");
      });
    }
    if (st) st.textContent = "";
  } catch (e) {
    if (st) st.textContent = "加载失败：" + e.message;
  }
}

const PANEL_VERSION = (typeof window !== "undefined" && window.APP_VERSION) || "20261213a";

async function loadSettings() {
  // 诊断输出框初始为空，点「运行诊断」后才填内容。
  // 注意：这里以前全是 .catch(() => {})，token 过期/接口 500 时列表永久空白且没有任何提示，
  // 用户只看到「媒体库管理/用户」空着。现在失败会 toast，至少能知道是加载失败。
  const guard = (p, label) => p.catch((e) => toast(label + "加载失败：" + (e.message || e), "err"));
  guard(loadLibraryAdmin(), "媒体库");
  guard(loadUsers(), "用户");
  guard(loadSyncDirs(), "同步目录");
  guard(loadLibraryRoot(), "媒体根");
  guard(loadV115(), "115 账号");
  guard(loadD139(), "139 账号");
  guard(loadOL(), "OpenList 账号");
  guard(loadHistory(), "播放历史");
  guard(loadNotifyToken(), "通知 token");
  guard(loadLiveTv(), "直播配置");
}

/** 直播 M3U 配置：加载 + 保存 */
async function loadLiveTv() {
  const urlEl = $("livetv-url"), epgEl = $("livetv-epg"), cntEl = $("livetv-count");
  if (!urlEl) return;
  const d = await japi("/api/livetv/m3u");
  urlEl.value = d.url || "";
  const subEl = $("livetv-sub");
  const subUserEl = $("livetv-sub-user"), subPassEl = $("livetv-sub-pass");
  if (subUserEl) subUserEl.value = d.subUser || "";
  if (subPassEl) subPassEl.value = d.subPass || "";
  const buildSubUrl = (u, p) => {
    const base = location.origin + "/livetv.m3u";
    if (u || p) return base + "?username=" + encodeURIComponent(u || "") + "&password=" + encodeURIComponent(p || "");
    return base;
  };
  const updateSub = () => {
    if (!subEl) return;
    subEl.value = (d.channels > 0 || (d.epgPrograms || 0) > 0)
      ? buildSubUrl(subUserEl ? subUserEl.value.trim() : "", subPassEl ? subPassEl.value.trim() : "")
      : "";
  };
  updateSub();
  const subSave = $("livetv-sub-save");
  if (subSave && !subSave.dataset.bound) {
    subSave.dataset.bound = "1";
    subSave.onclick = async () => {
      const st = $("livetv-state");
      try {
        const r = await japi("/api/livetv/m3u", { method: "POST", body: JSON.stringify({ field: "sub", subUser: subUserEl.value.trim(), subPass: subPassEl.value.trim() }) });
        if (r.error) { if (st) st.textContent = "保存失败：" + r.error; return; }
        if (st) st.textContent = (r.subUser || r.subPass) ? "订阅凭据已保存（订阅地址需带凭据访问）" : "已清除订阅凭据（订阅地址公开）";
        updateSub();
      } catch (e) { if (st) st.textContent = "保存失败：" + e.message; }
    };
  }
  const copyBtn = $("livetv-sub-copy");
  if (copyBtn && !copyBtn.dataset.bound) {
    copyBtn.dataset.bound = "1";
    copyBtn.onclick = async () => {
      if (!subEl || !subEl.value) return;
      try { await navigator.clipboard.writeText(subEl.value); copyBtn.textContent = "已复制"; }
      catch { subEl.select(); document.execCommand("copy"); copyBtn.textContent = "已复制"; }
      setTimeout(() => { copyBtn.textContent = "复制"; }, 1500);
    };
  }
  if (epgEl) epgEl.value = d.epgUrl || "";
  if (cntEl) cntEl.textContent = d.channels ? (d.channels + " 频道" + (d.epgPrograms ? " / " + d.epgPrograms + " 节目" : "")) : (d.epgPrograms ? d.epgPrograms + " 节目" : "未配置");
  const save = $("livetv-save");
  if (save && !save.dataset.bound) {
    save.dataset.bound = "1";
    save.onclick = async () => {
      const st = $("livetv-state");
      if (st) st.textContent = "正在拉取并解析 M3U…";
      try {
        const r = await japi("/api/livetv/m3u", { method: "POST", body: JSON.stringify({ field: "m3u", url: urlEl.value.trim() }) });
        if (r.error) { if (st) st.textContent = "失败：" + r.error; return; }
        if (cntEl) cntEl.textContent = r.channels ? (r.channels + " 频道") : "未配置";
        if (subEl) subEl.value = r.channels > 0 ? buildSubUrl(subUserEl ? subUserEl.value.trim() : "", subPassEl ? subPassEl.value.trim() : "") : "";
        if (st) st.textContent = "成功：" + r.channels + " 个频道";
      } catch (e) { if (st) st.textContent = "失败：" + e.message; }
    };
  }
  const epgSave = $("livetv-epg-save");
  if (epgSave && !epgSave.dataset.bound) {
    epgSave.dataset.bound = "1";
    epgSave.onclick = async () => {
      const st = $("livetv-state");
      if (!epgEl) return;
      if (st) st.textContent = "正在拉取并解析 EPG…";
      try {
        const r = await japi("/api/livetv/m3u", { method: "POST", body: JSON.stringify({ field: "epg", epgUrl: epgEl.value.trim() }) });
        if (r.error) { if (st) st.textContent = "失败：" + r.error; return; }
        if (cntEl) cntEl.textContent = r.epgPrograms ? (r.epgPrograms + " 个节目") : "未配置";
        if (st) st.textContent = "成功：" + r.epgPrograms + " 个节目";
      } catch (e) { if (st) st.textContent = "失败：" + e.message; }
    };
  }
}

/** 通知同步 token：从 /api/notify/token 取（没有会自动生成），rotate=true 重新生成 */
async function loadNotifyToken(rotate) {
  const el = $("notify-token");
  if (!el) return;
  const d = await japi("/api/notify/token", rotate ? { method: "POST" } : {});
  el.textContent = d.token || "";
  const u = $("notify-url");
  if (u) u.textContent = d.url || "";
}

// ===== 首页（电影 / 剧集） =====
const HOME_PREFIX = { movies: "m", tvshows: "t" };
const homeGenres = new Set();
const homeTags = new Set();
const homeYears = new Set();
const homeRatings = new Set();
let homeSort = "recent";
let homeRaw = [];
let homeShown = 60;

function libsOf(type) {
  return (state.libraries || []).filter((l) => l.type === type);
}

function renderFilterPanel(p) {
  const box = $(p + "-fpanel");
  if (!box || box.childElementCount) return;
  box.innerHTML =
    '<div class="fp-group"><span class="fp-label">类型</span><div class="fp-opts" id="' + p + 'f-genres"></div></div>' +
    '<div class="fp-group"><span class="fp-label">标签</span><div class="fp-opts" id="' + p + 'f-tags"></div></div>' +
    '<div class="fp-group"><span class="fp-label">年份</span><div class="fp-opts" id="' + p + 'f-years"></div></div>' +
    '<div class="fp-group"><span class="fp-label">评分</span><div class="fp-opts" id="' + p + 'f-rating"></div></div>' +
    '<div class="fp-foot"><span id="' + p + 'f-count" class="hint"></span>' +
    '<button id="' + p + 'f-reset" class="btn-ghost small" type="button">重置</button>' +
    '<button id="' + p + 'f-done" class="btn-primary small" type="button">完成</button></div>';
}

function resetHomeFilters() {
  homeGenres.clear(); homeTags.clear(); homeYears.clear(); homeRatings.clear();
  homeSort = "recent";
  const p = HOME_PREFIX[state.page];
  if (!p) return;
  const sel = $(p + "-sort");
  if (sel) sel.value = "recent";
  hidden($(p + "-fpanel"), true);
}

function renderLibChips(type) {
  const box = $(type === "movies" ? "movie-libs" : "tv-libs");
  if (!box) return;
  const libs = libsOf(type);
  box.innerHTML = libs.map((l) =>
    '<button class="chip ' + (l.id === state.libId ? "active" : "") + '" data-lib="' + l.id + '" type="button">' +
    esc(l.name) + ' <span class="chip-n">' + (l.itemCount == null ? 0 : l.itemCount) + '</span></button>'
  ).join("") || '<span class="hint">（还没有该类型的媒体库，去设置里添加）</span>';
  box.querySelectorAll("[data-lib]").forEach((el) => {
    el.onclick = () => {
      state.libId = Number(el.dataset.lib);
      state.nav = [];
      resetHomeFilters();
      renderLibChips(type);
      renderTvBreadcrumb();
      loadGrid(true).catch((e) => toast(e.message, "err"));
    };
  });
}

function openFirstLib(type) {
  const libs = libsOf(type);
  const rowsId = type === "movies" ? "movie-rows" : "tv-rows";
  if (!libs.length) {
    if ($(rowsId)) $(rowsId).innerHTML = '<p class="hint">（还没有该类型的媒体库）</p>';
    return;
  }
  if (!libs.some((l) => l.id === state.libId)) { state.libId = libs[0].id; state.nav = []; }
  renderLibChips(type);
  resetHomeFilters();
  renderTvBreadcrumb();
  loadGrid(true).catch((e) => toast(e.message, "err"));
}

/** 多选 chip：value="" 表示「全部」，点它清空该组 */
function fpChipsMulti(containerId, opts, activeSet, onChange) {
  const box = $(containerId);
  if (!box) return;
  box.innerHTML = opts.map((o) => {
    const on = o.value === "" ? activeSet.size === 0 : activeSet.has(String(o.value));
    return '<button class="fchip ' + (on ? "active" : "") + '" data-v="' + esc(String(o.value)) + '" type="button">' + esc(o.label) + '</button>';
  }).join("");
  box.querySelectorAll("[data-v]").forEach((el) => {
    el.onclick = () => {
      const v = el.dataset.v;
      if (v === "") activeSet.clear();
      else if (activeSet.has(v)) activeSet.delete(v);
      else activeSet.add(v);
      onChange();
    };
  });
}

function renderHomeFilters() {
  const p = HOME_PREFIX[state.page];
  if (!p) return;
  const tally = (pick) => {
    const m = new Map();
    for (const it of homeRaw) for (const v of pick(it) || []) if (v) m.set(v, (m.get(v) || 0) + 1);
    return Array.from(m.entries()).sort((a, b) => b[1] - a[1] || String(a[0]).localeCompare(String(b[0]), "zh"));
  };
  const genres = tally((x) => x.genres).slice(0, 30);
  const tags = tally((x) => x.tags).slice(0, 30);
  const years = Array.from(new Set(homeRaw.map((x) => String(x.year || "")).filter(Boolean))).sort().reverse().slice(0, 15);

  fpChipsMulti(p + "f-genres", [{ value: "", label: "全部" }].concat(genres.map((g) => ({ value: g[0], label: g[0] + " " + g[1] }))), homeGenres, () => { applyHomeFilters(); });
  fpChipsMulti(p + "f-tags", [{ value: "", label: "全部" }].concat(tags.map((g) => ({ value: g[0], label: g[0] + " " + g[1] }))), homeTags, () => { applyHomeFilters(); });
  fpChipsMulti(p + "f-years", [{ value: "", label: "全部" }].concat(years.map((y) => ({ value: y, label: y }))), homeYears, () => { applyHomeFilters(); });
  fpChipsMulti(p + "f-rating", [{ value: "", label: "全部" }, { value: "8", label: "★8+" }, { value: "7", label: "★7+" }, { value: "6", label: "★6+" }], homeRatings, () => { applyHomeFilters(); });
}

function applyHomeFilters() {
  const page = state.page;
  const p = HOME_PREFIX[page];
  if (!p) return;
  const gSel = Array.from(homeGenres), tSel = Array.from(homeTags), ySel = Array.from(homeYears), rSel = Array.from(homeRatings).map(Number);
  // AND 语义：不同类型之间 AND；同一类型里标签 AND，其余 OR
  let items = homeRaw.filter((x) => {
    if (gSel.length && !gSel.some((v) => (x.genres || []).includes(v))) return false;
    if (tSel.length && !tSel.every((v) => (x.tags || []).includes(v))) return false;
    if (ySel.length && !ySel.includes(String(x.year || ""))) return false;
    if (rSel.length && !rSel.some((v) => (x.rating || 0) >= v)) return false;
    return true;
  });
  if (homeSort === "title") items.sort((a, b) => String(a.title || "").localeCompare(String(b.title || ""), "zh"));
  else if (homeSort === "year") items.sort((a, b) => String(b.year || "").localeCompare(String(a.year || "")) || String(a.title || "").localeCompare(String(b.title || ""), "zh"));
  else if (homeSort === "rating") items.sort((a, b) => (b.rating || 0) - (a.rating || 0) || String(a.title || "").localeCompare(String(b.title || ""), "zh"));
  state.items = items;

  const n = homeGenres.size + homeTags.size + homeYears.size + homeRatings.size;
  const badge = $(p + "-fbadge");
  if (badge) { badge.textContent = String(n); hidden(badge, n === 0); }
  const cnt = $(p + "-count");
  const fc = $(p + "f-count");
  if (fc) fc.textContent = homeRaw.length + " 项 → 筛出 " + items.length + " 项";

  renderHomeFilters();
  const moreId = page === "movies" ? "m-more-wrap" : "t-more-wrap";
  hidden($(moreId), items.length <= homeShown);
  renderGrid(page === "movies" ? "movie-rows" : "tv-rows", items.slice(0, homeShown));
}

function loadMoreHome() {
  const p = HOME_PREFIX[state.page];
  if (!p) return;
  // 只有库层级才有「加载更多」；季/集视图下 homeRaw 是空的，
  // 之前点它会用空数组重绘，把整页季/集列表清成「没有匹配的内容」
  if (state.level !== "library") return;
  homeShown += 60;
  applyHomeFilters();
}

function renderTvBreadcrumb() {
  const box = $("tv-breadcrumb");
  if (!box) return;
  if (!state.nav.length) { box.innerHTML = ""; return; }
  const cur = state.nav[state.nav.length - 1];
  const backTo = state.nav.length > 1 ? state.nav[state.nav.length - 2].title : "全部剧集";
  box.innerHTML = '<button class="chip" id="tv-back" type="button">← ' + esc(backTo) + '</button>' +
    '<span class="crumb-now">' + esc(cur.title) + '</span>';
  const btn = $("tv-back");
  if (btn) btn.onclick = goUpTv;
}

function goUpTv() {
  state.nav.pop();
  renderTvBreadcrumb();
  loadGrid(true).catch((e) => toast(e.message, "err"));
}

let gridGen = 0;   // 请求代际：连点媒体库 chip / 快速切页时，后到的旧响应必须丢弃
async function loadGrid(reset = true) {
  const type = state.page;
  if (type !== "movies" && type !== "tvshows") return;
  const myGen = ++gridGen;
  const rowsId = type === "movies" ? "movie-rows" : "tv-rows";
  const p = HOME_PREFIX[type];
  if (reset) { state.items = []; homeRaw = []; homeShown = 60; }
  const parent = state.nav.length ? state.nav[state.nav.length - 1] : null;
  const pid = parent ? "&parent_id=" + encodeURIComponent(parent.id) : "";
  const scope = state.libId
    ? "library_id=" + encodeURIComponent(state.libId) + pid
    : "type=" + type + pid;
  // 先铺骨架屏：请求超过 300ms 时不是空白，形状与真实海报卡一致
  const host = $(rowsId);
  if (host && reset) {
    host.innerHTML = '<div class="grid skeleton-grid">' + Array.from({ length: 12 }, () =>
      '<div class="skeleton-card"><div class="skeleton skeleton-poster"></div>' +
      '<div class="skeleton skeleton-line"></div><div class="skeleton skeleton-line short"></div></div>',
    ).join("") + '</div>';
  }
  // 后端契约：/api/home?type=movies|tvshows；library_id 为可选库视图切换
  // 30s 内存缓存：在 电影↔设置↔演员 之间来回切时不必重拉同一份列表（每次约 1s）
  const cacheKey = scope;
  let d;
  try {
    const hit = reset ? homeCache.get(cacheKey) : null;
    if (hit && Date.now() - hit.at < 30000) {
      d = hit.data;
    } else {
      d = await japi("/api/home?" + scope);
      if (reset) homeCache.set(cacheKey, { at: Date.now(), data: d });
    }
  } catch (e) {
    if (myGen !== gridGen) return;   // 已被更新的请求取代，别再覆盖界面
    if (host && reset) host.innerHTML = '<p class="hint">加载失败：' + esc(e.message || "") + '（可重试或检查网络）</p>';
    throw e;
  }
  if (myGen !== gridGen) return;     // 旧响应：丢弃，避免「chip 是 B 库、列表却是 A 库」
  state.level = d.level || "library";
  state.parentTitle = d.parentTitle || "";

  const bar = document.querySelector('[data-page="' + type + '"] .toolbar');
  if (bar) hidden(bar, state.level !== "library");
  const panel = $(p + "-fpanel");
  if (panel && state.level !== "library") hidden(panel, true);

  if (state.level === "episodes" || state.level === "seasons") {
    state.items = d.items || [];
    if (state.level === "episodes") renderEpisodes(rowsId, state.items);
    else renderGrid(rowsId, state.items);
    renderTvBreadcrumb();
    return;
  }
  homeRaw = d.items || [];
  homeShown = 60;
  applyHomeFilters();
  renderTvBreadcrumb();
}

function posterSub(it) {
  const bits = [];
  if (it.type === "Season" && it.episodeCount) bits.push(it.episodeCount + " 集");
  if (it.year) bits.push(String(it.year));
  if (it.type === "Series" && it.seasonCount) bits.push(it.seasonCount + " 季");
  return esc(bits.join(" · "));
}

function posterCard(it) {
  const isSeason = it.type === "Season";
  return '<div class="poster-card" data-id="' + esc(it.id) + '" data-type="' + esc(it.type) + '">' +
    '<div class="poster-wrap">' +
    (it.poster ? '<img src="' + esc(it.poster) + '" loading="lazy" alt="">' : '<div class="noimg">无海报</div>') +
    (it.rating ? '<span class="poster-rating">★ ' + esc(shortRating(it.rating)) + '</span>' : "") +
    (isSeason && it.episodeCount ? '<span class="poster-badge">' + esc(it.episodeCount) + ' 集</span>' : "") +
    '</div><div class="poster-title">' + esc(it.title) + '</div>' +
    '<div class="poster-sub">' + posterSub(it) + '</div></div>';
}

function renderGrid(containerId, items) {
  const box = $(containerId);
  if (!box) return;
  if (!items.length) { box.innerHTML = '<p class="hint">（没有匹配的内容）</p>'; return; }
  box.innerHTML = '<div class="poster-grid">' + items.map(posterCard).join("") + '</div>';
  bindCards(box);
}

function bindCards(box) {
  box.querySelectorAll(".poster-card").forEach((el) => {
    el.onclick = () => {
      const item = state.items.find((x) => String(x.id) === el.dataset.id);
      if (state.level === "library" && item && item.type === "Series") {
        state.nav.push({ id: item.id, title: item.title, level: "seasons" });
        renderTvBreadcrumb();
        loadGrid(true).catch((e) => toast(e.message, "err"));
        return;
      }
      if (state.level === "seasons" && item && item.type === "Season") {
        state.nav.push({ id: item.id, title: item.title, level: "episodes" });
        renderTvBreadcrumb();
        loadGrid(true).catch((e) => toast(e.message, "err"));
        return;
      }
      openItem(el.dataset.id).catch((e) => toast(e.message, "err"));
    };
  });
}

/**
 * 播放。
 * 必须带 api_key：stream 接口要鉴权（裸开新标签页会吃到 401）。
 * 但也不能直接新标签打开：我们 302 到的是网盘 CDN 直链，139/115 返回的
 * Content-Disposition 常是 attachment（下载链接，如「戏台 (2025).mp4」），
 * 浏览器按导航处理就变成「下载」而不是播放。
 * 所以改成弹窗里用 <video> 内联播：媒体元素不吃 attachment；
 * 容器/编码浏览器解不了的（MKV、HEVC）给出明确提示 + 下载入口。
 */
/** 手机（≤479px）封面太窄，评标不叠图上 */

/** 评分只留一位小数：8.64 → 8.6，减少评标宽度 */
function shortRating(v) {
  const n = Number(v);
  if (!isFinite(n) || n <= 0) return "";
  return String(Math.round(n * 10) / 10);
}

function play(id, mediaSourceId) {
  const p = new URLSearchParams({ static: "true" });
  if (mediaSourceId) p.set("MediaSourceId", mediaSourceId);
  if (state.token) p.set("api_key", state.token);
  const src = "/emby/Videos/" + id + "/stream?" + p.toString();
  const m = openModal("播放",
    '<div class="player-wrap"><video id="player-v" class="player" controls autoplay playsinline preload="metadata" src="' +
      esc(src) + '"></video></div>' +
    '<p class="hint player-hint" id="player-hint">正在加载…</p>',
    '<a class="btn-primary small" id="player-dl" href="' + esc(src) + '" target="_blank" rel="noopener">下载 / 外部播放器</a>' +
    '<button class="btn-ghost small" id="player-close" type="button">关闭</button>',
    () => {
      // 关闭时必须停掉并清空，否则隐藏后声音还在放
      const v = $("player-v");
      if (v) { try { v.pause(); } catch (e) { /* ignore */ } v.removeAttribute("src"); v.load(); }
    });
  const v = m.q("#player-v");
  const hint = m.q("#player-hint");
  const closeBtn = m.q("#player-close");
  if (closeBtn) closeBtn.onclick = () => m.close();
  if (!v) return;
  v.onloadedmetadata = () => { if (hint) hint.textContent = ""; };
  v.onerror = () => {
    if (!hint) return;
    hint.innerHTML = "浏览器播不了这个格式（MKV / HEVC 最常见）。" +
      "改用 Emby 客户端播放，或点下面「下载 / 外部播放器」。";
  };
}

async function openItem(id) {
  const myGen = ++detailGen;
  const d = await japi("/emby/Items/" + encodeURIComponent(id));
  if (myGen !== detailGen) return;   // 连点两张卡：只渲染最后一次
  const sources = d.MediaSources || [];
  const ms = sources[0] || {};
  const streams = ms.MediaStreams || [];
  const v = streams.find((s) => s.Type === "Video");
  const audios = streams.filter((s) => s.Type === "Audio");
  const subs = streams.filter((s) => s.Type === "Subtitle");
  const people = (d.People || []).slice(0, 12);
  const cover = d.BackdropImageTags && d.BackdropImageTags.length
    ? "/emby/Items/" + id + "/Images/Backdrop?maxWidth=900"
    : "/emby/Items/" + id + "/Images/Primary?maxWidth=400";
  const playButtons = (sources.length > 1
    ? sources.map((x, i) => '<button class="btn-primary small" data-ms="' + esc(x.Id) + '" type="button"><svg class="ico"><use href="#i-play"/></svg>' + esc(x.Name || ("第 " + (i + 1) + " 段")) + '</button>').join("")
    : '<button class="btn-primary small" data-ms="" type="button"><svg class="ico"><use href="#i-play"/></svg>播放</button>')
    + (state.user && state.user.isAdmin ? '<button class="btn-ghost small" id="detail-src" type="button">来源</button>' : "");

  const m = openModal("详情",
    '<div class="detail">' +
    '<div class="detail-cover" style="background-image:url(\'' + esc(cover) + '\')"></div>' +
    (d.Type === "Episode" && d.SeriesName ? '<div class="hint">' + esc(d.SeriesName) + ' · 第 ' + esc(d.ParentIndexNumber || 1) + ' 季 第 ' + esc(d.IndexNumber || "?") + ' 集</div>' : "") +
    '<h2>' + esc(d.Name || "") + '</h2>' +
    '<div class="detail-meta">' +
    (d.CommunityRating ? '<span class="hero-rating">★ ' + esc(d.CommunityRating) + '</span>' : "") +
    '<span>' + esc(d.ProductionYear || "") + '</span>' +
    '<span>' + esc((d.Genres || []).slice(0, 4).join(" · ")) + '</span>' +
    (d.RunTimeTicks ? '<span>' + Math.round(d.RunTimeTicks / 6e8) + ' 分钟</span>' : "") +
    '</div>' +
    '<p class="detail-overview">' + esc(d.Overview || "") + '</p>' +
    (people.length ? '<div class="detail-people">' + people.map((p) => '<span class="chip">' + esc(p.Name) + '<span class="hint"> ' + esc(p.Type === "Director" ? "导演" : "演员") + '</span></span>').join("") + '</div>' : "") +
    ((v || audios.length || subs.length) ? '<div class="detail-streams">' +
      (v ? '<div>视频：' + esc(v.DisplayTitle || v.Codec || "-") + '</div>' : "") +
      (audios.length ? '<div>音轨：' + esc(audios.map((a) => a.DisplayLanguage || a.Language || a.Codec || "").join(" / ")) + '</div>' : "") +
      (subs.length ? '<div>字幕：' + esc(subs.map((x) => x.DisplayLanguage || x.Language || "").join(" / ")) + '</div>' : "") +
      '</div>' : "") +
    '</div>',
    playButtons);

  m.qa("[data-ms]").forEach((el) => {
    el.onclick = () => { play(id, el.dataset.ms); m.close(); };
  });
  const srcBtn = m.q("#detail-src");
  if (srcBtn) srcBtn.onclick = () => showItemSource(id).catch((e) => toast(e.message, "err"));
}

/** 条目来源：strm 路径、播放地址、源盘路径（管理员） */
async function showItemSource(id) {
  const d = await japi("/api/item-source?id=" + encodeURIComponent(id));
  const row = (label, val) => val
    ? '<div class="field"><label class="flabel">' + label + '</label><div class="row-inline"><input readonly value="' + esc(String(val)) + '" onclick="this.select()"></div></div>'
    : "";
  openModal("来源 · " + (d.title || id),
    row("库内 strm 路径（网盘相对）", d.strmPath)
    + row("播放地址（strm 内容）", d.strmUrl)
    + row("源盘路径（strm 的 path 参数）", d.sourcePath)
    + row("fileId / pickcode", d.fileId || d.pickCode),
    '<span class="hint">点输入框可全选复制</span>');
}

function renderEpisodes(containerId, items) {
  const box = $(containerId);
  if (!box) return;
  if (!items.length) { box.innerHTML = '<p class="hint">（本季暂无剧集）</p>'; return; }
  const sorted = items.slice().sort((a, b) => (a.episodeNumber || 0) - (b.episodeNumber || 0));
  const where = state.parentTitle || "";
  box.innerHTML =
    '<div class="ep-head"><div class="ep-head-txt">' +
    (where ? '<div class="ep-series">' + esc(where) + '</div>' : "") +
    '<h3>选集 <span class="hint">共 ' + sorted.length + ' 集</span></h3></div>' +
    '<button class="btn-ghost small" id="ep-play-first" type="button">▶ 从第 1 集开始</button></div>' +
    '<div class="ep-grid">' + sorted.map((it) =>
      '<div class="ep-card" data-id="' + esc(it.id) + '">' +
      '<div class="ep-thumb">' + (it.poster ? '<img src="' + esc(it.poster) + '" loading="lazy" alt="">' : '<div class="noimg">无图</div>') +
      '<span class="ep-num">第 ' + esc(it.episodeNumber || "?") + ' 集</span></div>' +
      '<div class="ep-title">' + esc(it.title) + '</div>' +
      (it.runtime ? '<div class="ep-sub">' + Math.round(it.runtime / 60) + ' 分钟</div>' : "") +
      '</div>').join("") + '</div>';
  box.querySelectorAll(".ep-card").forEach((el) => {
    el.onclick = () => play(el.dataset.id);
  });
  const first = $("ep-play-first");
  if (first && sorted.length) first.onclick = () => play(sorted[0].id);
}

// ===== 演员 =====
let actorsAll = [];
let actorsView = [];
let actorsMap = new Map();
let fpLib = 0;
let fpAvatar = "";
let fpProfile = "";
let actorShown = 0;
let actorSelectMode = false;
const actorSel = new Set();
const ACTOR_PAGE = 120;
let lpTimer = null;
let lpFired = false;

function actorState(a) {
  if (a.hasProfile) return "profile";
  if (a.hasThumb) return "thumb";
  return "empty";
}
function actorPhoto(a, w = 240) {
  if (!a.hasThumb) return "";
  return "/emby/Items/person_" + encodeURIComponent(a.name) + "/Images/Primary?maxWidth=" + w + (a.thumbTag ? "&v=" + encodeURIComponent(a.thumbTag) : "");
}

async function initActors() {
  if (actorsAll.length) { renderActorFilters(); applyActorFilters(); return; }
  const d = await japi("/api/actors");
  actorsAll = (d.items || []).filter((a) => a.actorEm);
  renderActorFilters();
  applyActorFilters();
}

function fpChips(containerId, opts, active, onPick) {
  const box = $(containerId);
  if (!box) return;
  box.innerHTML = opts.map((o) =>
    '<button class="fchip ' + (String(active) === String(o.value) ? "active" : "") + '" data-v="' + esc(String(o.value)) + '" type="button">' + esc(o.label) + '</button>'
  ).join("");
  box.querySelectorAll("[data-v]").forEach((el) => { el.onclick = () => onPick(el.dataset.v); });
}

function renderActorFilters() {
  const libs = state.libraries || [];
  fpChips("fp-libs", [{ value: "0", label: "全部" }].concat(libs.map((l) => ({ value: String(l.id), label: l.name }))), String(fpLib), (v) => { fpLib = Number(v); renderActorFilters(); applyActorFilters(); });
  fpChips("fp-avatar", [{ value: "", label: "全部" }, { value: "yes", label: "有头像" }, { value: "no", label: "无头像" }], fpAvatar, (v) => { fpAvatar = v; renderActorFilters(); applyActorFilters(); });
  fpChips("fp-profile", [{ value: "", label: "全部" }, { value: "yes", label: "有档案" }, { value: "no", label: "无档案" }], fpProfile, (v) => { fpProfile = v; renderActorFilters(); applyActorFilters(); });
}

function actorFilterCount() {
  return (fpLib ? 1 : 0) + (fpAvatar ? 1 : 0) + (fpProfile ? 1 : 0);
}

function applyActorFilters() {
  const kw = ($("actors-search") ? $("actors-search").value : "").trim().toLowerCase();
  const sort = $("actors-sort") ? $("actors-sort").value : "works";
  actorsView = actorsAll.filter((a) => {
    if (kw && String(a.name || "").toLowerCase().indexOf(kw) < 0) return false;
    if (fpLib && !(a.libraryIds || []).includes(fpLib)) return false;
    if (fpAvatar === "yes" && !a.hasThumb) return false;
    if (fpAvatar === "no" && a.hasThumb) return false;
    if (fpProfile === "yes" && !a.hasProfile) return false;
    if (fpProfile === "no" && a.hasProfile) return false;
    return true;
  });
  if (sort === "works") actorsView.sort((a, b) => (b.workCount || 0) - (a.workCount || 0) || String(a.name).localeCompare(String(b.name), "zh"));
  else if (sort === "birthday") actorsView.sort((a, b) => String(b.birthday || "").localeCompare(String(a.birthday || "")));
  else actorsView.sort((a, b) => String(a.name).localeCompare(String(b.name), "zh"));

  const n = actorFilterCount();
  const badge = $("actor-fbadge");
  if (badge) { badge.textContent = String(n); hidden(badge, n === 0); }
  const fc = $("fp-count");
  if (fc) fc.textContent = actorsAll.length + " 位 → 筛出 " + actorsView.length + " 位";

  actorsMap = new Map(actorsView.map((a) => [a.name, a]));
  actorShown = 0;
  const box = $("actor-grid");
  if (box) box.innerHTML = "";
  loadMoreActors();
}

function actorCardHtml(a) {
  const t = actorPhoto(a);
  const st = actorState(a);
  const on = actorSel.has(a.name);
  return '<div class="actor-tile ' + (on ? "selected" : "") + '" data-aname="' + esc(a.name) + '">' +
    '<div class="actor-photo">' +
    (t ? '<img src="' + esc(t) + '" loading="lazy" alt="' + esc(a.name) + '">' : '<div class="noimg">无头像</div>') +
    (a.workCount ? '<span class="actor-works">' + esc(a.workCount) + '</span>' : "") +
    (st === "profile" ? "" : '<span class="actor-dot ' + (st === "thumb" ? "warn" : "bad") + '" title="' +
        (st === "thumb" ? "只有头像，缺档案" : "缺少头像与档案") + '"></span>') +
    (actorSelectMode ? '<span class="actor-check ' + (on ? "on" : "") + '"></span>' : "") +
    '</div><div class="actor-tile-name">' + esc(a.name) + '</div>' +
    '<div class="actor-tile-sub">' + (a.birthday ? esc(String(a.birthday).slice(0, 4)) : a.workCount ? a.workCount + " 部作品" : "—") + '</div></div>';
}

function loadMoreActors() {
  const box = $("actor-grid");
  if (!box) return;
  if (!actorsView.length) { box.innerHTML = '<p class="hint">没有匹配的演员</p>'; hidden($("actor-more-wrap"), true); return; }
  const next = actorsView.slice(actorShown, actorShown + ACTOR_PAGE);
  actorShown += next.length;
  box.insertAdjacentHTML("beforeend", next.map(actorCardHtml).join(""));
  box.querySelectorAll(".actor-tile").forEach((el) => {
    if (el.dataset.bound) return;
    el.dataset.bound = "1";
    el.onclick = () => {
      if (lpFired) { lpFired = false; return; }
      const name = el.dataset.aname;
      if (actorSelectMode) { toggleActorSelect(name); return; }
      openActor(name).catch((e) => toast(e.message, "err"));
    };
    bindActorContext(el, el.dataset.aname);
  });
  hidden($("actor-more-wrap"), actorShown >= actorsView.length);
}

let detailGen = 0;   // 详情弹层代际：连点两张卡时只保留最后一次请求
async function openActor(name) {
  const myGen = ++detailGen;
  const d = await japi("/api/actor?name=" + encodeURIComponent(name));
  if (myGen !== detailGen) return;   // 已经被后一次点击取代
  if (d.error) throw new Error(d.error);
  const photo = "/emby/Items/person_" + encodeURIComponent(d.name) + "/Images/Primary?maxWidth=500" + (d.thumbTag ? "&v=" + encodeURIComponent(d.thumbTag) : "");
  const facts = [];
  if (d.birthday) facts.push("生日 " + esc(d.birthday));
  if (d.birthplace) facts.push("出生地 " + esc(d.birthplace));
  if (d.heightCm) facts.push("身高 " + esc(d.heightCm) + "cm");
  if (d.weightKg) facts.push("体重 " + esc(d.weightKg) + "kg");
  if (d.measurements) facts.push("尺寸 " + esc(d.measurements));
  if (d.cupSize) facts.push(esc(d.cupSize));
  if (d.productionYear) facts.push("作品 " + esc(d.productionYear) + " 出道");
  if (d.gender) facts.push(d.gender === "female" ? "女" : d.gender === "male" ? "男" : esc(d.gender));
  const works = d.works || [];
  const tags = d.tags || [];
  const links = d.links || [];
  const m = openModal("演员详情",
    '<div class="actor-detail">' +
    '<div class="actor-hero" id="actor-hero">' +
    '<div class="actor-hero-in">' +
    '<div class="actor-hero-photo-wrap"><img class="actor-hero-photo" id="actor-hero-photo" src="' + esc(photo) + '" alt="">' +
    '<button class="actor-cam" id="actor-avatar-btn" type="button">换头像</button></div>' +
    '<div class="actor-hero-txt"><h2>' + esc(d.name) + '</h2>' +
    (d.originalTitle && d.originalTitle !== d.name ? '<div class="actor-orig">' + esc(d.originalTitle) + '</div>' : "") +
    (facts.length ? '<div class="actor-facts">' + facts.map((f) => '<span>' + f + '</span>').join("") + '</div>' : "") +
    '</div></div></div>' +
    '<div class="avatar-panel hidden" id="actor-avatar-panel">' +
    '<div class="avatar-panel-head"><span id="actor-avatar-state" class="hint">点一张设为头像</span>' +
    '<button id="actor-avatar-close" class="btn-ghost small" type="button">收起</button></div>' +
    '<div id="actor-avatar-grid" class="avatar-grid"></div></div>' +
    (tags.length ? '<div class="actor-tags">' + tags.slice(0, 20).map((t) => '<span class="fchip">' + esc(t) + '</span>').join("") + '</div>' : "") +
    (d.overview ? '<p class="detail-overview">' + esc(d.overview) + '</p>' : (!facts.length ? '<p class="hint">这位演员还没有简介、生日等资料。</p>' : "")) +
    (links.length ? '<div class="actor-links">' + links.map((l) => {
      // 远程数据里的 URL 必须校验协议：esc() 只转义引号，javascript: 仍会执行
      const u = /^https?:\/\//i.test(String(l.url || "")) ? l.url : "#";
      return '<a class="fchip" href="' + esc(u) + '" target="_blank" rel="noopener noreferrer">' + esc(l.name) + ' ↗</a>';
    }).join("") + '</div>' : "") +
    '<h3 class="sec-title">作品 <span class="hint">' + works.length + '</span></h3>' +
    (works.length ? '<div class="hscroll">' + works.slice(0, 60).map((w) =>
      '<div class="poster-card" data-work="' + esc(w.id) + '"><div class="poster-wrap">' +
      (w.poster ? '<img src="' + esc(w.poster) + '" loading="lazy" decoding="async" alt="">' : '<div class="noimg">无海报</div>') +
      (w.rating ? '<span class="poster-rating">★ ' + esc(w.rating) + '</span>' : "") +
      '</div><div class="poster-title">' + esc(w.title) + '</div><div class="poster-sub">' + esc(w.year) + '</div></div>').join("") + '</div>'
      : '<p class="hint">（暂无作品）</p>') +
    '</div>');

  m.qa("[data-work]").forEach((el) => {
    el.onclick = () => openItem(el.dataset.work).catch((e) => toast(e.message, "err"));
  });
  m.q("#actor-avatar-btn").onclick = () => pickActorAvatar(d.name).catch((e) => toast(e.message, "err"));
  m.q("#actor-avatar-close").onclick = () => hidden(m.q("#actor-avatar-panel"), true);
}

function actorImgUrl(name, w, v) {
  // 始终走站内图片接口（Worker 服务端取图 + 缓存），不要直接把 raw.githubusercontent.com
  // 等外部地址写进 <img src>：国内浏览器加载不了，会触发“加载失败”兜底。
  return "/emby/Items/person_" + encodeURIComponent(name) + "/Images/Primary?maxWidth=" + w + "&v=" + encodeURIComponent(v);
}
function bumpActorTileThumb(name) {
  const a = actorsMap.get(name);
  const v = "n" + Date.now().toString(36);
  if (a) { a.hasThumb = true; a.thumbTag = v; }
  const box = $("actor-grid");
  if (!box) return;
  const src = actorImgUrl(name, 240, v);
  box.querySelectorAll(".actor-tile").forEach((el) => {
    if (el.dataset.aname !== name) return;
    const img = el.querySelector(".actor-photo img");
    if (img) img.src = src;
    else {
      const no = el.querySelector(".actor-photo .noimg");
      if (no) no.outerHTML = '<img src="' + esc(src) + '" alt="">';
    }
  });
  const hero = $("actor-hero-photo");
  if (hero) { hero.removeAttribute("data-fb"); hero.src = actorImgUrl(name, 500, v); }
}

async function setActorAvatar(name, url, stateEl) {
  if (stateEl) stateEl.textContent = "正在保存…";
  const r = await japi("/api/actor/avatar", { method: "POST", body: JSON.stringify({ name, url }) });
  if (r.error) { if (stateEl) stateEl.textContent = "失败：" + r.error; return; }
  if (stateEl) {
    stateEl.textContent = r.dispatched
      ? "成功：已生效，并已同步给 actor-em"
      : "成功：本地已生效；actor-em 未同步：" + (r.error || "未知原因");
  }
  // 详情页头像：若之前因加载失败被换成「无头像」占位，这里要先换回 img，
  // 否则 $("actor-hero-photo") 为空，换了头像详情页也看不到（用户反馈的现象）。
  const wrap = document.querySelector(".actor-hero-photo-wrap");
  let img = $("actor-hero-photo");
  if (!img && wrap) {
    const no = wrap.querySelector(".noimg");
    if (no) no.remove();
    img = document.createElement("img");
    img.className = "actor-hero-photo";
    img.id = "actor-hero-photo";
    img.alt = "";
    wrap.prepend(img);
  }
  if (img) { img.removeAttribute("data-fb"); img.src = actorImgUrl(name, 500, "n" + Date.now().toString(36)); }
  // 详情页已改成干净卡片，不再用头像当背景（旧的背景设置去掉，避免看着像"背景变了头像没变"）
  bumpActorTileThumb(name);
  toast("头像已更新", "ok");
}

async function pickActorAvatar(name) {
  const panel = $("actor-avatar-panel");
  const grid = $("actor-avatar-grid");
  const st = $("actor-avatar-state");
  if (!panel || !grid) return;
  hidden(panel, false);
  grid.innerHTML = "";
  if (st) st.textContent = "正在从 actor-em 拉候选图…";
  const d = await japi("/api/actor/avatars?name=" + encodeURIComponent(name));
  if (d.error) { if (st) st.textContent = "失败：" + d.error; return; }
  const cands = d.candidates || [];
  if (!cands.length) {
    if (st) st.textContent = d.key ? "这位演员在 StashDB / JavStash 里没有候选图" : "这位演员没有 JavStash/StashDB/TPDB ID，定位不到 actor-em 的记录";
    return;
  }
  if (st) st.textContent = cands.length + " 张候选 · 点一张设为头像";
  grid.innerHTML = cands.map((c, i) =>
    '<div class="avatar-cand" data-i="' + i + '"><img src="' + esc(c.preview || c.url) + '" loading="lazy" alt="">' +
    '<span class="avatar-cand-site">' + esc(c.site) + '</span></div>').join("");
  grid.querySelectorAll(".avatar-cand").forEach((el) => {
    el.onclick = () => setActorAvatar(name, cands[Number(el.dataset.i)].url, st).catch((e) => toast(e.message, "err"));
  });
}

async function openAvatarPicker(name) {
  const m = openModal("换头像 · " + name,
    '<p class="hint" id="avp-state">正在从 actor-em 拉候选图…</p><div id="avp-grid" class="avatar-grid"></div>');
  const st = m.q("#avp-state");
  const grid = m.q("#avp-grid");
  try {
    const d = await japi("/api/actor/avatars?name=" + encodeURIComponent(name));
    if (d.error) { if (st) st.textContent = "失败：" + d.error; return; }
    const cands = d.candidates || [];
    if (!cands.length) {
      if (st) st.textContent = d.key ? "这位演员在 StashDB / JavStash 里没有候选图" : "这位演员没有 JavStash/StashDB/TPDB ID，定位不到 actor-em 的记录";
      return;
    }
    if (st) st.textContent = cands.length + " 张候选 · 点一张设为头像";
    grid.innerHTML = cands.map((c, i) =>
      '<div class="avatar-cand" data-i="' + i + '"><img src="' + esc(c.preview || c.url) + '" loading="lazy" alt="">' +
      '<span class="avatar-cand-site">' + esc(c.site) + '</span></div>').join("");
    grid.querySelectorAll(".avatar-cand").forEach((el) => {
      el.onclick = () => setActorAvatar(name, cands[Number(el.dataset.i)].url, st)
        .then(() => m.close()).catch((e) => toast(e.message, "err"));
    });
  } catch (e) { if (st) st.textContent = "失败：" + e.message; }
}

function swallowNextClick(ms = 600) {
  const stop = (e) => { e.preventDefault(); e.stopPropagation(); };
  document.addEventListener("click", stop, { capture: true, once: true });
  setTimeout(() => document.removeEventListener("click", stop, true), ms);
}

function hideActorMenu() {
  const el = $("actor-menu");
  if (el) el.remove();
  if (hideActorMenu._closer) {
    document.removeEventListener("pointerdown", hideActorMenu._closer, true);
    hideActorMenu._closer = null;
  }
}

async function refreshOneActor(name) {
  toast("正在重新拉取「" + name + "」…");
  const r = await japi("/api/actors/refresh", { method: "POST", body: JSON.stringify({ only_names: [name], mode: "full" }) });
  toast("已提交「" + name + "」，几分钟后点「重新载入」", "ok");
}

function showActorMenu(name, x, y) {
  hideActorMenu();
  const el = document.createElement("div");
  el.id = "actor-menu";
  el.className = "ctx-menu";
  el.innerHTML =
    '<div class="ctx-title">' + esc(name) + '</div>' +
    '<button data-act="refresh" type="button">刷新这位演员</button>' +
    '<button data-act="detail" type="button">查看资料</button>' +
    '<button data-act="avatar" type="button">换头像</button>';
  document.body.appendChild(el);
  const w = 180, h = 190;
  el.style.left = Math.min(Math.max(8, x - w / 2), window.innerWidth - w - 8) + "px";
  el.style.top = Math.min(Math.max(8, y - h - 10), window.innerHeight - h - 8) + "px";
  el.querySelectorAll("button").forEach((b) => {
    b.addEventListener("pointerdown", async (e) => {
      e.preventDefault(); e.stopPropagation();
      const act = b.dataset.act;
      hideActorMenu(); swallowNextClick();
      if (act === "refresh") await refreshOneActor(name).catch((err) => toast(err.message, "err"));
      else if (act === "detail") await openActor(name).catch((err) => toast(err.message, "err"));
      else if (act === "avatar") await openAvatarPicker(name).catch((err) => toast(err.message, "err"));
    });
  });
  requestAnimationFrame(() => el.classList.add("show"));
  const closer = (ev) => { if (!el.contains(ev.target)) hideActorMenu(); };
  hideActorMenu._closer = closer;
  setTimeout(() => document.addEventListener("pointerdown", closer, true), 0);
  window.addEventListener("scroll", hideActorMenu, { once: true, capture: true });
}

function bindActorContext(el, name) {
  el.addEventListener("contextmenu", (e) => {
    e.preventDefault();
    if (actorSelectMode) return;
    showActorMenu(name, e.clientX, e.clientY);
  });
  el.addEventListener("touchstart", (e) => {
    if (actorSelectMode) return;
    const t = e.touches[0];
    lpFired = false;
    clearTimeout(lpTimer);
    lpTimer = setTimeout(() => { lpFired = true; showActorMenu(name, t.clientX, t.clientY); }, 1200);
  }, { passive: true });
  const cancel = () => clearTimeout(lpTimer);
  el.addEventListener("touchend", cancel);
  el.addEventListener("touchmove", cancel, { passive: true });
  el.addEventListener("touchcancel", cancel);
}

function toggleActorSelect(name) {
  if (actorSel.has(name)) actorSel.delete(name); else actorSel.add(name);
  const box = $("actor-grid");
  if (box) {
    box.querySelectorAll(".actor-tile").forEach((el) => {
      if (el.dataset.aname !== name) return;
      const on = actorSel.has(name);
      el.classList.toggle("selected", on);
      const c = el.querySelector(".actor-check");
      if (c) c.classList.toggle("on", on);
    });
  }
  renderActorSelBar();
}

function renderActorSelBar() {
  const bar = $("actor-selbar");
  if (!bar) return;
  hidden(bar, !actorSelectMode);
  const cnt = $("actor-selcount");
  if (cnt) cnt.textContent = "已选 " + actorSel.size + " 位";
  const btn = $("actor-sel-refresh");
  if (btn) btn.disabled = actorSel.size === 0;
}

function setActorSelectMode(on) {
  actorSelectMode = on;
  const btn = $("actors-select");
  if (btn) { btn.textContent = on ? "完成" : "选择"; btn.classList.toggle("active", on); }
  const box = $("actor-grid");
  if (box) {
    box.querySelectorAll(".actor-tile").forEach((el) => {
      const name = el.dataset.aname;
      const photo = el.querySelector(".actor-photo");
      let c = el.querySelector(".actor-check");
      if (on) {
        if (!c && photo) {
          photo.insertAdjacentHTML("beforeend", '<span class="actor-check"></span>');
          c = el.querySelector(".actor-check");
        }
        // 必须每次都同步 .on：以前只在「首次插入」时带状态，
        // 所以「清空」「全选本页」这类批量改 actorSel 的操作不会更新已存在的勾。
        if (c) c.classList.toggle("on", actorSel.has(name));
      } else if (c) {
        c.remove();
      }
      el.classList.toggle("selected", on && actorSel.has(name));
    });
  }
  renderActorSelBar();
}

async function refreshSelectedActors() {
  const names = Array.from(actorSel);
  if (!names.length) { toast("还没有勾选演员", "err"); return; }
  toast("正在提交 " + names.length + " 位演员…");
  await japi("/api/actors/refresh", { method: "POST", body: JSON.stringify({ only_names: names, mode: "full" }) });
  toast("已提交 " + names.length + " 位，Actions 跑完点「重新载入」", "ok");
}

async function reloadActors() {
  toast("正在重新载入演员数据…");
  const d = await japi("/api/actors");
  actorsAll = (d.items || []).filter((a) => a.actorEm);
  actorSel.clear();
  renderActorFilters();
  applyActorFilters();
  const msg = "已载入 " + actorsAll.length + " 位，其中 " + (d.withProfile == null ? "-" : d.withProfile) + " 位有档案";
  const st = $("actors-state");
  if (st) st.textContent = "成功：" + msg;
  toast(msg, "ok");
}

async function refreshActors(mode) {
  const body = { mode: "incremental" };
  if (mode === "missing") {
    const names = actorsAll.filter((a) => !a.hasProfile).map((a) => a.name);
    if (!names.length) { toast("没有缺资料的演员"); return; }
    body.only_names = names;
  } else {
    body.mode = "full";
  }
  toast("正在提交刷新任务…");
  await japi("/api/actors/refresh", { method: "POST", body: JSON.stringify(body) });
  toast("已触发刷新任务，稍后点「重新载入」", "ok");
}

// ===== 设置 =====
async function triggerAction(action) {
  try {
    await japi("/api/trigger", { method: "POST", body: JSON.stringify({ action }) });
    const box = action === "covers"
      ? ($("covers-state") || $("library-scan-state") || $("sync-state"))
      : (action.indexOf("scan") === 0 || action === "all") ? ($("library-scan-state") || $("sync-state")) : $("sync-state");
    if (box) box.textContent = "成功：已触发，可在 GitHub Actions 查看进度。";
    toast("已触发：" + action, "ok");
  } catch (e) {
    toast("触发失败：" + e.message, "err");
  }
}

async function showDebug() {
  const box = $("debug-output");
  if (!box) return;
  box.innerHTML = '<div class="hint">正在检查…（约 7 秒）</div>';
  try {
    const d = await japi("/api/debug", { timeoutMs: 60000 });   // 诊断要跑多项检查，给 60s
    const st = d.summary || {};
    const checks = (d.checks || []).map((c) =>
      '<div class="diag-row"><span class="' + (c.ok ? "diag-ok" : "diag-bad") + '">' + (c.ok ? "✓" : "✕") + '</span>' +
      '<span>' + esc(c.name) + '</span><span class="hint">' + esc(c.detail) + '</span></div>').join("");
    const s = (d.stats && d.stats.d1) || {};
    box.innerHTML =
      '<div class="diag-row"><b class="' + (st.ok ? "diag-ok" : "diag-bad") + '">' + esc(st.text || "") + '</b></div>' +
      checks + '<hr>' +
      '<div class="hint">条目 ' + (s.items || 0) + '，有海报 ' + (s.withPoster || 0) + '，演员 ' + (s.persons || 0) + '（有简介 ' + (s.personsWithBio || 0) + '）</div>' +
      (d.generatedAt ? '<div class="hint">' + esc(d.generatedAt) + '</div>' : "");
  } catch (e) {
    box.innerHTML = '<div class="diag-bad">诊断失败：' + esc(e.message) + '</div>';
  }
}

/** 媒体库弹窗：名称 + 类型同一行 + 内置仓库目录浏览（多选） */
function askLibraryDialog(item = null) {
  return new Promise((resolve) => {
    const draft = {
      name: item ? item.name : "",
      type: item ? item.type : "movies",
      paths: item && item.repoPaths ? item.repoPaths.slice() : [],
      driver: item && item.driver ? item.driver : "",
      account: item && item.account ? item.account : "",
      root: item && item.root ? item.root : "",
    };
    let accounts = [];
    const loadAccounts = async () => {
      accounts = [];
      if (draft.driver === "139" || draft.driver === "openlist" || draft.driver === "115") {
        try { accounts = (await japi("/api/drive/accounts?driver=" + (draft.driver === "115" ? "115" : draft.driver))).Items || []; } catch { accounts = []; }
      }
      return accounts;
    };
    const m = openModal(item ? "编辑媒体库" : "添加媒体库", "", "", (v) => resolve(v || null));
    const mc = m.q(".modal-content");
    if (mc) mc.classList.add("form-grid");   // 宽屏两列 + label/输入同行

    const render = () => {
      const q = m.q.bind(m);
      const pathChips = draft.paths.length
        ? draft.paths.map((p) => '<span class="chip active" data-delp="' + esc(p) + '">' + esc(p) + ' ×</span>').join("")
        : '<span class="hint">还没选目录</span>';
      q(".modal-content").innerHTML =
        '<div class="field"><label class="flabel" for="lb-name">名称</label>' +
        '<input id="lb-name" placeholder="如 日本4K" autocomplete="off" value="' + esc(draft.name) + '"></div>' +
        '<div class="field"><label class="flabel" for="lb-type">类型</label><select id="lb-type">' +
        '<option value="movies"' + (draft.type === "movies" ? " selected" : "") + '>电影</option>' +
        '<option value="tvshows"' + (draft.type === "tvshows" ? " selected" : "") + '>剧集</option></select></div>' +
        '<div class="field"><label class="flabel">驱动（来自「网盘驱动」）</label><select id="lb-driver">' +
        '<option value=""' + (draft.driver === "" ? " selected" : "") + '>继承全局媒体库根</option>' +
        '<option value="onedrive"' + (draft.driver === "onedrive" ? " selected" : "") + '>OneDrive</option>' +
        '<option value="139"' + (draft.driver === "139" ? " selected" : "") + '>139 云盘</option>' +
        '<option value="openlist"' + (draft.driver === "openlist" ? " selected" : "") + '>OpenList</option>' +
        '</select></div>' +
        '<div class="field"><label class="flabel">账号</label><select id="lb-account">' +
        '<option value="">默认 / 不适用</option>' +
        accounts.map((a) => '<option value="' + esc(a.name) + '"' + (a.name === draft.account ? " selected" : "") + '>' + esc(a.name) + '</option>').join("") +
        '</select></div>' +
        '<div class="field"><label class="flabel">目录（可多选）</label><div class="chips" id="lb-paths">' + pathChips + '</div></div>' +
        '<div class="btn-row"><button class="btn-ghost small" id="lb-browse" type="button">＋ 添加目录</button></div>' +
        '<p class="error" id="lb-err"></p>' +
        '<div class="btn-row"><button class="btn-primary small" id="lb-ok" type="button">' +
        (item ? "保存" : "添加") + '</button></div>';
      m.qa("[data-delp]").forEach((el) => {
        el.onclick = () => { draft.paths = draft.paths.filter((x) => x !== el.dataset.delp); render(); };
      });
      q("#lb-name").oninput = () => { draft.name = q("#lb-name").value; };
      q("#lb-type").onchange = () => { draft.type = q("#lb-type").value; };
      q("#lb-driver").onchange = async () => {
        draft.driver = q("#lb-driver").value;
        draft.paths = [];
        draft.root = "";
        if (draft.driver !== "139" && draft.driver !== "openlist" && draft.driver !== "115") draft.account = "";
        await loadAccounts();
        render();
      };
      q("#lb-account").onchange = () => { draft.account = q("#lb-account").value; };

      q("#lb-browse").onclick = () => {
        // 统一弹层选目录（2 列网格 + 面包屑）；多选时每次选一个加进 chips
        const driver = draft.driver || (libraryRoot && libraryRoot.backend) || "onedrive";
        const isAbs = Boolean(draft.driver);
        window.DirPicker.open({
          title: "选择目录",
          driverLabel: ROOT_LABEL[driver] || driver,
          startPath: "",
          fetchDir: async (p) => {
            const d = await japi("/api/library-root/browse?driver=" + encodeURIComponent(driver) +
              "&path=" + encodeURIComponent(p || "") + (isAbs ? "&abs=1" : ""), { timeoutMs: 45000 });
            if (d.error) throw new Error(d.error);
            return { entries: (d.entries || []).map((x) => ({ name: x.name, path: x.path })) };
          },
          onPick: (picked) => {
            if (picked && !draft.paths.includes(picked)) draft.paths.push(picked);
            render();
          },
        });
      };
      const okBtn = q("#lb-ok");
      if (okBtn) okBtn.onclick = () => {
        const name = String(q("#lb-name").value || "").trim();
        if (!name) { q("#lb-err").textContent = "请填写名称"; return; }
        if (!draft.paths.length) { q("#lb-err").textContent = "请至少选一个目录"; return; }
        const result = {
          name,
          type: q("#lb-type").value,
          repoPaths: draft.paths.slice(),
          driver: draft.driver || "",
          account: draft.driver ? (draft.account || "") : "",
          root: "",
        };
        m.settle(result);
        m.close();
      };
    };

    render();
    m.q("#lb-name").focus();
  });
}

async function loadLibraryAdmin() {
  const d = await japi("/api/libraries");
  const list = d.libraries || [];
  const box = $("library-list");
  if (!box) return;
  box.innerHTML = list.map((l) => {
    const ps = l.repoPaths && l.repoPaths.length ? l.repoPaths : [];
    return '<div class="erow" title="' + esc(ps.join('\n') || l.name) + '">' +
      // 一行装完：名称 · 类型 · 部数（目录不显示，路径在整行 title 里）
      '<div class="e-head"><span class="e-name">' + esc(l.name) + '</span>' +
      '<span class="estate ' + (l.type === "tvshows" ? "warn" : "neutral") + '">' + (l.type === "tvshows" ? "剧集" : "电影") + '</span>' +
      '<span class="e-count">' + (l.itemCount == null ? 0 : l.itemCount) + ' 部</span></div>' +
      '<div class="e-act"><button class="btn-ghost small" data-editlib="' + esc(l.id) + '" type="button">编辑</button>' +
      '<button class="btn-danger small" data-dellib="' + esc(l.id) + '" type="button">删除</button></div></div>';
  }).join("") || '<div class="hint">（无）</div>';

  box.querySelectorAll("[data-editlib]").forEach((b) => {
    b.onclick = async () => {
      const l = list.find((x) => x.id === Number(b.dataset.editlib));
      if (!l) return;
      const r = await askLibraryDialog(l);
      if (!r) return;
      const st = $("library-state");
      try {
        const res = await japi("/api/libraries/" + l.id, { method: "PUT", body: JSON.stringify(r) });
        if (st) st.textContent = res.error ? "失败：" + res.error : "成功：已保存";
        if (!res.error) { loadLibraryAdmin().catch(() => {}); loadLibraries().catch(() => {}); }
      } catch (e) { if (st) st.textContent = e.message; }
    };
  });
  box.querySelectorAll("[data-dellib]").forEach((b) => {
    b.onclick = async () => {
      if (!await askConfirm("删除媒体库", "确定删除这个媒体库？")) return;
      try { await japi("/api/libraries/" + b.dataset.dellib, { method: "DELETE" }); }
      catch (e) { toast(e.message, "err"); return; }
      loadLibraryAdmin().catch(() => {}); loadLibraries().catch(() => {});
    };
  });
}

function askUserDialog() {
  return new Promise((resolve) => {
    const m = openModal("添加用户",
      '<label class="flabel" for="nu-name">用户名</label><input id="nu-name" autocomplete="off" placeholder="至少 2 位">' +
      '<label class="flabel" for="nu-pass">密码</label><input id="nu-pass" type="password" autocomplete="new-password" placeholder="至少 4 位">' +
      '<p class="error" id="nu-err"></p>',
      '<button class="btn-primary small" id="nu-ok" type="button">添加</button>',
      (v) => resolve(v || null));
    const submit = () => {
      const username = String(m.q("#nu-name").value || "").trim();
      const password = m.q("#nu-pass").value;
      if (username.length < 2) { m.q("#nu-err").textContent = "用户名至少 2 位"; return; }
      if (password.length < 4) { m.q("#nu-err").textContent = "密码至少 4 位"; return; }
      m.settle({ username, password });
      m.close();
    };
    m.q("#nu-ok").onclick = submit;
    m.q("#nu-pass").onkeydown = (e) => { if (e.key === "Enter") submit(); };
    m.q("#nu-name").focus();
  });
}

function editUser(id, u) {
  const me = u.id === state.user.id;
  const libBox = (!u.isAdmin && state.libraries.length)
    ? '<div class="field"><label class="flabel">授权媒体库</label><div class="chip-row eulib-list">' +
      state.libraries.map((l) => '<label class="chip eulib-chip"><input type="checkbox" class="eulib-cb" data-eulib="' + esc(l.id) + '"' + (u.libraryIds && u.libraryIds.includes(l.id) ? " checked" : "") + '><span>' + esc(l.name) + '</span></label>').join("") +
      '</div></div>'
    : "";
  const m = openModal("编辑用户 · " + u.username,
    '<div class="field"><label class="flabel" for="eu-name">新用户名（留空不改）</label><input id="eu-name" value="' + esc(u.username) + '"></div>' +
    '<div class="field"><label class="flabel" for="eu-pass">新密码（留空不改）</label><input id="eu-pass" type="password" autocomplete="new-password"></div>' +
    libBox +
    '<div class="field"><label class="flabel"><input type="checkbox" id="eu-live" ' + (u.enableLiveTv === false ? "" : "checked") + '> 允许观看直播 TV</label></div>' +
    '<p class="error" id="eu-state"></p>',
    '<button class="btn-primary small" id="eu-save" type="button">保存</button>');
  m.q("#eu-save").onclick = async () => {
    const st = m.q("#eu-state");
    try {
      const r = await japi("/api/users/" + id + "/edit", {
        method: "POST", body: JSON.stringify({ username: m.q("#eu-name").value.trim(), password: m.q("#eu-pass").value.trim(), enableLiveTv: m.q("#eu-live").checked }),
      });
      if (r.error) { st.textContent = "失败：" + r.error; return; }
      if (!u.isAdmin) {
        const ids = [];
        m.qa("[data-eulib]").forEach((el) => { if (el.checked) ids.push(Number(el.dataset.eulib)); });
        await japi("/api/users/" + id + "/libraries", { method: "POST", body: JSON.stringify({ libraryIds: ids }) });
      }
      st.textContent = "成功：已保存";
      loadUsers().catch(() => {});
      if (me && m.q("#eu-pass").value.trim()) { setTimeout(() => logout("密码已修改，请重新登录"), 1200); return; }
      setTimeout(() => m.close(), 600);
    } catch (e) { st.textContent = e.message; }
  };
}

async function loadUsers() {
  const d = await japi("/api/users");
  const box = $("users-list");
  if (!box) return;
  const list = d.users || [];
  box.innerHTML = list.map((u) =>
    '<div class="erow"><div class="e-head"><span class="e-name">' + esc(u.username) + '</span>' +
    '<span class="estate ' + (u.isAdmin ? "warn" : "neutral") + '">' + (u.isAdmin ? "管理员" : (u.libraryIds && u.libraryIds.length ? u.libraryIds.length + " 库" : "全库")) + '</span>' +
    (u.enableLiveTv === false ? '<span class="estate bad">禁直播</span>' : '') +
    '</div>' +
    '<div class="e-act"><button class="btn-ghost small" data-edu="' + esc(u.id) + '" type="button">编辑</button>' +
    (u.id === 1 ? "" : '<button class="btn-danger small" data-delu="' + esc(u.id) + '" type="button">删除</button>') + '</div></div>'
  ).join("") || '<div class="hint">还没有用户</div>';
  box.querySelectorAll("[data-edu]").forEach((b) => {
    b.onclick = () => {
      const u = list.find((x) => x.id === Number(b.dataset.edu));
      if (u) editUser(u.id, u);
    };
  });
  box.querySelectorAll("[data-delu]").forEach((b) => {
    b.onclick = async () => {
      if (!await askConfirm("删除用户", "确定删除此用户？")) return;
      try { await japi("/api/users/" + b.dataset.delu, { method: "DELETE" }); loadUsers().catch(() => {}); }
      catch (e) { toast(e.message, "err"); }
    };
  });
}

// ---------- 同步目录 ----------
// 同步驱动来自「网盘驱动」模块（/api/sync-dirs 返回 drivers 元数据），不再写死三个键
let rootOpts = [];
let odCfg = { tenant: '', clientId: '', user: '', configured: false };
let syncDrivers = [];
let selSync = {};
let syncAccounts = {};
const syncDriverLabel = (k) => (syncDrivers.find((d) => d.key === k) || {}).label || k;
const syncDriverInfo = (k) => syncDrivers.find((d) => d.key === k) || { key: k, label: k, driver: k, browse: "path", syncer: false };
const syncDriverKeys = () => {
  const keys = syncDrivers.map((d) => d.key);
  for (const k of new Set([...Object.keys(selSync), ...Object.keys(syncAccounts)])) {
    if (!keys.includes(k)) keys.push(k);
  }
  return keys;
};

/** 明文显示一段密钥/凭据（管理员），带一键复制 */
function showSecretModal(title, text) {
  const val = String(text || "");
  const m = openModal(title,
    '<label class="flabel">明文</label><textarea id="sec-text" rows="6" readonly style="width:100%;font-family:ui-monospace,monospace">' + esc(val) + '</textarea>',
    '<button class="btn-ghost small" id="sec-copy" type="button">复制</button>');
  m.q("#sec-copy").onclick = async () => {
    try { await navigator.clipboard.writeText(val); toast("已复制", "ok"); }
    catch { const t = m.q("#sec-text"); t.focus(); t.select(); toast("请手动复制（已全选）", "err"); }
  };
  return m;
}

function renderSelectedDirs() {
  const root = $("sync-accounts");
  if (!root) return;
  const rows = [];
  for (const k of Object.keys(selSync)) {
    (selSync[k] || []).forEach((a, ai) => {
      const dirs = (a.dirs || []).map((d, di) =>
        '<span class="chip active" data-k="' + k + '" data-ai="' + ai + '" data-di="' + di + '">' + esc(d) + ' ×</span>').join("")
        || '<span class="hint">未选目录 → 不同步</span>';
      // 两行结构：上行 = 驱动+账号 / 按钮；下行 = 目录 chips（横排占满宽度）
      rows.push('<div class="erow erow-sync">' +
        '<div class="es-top">' +
        '<div class="e-head"><span class="driver-name">' + esc(syncDriverLabel(k)) + '</span>' +
        '<span class="sync-acct">' + esc(a.name) + '</span></div>' +
        '<div class="e-act"><button class="btn-ghost small acc-pick" data-k="' + k + '" data-i="' + ai + '" type="button">选目录</button>' +
        '<button class="btn-danger small acc-del" data-k="' + k + '" data-i="' + ai + '" type="button">删除</button>' +
        '</div></div>' +
        '<div class="e-body">' + dirs + '</div>' +
        '</div>');
    });
  }
  root.innerHTML = rows.length ? rows.join("")
    : '<div class="hint">还没有同步账号：点「+ 添加」从网盘驱动里选一个已授权的账号</div>';
  root.querySelectorAll(".chip[data-ai]").forEach((el) => {
    el.onclick = () => { selSync[el.dataset.k][Number(el.dataset.ai)].dirs.splice(Number(el.dataset.di), 1); renderSelectedDirs(); };
  });
  root.querySelectorAll(".acc-del").forEach((el) => {
    el.onclick = () => { selSync[el.dataset.k].splice(Number(el.dataset.i), 1); renderSelectedDirs(); };
  });
  root.querySelectorAll(".acc-pick").forEach((el) => {
    el.onclick = () => openDirPicker(el.dataset.k, Number(el.dataset.i)).catch((e) => toast(e.message, "err"));
  });
}

/**
 * 「+ 添加」：从网盘驱动里选一个账号加入同步目录。
 * 三种状态：有可用账号 → 下拉选择；都已在列表 → 只提示；一个账号都没授权 → 引导去授权。
 */
function askAddSyncAccount() {
  return new Promise((resolve) => {
    const groups = syncDrivers
      .filter((d) => d.syncer !== false)
      .map((d) => {
        const added = new Set((selSync[d.key] || []).map((x) => x.name));
        return {
          key: d.key,
          label: d.label || d.key,
          accounts: (syncAccounts[d.key] || []).map((a) => ({ name: a.name, meta: a.meta || "", added: added.has(a.name) })),
        };
      });
    const all = groups.flatMap((g) => g.accounts.map((a) => ({ ...a, key: g.key, label: g.label })));
    const avail = all.filter((a) => !a.added);

    let body = "";
    let footer = "";
    if (!all.length) {
      body = '<p class="hint">还没有已授权的网盘账号。先去「网盘驱动」里授权：</p>' +
        groups.map((g) => '<div class="hint">· ' + esc(g.label) + '</div>').join("");
      footer = '<button class="btn-ghost small" id="sa-close" type="button">知道了</button>';
    } else if (!avail.length) {
      body = '<p class="hint">所有已授权的账号都已经在同步目录里了。</p>' +
        all.map((a) => '<div class="hint">· ' + esc(a.label) + ' · ' + esc(a.name) + '</div>').join("") +
        '<p class="hint">要加新的盘/账号，先去「网盘驱动」授权。</p>';
      footer = '<button class="btn-ghost small" id="sa-close" type="button">知道了</button>';
    } else {
      body = '<label class="flabel">驱动 · 账号</label><select id="sa-pick">' +
        avail.map((a) => '<option value="' + esc(a.key + "|" + a.name) + '">' +
          esc(a.label) + ' · ' + esc(a.name) + (a.meta ? '（' + esc(a.meta) + '）' : '') + '</option>').join("") +
        '</select>';
      footer = '<button class="btn-primary small" id="sa-ok" type="button">添加</button>';
    }

    const m = openModal("添加同步账号", body, footer);
    if (avail.length) {
      m.q("#sa-ok").onclick = () => {
        const v = m.q("#sa-pick").value;
        const i = v.indexOf("|");
        const key = v.slice(0, i);
        const name = v.slice(i + 1);
        (selSync[key] ||= []).push({ name, dirs: [] });
        renderSelectedDirs();
        resolve({ key, name });
        m.close();
      };
    } else {
      m.q("#sa-close").onclick = () => { m.close(); resolve(null); };
    }
  });
}

async function loadLibraryRoot() {
  const st = $("root-state");
  try {
    const d = await japi("/api/library-root");
    libraryRoot = d;
    const backend = d.backend || "repo";

    // 可用驱动 = 网盘驱动模块里已配置的盘（OneDrive / 139 / OpenList），下拉动态生成
    // 一次拿全部驱动账号，避免每个驱动各发一次请求（手机上每次都要一个往返）
    const counts = { "139": 0, openlist: 0 };
    try {
      const all = (await japi("/api/drive/accounts")).Items || [];
      for (const a of all) {
        const drv = String(a.driver || "");
        if (drv in counts) counts[drv]++;
      }
    } catch { /* 拿不到就当 0 */ }
    rootOpts = [
      { v: "onedrive", t: d.onedriveConfigured ? "OneDrive" : "OneDrive（未配置）" },
      { v: "139", t: "移动云盘" },
      { v: "openlist", t: "OpenList" },
      { v: "repo", t: "仓库目录" },
    ];
    const inline = $("root-current-inline");
    if (inline) inline.textContent = (ROOT_LABEL[d.backend] || d.backend || "未设置") + " / " + (d.root || "未选目录");
    const sel = $("root-target");
    if (sel) {
      const opts = [
        { v: "onedrive", t: d.onedriveConfigured ? "OneDrive（已配置" + (d.onedriveUser ? "：" + d.onedriveUser : "") + "）" : "OneDrive（未配置凭据）" },
        { v: "139", t: counts["139"] ? "139 云盘（" + counts["139"] + " 个账号）" : "139 云盘（未授权）" },
        { v: "openlist", t: counts.openlist ? "OpenList（" + counts.openlist + " 个实例）" : "OpenList（未配置）" },
      ];
      if (!opts.some((o) => o.v === backend)) {
        opts.push({ v: backend, t: backend === "repo" ? "仓库目录（已下线）" : backend + "（旧配置）" });
      }
      sel.innerHTML = opts.map((o) => '<option value="' + o.v + '">' + esc(o.t) + '</option>').join("");
      sel.value = backend;
    }

    const path = $("root-path");
    if (path) path.value = d.root || (backend === "repo" ? "strm" : "");
    const curEl = $("root-current");
    if (curEl) {
      const label = { repo: "仓库目录", onedrive: "OneDrive", "139": "139 云盘", openlist: "OpenList" }[backend] || backend;
      curEl.textContent = "当前： " + label + " / " + (d.root || "(未选目录)");
    }
    // OneDrive 凭据改为弹窗编辑：这里只缓存值，供弹窗预填
    odCfg = {
      tenant: d.onedriveTenant || "",
      clientId: d.onedriveClientId || "",
      user: d.onedriveUser || "",
      configured: !!d.onedriveConfigured,
    };
    const ods = $("od-state");
    if (ods) {
      // 只显示邮箱，避免被截断（面板标题已说明是「OneDrive 凭据」）
      ods.textContent = d.onedriveConfigured ? (d.onedriveUser || '已配置') : '未配置';
    }
    if (st) {
      if (backend === "onedrive") st.textContent = d.onedriveConfigured
        ? "留在 OneDrive/" + (d.root || "…") + "：同步/刮削写入、扫描、取图都走它"
        : "OneDrive 还没配凭据，先去「网盘驱动」填 4 项";
      else if (backend === "139") st.textContent = "媒体库树在 139：QPS=1，写入/列目录都比 OneDrive 慢很多";
      else if (backend === "openlist") st.textContent = "媒体库树在 OpenList：能读写取决于底下挂载的驱动（别选 /strm 这类虚拟挂载）";
      else if (backend === "repo") st.textContent = "仓库目录已不再作为媒体库根：请改选 OneDrive / 139 / OpenList（旧配置仍能读，但保存会被拒绝）";
      else st.textContent = "媒体库根：" + backend;
    }
  } catch (e) {
    if (st) st.textContent = "读取根目录配置失败：" + e.message;
  }
}

/** 逐层选目录：仓库按仓库相对路径，OneDrive / 139 按盘内相对路径 */
const ROOT_LABEL = { repo: "仓库根目录", onedrive: "OneDrive", "139": "139 云盘", openlist: "OpenList" };
function openRootPicker(driverOverride) {
  const driver = driverOverride || (libraryRoot && libraryRoot.backend) || "repo";
  const isOd = driver === "onedrive";
  if (isOd && !libraryRoot.onedriveConfigured) { toast("先保存 OneDrive 凭据", "err"); return; }
  const label = ROOT_LABEL[driver] || driver;
  const sameBackend = (libraryRoot.backend || "repo") === driver;
  const startPath = sameBackend ? (libraryRoot.root || "") : (driver === "repo" ? "strm" : "");
  // OneDrive 的 root 是盘根下的目录（如 strmcf）：必须 abs=1 从盘根逐层浏览；
  // 之前不带 abs=1 会把 root 再拼到全局根上（strmcf/strmcf）→ 空列表。
  const absParam = isOd ? "&abs=1" : "";
  window.DirPicker.open({
    title: "选择目录 · " + label,
    driverLabel: label,
    startPath,
    fetchDir: async (p) => {
      const d = await japi("/api/library-root/browse?driver=" + encodeURIComponent(driver) +
        "&path=" + encodeURIComponent(p || "") + absParam, { timeoutMs: 45000 });
      if (d.error) throw new Error(d.error);
      return { entries: (d.entries || []).map((e) => ({ name: e.name, path: e.path })) };
    },
    mkdir: async (curPath, name) => {
      await japi("/api/library-root/mkdir", { method: "POST", body: JSON.stringify({ driver, path: curPath, name }) });
    },
    onPick: async (picked) => {
      try {
        const root = picked && picked !== "/" ? picked : (driver === "repo" ? "strm" : "");
        const d = await japi("/api/library-root", { method: "POST", body: JSON.stringify({ backend: driver, root }) });
        libraryRoot = Object.assign({}, libraryRoot, d);
        const pathEl = $("root-path");
        if (pathEl) pathEl.value = d.root || "";
        toast("已保存根目录：" + (d.root || "(根)"), "ok");
        loadLibraryRoot().catch(() => {});
      } catch (e) { toast("保存失败：" + e.message, "err"); }
    },
  });
}

function bindLibraryRoot() {
  const sel = $("root-target");
  if (sel) sel.onchange = () => {
    const driver = sel.value || "repo";
    const isOd = driver === "onedrive";
    const path = $("root-path");
    if (path) path.value = (libraryRoot.backend || "repo") === driver ? (libraryRoot.root || "") : (driver === "repo" ? "strm" : "");
    const st = $("root-state");
    if (st) {
      if (isOd) st.textContent = libraryRoot.onedriveConfigured ? "OneDrive 已配置" : "OneDrive 未配置凭据，先填下面 4 项";
      else if (driver === "139") st.textContent = "139 云盘：QPS=1，写入/列目录都比较慢";
      else if (driver === "openlist") st.textContent = "OpenList：网盘读写由底下挂载的驱动决定，选之前先确认能下载";
      else if (driver === "repo") st.textContent = "仓库目录已下线，请改选 OneDrive / 139 / OpenList";
      else st.textContent = "媒体库根：" + driver;
    }
  };
  const pick = $("root-pick");
  if (pick) pick.onclick = openRootPicker;
  const rootEdit = $("root-edit");
  if (rootEdit) rootEdit.onclick = () => {
    const cur = libraryRoot.backend || "repo";
    const opts = rootOpts.map((o) => '<option value="' + o.v + '"' + (o.v === cur ? " selected" : "") + '>' + esc(o.t) + "</option>").join("");
    const body =
      '<div class="field-row"><label class="flabel" for="rt-sel">位置</label><select id="rt-sel">' + opts + "</select></div>" +
      '<div class="field-row"><label class="flabel" for="rt-path">路径</label>' +
      '<input id="rt-path" value="' + esc(libraryRoot.root || "") + '" readonly placeholder="点下面「选择…」"></div>' +
      '<p class="hint">「选择…」逐层挑目录，选定即保存。</p>';
    const foot = '<button class="btn-ghost small" id="rt-pick" type="button">选择…</button>' +
      '<button class="btn-primary small" id="rt-save" type="button">保存</button>';
    const m = openModal("媒体根", body, foot);
    m.q("#rt-pick").onclick = () => { const drv = m.q("#rt-sel").value; m.close(); openRootPicker(drv); };
    m.q("#rt-save").onclick = async () => {
      const backend = m.q("#rt-sel").value;
      const root = String(m.q("#rt-path").value || "").trim();
      try {
        const d = await japi("/api/library-root", { method: "POST", body: JSON.stringify({ backend, root }) });
        libraryRoot = Object.assign({}, libraryRoot, d);
        toast("已保存", "ok");
        m.close();
        loadLibraryRoot().catch(() => {});
      } catch (e) { toast("保存失败：" + e.message, "err"); }
    };
  };
  const save = $("root-save");
  if (save) save.onclick = async () => {
    const driver = $("root-target").value || "repo";
    const body = { backend: driver, root: $("root-path").value.trim() || (driver === "repo" ? "strm" : "") };
    try {
      const d = await japi("/api/library-root", { method: "POST", body: JSON.stringify(body) });
      libraryRoot = Object.assign({}, libraryRoot, d);
      toast("已保存", "ok");
      loadLibraryRoot().catch(() => {});
    } catch (e) { toast("保存失败：" + e.message, "err"); }
  };
  const odEdit = $("od-edit");
  if (odEdit) odEdit.onclick = () => {
    // 一行按钮 + 弹窗：标签与输入框同一行，省纵向空间
    const row = (label, id, val, ph, type) =>
      '<div class="field-row"><label class="flabel" for="' + id + '">' + label + '</label>' +
      '<input id="' + id + '" type="' + (type || "text") + '" value="' + esc(val || "") + '" placeholder="' + esc(ph || "") + '" autocomplete="off"></div>';
    const body =
      row("租户", "odm-tenant", odCfg.tenant, "租户ID 或 xxx.onmicrosoft.com") +
      row("Client ID", "odm-client", odCfg.clientId, "应用 Client ID") +
      row("Secret", "odm-secret", "", "留空=不改", "text") +
      row("邮箱", "odm-user", odCfg.user, "someone@example.com");
    const foot = '<button class="btn-ghost small" id="odm-test" type="button">测试连接</button>' +
      '<button class="btn-primary small" id="odm-save" type="button">保存</button>';
    const m = openModal("OneDrive 凭据", body, foot);
    m.q("#odm-test").onclick = async () => {
      const btn = m.q("#odm-test");
      btn.disabled = true;
      try {
        const d = await japi("/api/onedrive/test", { method: "POST", body: "{}" });
        toast(d.ok ? ("OneDrive 连接正常" + (d.totalGb ? `（${d.freeGb || 0}/${d.totalGb} GB 可用）` : "")) : ("连接失败：" + d.error), d.ok ? "ok" : "err");
      } catch (e) { toast("测试失败：" + e.message, "err"); }
      finally { btn.disabled = false; }
    };
    m.q("#odm-save").onclick = async () => {
      const payload = {
        tenant: String(m.q("#odm-tenant").value || "").trim(),
        clientId: String(m.q("#odm-client").value || "").trim(),
        clientSecret: String(m.q("#odm-secret").value || "").trim(),
        user: String(m.q("#odm-user").value || "").trim(),
      };
      if (!payload.tenant || !payload.clientId || !payload.user) { toast("租户 / Client ID / 邮箱 必填", "err"); return; }
      try {
        await japi("/api/onedrive/credentials", { method: "POST", body: JSON.stringify(payload) });
        libraryRoot.onedriveConfigured = true;
        toast("凭据已保存", "ok");
        m.close();
        loadLibraryRoot().catch(() => {});
      } catch (e) { toast("保存失败：" + e.message, "err"); }
    };
  };
}

async function loadSyncDirs() {
  const d = await japi("/api/sync-dirs");
  syncDrivers = Array.isArray(d.drivers) ? d.drivers : [];
  const accs = d.accounts || {};
  const saved = d.saved || {};
  const heal = (k, list) => (list || []).map((a) => {
    const names = (accs[k] || []).map((x) => x.name);
    if (names.indexOf(a.name) >= 0) return a;
    if (names.length === 1) return { name: names[0], dirs: a.dirs || [] };
    return a;
  });
  selSync = {};
  for (const k of new Set([...Object.keys(saved), ...Object.keys(accs), ...syncDrivers.map((x) => x.key)])) {
    selSync[k] = heal(k, saved[k]);
  }
  syncAccounts = accs;
  renderSelectedDirs();
  const st = $("sync-dirs-state");
  if (st) st.textContent = "";
}

async function saveSyncDirs() {
  const st = $("sync-dirs-state");
  try {
    const r = await japi("/api/sync-dirs", { method: "POST", body: JSON.stringify(selSync) });
    const n = Object.keys(selSync).reduce((sum, k) => sum + (selSync[k] || []).length, 0);
    const moved = (r.migrations || []).filter((m) => m.moved > 0);
    if (moved.length) {
      const detail = moved.map((m) => m.driver + ": " + m.from + "→" + m.to + " 搬 " + m.moved + " 个文件，库 " + m.libs + " 个").join("；");
      if (st) st.textContent = "成功：已保存并迁移目录（" + detail + "）";
      loadSyncDirs().catch(() => {});
    } else if (st) st.textContent = "成功：已保存 " + n + " 个账号配置";
    toast("同步目录已保存", "ok");
  } catch (e) { if (st) st.textContent = "失败：" + e.message; toast(e.message, "err"); }
}

/** 同步目录选择：统一走 DirPicker（和媒体库/刮削同一套弹层）；每次选一个目录加入，可多次点「选目录」 */
async function openDirPicker(kind, accountIdx = 0) {
  const drv = syncDriverInfo(kind);
  const acc = (selSync[kind] || [])[accountIdx];
  if (!acc) return;
  const selected = acc.dirs || (acc.dirs = []);
  const label = drv.label || kind;
  const driver = drv.driver || kind;
  const byCid = drv.browse === "cid";
  window.DirPicker.open({
    title: "选择同步目录",
    driverLabel: label,
    startPath: "",
    startCid: "0",
    pickLabel: "＋ 添加此目录",
    fetchDir: async (path, cid) => {
      if (byCid) {
        const d = await japi("/api/scrape/browse?driver=" + encodeURIComponent(driver) +
          "&cid=" + encodeURIComponent(cid || "0"), { timeoutMs: 45000 });
        if (d.error) throw new Error(d.error);
        return {
          entries: (d.entries || []).filter((e) => e.isDir !== false).map((e) => ({
            name: e.name, path: e.path, cid: e.cid || e.fid || e.id || "",
          })),
        };
      }
      const d = await japi("/api/scrape/browse?driver=" + encodeURIComponent(driver) +
        "&path=" + encodeURIComponent(path || "/"), { timeoutMs: 45000 });
      if (d.error) throw new Error(d.error);
      return {
        entries: (d.entries || []).filter((e) => e.isDir !== false).map((e) => ({
          name: e.name,
          path: e.path || (((path || "/") === "/" ? "" : String(path).replace(/\/+$/, "")) + "/" + e.name),
          cid: e.cid || e.id || e.fid || "",
        })),
      };
    },
    onPick: (picked) => {
      const p = String(picked || "").replace(/^\/+/, "");
      if (!p) { toast("请先进入要同步的目录", "err"); return; }
      if (!selected.includes(p)) selected.push(p);
      renderSelectedDirs();
      toast("已添加同步目录：" + p, "ok");
    },
  });
}

// ---------- 115 / 139 / OpenList ----------
/** 添加账号 / 重新授权共用的弹窗 */
function askAccountDialog({ title = "添加账号", withApp = false, defaultName = "" } = {}) {
  return new Promise(async (resolve) => {
    let apps = [];
    if (withApp) {
      try { apps = (await japi("/api/115/apps")).apps || []; } catch { apps = []; }
      // 兜底给几个常见应用供选（接口失败时至少能扫码，不再声称某个应用是唯一可用的）
      if (!apps.length) apps = [
        { id: "100197303", name: "OpenList" },
        { id: "100197847", name: "MoviePilot-115" },
        { id: "100195313", name: "CloudDrive" },
      ];
    }
    const m = openModal(title,
      '<label class="flabel" for="acc-name-input">账号名</label>' +
      '<input id="acc-name-input" autocomplete="off" placeholder="必填，如 1616 / main" value="' + esc(defaultName) + '">' +
      '<p class="error" id="acc-err"></p>' +
      (withApp ? '<label class="flabel" for="acc-app-input">应用</label><select id="acc-app-input">' +
        apps.map((a) => '<option value="' + esc(a.id) + '"' + (a.id === "100197303" ? " selected" : "") + '>' + esc(a.name || a.id) + (a.id === "100197303" ? "（推荐）" : "") + '</option>').join("") + '</select>' +
        '<p class="hint">选一个你在 115 开放平台创建的应用扫码即可；应用需具备文件读取/直链权限</p>' : ""),
      '<button class="btn-primary small" id="acc-ok" type="button">生成二维码</button>',
      (v) => resolve(v || null));
    const submit = () => {
      const name = String(m.q("#acc-name-input").value || "").trim().replace(/[^a-zA-Z0-9_-]/g, "");
      if (!name) { const hint = m.q("#acc-err"); if (hint) hint.textContent = "请填写账号名（不要留空，避免生成看不懂的 default 账号）"; return; }
      const appSel = m.q("#acc-app-input");
      m.settle({ name, appId: appSel ? appSel.value : "" });
      m.close();
    };
    m.q("#acc-ok").onclick = submit;
    m.q("#acc-name-input").onkeydown = (e) => { if (e.key === "Enter") submit(); };
    m.q("#acc-name-input").focus();
  });
}

let authPollGen = 0;   // 扫码轮询代际：关闭弹层/切页/重开都会作废正在跑的旧轮询
async function startV115(accountArg) {
  const myGen = ++authPollGen;
  const app = $("v115-app") ? $("v115-app").value : "";
  // 不默认成 "default"：空账号会在 115 里造出谁也认不出的账号（弹窗已校验必填，这里兜底防御）
  const account = String(accountArg || "").trim();
  if (!account) { const st = $("v115-poll"); if (st) st.textContent = "缺少账号名，无法授权"; return; }
  const qr = $("v115-qr"), poll = $("v115-poll");
  if (qr) qr.innerHTML = '<div class="hint">正在获取二维码…</div><div id="v115-qr-box"></div>';
  if (poll) poll.textContent = "";
  const r = await japi("/api/115/auth/start", { method: "POST", body: JSON.stringify({ app_id: app, account }) });
  if (r.qrcode) renderQr("v115-qr-box", String(r.qrcode));
  for (let i = 0; i < 60; i++) {
    await new Promise((res) => setTimeout(res, 3000));
    if (myGen !== authPollGen) return;   // 已被关闭/重开，停止轮询，别再写 DOM
    let p;
    try { p = await japi("/api/115/auth/poll"); } catch (e) { if (poll) poll.textContent = e.message; return; }
    if (p.status === 2) {
      if (poll) poll.textContent = "成功：账号「" + account + "」授权成功";
      if (qr) qr.innerHTML = "";
      loadV115().catch(() => {});
      loadSyncDirs().catch(() => {});
      return;
    }
    if (p.status === 5) { if (poll) poll.textContent = "二维码已过期，请重新获取"; return; }
    if (poll) poll.textContent = p.status === -1 ? ("失败：" + (p.error || "未知错误")) : (p.error || "等待扫码并在手机上确认…");
  }
}

async function startD139Qr(accountArg) {
  const myGen = ++authPollGen;
  const account = String(accountArg || "default");
  const qr = $("d139-qr"), poll = $("d139-poll");
  if (qr) qr.innerHTML = '<div class="hint">正在获取二维码…</div><div id="d139-qr-box"></div>';
  if (poll) poll.textContent = "";
  const r = await japi("/api/drive/139/qr/start", { method: "POST", body: JSON.stringify({ account }) });
  const q = r.qrUrl || r.qr || r.qrcode || r.url || "";
  const tok = r.token || "";
  if (!q) { if (qr) qr.textContent = "后端未返回二维码地址"; return; }
  if (!tok) { if (poll) poll.textContent = "后端未返回会话 token"; return; }
  renderQr("d139-qr-box", String(q));
  for (let i = 0; i < 80; i++) {
    await new Promise((res) => setTimeout(res, 3000));
    if (myGen !== authPollGen) return;
    let p;
    try { p = await japi("/api/drive/139/qr/poll?token=" + encodeURIComponent(tok) + "&account=" + encodeURIComponent(account)); }
    catch (e) { if (poll) poll.textContent = e.message; return; }
    if (p.saved || p.status === "success") {
      if (poll) poll.textContent = "成功：账号「" + account + "」已授权";
      if (qr) qr.innerHTML = "";
      loadD139().catch(() => {});
      loadSyncDirs().catch(() => {});
      return;
    }
    if (p.status === "expired") { if (poll) poll.textContent = "二维码已过期，请重新获取"; return; }
    if (p.status === "failed") { if (poll) poll.textContent = "失败：" + (p.message || "扫码失败"); return; }
    if (poll) poll.textContent = p.message || "等待扫码并在手机上确认…";
  }
}

function bindAddAccount(btnId, cardId, starter, pollId, withApp) {
  const btn = $(btnId);
  if (!btn) return;
  btn.onclick = async (ev) => {
    ev.preventDefault(); ev.stopPropagation();
    const card = $(cardId);
    if (card) card.open = true;
    const r = await askAccountDialog({ withApp });
    if (!r) return;
    if (r.appId && $("v115-app")) $("v115-app").value = r.appId;
    const p = $(pollId);
    if (p) p.textContent = "";
    starter(r.name).catch((e) => { if (p) p.textContent = e.message; });
  };
}

/** 刷新令牌；失败自动弹重新授权 */
async function refreshAccount(driver, name) {
  const st = driver === "115" ? $("v115-poll") : $("d139-poll");
  if (st) st.textContent = "正在刷新…";
  try {
    const url = driver === "115" ? "/api/115/refresh?account=" + encodeURIComponent(name) : "/api/drive/139/refresh";
    // 刷新可能很慢（Worker 侧 115 刷新的超时是 120s），不能用默认 20s 超时，
    // 否则前端提前放弃并提示「请扫码重新授权」，其实服务端可能已经刷新成功
    const r = await japi(url, { method: "POST", timeoutMs: 150000 });
    if (r.ok) {
      if (st) st.textContent = "令牌已刷新";
      if (driver === "115") { loadV115().catch(() => {}); renderDriveAccounts("115", "v115-accounts").catch(() => {}); }
      else { loadD139().catch(() => {}); renderDriveAccounts("139", "d139-accounts").catch(() => {}); }
      return;
    }
  } catch { /* 走重新授权 */ }
  if (st) st.textContent = "刷新失败 —— 请扫码重新授权";
  const pick = await askAccountDialog({
    title: driver === "115" ? "重新授权 115" : "重新授权 移动云盘",
    withApp: driver === "115", defaultName: name,
  });
  if (!pick) return;
  if (pick.appId && $("v115-app")) $("v115-app").value = pick.appId;
  await (driver === "115" ? startV115(pick.name) : startD139Qr(pick.name)).catch((e) => { if (st) st.textContent = e.message; });
}

/** 一行一个账号：名称+状态徽标 │ UID/到期 │ 刷新 改名 删除 */
async function renderDriveAccounts(driver, boxId) {
  const box = $(boxId);
  if (!box) return;
  let items = [];
  try { items = (await japi("/api/drive/accounts?driver=" + encodeURIComponent(driver))).Items || []; }
  catch (e) { box.innerHTML = '<div class="hint">读取失败：' + esc(e.message) + '</div>'; return; }

  const accState = {};
  try {
    if (driver === "115") {
      const st = await japi("/api/115/status");
      for (const a of st.accounts || []) accState[a.name] = { ok: a.valid === true && !!st.authorized, exp: Number(a.expires_at || 0), uid: a.uid || "" };
    } else if (driver === "139") {
      const st = await japi("/api/drive/139/auth");
      const exp = st.expires ? Math.floor(Date.parse(st.expires) / 1000) : 0;
      for (const n of st.accounts || []) accState[n] = { ok: true, exp };
    }
  } catch { /* 状态拿不到就只显示账号 */ }

  if (!items.length) { box.innerHTML = '<div class="hint">还没有账号，点右上角「+ 添加」扫码授权</div>'; return; }
  const fmtDay = (sec) => {
    const d = new Date(sec * 1000);
    return d.getFullYear() + "-" + String(d.getMonth() + 1).padStart(2, "0") + "-" + String(d.getDate()).padStart(2, "0");
  };
  box.innerHTML = items.map((a) => {
    const st = accState[a.name] || {};
    const ok = st.ok === true;
    const exp = Number(st.exp || 0);
    const days = exp ? (exp * 1000 - Date.now()) / 86400000 : 999;
    const tone = !ok ? "bad" : (exp && days <= 7 ? "warn" : "ok");
    const badge = !ok ? "未授权" : (!exp ? "已授权" : (days <= 0 ? "已过期" : days <= 7 ? "即将过期" : "已授权"));
    // 驱动名已由所在子面板标题表明，行内不再重复
    const bits = [];
    if (ok && exp) bits.push("到期 " + fmtDay(exp));
    // 不再显示 a.meta（115 是 UID、139 是「已授权」，都是噪音）
    // 单行：账号名 + 状态 + 次要信息（可省略），操作按钮靠右
    return '<div class="erow erow-acc"><div class="e-head"><span class="e-name">' + esc(a.name) + '</span>' +
      '<span class="estate ' + tone + '">' + badge + '</span>' +
      '<span class="e-sub">' + esc(bits.join(' · ')) + '</span></div>' +
      '<div class="e-act">' +
      '<button class="btn-ghost small" data-more="' + esc(a.name) + '" type="button">更多⋯</button></div></div>';
  }).join("");

  // 账号动作收进「更多⋯」弹窗：按钮更大更好点，行也更宽松
  const doRefresh = (name) => refreshAccount(driver, name).catch((e) => toast(e.message, "err"));
  const doSecret = (name) => {
    const row = items.find((x) => x.name === name);
    if (!row) return;
    let pretty = row.credentials || "";
    try { pretty = JSON.stringify(JSON.parse(row.credentials || "{}"), null, 2); } catch { /* 原样 */ }
    showSecretModal("密钥 · " + driver + " · " + name, pretty);
  };
  const doRename = async (from) => {
    const r = await new Promise((resolve) => {
      const m = openModal("改名", '<label class="flabel" for="ren-to">新账号名</label><input id="ren-to" value="' + esc(from) + '" autocomplete="off">',
        '<button class="btn-primary small" id="ren-ok" type="button">保存</button>', (v) => resolve(v));
      m.q("#ren-ok").onclick = () => { m.settle(String(m.q("#ren-to").value || "").trim()); m.close(); };
      m.q("#ren-to").focus();
    });
    if (!r || r === from) return;
    try {
      await japi("/api/drive/accounts", { method: "POST", body: JSON.stringify({ driver, from, to: r }) });
      renderDriveAccounts(driver, boxId).catch(() => {});
      loadSyncDirs().catch(() => {});
    } catch (e) { toast("改名失败：" + e.message, "err"); }
  };
  const doDelete = async (name) => {
    if (!await askConfirm("删除账号", "确定删除账号「" + name + "」？凭据会被清除。")) return;
    try {
      await japi("/api/drive/accounts?driver=" + encodeURIComponent(driver) + "&name=" + encodeURIComponent(name), { method: "DELETE" });
      renderDriveAccounts(driver, boxId).catch(() => {});
      loadSyncDirs().catch(() => {});
    } catch (e) { toast(e.message, "err"); }
  };

  box.querySelectorAll("[data-more]").forEach((el) => {
    el.onclick = () => {
      const name = el.dataset.more;
      const canRefresh = driver === "115" || driver === "139";
      const body =
        (canRefresh ? '<div class="more-row"><div class="more-txt"><b>刷新授权</b>' +
          '<div class="hint">重新获取 ' + esc(driver) + ' 的登录状态</div></div>' +
          '<button class="btn-ghost small" data-act="refresh" type="button">刷新</button></div>' : "") +
        '<div class="more-row"><div class="more-txt"><b>查看密钥</b>' +
        '<div class="hint">显示该账号保存在 D1 的凭据</div></div>' +
        '<button class="btn-ghost small" data-act="secret" type="button">查看</button></div>' +
        '<div class="more-row"><div class="more-txt"><b>改名</b>' +
        '<div class="hint">改账号在本地的显示名（不影响云端）</div></div>' +
        '<button class="btn-ghost small" data-act="rename" type="button">改名</button></div>' +
        '<div class="more-row"><div class="more-txt"><b>删除账号</b>' +
        '<div class="hint">清除本地保存的凭据，不会影响网盘里的文件</div></div>' +
        '<button class="btn-danger small" data-act="delete" type="button">删除</button></div>';
      const m = openModal((driver === "115" ? "115" : driver === "139" ? "139" : driver) + " · " + name, body);
      m.q('[data-act="refresh"]') && (m.q('[data-act="refresh"]').onclick = () => { m.close(); doRefresh(name); });
      m.q('[data-act="secret"]').onclick = () => { m.close(); doSecret(name); };
      m.q('[data-act="rename"]').onclick = () => { m.close(); doRename(name); };
      m.q('[data-act="delete"]').onclick = () => { m.close(); doDelete(name); };
    };
  });
}

function askOpenListDialog(item = null) {
  return new Promise((resolve) => {
    const m = openModal(item ? "编辑 OpenList 实例" : "添加 OpenList 实例",
      '<label class="flabel" for="ol-d-name">名称</label><input id="ol-d-name" placeholder="如 alist-main" autocomplete="off" value="' + esc(item ? item.name : "") + '">' +
      '<label class="flabel" for="ol-d-addr">地址</label><input id="ol-d-addr" inputmode="url" autocapitalize="off" spellcheck="false" placeholder="https://openlist.example.com" value="' + esc(item ? item.address : "") + '">' +
      '<label class="flabel" for="ol-d-user">用户名</label><input id="ol-d-user" autocomplete="off" value="' + esc(item ? item.username : "") + '">' +
      '<label class="flabel" for="ol-d-pass">密码（明文）</label><input id="ol-d-pass" type="text" autocomplete="off" value="' + esc(item && item.password ? item.password : "") + '">' +
      '<p class="error" id="ol-d-err"></p>',
      '<button class="btn-primary small" id="ol-d-ok" type="button">' + (item ? "保存修改" : "添加") + '</button>',
      (v) => resolve(v || null));
    const submit = () => {
      const name = String(m.q("#ol-d-name").value || "").trim();
      const address = String(m.q("#ol-d-addr").value || "").trim();
      const username = String(m.q("#ol-d-user").value || "").trim();
      const password = m.q("#ol-d-pass").value;
      const err = m.q("#ol-d-err");
      if (!name || !address || !username || !password) { err.textContent = "四项都要填；编辑时密码也需重新输入"; return; }
      if (!/^https?:\/\//i.test(address)) { err.textContent = "地址要以 http:// 或 https:// 开头"; return; }
      m.settle({ id: item ? item.id : undefined, name, address, username, password });
      m.close();
    };
    m.q("#ol-d-ok").onclick = submit;
    m.qa("input").forEach((el) => { el.onkeydown = (e) => { if (e.key === "Enter") { e.preventDefault(); submit(); } }; });
    m.q("#ol-d-name").focus();
  });
}

async function saveOpenList(payload, okMsg) {
  const st = $("ol-state");
  try {
    const r = await japi("/api/drive/openlist/accounts", { method: "POST", body: JSON.stringify(payload) });
    if (st) st.textContent = okMsg || "已保存";
    await loadOL();
    loadSyncDirs().catch(() => {});
  } catch (e) { if (st) st.textContent = "保存失败：" + e.message; toast(e.message, "err"); }
}

async function loadV115() {
  renderDriveAccounts("115", "v115-accounts").catch(() => {});
  const sel = $("v115-app");
  if (sel && !sel.options.length) {
    try {
      const ap = await japi("/api/115/apps");
      if (Array.isArray(ap.apps) && ap.apps.length) {
        sel.innerHTML = ap.apps.map((a) => '<option value="' + esc(a.id) + '">' + esc(a.name || a.id) + '</option>').join("");
      }
    } catch { /* keep empty */ }
  }
}

async function loadD139() {
  renderDriveAccounts("139", "d139-accounts").catch(() => {});
}

async function loadOL() {
  const box = $("ol-accounts");
  if (!box) return;
  const st = $("ol-state");
  let items = [];
  try { items = (await japi("/api/drive/openlist/accounts")).Items || []; }
  catch (e) { if (st) st.textContent = "读取失败：" + e.message; return; }
  box.innerHTML = items.map((a) =>
    '<div class="erow"><div class="e-head"><span class="e-name">' + esc(a.name) + '</span>' +
    '<span class="estate ok">已配置</span></div>' +
    '<div class="e-meta"><span>' + esc(a.address) + '</span><span>' + esc(a.username) + '</span><span>密码 ' + (a.password ? "已设置" : "未设置") + '</span></div>' +
    '<div class="e-act"><button class="btn-ghost small" data-oledit="' + esc(a.id) + '" type="button">编辑</button>' +
    '<button class="btn-danger small" data-odel="' + esc(a.id) + '" type="button">删除</button></div></div>'
  ).join("") || '<div class="hint">还没有实例，点右上角「+ 添加」</div>';

  box.querySelectorAll("[data-oledit]").forEach((b) => {
    b.onclick = async () => {
      const it = items.find((x) => x.id === Number(b.dataset.oledit));
      if (!it) return;
      const r = await askOpenListDialog(it);
      if (r) await saveOpenList(r, "已保存修改");
    };
  });
  box.querySelectorAll("[data-odel]").forEach((b) => {
    b.onclick = async () => {
      if (!await askConfirm("删除 OpenList 实例", "删除这个实例？它下面的同步目录也会一并移除。")) return;
      try {
        await japi("/api/drive/openlist/accounts?id=" + encodeURIComponent(b.dataset.odel), { method: "DELETE" });
        await loadOL();
        loadSyncDirs().catch(() => {});
      } catch (e) { toast(e.message, "err"); }
    };
  });
}

// ===== 启动 =====
function bindEvents() {
  const lb = $("login-btn");
  if (lb) lb.onclick = login;
  ["username", "password"].forEach((id) => {
    const el = $(id);
    if (el) el.onkeydown = (e) => { if (e.key === "Enter") login(); };
  });

  // 筛选面板打开时贴到吸顶工具栏下方（工具栏可能已在滚动后吸顶），
  // 并按剩余视口高度限制面板高度，保证「完成/重置」始终可点。
  const positionFilterPanel = (panel, btn) => {
    const bar = btn.closest(".toolbar");
    const bottom = bar ? bar.getBoundingClientRect().bottom : btn.getBoundingClientRect().bottom;
    const top = Math.max(0, Math.round(bottom + 4));
    panel.style.setProperty("--fp-top", top + "px");
    panel.style.setProperty("--fp-max", Math.max(160, Math.round(window.innerHeight - top - 16)) + "px");
  };
  ["m", "t"].forEach((p) => {
    const fbtn = $(p + "-filter");
    if (fbtn) fbtn.onclick = () => {
      const panel = $(p + "-fpanel");
      const opening = panel.classList.contains("hidden");
      if (opening) positionFilterPanel(panel, fbtn);
      hidden(panel, !opening);
    };
    const fdone = $(p + "f-done");
    if (fdone) fdone.onclick = () => hidden($(p + "-fpanel"), true);
    const freset = $(p + "f-reset");
    if (freset) freset.onclick = () => { resetHomeFilters(); renderHomeFilters(); applyHomeFilters(); };
    const sort = $(p + "-sort");
    if (sort) sort.onchange = () => { homeSort = sort.value; applyHomeFilters(); };
    const more = $(p + "-more");
    if (more) more.onclick = loadMoreHome;
  });

  const as = $("actors-search");
  // 防抖：演员集合上千条，每敲一个字符就全量过滤 + 清空重建 120 张卡会掉帧
  if (as) {
    let t = 0;
    as.oninput = () => { clearTimeout(t); t = setTimeout(applyActorFilters, 200); };
  }
  const asort = $("actors-sort");
  if (asort) asort.onchange = applyActorFilters;
  const af = $("actors-filter");
  if (af) af.onclick = () => {
    const panel = $("actor-filter-panel");
    const opening = panel.classList.contains("hidden");
    if (opening) positionFilterPanel(panel, af);
    hidden(panel, !opening);
  };
  const afdone = $("fp-done");
  if (afdone) afdone.onclick = () => hidden($("actor-filter-panel"), true);
  const afreset = $("fp-reset");
  if (afreset) afreset.onclick = () => { fpLib = 0; fpAvatar = ""; fpProfile = ""; renderActorFilters(); applyActorFilters(); };
  const asel = $("actors-select");
  if (asel) asel.onclick = () => setActorSelectMode(!actorSelectMode);
  const amore = $("actor-more");
  if (amore) amore.onclick = loadMoreActors;
  const areload = $("actors-reload");
  if (areload) areload.onclick = () => reloadActors().catch((e) => toast(e.message, "err"));
  const arefresh = $("actors-refresh-all");
  if (arefresh) arefresh.onclick = () => refreshActors("full").catch((e) => toast(e.message, "err"));
  const selpage = $("actor-sel-page");
  if (selpage) selpage.onclick = () => { actorsView.slice(0, actorShown).forEach((a) => actorSel.add(a.name)); setActorSelectMode(true); };
  const selclear = $("actor-sel-clear");
  if (selclear) selclear.onclick = () => { actorSel.clear(); setActorSelectMode(true); };
  const selreload = $("actor-sel-reload");
  if (selreload) selreload.onclick = () => reloadActors().catch((e) => toast(e.message, "err"));
  const selrefresh = $("actor-sel-refresh");
  if (selrefresh) selrefresh.onclick = () => refreshSelectedActors().catch((e) => toast(e.message, "err"));

  document.querySelectorAll("[data-action]").forEach((b) => {
    b.onclick = () => triggerAction(b.dataset.action);
  });
  const dbg = $("debug-btn");
  if (dbg) dbg.onclick = showDebug;
  const libadd = $("lib-add");
  if (libadd) libadd.onclick = async (ev) => {
    ev.preventDefault(); ev.stopPropagation();
    const card = libadd.closest("details");
    if (card) card.open = true;
    const r = await askLibraryDialog();
    if (!r) return;
    const st = $("library-state");
    try {
      const res = await japi("/api/libraries", { method: "POST", body: JSON.stringify(r) });
      if (st) st.textContent = "成功：已添加「" + r.name + "」";
      loadLibraryAdmin().catch(() => {}); loadLibraries().catch(() => {});
    } catch (e) { if (st) st.textContent = "失败：" + e.message; }
  };
  const hreload = $("hist-reload");
  if (hreload) hreload.onclick = () => loadHistory().catch((e) => toast(e.message, "err"));
  const useradd = $("user-add");
  if (useradd) useradd.onclick = async (ev) => {
    ev.preventDefault(); ev.stopPropagation();
    const card = useradd.closest("details");
    if (card) card.open = true;
    const r = await askUserDialog();
    if (!r) return;
    try { await japi("/api/users", { method: "POST", body: JSON.stringify(r) }); loadUsers().catch(() => {}); }
    catch (e) { const st = $("users-state"); if (st) st.textContent = "失败：" + e.message; }
  };
  bindLibraryRoot();
  const syncSave = $("sync-dirs-save");
  if (syncSave) syncSave.onclick = saveSyncDirs;
  const ntc = $("notify-token-copy");
  if (ntc) ntc.onclick = async () => {
    const v = $("notify-token") ? $("notify-token").textContent || "" : "";
    if (!v) return;
    try { await navigator.clipboard.writeText(v); toast("已复制", "ok"); }
    catch { showSecretModal("通知同步 Token", v); }
  };
  const ntr = $("notify-token-regen");
  if (ntr) ntr.onclick = async () => {
    if (!await askConfirm("重新生成", "旧 token 立刻失效，bili-sync-up 的 Headers 要改成新的。继续？")) return;
    try { await loadNotifyToken(true); toast("已生成新 token", "ok"); }
    catch (e) { toast("生成失败：" + (e.message || e), "err"); }
  };
  const syncMore = $("sync-more");
  if (syncMore) syncMore.onclick = () => {
    // 修复类动作收进弹窗：两个都少见，其中「强制重下」会覆盖已有镜像，不能一键误触
    const body =
      '<div class="more-row"><div class="more-txt"><b>重建映射</b>' +
      '<div class="hint">115 目录改名/移动后映射对不上时用。比全量快，不重下文件。</div></div>' +
      '<button class="btn-ghost small" id="sm-rebuild" type="button">执行</button></div>' +
      '<div class="more-row"><div class="more-txt"><b>强制重下</b>' +
      '<div class="hint">全量重列并强制重新下载已存在的文件，会覆盖镜像。仅在怀疑文件损坏时用。</div></div>' +
      '<button class="btn-danger small" id="sm-force" type="button">执行</button></div>';
    const m = openModal("同步 · 更多操作", body);
    m.q("#sm-rebuild").onclick = async () => {
      m.close();
      if (await askConfirm("重建映射", "重建 115 目录映射？不会重新下载文件。")) triggerAction("sync-full");
    };
    m.q("#sm-force").onclick = async () => {
      m.close();
      if (await askConfirm("强制重下", "会覆盖镜像中已存在的文件，确定继续？")) triggerAction("sync-force");
    };
  };
  const syncAdd = $("sync-dirs-add");
  if (syncAdd) syncAdd.onclick = () => askAddSyncAccount().catch((e) => toast(e.message, "err"));

  bindAddAccount("v115-add", "set-drives", startV115, "v115-poll", true);
  bindAddAccount("d139-add", "set-drives", startD139Qr, "d139-poll", false);
  const oladd = $("ol-add");
  if (oladd) oladd.onclick = async (ev) => {
    ev.preventDefault(); ev.stopPropagation();
    const card = oladd.closest("details");
    if (card) card.open = true;
    const r = await askOpenListDialog();
    if (r) await saveOpenList(r, "已添加");
  };

  document.addEventListener("keydown", (e) => {
    if (e.key !== "Escape") return;
    const modal = $("modal-root");
    if (modal && !modal.classList.contains("hidden")) { closeModal(); return; }
    hideActorMenu();
  });
}

renderFilterPanel("m");
renderFilterPanel("t");
bindEvents();

if (state.token) {
  // 自动恢复会话：失败时静默退回登录页（旧 token 过期很正常，不必报错吓人）
  const bootGen = authGeneration;
  showApp().catch(() => { if (bootGen === authGeneration) logout(); });
} else {
  // 没有 token：登录页保持显示，绝不隐藏
  hidden($("login"), false);
  hidden($("app"), true);
}
