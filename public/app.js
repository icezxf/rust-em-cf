const state = {
  token: localStorage.getItem("cfem_token") || "",
  libraries: [],
  libraryId: 0,
  offset: 0,
  total: 0,
  items: [],
};

const $ = (id) => document.getElementById(id);
const hidden = (el, value = true) => el.classList.toggle("hidden", value);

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

async function login() {
  const response = await fetch("/api/login", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ username: $("username").value, password: $("password").value }),
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.error || "登录失败");
  state.token = data.token;
  localStorage.setItem("cfem_token", data.token);
  await showApp();
}

function logout() {
  state.token = "";
  localStorage.removeItem("cfem_token");
  hidden($("app"), true);
  hidden($("login"), false);
}

async function showApp() {
  hidden($("login"), true);
  hidden($("app"), false);
  try {
    await loadConfig();
    await loadLibraries();
  } catch (e) {
    console.error(e);
  }
}

async function loadConfig() {
  const config = await (await api("/api/config")).json();
  $("alist-state").textContent = config.alistConfigured ? `AList: ${config.alistUrl}` : "AList 未配置";
  $("alist-url").value = config.alistUrl || "";
  $("settings-state").textContent = config.alistConfigured
    ? "AList 已配置；Token 不会回显，留空保存表示不修改。"
    : "先填 AList 地址和 Token，保存后再添加媒体库。";
}

async function saveSettings() {
  const response = await api("/api/settings", {
    method: "POST",
    body: JSON.stringify({
      alistUrl: $("alist-url").value.trim(),
      alistToken: $("alist-token").value.trim(),
    }),
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    $("settings-state").textContent = data.error || "保存失败";
    return;
  }
  $("alist-token").value = "";
  $("settings-state").textContent = "已保存";
  await loadConfig();
}

async function showDebug() {
  const response = await api("/api/debug");
  const data = await response.json().catch(() => ({}));
  $("debug-output").textContent = JSON.stringify(data, null, 2);
}

async function changePassword() {
  const response = await api("/api/user/password", {
    method: "POST",
    body: JSON.stringify({
      oldPassword: $("old-password").value,
      newPassword: $("new-password").value,
    }),
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    alert(data.error || "修改失败");
    return;
  }
  $("old-password").value = "";
  $("new-password").value = "";
  alert("密码已修改");
}

async function loadLibraries() {
  const data = await (await api("/api/libraries")).json();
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

  $("library-list").innerHTML = state.libraries.map((lib) => `
    <div class="library-row">
      <div class="meta">
        <strong>${escapeHtml(lib.name)}</strong>
        <span>${lib.type === "movies" ? "电影" : "剧集"} · ${escapeHtml(lib.path)}</span>
      </div>
      <span class="hint">由_actions_扫描</span>
    </div>`).join("");
  if (!state.libraryId && state.libraries.length) {
    state.libraryId = state.libraries[0].id;
    loadLibraries();
    loadItems(true);
  }
}

async function loadItems(reset = true) {
  if (reset) {
    state.offset = 0;
    state.items = [];
    $("items").innerHTML = "";
  }
  const data = await (await api(`/api/items?library_id=${state.libraryId}&limit=60&offset=${state.offset}`)).json();
  state.total = data.total || 0;
  state.items = state.items.concat(data.items || []);
  state.offset = state.items.length;
  renderItems();
}

function renderItems() {
  const grid = $("items");
  grid.innerHTML = state.items.map((item) => {
    const poster = item.poster
      ? `<img src="/emby/Items/${item.id}/Images/Primary?api_key=${encodeURIComponent(state.token)}" loading="lazy">`
      : `<div class="poster-fallback">无封面</div>`;
    const sub = item.type === "Episode" ? `S${item.season_number || 1}E${item.episode_number || 1}` : (item.year || item.type);
    return `<div class="card" data-id="${item.id}">
      ${poster}
      <div class="name">${escapeHtml(item.title)}</div>
      <div class="sub">${escapeHtml(String(sub))}</div>
    </div>`;
  }).join("");
  grid.querySelectorAll(".card").forEach((el) => {
    el.onclick = () => openItem(el.dataset.id);
  });
  hidden($("load-more"), state.offset >= state.total);
}

async function openItem(id) {
  const item = await (await api(`/emby/Items/${id}?api_key=${encodeURIComponent(state.token)}`)).json();
  const canPlay = item.Type === "Movie" || item.Type === "Episode";
  let html = `<h2>${escapeHtml(item.Name || "")}</h2>
    <p class="hint">${escapeHtml(item.Type || "")} ${item.ProductionYear || ""}</p>
    <p>${escapeHtml(item.Overview || "暂无简介")}</p>
    <div class="detail-actions">
      ${canPlay ? `<button id="play-btn">播放</button>` : ""}
      <button class="ghost" id="detail-close">关闭</button>
    </div>`;
  if (item.Type === "Series") {
    const seasons = await (await api(`/emby/Shows/${id}/Seasons?api_key=${encodeURIComponent(state.token)}`)).json();
    html += `<h3>季</h3><div class="chips">${(seasons.Items || []).map((s) =>
      `<div class="chip" data-season="${s.Id}">${escapeHtml(s.Name)}</div>`).join("")}</div><div id="episodes"></div>`;
  }
  if (item.Type === "Season") {
    const episodes = await (await api(`/emby/Shows/${item.SeriesId}/Episodes?SeasonId=${id}&api_key=${encodeURIComponent(state.token)}`)).json();
    html += `<h3>集</h3>` + (episodes.Items || []).map((e) =>
      `<div class="dir" data-episode="${e.Id}">${escapeHtml(e.Name)}</div>`).join("");
  }
  $("modal-body").innerHTML = html;
  hidden($("modal"), false);
  $("detail-close").onclick = () => hidden($("modal"), true);
  const playBtn = $("play-btn");
  if (playBtn) playBtn.onclick = () => play(item.Id);
  document.querySelectorAll("[data-episode]").forEach((el) => {
    el.onclick = () => play(el.dataset.episode);
  });
  document.querySelectorAll("[data-season]").forEach((el) => {
    el.onclick = () => openItem(el.dataset.season);
  });
}

function play(id) {
  $("modal-body").innerHTML = `<h2>播放</h2><video controls autoplay src="/emby/Videos/${id}/stream?api_key=${encodeURIComponent(state.token)}"></video>`;
  hidden($("modal"), false);
}

function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

$("login-btn").onclick = () => login().catch((e) => { $("login-error").textContent = e.message; });
$("logout").onclick = logout;
$("save-settings").onclick = saveSettings;
$("change-password").onclick = changePassword;
$("debug-btn").onclick = showDebug;
$("load-more").onclick = () => loadItems(false);
$("modal-close").onclick = () => hidden($("modal"), true);

if (state.token) showApp();
