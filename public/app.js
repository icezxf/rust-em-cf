const state = {
  token: localStorage.getItem("cfem_token") || "",
  user: null,
  libraries: [],
  libraryId: 0,
  offset: 0,
  total: 0,
  items: [],
};

const $ = (id) => document.getElementById(id);
const hidden = (el, value = true) => el && el.classList.toggle("hidden", value);
const esc = (v) => String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

async function api(path, options = {}) {
  const headers = { ...(options.headers || {}) };
  if (state.token) headers.Authorization = `Bearer ${state.token}`;
  if (options.body) headers["Content-Type"] = "application/json";
  const response = await fetch(path, { ...options, headers });
  if (response.status === 401) { logout(); throw new Error("登录已过期"); }
  return response;
}

async function japi(path, options = {}) {
  const r = await api(path, options);
  const t = await r.text();
  try { return JSON.parse(t); } catch { return { error: t || `HTTP ${r.status}` }; }
}

async function login() {
  const response = await fetch("/api/login", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ username: $("username").value, password: $("password").value }),
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.error || "登录失败");
  state.token = data.token; state.user = data.user || null;
  localStorage.setItem("cfem_token", data.token);
  await showApp();
}

function logout() {
  state.token = ""; state.user = null;
  localStorage.removeItem("cfem_token");
  hidden($("app"), true); hidden($("login"), false);
}

async function showApp() {
  hidden($("login"), true); hidden($("app"), false);
  await loadConfig();
  const isAdmin = Boolean(state.user?.isAdmin);
  document.querySelectorAll(".admin-only").forEach((el) => hidden(el, !isAdmin));
  $("whoami").textContent = state.user ? `${state.user.username}${isAdmin ? "（管理员）" : ""}` : "";
  document.querySelectorAll(".nav-item").forEach((b) => { b.onclick = () => switchTab(b.dataset.tab); });
  await switchTab("library");
}

async function loadConfig() {
  const config = await japi("/api/config");
  if (config.user) state.user = config.user;
}

function switchTab(tab) {
  document.querySelectorAll(".nav-item").forEach((b) => b.classList.toggle("active", b.dataset.tab === tab));
  document.querySelectorAll("[data-panel]").forEach((p) => p.classList.toggle("visible", p.dataset.panel === tab));
  if (tab === "library") { loadHomeLibraries().catch(() => {}); }
  if (tab === "browse") { loadBrowseLibraries().catch(() => {}); loadItems(true).catch(() => {}); }
  if (tab === "admin") {
    loadLibraryAdmin().catch(() => {});
    loadUsers().catch(() => {});
    loadSyncDirs().catch(() => {});
    loadV115().catch(() => {});
    initActors().catch(() => {});
  }
}

/* ---------- 媒体库首页 ---------- */
async function loadHomeLibraries() {
  const d = await japi("/api/libraries");
  state.libraries = d.libraries || [];
  const box = $("libraries");
  if (!state.libraries.length) { box.textContent = "（无媒体库）"; return; }
  box.innerHTML = state.libraries.map((l) => `
    <div class="lib-card" data-open-lib="${l.id}">
      <div class="lib-icon">${l.type === "tvshows" ? "📺" : "🎬"}</div>
      <div class="lib-name">${esc(l.name)}</div>
      <div class="lib-meta">${l.itemCount ?? 0} 项 · ${l.type === "tvshows" ? "剧集" : "电影"}</div>
    </div>`).join("");
  box.querySelectorAll("[data-open-lib]").forEach((el) => {
    el.onclick = () => {
      state.libraryId = Number(el.dataset.openLib);
      switchTab("browse");
      loadItems(true).catch(() => {});
    };
  });
}

async function loadBrowseLibraries() {
  const d = await japi("/api/libraries");
  const box = $("browse-libraries");
  box.innerHTML = (d.libraries || []).map((l) =>
    `<button class="chip ${l.id === state.libraryId ? "active" : ""}" data-browse-lib="${l.id}">${esc(l.name)}</button>`
  ).join("");
  box.querySelectorAll("[data-browse-lib]").forEach((el) => {
    el.onclick = () => {
      state.libraryId = Number(el.dataset.browseLib);
      loadBrowseLibraries().catch(() => {});
      loadItems(true).catch(() => {});
    };
  });
}

/* ---------- 媒体浏览 ---------- */
async function loadItems(reset = true) {
  if (reset) { state.offset = 0; state.items = []; $("items").innerHTML = ""; }
  const d = await japi(`/api/items?library_id=${state.libraryId}&limit=60&offset=${state.offset}`);
  state.items = state.items.concat(d.Items || []);
  state.total = d.TotalRecordCount || 0;
  renderItems();
  hidden($("load-more"), state.items.length >= state.total);
}

function renderItems() {
  $("items").innerHTML = state.items.map((it) => `
    <div class="item" data-item-id="${it.Id}">
      ${it.PrimaryImageTag ? `<img src="/emby/Items/${it.Id}/Images/Primary?maxWidth=300&quality=90" loading="lazy">` : '<div class="noimg">无海报</div>'}
      <div class="item-title">${esc(it.Name)}</div>
    </div>`).join("");
  $("items").querySelectorAll("[data-item-id]").forEach((el) => {
    el.onclick = () => openItem(el.dataset.itemId).catch(() => {});
  });
}

async function openItem(id) {
  const d = await japi(`/emby/Items/${id}`);
  const ms = (d.MediaSources || [])[0];
  const body = `
    <h3>${esc(d.Name || "")}</h3>
    <p class="hint">${d.ProductionYear || ""} ${esc((d.Overview || "").slice(0, 300))}</p>
    <p class="hint">${ms ? `容器 ${esc(ms.Container || "-")} · 大小 ${((ms.Size || 0) / 1048576).toFixed(0)} MB` : ""}</p>
    <div class="btn-row"><button id="modal-play">播放</button></div>`;
  $("modal-body").innerHTML = body;
  hidden($("modal"), false);
  $("modal-play").onclick = () => { play(id); hidden($("modal"), true); };
}

function play(id) { window.open(`/emby/Videos/${id}/stream`, "_blank"); }

/* ---------- 同步/扫描 ---------- */
async function triggerAction(action) {
  const r = await japi("/api/trigger", { method: "POST", body: JSON.stringify({ action }) });
  $("sync-state").textContent = r.error ? `❌ ${r.error}` : "✅ 已触发，可在 GitHub Actions 查看进度。";
}

/* ---------- 媒体库管理 ---------- */
async function loadLibraryAdmin() {
  const data = await japi("/api/libraries");
  const box = $("library-list");
  const libs = data.libraries || [];
  box.innerHTML = libs.map((l) => `
    <div class="row">
      <span><b>${esc(l.name)}</b> <span class="hint">[${l.type}] ${esc(l.path || "")}</span></span>
      <button class="ghost small" data-dellib="${l.id}">删除</button>
    </div>`).join("") || "（无）";
  box.querySelectorAll("[data-dellib]").forEach((b) => {
    b.onclick = async () => {
      if (!confirm("删除此媒体库？")) return;
      await japi(`/api/libraries/${b.dataset.dellib}`, { method: "DELETE" });
      loadLibraryAdmin().catch(() => {}); loadHomeLibraries().catch(() => {});
    };
  });
}

async function addLibrary() {
  const body = {
    name: $("lib-name").value.trim(), type: $("lib-type").value, path: $("lib-path").value.trim(),
  };
  if (!body.name || !body.path) { $("library-state").textContent = "请填写名称和目录"; return; }
  const r = await japi("/api/libraries", { method: "POST", body: JSON.stringify(body) });
  $("library-state").textContent = r.error ? `❌ ${r.error}` : "✅ 已添加";
  $("lib-name").value = ""; $("lib-path").value = "";
  loadLibraryAdmin().catch(() => {}); loadHomeLibraries().catch(() => {});
}

async function browse(sub = "") {
  const data = await japi(`/api/repo/list?path=${encodeURIComponent(sub)}`);
  const body = `<h3>浏览目录: ${esc(sub || "/")}</h3>
    <div class="repo-list">${(data.items || []).map((x) =>
      `<div class="row" data-repo="${esc(x.path)}"><span>${x.dir ? "📁" : "📄"} ${esc(x.name)}</span></div>`
    ).join("")}</div>
    <button id="repo-pick">选择当前目录</button>`;
  $("modal-body").innerHTML = body; hidden($("modal"), false);
  let picked = sub;
  $("modal-body").querySelectorAll("[data-repo]").forEach((el) => {
    el.onclick = () => browse(el.dataset.repo);
  });
  $("repo-pick").onclick = () => { $("lib-path").value = picked; hidden($("modal"), true); };
}

/* ---------- 用户管理（点击行编辑） ---------- */
async function loadUsers() {
  const data = await japi("/api/users");
  const box = $("users-list");
  const users = data.users || [];
  box.innerHTML = users.map((u) => `
    <div class="row" data-user-id="${u.id}">
      <span><b>${esc(u.username)}</b> ${u.isAdmin ? '<span class="badge">管理员</span>' : ""}
        <span class="hint">ID ${u.id}${u.libraryIds ? ` · 库 ${u.libraryIds.join(",")}` : ""}</span></span>
      <span>
        <button class="ghost small" data-edit-user="${u.id}">编辑</button>
        ${u.id === 1 ? "" : `<button class="ghost small" data-deluser="${u.id}">删除</button>`}
      </span>
    </div>`).join("");
  box.querySelectorAll("[data-edit-user]").forEach((b) => {
    b.onclick = (e) => { e.stopPropagation(); editUser(Number(b.dataset.editUser), users.find((u) => u.id === Number(b.dataset.editUser))); };
  });
  box.querySelectorAll("[data-deluser]").forEach((b) => {
    b.onclick = async (e) => {
      e.stopPropagation();
      if (!confirm("删除此用户？")) return;
      await japi(`/api/users/${b.dataset.deluser}`, { method: "DELETE" });
      loadUsers().catch(() => {});
    };
  });
}

function editUser(id, u) {
  const libs = state.libraries.length ? state.libraries : [];
  $("modal-body").innerHTML = `
    <h3>编辑用户: ${esc(u.username)}</h3>
    <div class="field"><label>新用户名（留空不改）</label><input id="eu-name" value="${esc(u.username)}"></div>
    <div class="field"><label>新密码（留空不改）</label><input id="eu-pass" type="password" placeholder="至少 4 位"></div>
    ${u.isAdmin ? "" : `<div class="field"><label>授权媒体库</label>
      <div id="eu-libs">${libs.map((l) => `<label style="display:inline-block;margin-right:12px">
        <input type="checkbox" data-eu-lib="${l.id}" ${u.libraryIds?.includes(l.id) ? "checked" : ""}> ${esc(l.name)}</label>`).join("")}</div>
    </div>`}
    <div class="btn-row"><button id="eu-save">保存</button><button id="eu-cancel" class="ghost">取消</button></div>
    <div id="eu-state" class="hint"></div>`;
  hidden($("modal"), false);
  $("eu-cancel").onclick = () => hidden($("modal"), true);
  $("eu-save").onclick = async () => {
    const name = $("eu-name").value.trim();
    const pass = $("eu-pass").value.trim();
    let r = await japi(`/api/users/${id}/edit`, { method: "POST", body: JSON.stringify({ username: name, password: pass }) });
    if (r.error) { $("eu-state").textContent = `❌ ${r.error}`; return; }
    if (!u.isAdmin) {
      const ids = [];
      document.querySelectorAll("[data-eu-lib]").forEach((el) => { if (el.checked) ids.push(Number(el.dataset.euLib)); });
      await japi(`/api/users/${id}/libraries`, { method: "POST", body: JSON.stringify({ libraryIds: ids }) });
    }
    $("eu-state").textContent = "✅ 已保存";
    loadUsers().catch(() => {});
    setTimeout(() => hidden($("modal"), true), 600);
  };
}

async function addUser() {
  const r = await japi("/api/users", {
    method: "POST",
    body: JSON.stringify({ username: $("new-user-name").value.trim(), password: $("new-user-pass").value.trim() }),
  });
  $("users-state").textContent = r.error ? `❌ ${r.error}` : "✅ 已添加";
  $("new-user-name").value = ""; $("new-user-pass").value = "";
  loadUsers().catch(() => {});
}

/* ---------- 我的账号 ---------- */
async function changeUsername() {
  const r = await japi(`/api/users/${state.user.id}/edit`, {
    method: "POST",
    body: JSON.stringify({ username: $("new-username").value.trim(), password: "" }),
  });
  $("account-state").textContent = r.error ? `❌ ${r.error}` : "✅ 已修改（下次登录生效）";
}
async function changePassword() {
  const r = await japi(`/api/users/${state.user.id}/edit`, {
    method: "POST",
    body: JSON.stringify({ username: "", password: $("new-password").value.trim() }),
  });
  $("account-state").textContent = r.error ? `❌ ${r.error}` : "✅ 密码已修改，请重新登录";
  if (!r.error) setTimeout(() => logout(), 1200);
}

/* ---------- 同步目录 ---------- */
async function loadSyncDirs() {
  const st = $("sync-dirs-state"); if (st) st.textContent = "";
  const d = await japi("/api/sync-dirs");
  $("sync-dirs-alist").value = (d.saved?.alist || []).join("\n");
  $("sync-dirs-115").value = (d.saved?.v115 || []).join("\n");
  const opts = d.options?.alist || [];
  $("sync-dirs-alist-opts").textContent = opts.length ? "可选顶层: " + opts.join(" / ") : "";
  const box = $("sync-dirs-115-opts");
  if (!d.v115Authorized) box.innerHTML = '<span style="color:#fbbf24">115 未授权</span>';
  else {
    const tops = d.options?.v115 || [];
    box.innerHTML = "顶层快捷: " + tops.map((n) => `<a href="javascript:void(0)" data-append115="${esc(n)}"><code>${esc(n)}</code></a>`).join(" ");
    box.querySelectorAll("[data-append115]").forEach((a) => {
      a.onclick = () => {
        const ta = $("sync-dirs-115");
        const cur = ta.value.split("\n").map((x) => x.trim()).filter(Boolean);
        if (!cur.includes(a.dataset.append115)) cur.push(a.dataset.append115);
        ta.value = cur.join("\n");
      };
    });
  }
}
async function saveSyncDirs() {
  const alist = $("sync-dirs-alist").value.split("\n").map((x) => x.trim()).filter(Boolean);
  const v115 = $("sync-dirs-115").value.split("\n").map((x) => x.trim()).filter(Boolean);
  const r = await japi("/api/sync-dirs", { method: "POST", body: JSON.stringify({ alist, v115 }) });
  $("sync-dirs-state").textContent = r.ok ? `✅ 已保存：AList ${alist.length} 项，115 ${v115.length} 项` : "❌ 保存失败";
}

/* ---------- 演员 ---------- */
let actorsData = [];
async function initActors() {
  const d = await japi("/api/actors");
  $("actors-libs").innerHTML = (d.libraries || []).map((l) =>
    `<label style="display:inline-block;margin-right:12px"><input type="checkbox" data-actor-lib="${l.id}" checked> ${esc(l.name)}</label>`
  ).join("");
  actorsData = d.items || [];
  $("actors-stat").textContent = `共 ${d.total || 0} 个演员，${d.withMeta || 0} 个已有元数据`;
  renderActors();
}
function selectedLibs() {
  const ids = [];
  document.querySelectorAll("[data-actor-lib]").forEach((el) => { if (el.checked) ids.push(Number(el.dataset.actorLib)); });
  return ids;
}
function renderActors() {
  const box = $("actors-list");
  if (!actorsData.length) { box.textContent = "（无演员）"; return; }
  box.innerHTML = `<table style="width:100%;font-size:13px;border-collapse:collapse"><tbody>${actorsData.map((a, i) => `
    <tr style="border-bottom:1px solid #eee"><td style="width:26px"><input type="checkbox" data-actor-idx="${i}" ${a.hasMeta ? "" : "checked"}></td>
    <td>${esc(a.name)}</td><td>${a.hasMeta ? '<span style="color:#4ade80">Meta</span>' : a.hasThumb ? '<span style="color:#fbbf24">仅头像</span>' : '<span style="color:#f87171">空壳</span>'}</td>
    <td>${esc((a.overview || "").slice(0, 36))}</td></tr>`).join("")}</tbody></table>`;
}
async function loadActors() {
  const d = await japi(`/api/actors?library_id=${selectedLibs().join(",")}`);
  actorsData = d.items || [];
  $("actors-stat").textContent = `共 ${d.total || 0} 个演员，${d.withMeta || 0} 个已有元数据`;
  renderActors();
}
function checkAllActors(v) { document.querySelectorAll("[data-actor-idx]").forEach((el) => { el.checked = v; }); }
function checkMetaActors() { document.querySelectorAll("[data-actor-idx]").forEach((el) => { const a = actorsData[Number(el.dataset.actorIdx)]; el.checked = !a?.hasMeta; }); }
async function refreshActors(selectedOnly) {
  const body = { library_ids: selectedLibs(), mode: "incremental" };
  if (selectedOnly) {
    const names = [];
    document.querySelectorAll("[data-actor-idx]").forEach((el) => { if (el.checked) names.push(actorsData[Number(el.dataset.actorIdx)].name); });
    if (!names.length) { $("actors-state").textContent = "请先勾选演员"; return; }
    body.only_names = names;
  }
  const r = await japi("/api/actors/refresh", { method: "POST", body: JSON.stringify(body) });
  $("actors-state").textContent = r.ok ? "✅ 已触发刷新" : `❌ ${r.error || "失败"}`;
}

/* ---------- 115 授权 ---------- */
async function loadV115() {
  const d = await japi("/api/115/apps");
  $("v115-app").innerHTML = (d.apps || []).map((a) => `<option value="${esc(a.id)}">${esc(a.name)}</option>`).join("");
  const st = await japi("/api/115/status");
  $("v115-status").innerHTML = st.authorized
    ? `<span style="color:#4ade80">● 已授权</span> · UID ${esc(String(st.uid).slice(0, 12))}…`
    : '<span style="color:#fbbf24">○ 未授权</span>';
}
async function startV115() {
  $("v115-qr").textContent = "正在获取二维码…";
  const r = await japi("/api/115/auth/start", { method: "POST", body: JSON.stringify({ app_id: $("v115-app").value }) });
  if (!r.qrcode) { $("v115-qr").textContent = r.error || "获取失败"; return; }
  const qrUrl = "https://api.qrserver.com/v1/create-qr-code/?size=220x220&data=" + encodeURIComponent(r.qrcode);
  $("v115-qr").innerHTML = `<p>用 115 App 扫码并确认：</p><img src="${qrUrl}" alt="二维码" style="width:220px;background:#fff;padding:8px;border-radius:8px">`;
  if (window.v115Timer) clearInterval(window.v115Timer);
  let n = 0;
  window.v115Timer = setInterval(async () => {
    n++;
    try {
      const p = await japi("/api/115/auth/poll");
      if (p.ok || p.status === 2) {
        clearInterval(window.v115Timer);
        $("v115-poll").innerHTML = '<span style="color:#4ade80">✅ 授权成功</span>';
        loadV115().catch(() => {});
      } else if (p.status === 5 || n > 40) {
        clearInterval(window.v115Timer);
        $("v115-poll").textContent = "二维码过期，请重新获取";
      } else $("v115-poll").textContent = `等待扫码确认…（${n}）`;
    } catch { /* continue */ }
  }, 3000);
}
async function clearV115() {
  if (!confirm("确定清除 115 授权？")) return;
  await japi("/api/115/auth/clear", { method: "POST" });
  $("v115-qr").innerHTML = ""; $("v115-poll").textContent = "";
  loadV115().catch(() => {});
}

/* ---------- 诊断 ---------- */
async function showDebug() {
  const d = await japi("/api/debug");
  $("debug-output").textContent = JSON.stringify(d, null, 2).slice(0, 20000);
}

/* ---------- 事件绑定 ---------- */
$("login-btn").onclick = () => login().catch((e) => { $("login-error").textContent = e.message; });
$("logout").onclick = logout;
document.querySelectorAll("[data-action]").forEach((b) => { b.onclick = () => triggerAction(b.dataset.action).catch((e) => { $("sync-state").textContent = e.message; }); });
$("add-lib").onclick = () => addLibrary().catch((e) => { $("library-state").textContent = e.message; });
$("browse-btn").onclick = () => browse("");
$("add-user").onclick = () => addUser().catch((e) => { $("users-state").textContent = e.message; });
$("change-username").onclick = () => changeUsername().catch((e) => { $("account-state").textContent = e.message; });
$("change-password").onclick = () => changePassword().catch((e) => { $("account-state").textContent = e.message; });
$("sync-dirs-save").onclick = () => saveSyncDirs().catch((e) => { $("sync-dirs-state").textContent = e.message; });
$("sync-dirs-reload").onclick = () => loadSyncDirs().catch((e) => { $("sync-dirs-state").textContent = e.message; });
$("actors-load").onclick = () => loadActors().catch((e) => { $("actors-state").textContent = e.message; });
$("actors-select-all").onclick = () => checkAllActors(true);
$("actors-select-meta").onclick = () => checkMetaActors();
$("actors-refresh-selected").onclick = () => refreshActors(true).catch((e) => { $("actors-state").textContent = e.message; });
$("actors-refresh-all").onclick = () => refreshActors(false).catch((e) => { $("actors-state").textContent = e.message; });
$("v115-start").onclick = () => startV115().catch((e) => { $("v115-poll").textContent = e.message; });
$("v115-clear").onclick = () => clearV115().catch((e) => { $("v115-status").textContent = e.message; });
$("debug-btn").onclick = () => showDebug().catch(() => {});
$("load-more").onclick = () => loadItems(false);
$("modal-close").onclick = () => hidden($("modal"), true);

if (state.token) showApp();
