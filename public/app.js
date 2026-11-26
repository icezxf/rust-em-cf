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

async function api(path, options = {}) {
  const headers = { ...(options.headers || {}) };
  if (state.token) headers.Authorization = `Bearer ${state.token}`;
  if (options.body) headers["Content-Type"] = "application/json";
  const response = await fetch(path, { ...options, headers });
  if (response.status === 401) {
    logout();
    throw new Error("登录已过期");
  }
  return response;
}

async function japi(path, options = {}) {
  const r = await api(path, options);
  const t = await r.text();
  try { return JSON.parse(t); } catch { return { error: t || `HTTP ${r.status}` }; }
}

async function login() {
  const response = await fetch("/api/login", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ username: $("username").value, password: $("password").value }),
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.error || "登录失败");
  state.token = data.token;
  state.user = data.user || null;
  localStorage.setItem("cfem_token", data.token);
  await showApp();
}

function logout() {
  state.token = "";
  state.user = null;
  localStorage.removeItem("cfem_token");
  hidden($("app"), true);
  hidden($("login"), false);
}

async function showApp() {
  hidden($("login"), true);
  hidden($("app"), false);
  // 未拿到 user 时用 /api/config 补一次身份
  await loadConfig();
  const isAdmin = Boolean(state.user?.isAdmin);
  document.querySelectorAll(".admin-only").forEach((el) => hidden(el, !isAdmin));
  $("whoami").textContent = state.user ? `${state.user.username}${isAdmin ? "（管理员）" : ""}` : "";
  await loadLibraries();
  if (isAdmin) {
    await loadUsers();
    await loadLibraryAdmin();
  }
  await loadItems(true);
}

async function loadConfig() {
  const config = await japi("/api/config");
  $("alist-state").textContent = config.alistConfigured ? `AList: ${config.alistUrl}` : "AList 未配置";
  $("alist-url").value = config.alistUrl || "";
  $("settings-state").textContent = config.alistConfigured
    ? "已配置，可修改后重新保存"
    : "请填写 AList 地址和 Token 后保存";
  if (config.user) state.user = config.user;
}

async function saveSettings() {
  const body = { alistUrl: $("alist-url").value.trim(), alistToken: $("alist-token").value.trim() };
  const r = await japi("/api/settings", { method: "POST", body: JSON.stringify(body) });
  $("settings-state").textContent = r.error
    ? `保存失败：${r.error}`
    : `已保存到 D1；GitHub Secrets: ${(r.secrets || []).join(" / ")}`;
  $("alist-token").value = "";
  await loadConfig();
  await loadLibraryAdmin();
}

/* ---------- 我的账号 ---------- */

async function changeUsername() {
  const name = $("new-username").value.trim();
  if (!name) return;
  const r = await japi("/api/user/password", { method: "POST", body: JSON.stringify({ newUsername: name, oldPassword: $("uname-old-pass").value }) });
  $("account-state").textContent = r.error ? `失败：${r.error}` : "用户名已更新";
  if (!r.error) {
    if (state.user) state.user.username = name;
    $("new-username").value = "";
    $("uname-old-pass").value = "";
    $("whoami").textContent = `${name}${state.user?.isAdmin ? "（管理员）" : ""}`;
  }
}

async function changePassword() {
  const body = { oldPassword: $("old-password").value, newPassword: $("new-password").value };
  const r = await japi("/api/user/password", { method: "POST", body: JSON.stringify(body) });
  $("account-state").textContent = r.error ? `失败：${r.error}` : "密码已修改";
  if (!r.error) { $("old-password").value = ""; $("new-password").value = ""; }
}

/* ---------- 用户管理 ---------- */

async function loadUsers() {
  const data = await japi("/api/users");
  const users = data.users || [];
  const box = $("users-list");
  if (!users.length) { box.innerHTML = '<p class="hint">暂无用户</p>'; return; }
  box.innerHTML = users.map((u) => `
    <div class="library-row">
      <div class="meta">
        <strong>${escapeHtml(u.username)}</strong>
        <span>${u.isAdmin ? "管理员（全部媒体库）" : `公开库：${(u.libraryIds || []).map((id) => "lib_" + id).join(", ") || "无"}`}</span>
      </div>
      <button class="ghost" data-grant="${u.id}">分配库</button>
      <button class="ghost" data-reset="${u.id}">重置密码</button>
      ${u.id === 1 ? "" : `<button class="ghost" data-deluser="${u.id}">删除</button>`}
    </div>`).join("");
  box.querySelectorAll("[data-deluser]").forEach((el) => {
    el.onclick = async () => {
      if (!confirm("删除该用户？")) return;
      await japi(`/api/users/${el.dataset.deluser}`, { method: "DELETE" });
      await loadUsers();
    };
  });
  box.querySelectorAll("[data-reset]").forEach((el) => {
    el.onclick = async () => {
      const pwd = prompt("输入新密码（至少 4 位）");
      if (!pwd) return;
      const r = await japi("/api/user/password", {
        method: "POST", body: JSON.stringify({ targetUserId: Number(el.dataset.reset), newPassword: pwd }),
      });
      $("users-state").textContent = r.error ? `失败：${r.error}` : "密码已重置";
    };
  });
  box.querySelectorAll("[data-grant]").forEach((el) => {
    el.onclick = async () => {
      const uid = Number(el.dataset.grant);
      const libs = await japi("/api/libraries");
      const all = libs.libraries || [];
      if (!all.length) { alert("先添加媒体库"); return; }
      const cur = prompt(
        `输入允许访问的库 ID，逗号分隔（留空=全部禁止）\n可选：\n${all.map((l) => `${l.id}=${l.name}`).join("\n")}`,
      );
      if (cur === null) return;
      const ids = cur.split(",").map((s) => Number(s.trim())).filter((n) => Number.isFinite(n) && n > 0);
      const r = await japi(`/api/users/${uid}/libraries`, { method: "POST", body: JSON.stringify({ libraryIds: ids }) });
      $("users-state").textContent = r.error ? `失败：${r.error}` : "已更新库权限";
      await loadUsers();
    };
  });
}

async function addUser() {
  const body = { username: $("new-user-name").value.trim(), password: $("new-user-pass").value };
  const r = await japi("/api/users", { method: "POST", body: JSON.stringify(body) });
  $("users-state").textContent = r.error ? `失败：${r.error}` : "已添加";
  if (!r.error) { $("new-user-name").value = ""; $("new-user-pass").value = ""; await loadUsers(); }
}

/* ---------- 媒体库管理 ---------- */

async function loadLibraryAdmin() {
  const data = await japi("/api/libraries");
  const libs = data.libraries || [];
  state.libraries = libs;
  const box = $("library-list");
  if (!libs.length) { box.innerHTML = '<p class="hint">暂无媒体库，先在上方添加</p>'; return; }
  box.innerHTML = libs.map((l) => `
    <div class="library-row">
      <div class="meta">
        <strong>${escapeHtml(l.name)}</strong>
        <span>${l.type === "movies" ? "电影" : "剧集"} · AList: ${escapeHtml(l.alistPath || "-")} · 仓库: ${escapeHtml(l.localDir || "-")}</span>
      </div>
      <button class="ghost" data-dellib="${l.id}">删除</button>
    </div>`).join("");
  box.querySelectorAll("[data-dellib]").forEach((el) => {
    el.onclick = async () => {
      if (!confirm("删除媒体库及其条目？")) return;
      await japi(`/api/libraries/${el.dataset.dellib}`, { method: "DELETE" });
      await loadLibraryAdmin();
      await loadLibraries();
    };
  });
}

async function addLibrary() {
  const body = {
    name: $("lib-name").value.trim(),
    type: $("lib-type").value,
    repoPath: $("lib-path").value.trim(),
  };
  const r = await japi("/api/libraries", { method: "POST", body: JSON.stringify(body) });
  if (r.error) { $("library-state").textContent = `失败：${r.error}`; return; }
  $("library-state").textContent = `已添加：strm/${r.localDir}。点「同步并扫描」触发扫描入库。`;
  $("lib-name").value = ""; $("lib-path").value = ""; $("lib-local").value = "";
  await loadLibraryAdmin();
  await loadLibraries();
}

async function triggerSync(full = false) {
  $("library-state").textContent = full ? "正在触发全量刷新…" : "正在触发增量同步…";
  const r = await japi("/api/trigger", { method: "POST", body: JSON.stringify({ full }) });
  $("library-state").textContent = r.error
    ? `触发失败：${r.error}（可在 GitHub 仓库 Actions 页手动运行）`
    : "已触发，约 1-2 分钟后生效";
}

async function browse(sub = "") {
  const data = await japi(`/api/repo/list?path=${encodeURIComponent(sub)}`);
  if (data.error) { alert(data.error); return; }
  const dirs = data.entries || [];
  $("modal-body").innerHTML = `<h2>选择仓库 strm 下的目录</h2>
    <p class="hint">当前：strm/${escapeHtml(sub || "")}${data.note ? " · " + escapeHtml(data.note) : ""}</p>
    <div class="detail-actions">
      ${sub ? '<button class="ghost" id="up">上一级</button>' : ""}
      ${sub ? '<button id="pick">选这个目录</button>' : ""}
    </div>
    <div>${dirs.map((d) => `<div class="dir" data-path="${escapeHtml(d.path)}">📁 ${escapeHtml(d.name)}</div>`).join("") || '<p class="hint">没有子目录</p>'}</div>`;
  hidden($("modal"), false);
  $("modal-close").onclick = () => hidden($("modal"), true);
  if ($("pick")) $("pick").onclick = () => { $("lib-path").value = sub; hidden($("modal"), true); };
  if ($("up")) $("up").onclick = () => browse(sub.split("/").slice(0, -1).join("/"));
  document.querySelectorAll(".dir[data-path]").forEach((el) => {
    el.onclick = () => browse(el.dataset.path);
  });
}

/* ---------- 媒体浏览 ---------- */

async function loadLibraries() {
  const data = await japi("/api/libraries");
  state.libraries = data.libraries || [];
  const box = $("libraries");
  box.innerHTML = state.libraries.map((lib) => {
    const active = lib.id === state.libraryId ? " active" : "";
    return `<div class="chip${active}" data-id="${lib.id}">${escapeHtml(lib.name)}</div>`;
  }).join("");
  box.querySelectorAll(".chip").forEach((el) => {
    el.onclick = () => {
      state.libraryId = Number(el.dataset.id);
      loadLibraries();
      loadItems(true);
    };
  });
  if (!state.libraryId && state.libraries.length) {
    state.libraryId = state.libraries[0].id;
    loadLibraries();
  }
}

async function loadItems(reset = true) {
  if (!state.libraryId) { $("items").innerHTML = '<p class="hint">还没有媒体库</p>'; return; }
  if (reset) {
    state.offset = 0;
    state.items = [];
    $("items").innerHTML = "";
  }
  const data = await japi(`/api/items?library_id=${state.libraryId}&limit=60&offset=${state.offset}`);
  state.total = data.total || 0;
  state.items = state.items.concat(data.items || []);
  state.offset = state.items.length;
  renderItems();
}

function renderItems() {
  const grid = $("items");
  grid.innerHTML = state.items.map((item) => {
    const poster = item.has_poster
      ? `<img src="/emby/Items/${item.id}/Images/Primary?api_key=${encodeURIComponent(state.token)}" loading="lazy">`
      : `<div class="poster-fallback">无封面</div>`;
    const sub = item.type === "Episode" ? `S${item.season_number || 1}E${item.episode_number || 1}` : (item.year || item.type);
    return `<div class="card" data-id="${item.id}">
      ${poster}
      <div class="name">${escapeHtml(item.title)}</div>
      <div class="sub">${escapeHtml(String(sub))}</div>
    </div>`;
  }).join("");
  grid.querySelectorAll(".card").forEach((el) => { el.onclick = () => openItem(el.dataset.id); });
  hidden($("load-more"), state.offset >= state.total);
}

async function openItem(id) {
  const item = await japi(`/emby/Items/${id}?api_key=${encodeURIComponent(state.token)}`);
  const canPlay = item.Type === "Movie" || item.Type === "Episode";
  let html = `<h2>${escapeHtml(item.Name || "")}</h2>
    <p class="hint">${escapeHtml(item.Type || "")} ${item.ProductionYear || ""} ${item.CommunityRating ? "· ★" + item.CommunityRating : ""}</p>
    <p>${escapeHtml(item.Overview || "暂无简介")}</p>
    <div class="detail-actions">
      ${canPlay ? `<button id="play-btn">播放</button>` : ""}
      <button class="ghost" id="detail-close">关闭</button>
    </div>`;
  $("modal-body").innerHTML = html;
  hidden($("modal"), false);
  $("detail-close").onclick = () => hidden($("modal"), true);
  const playBtn = $("play-btn");
  if (playBtn) playBtn.onclick = () => play(item.Id);
}

function play(id) {
  $("modal-body").innerHTML = `<h2>播放</h2><video controls autoplay src="/emby/Videos/${id}/stream?api_key=${encodeURIComponent(state.token)}"></video>`;
  hidden($("modal"), false);
}

async function showDebug() {
  const data = await japi("/api/debug");
  $("debug-output").textContent = JSON.stringify(data, null, 2);
}

function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

$("login-btn").onclick = () => login().catch((e) => { $("login-error").textContent = e.message; });
$("logout").onclick = logout;
$("save-settings").onclick = () => saveSettings().catch((e) => { $("settings-state").textContent = e.message; });
$("change-password").onclick = () => changePassword().catch((e) => { $("account-state").textContent = e.message; });
$("change-username").onclick = () => changeUsername().catch((e) => { $("account-state").textContent = e.message; });
$("add-user").onclick = () => addUser().catch((e) => { $("users-state").textContent = e.message; });
$("add-lib").onclick = () => addLibrary().catch((e) => { $("library-state").textContent = e.message; });
$("browse-btn").onclick = () => browse("");
$("repo-sync-btn").onclick = () => triggerSync(false).catch((e) => { $("library-state").textContent = e.message; });
$("repo-full-btn").onclick = () => triggerSync(true).catch((e) => { $("library-state").textContent = e.message; });
$("debug-btn").onclick = () => showDebug().catch(() => {});
$("load-more").onclick = () => loadItems(false);
$("modal-close").onclick = () => hidden($("modal"), true);

if (state.token) showApp();
