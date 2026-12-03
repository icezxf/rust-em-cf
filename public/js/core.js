const state = {
  token: localStorage.getItem("cfem_token") || "",
  user: null,
  libraries: [],
  page: "movies",
  libId: 0,
  offset: 0,
  total: 0,
  items: [],
  nav: [], // 剧集下钻栈：[{id,title,level}]
};

const $ = (id) => document.getElementById(id);
const hidden = (el, v = true) => el && el.classList.toggle("hidden", v);
const esc = (v) => String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const isAdmin = () => Boolean(state.user?.isAdmin);

async function api(path, options = {}) {
  const headers = { ...(options.headers || {}) };
  if (state.token) headers.Authorization = `Bearer ${state.token}`;
  if (options.body) headers["Content-Type"] = "application/json";
  const r = await fetch(path, { ...options, headers });
  if (r.status === 401) { logout(); throw new Error("登录已过期"); }
  return r;
}
/** 轻提示：操作结果必须看得见，不能只写进折叠面板 */
function toast(msg, tone = "info") {
  let el = document.getElementById("toast");
  if (!el) {
    el = document.createElement("div");
    el.id = "toast";
    document.body.appendChild(el);
  }
  el.textContent = msg;
  el.className = "toast show " + tone;
  clearTimeout(toast._t);
  toast._t = setTimeout(() => { el.className = "toast"; }, 3800);
}

async function japi(path, options = {}) {
  const r = await api(path, options);
  const t = await r.text();
  try { return JSON.parse(t); } catch { return { error: t || `HTTP ${r.status}` }; }
}

async function login() {
  const r = await fetch("/api/login", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ username: $("username").value, password: $("password").value }),
  });
  const d = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(d.error || "登录失败");
  // 网页端是管理端：只允许管理员进入
  if (d.user && d.user.isAdmin !== true) {
    throw new Error("仅管理员账号可以进入管理端");
  }
  state.token = d.token; state.user = d.user || null;
  localStorage.setItem("cfem_token", d.token);
  await showApp();
}
function logout() {
  state.token = ""; state.user = null;
  localStorage.removeItem("cfem_token");
  hidden($("app"), true); hidden($("login"), false);
}

async function showApp() {
  const cfg = await japi("/api/config");
  if (cfg.user) state.user = cfg.user;
  // 非管理员：不给进管理端
  if (state.user && state.user.isAdmin !== true) {
    logout();
    const le = $("login-error");
    if (le) le.textContent = "仅管理员账号可以进入管理端";
    return;
  }
  hidden($("login"), true); hidden($("app"), false);
  document.querySelectorAll(".admin-only").forEach((el) => hidden(el, !isAdmin()));
  document.querySelectorAll("[data-nav]").forEach((b) => {
    b.onclick = () => switchPage(b.dataset.nav);
  });
  await loadLibraries();
  // 刷新后停在上次看的页面（首页/剧集/演员/设置），不再强制跳回电影
  let page = "movies";
  try {
    const saved = localStorage.getItem("dsh_page") || "";
    const hash = (location.hash || "").replace(/^#\/?/, "");
    const valid = ["movies", "tvshows", "actors", "settings"];
    if (valid.includes(hash)) page = hash;
    else if (valid.includes(saved)) page = saved;
  } catch { /* ignore */ }
  await switchPage(page);
}

async function loadLibraries() {
  const d = await japi("/api/libraries");
  state.libraries = d.libraries || [];
}

function switchPage(page) {
  state.page = page;
  try {
    localStorage.setItem("dsh_page", page);
    if (location.hash !== "#" + page) history.replaceState(null, "", "#" + page);
  } catch { /* ignore */ }
  document.querySelectorAll("[data-nav]").forEach((b) => b.classList.toggle("active", b.dataset.nav === page));
  document.querySelectorAll("[data-page]").forEach((p) => p.classList.toggle("visible", p.dataset.page === page));
  if (page === "movies") openFirstLib("movies");
  if (page === "tvshows") openFirstLib("tvshows");
  if (page === "actors") initActors().catch(() => {});
  if (page === "settings") {
    loadLibraryAdmin().catch(() => {}); loadUsers().catch(() => {});
    loadSyncDirs().catch(() => {}); loadV115().catch(() => {}); loadDrives();
  }
}

/* 电影/剧集：顶部按库切换（媒体库是动态增减的，全部现算），筛选在库内做 类型/标签/年份/评分 */
