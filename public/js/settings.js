/* ---------- 设置各部分 ---------- */
async function triggerAction(action) {
  const r = await japi("/api/trigger", { method: "POST", body: JSON.stringify({ action }) });
  const box = action.startsWith("scan") || action === "all" ? ($("library-scan-state") || $("sync-state")) : $("sync-state");
  if (box) box.textContent = r.error ? `失败：${r.error}` : "成功：已触发，可在 GitHub Actions 查看进度。";
}


/**
 * 添加 / 编辑媒体库弹窗：名称 + 类型 + 目录（内置仓库浏览，可多选）。
 * 返回 {name,type,repoPaths} 或 null。
 */
function askLibraryDialog(item = null) {
  return new Promise((resolve) => {
    const back = document.createElement("div");
    back.className = "modal";
    const draft = { name: item?.name || "", type: item?.type || "movies", paths: (item?.repoPaths || []).slice() };
    let cur = "", stack = [], browsing = false;

    const pathsHtml = () => draft.paths.length
      ? draft.paths.map((p) => `<span class="chip active" data-delp="${esc(p)}">${esc(p)} ×</span>`).join("")
      : '<span class="hint">还没选目录</span>';

    const render = () => {
      back.innerHTML = `
        <div class="modal-box" style="max-width:560px">
          <div style="display:flex;align-items:center;gap:8px">
            <b class="grow">${item ? "编辑媒体库" : "添加媒体库"}</b>
            <button class="ghost small" data-x type="button">关闭</button>
          </div>
          <div class="modal-box-body" style="padding:0 16px 16px">
            <div class="pair">
              <div>
                <label class="flabel" for="lb-name">名称</label>
                <input id="lb-name" placeholder="如 日本4K" value="${esc(draft.name)}" autocomplete="off">
              </div>
              <div>
                <label class="flabel" for="lb-type">类型</label>
                <select id="lb-type">
                  <option value="movies"${draft.type === "movies" ? " selected" : ""}>电影</option>
                  <option value="tvshows"${draft.type === "tvshows" ? " selected" : ""}>剧集</option>
                </select>
              </div>
            </div>
            <label class="flabel" style="margin-top:12px">目录（仓库 strm/ 下）</label>
            <div class="chips" id="lb-paths">${pathsHtml()}</div>
            <div class="btn-row"><button class="ghost small" id="lb-browse" type="button">${browsing ? "收起浏览" : "+ 添加目录"}</button></div>
            <div id="lb-browser"${browsing ? "" : ' class="hidden"'}></div>
            <p class="error" id="lb-err"></p>
            <div class="btn-row" style="margin-top:12px">
              <button id="lb-ok" class="small" type="button">${item ? "保存" : "添加"}</button>
            </div>
          </div>
        </div>`;
      bind();
      if (browsing) renderBrowser();
    };

    const bind = () => {
      back.querySelector("[data-x]").onclick = () => done(null);
      back.onclick = (e) => { if (e.target === back) done(null); };
      const nameEl = back.querySelector("#lb-name");
      nameEl.oninput = () => { draft.name = nameEl.value; };
      const typeEl = back.querySelector("#lb-type");
      typeEl.onchange = () => { draft.type = typeEl.value; };
      back.querySelectorAll("[data-delp]").forEach((el) => {
        el.onclick = () => { draft.paths = draft.paths.filter((x) => x !== el.dataset.delp); render(); };
      });
      back.querySelector("#lb-browse").onclick = () => { browsing = !browsing; render(); };
      back.querySelector("#lb-ok").onclick = () => {
        const nm = (back.querySelector("#lb-name").value || "").trim();
        if (!nm) { back.querySelector("#lb-err").textContent = "请填写名称"; return; }
        if (!draft.paths.length) { back.querySelector("#lb-err").textContent = "请至少选一个目录"; return; }
        done({ name: nm, type: back.querySelector("#lb-type").value, repoPaths: draft.paths.slice() });
      };
    };

    const renderBrowser = async () => {
      const box = back.querySelector("#lb-browser");
      if (!box) return;
      let d = {};
      try { d = await japi("/api/repo/list?path=" + encodeURIComponent(cur)); }
      catch (e) { d = { error: e.message }; }
      const parts = cur ? cur.split("/") : [];
      const rows = (d.entries || []).map((x) => `
        <div class="dir-item" data-enter="${esc(x.path)}">
          <span class="dir-ico"><svg class="ico"><use href="#i-folder"/></svg></span>
          <span class="dir-name">${esc(x.name)}</span>
          <button class="ghost small" data-pickdir="${esc(x.path)}" type="button">选这个</button>
        </div>`).join("") || '<p class="hint">（空目录）</p>';
      box.innerHTML = `
        <div class="dir-crumb">strm${cur ? " / " + parts.map(esc).join(" / ") : ""}</div>
        <div class="dir-list" style="max-height:32vh;overflow:auto">${rows}</div>
        <div class="btn-row">
          ${cur ? '<button class="ghost small" id="lb-up" type="button">上一级</button>' : ""}
          <button class="ghost small" id="lb-pickcur" type="button"${cur ? "" : " disabled"}>选当前目录</button>
        </div>
        ${d.error ? `<p class="hint" style="color:var(--danger)">${esc(d.error)}</p>` : ""}`;
      box.querySelectorAll("[data-enter]").forEach((el) => {
        el.onclick = (ev) => {
          if (ev.target.closest("[data-pickdir]")) return;
          cur = el.dataset.enter; renderBrowser();
        };
      });
      box.querySelectorAll("[data-pickdir]").forEach((el) => {
        el.onclick = (ev) => {
          ev.stopPropagation();
          const pth = el.dataset.pickdir;
          if (!draft.paths.includes(pth)) draft.paths.push(pth);
          render();
        };
      });
      const up = box.querySelector("#lb-up");
      if (up) up.onclick = () => { cur = parts.slice(0, -1).join("/"); renderBrowser(); };
      const pickCur = box.querySelector("#lb-pickcur");
      if (pickCur) pickCur.onclick = () => {
        if (cur && !draft.paths.includes(cur)) draft.paths.push(cur);
        render();
      };
    };

    const done = (v) => { back.remove(); resolve(v); };
    document.body.appendChild(back);
    render();
    const n = back.querySelector("#lb-name");
    if (n) n.focus();
  });
}

async function loadLibraryAdmin() {
  const d = await japi("/api/libraries");
  $("library-list").innerHTML = (d.libraries || []).map((l) => {
    const ps = (l.repoPaths && l.repoPaths.length) ? l.repoPaths : [];
    return `
    <div class="erow erow-paths">
      <div class="e-head">
        <span class="e-name">${esc(l.name)}</span>
        <span class="estate ${l.type === "tvshows" ? "warn" : "neutral"}">${l.type === "tvshows" ? "剧集" : "电影"}</span>
      </div>
      <div class="e-meta"><span>${l.itemCount ?? 0} 条</span><span>${ps.length} 个目录</span></div>
      <div class="e-paths">${ps.map((x) => `<span class="path-tag">${esc(x)}</span>`).join("") || '<span class="hint">无目录</span>'}</div>
      <div class="e-act">
        <button class="ghost small" data-editlib="${l.id}">编辑</button>
        <button class="danger small" data-dellib="${l.id}">删除</button>
      </div>
    </div>`;
  }).join("") || "（无）";
  $("library-list").querySelectorAll("[data-editlib]").forEach((b) => {
    b.onclick = async () => {
      const l = (d.libraries || []).find((x) => x.id === Number(b.dataset.editlib));
      if (!l) return;
      const r = await askLibraryDialog(l);
      if (!r) return;
      try {
        const res = await japi(`/api/libraries/${l.id}`, { method: "PUT", body: JSON.stringify(r) });
        $("library-state").textContent = res.error ? `失败：${res.error}` : "成功：已保存";
        if (!res.error) { loadLibraryAdmin().catch(() => {}); loadLibraries().catch(() => {}); }
      } catch (e) { $("library-state").textContent = e.message; }
    };
  });
  $("library-list").querySelectorAll("[data-dellib]").forEach((b) => {
    b.onclick = async () => {
      if (!confirm("删除此媒体库？")) return;
      await japi(`/api/libraries/${b.dataset.dellib}`, { method: "DELETE" });
      loadLibraryAdmin().catch(() => {}); loadLibraries().catch(() => {});
    };
  });
}
async function loadUsers() {
  const d = await japi("/api/users");
  $("users-list").innerHTML = (d.users || []).map((u) => `
    <div class="erow">
      <div class="e-head">
        <span class="e-name">${esc(u.username)}</span>
        <span class="estate ${u.isAdmin ? "warn" : "neutral"}">${u.isAdmin ? "管理员" : "普通用户"}</span>
      </div>
      <div class="e-meta">${(u.libraryIds && u.libraryIds.length) ? `<span>媒体库 ${u.libraryIds.length} 个</span>` : "<span>全部媒体库</span>"}</div>
      <div class="e-act">
        <button class="ghost small" data-edu="${u.id}">编辑</button>
        ${u.id === 1 ? "" : `<button class="danger small" data-delu="${u.id}">删除</button>`}
      </div>
    </div>`).join("") || '<div class="hint">还没有用户</div>';
  $("users-list").querySelectorAll("[data-edu]").forEach((b) => {
    b.onclick = () => editUser(Number(b.dataset.edu), d.users.find((u) => u.id === Number(b.dataset.edu)));
  });
  $("users-list").querySelectorAll("[data-delu]").forEach((b) => {
    b.onclick = async () => { if (!confirm("删除此用户？")) return; await japi(`/api/users/${b.dataset.delu}`, { method: "DELETE" }); loadUsers().catch(() => {}); };
  });
}
function editUser(id, u) {
  const me = u.id === state.user?.id;
  const libBox = (!u.isAdmin && state.libraries.length)
    ? `<div class="field"><label>授权媒体库</label><div class="eulib-row">${state.libraries.map((l) =>
        `<label><input type="checkbox" data-eulib="${l.id}" ${u.libraryIds?.includes(l.id) ? "checked" : ""}> ${esc(l.name)}</label>`
      ).join("")}</div></div>` : "";
  $("modal-body").innerHTML = `
    <h3>${me ? "我的资料" : "编辑用户"}: ${esc(u.username)}</h3>
    <div class="field"><label>新用户名（留空不改）</label><input id="eu-name" value="${esc(u.username)}"></div>
    <div class="field"><label>新密码（留空不改）</label><input id="eu-pass" type="password"></div>
    ${libBox}
    <div class="btn-row"><button id="eu-save">保存</button><button id="eu-cancel" class="ghost">取消</button></div>
    <div id="eu-state" class="hint"></div>`;
  hidden($("modal"), false);
  $("eu-cancel").onclick = () => hidden($("modal"), true);
  $("eu-save").onclick = async () => {
    const r = await japi(`/api/users/${id}/edit`, { method: "POST", body: JSON.stringify({
      username: $("eu-name").value.trim(), password: $("eu-pass").value.trim(),
    }) });
    if (r.error) { $("eu-state").textContent = `失败：${r.error}`; return; }
    if (!u.isAdmin) {
      const ids = [];
      document.querySelectorAll("[data-eulib]").forEach((el) => { if (el.checked) ids.push(Number(el.dataset.eulib)); });
      await japi(`/api/users/${id}/libraries`, { method: "POST", body: JSON.stringify({ libraryIds: ids }) });
    }
    $("eu-state").textContent = "成功：已保存";
    loadUsers().catch(() => {});
    if (me && $("eu-pass").value.trim()) { setTimeout(() => logout(), 1200); return; }
    setTimeout(() => hidden($("modal"), true), 600);
  };
}
const DRIVER_LABELS = { v115: "115", v139: "移动云盘", openlist: "OpenList" };

function renderSelectedDirs() {
  const root = $("sync-accounts");
  if (!root) return;
  root.innerHTML = Object.keys(DRIVER_LABELS).map((k) => {
    const accounts = selSync[k] || [];
    const avail = ((window.syncAccounts || {})[k] || []);
    const accHtml = accounts.map((a, ai) => {
      const opts = avail.map((x) => `<option value="${esc(x.name)}"${x.name === a.name ? " selected" : ""}>${esc(x.name)}${x.meta ? " · " + esc(x.meta) : ""}</option>`).join("");
      const isOrphan = !avail.some((x) => x.name === a.name);
      // 一行 = 一个账号：账号 │ 同步目录 │ 操作
      return `
      <div class="erow erow-sync" data-k="${k}" data-i="${ai}">
        <div class="e-name">
          <select class="acc-name" data-k="${k}" data-i="${ai}" aria-label="账号">
            ${isOrphan ? `<option value="${esc(a.name)}" selected>${esc(a.name)}（未授权）</option>` : ""}
            ${opts}
          </select>
        </div>
        <div class="e-body">
          ${(a.dirs || []).map((d, di) => `<span class="chip active" data-k="${k}" data-ai="${ai}" data-di="${di}">${esc(d)} ×</span>`).join("")
            || '<span class="hint">未选目录 → 不同步</span>'}
        </div>
        <div class="e-act">
          <button class="ghost small acc-pick" data-k="${k}" data-i="${ai}">选目录</button>
          <button class="danger small acc-del" data-k="${k}" data-i="${ai}">移除</button>
        </div>
      </div>`;
    }).join("");
    return `<div class="driver-block">
      <div class="driver-head"><span class="driver-name">${DRIVER_LABELS[k]}</span>
        ${avail.length ? `<button class="ghost small acc-add" data-k="${k}">+ 添加账号</button>` : ""}
      </div>
      ${accHtml ? `<div class="acc-list">${accHtml}</div>`
        : `<div class="hint" style="padding:4px 0">${avail.length ? "还没有配置同步账号" : "还没有授权账号，请先在上方完成授权 / 添加实例"}</div>`}
    </div>`;
  }).join("");

  root.querySelectorAll(".acc-name").forEach((el) => {
    el.onchange = () => {
      const acc = selSync[el.dataset.k][Number(el.dataset.i)];
      acc.name = el.value;
      // 切到另一个账号时清空目录（目录是账号私有的，不能沿用）
      renderSelectedDirs();
    };
  });
  root.querySelectorAll(".acc-del").forEach((el) => {
    el.onclick = () => { selSync[el.dataset.k].splice(Number(el.dataset.i), 1); renderSelectedDirs(); };
  });
  root.querySelectorAll(".acc-add").forEach((el) => {
    el.onclick = () => {
      const k = el.dataset.k;
      const avail = ((window.syncAccounts || {})[k] || []).map((x) => x.name);
      const used = new Set((selSync[k] || []).map((a) => a.name));
      // 只能用「已授权的账号」，且不重复；不再硬编码 default
      const pick = avail.find((n) => !used.has(n));
      if (!pick) {
        const st = $("sync-dirs-state");
        if (st) st.textContent = avail.length
          ? "该驱动的可用账号都已添加，请先在上方授权新账号"
          : "还没有可用账号，请先在上方完成授权";
        return;
      }
      selSync[k].push({ name: pick, dirs: [] });
      renderSelectedDirs();
    };
  });
  root.querySelectorAll(".chip[data-ai]").forEach((el) => {
    el.onclick = () => { selSync[el.dataset.k][Number(el.dataset.ai)].dirs.splice(Number(el.dataset.di), 1); renderSelectedDirs(); };
  });
  root.querySelectorAll(".acc-pick").forEach((el) => {
    el.onclick = () => openDirPicker(el.dataset.k, Number(el.dataset.i)).catch((e) => { $("sync-dirs-state").textContent = e.message; });
  });
}

async function loadSyncDirs() {
  const d = await japi("/api/sync-dirs");
  const accs = d.accounts || {};
  // 保存的账号名如果已经不存在（例如已改名/删除），
  // 且该驱动只有一个可用账号时自动切换过去，避免下拉里残留 default
  const heal = (k, list) => (list || []).map((a) => {
    const names = (accs[k] || []).map((x) => x.name);
    if (names.includes(a.name)) return a;
    if (names.length === 1) return { ...a, name: names[0] };
    return a;
  });
  selSync = {
    v115: heal("v115", d.saved?.v115),
    v139: heal("v139", d.saved?.v139),
    openlist: heal("openlist", d.saved?.openlist),
  };
  window.syncDirOptions = d.options || {};
  window.syncAccounts = accs;
  renderSelectedDirs();
}
async function saveSyncDirs() {
  const r = await japi("/api/sync-dirs", { method: "POST", body: JSON.stringify(selSync) });
  const n = Object.keys(DRIVER_LABELS).reduce((s, k) => s + (selSync[k] || []).length, 0);
  const ms = r.migrations || [];
  const moved = ms.filter((m) => m.moved > 0);
  if (!r.ok) {
    $("sync-dirs-state").textContent = "失败：保存失败：" + (r.error || "");
    return;
  }
  if (moved.length) {
    const detail = moved.map((m) => `${m.driver}: ${m.from}→${m.to} 搬 ${m.moved} 个文件，库 ${m.libs} 个`).join("；");
    $("sync-dirs-state").textContent = `成功：已保存并迁移目录（${detail}）`;
  } else {
    $("sync-dirs-state").textContent = `成功：已保存：${n} 个账号配置`;
  }
  if (moved.length) loadSyncDirs().catch(() => {});
}

/** 通用目录选择弹窗：kind=alist|v115 */
/** 统一目录选择弹窗：kind = v115 | v139 | openlist */
async function openDirPicker(kind, accountIdx = 0) {
  const titles = { v115: "选择 115 目录", v139: "选择移动云盘目录", openlist: "选择 OpenList 目录" };
  const acc = (selSync[kind] || [])[accountIdx];
  const selected = acc ? (acc.dirs || []) : [];
  const apiBase = {
    v115: "/api/115/browse?cid=",
    v139: "/api/drive/139/browse?path=",
    openlist: "/api/drive/openlist/browse?path=",
  }[kind];
  let cur = "";   // v115: cid；v139/openlist: 路径
  const stack = [];
  const curPath = () => stack.map((x) => x.label).join("/");

  const render = async () => {
    const d = await japi(apiBase + encodeURIComponent(cur));
    const crumb = stack.map((x, i) => `<a href="javascript:void(0)" data-crumb="${i}">${esc(x.label)}</a>`).join(" / ") || "根目录";
    const rows = (d.entries || []).map((e) => {
      const key = kind === "v115" ? e.fid : (e.path || e.id);
      const label = kind === "v115" ? e.name : String(e.name || "").split("/").pop();
      const pathLabel = kind === "v115" ? [curPath(), label].filter(Boolean).join("/") : (e.path || [curPath(), label].filter(Boolean).join("/"));
      const picked = selected.includes(pathLabel);
      return `<div class="row"><span><a href="javascript:void(0)" data-enter="${esc(key)}" data-label="${esc(label)}">${esc(label)}</a></span>
        <button class="ghost small" data-pick="${esc(pathLabel)}">${picked ? "已选" : "+ 选"}</button></div>`;
    }).join("") || '<span class="hint">（空目录）</span>';
    $("modal-body").innerHTML = `<h3>${titles[kind]}</h3>
      <p class="hint">位置：${crumb}</p>
      <div style="max-height:45vh;overflow:auto">${rows}</div>
      <div class="btn-row"><button id="dp-pick-current">+ 选当前目录</button><button id="dp-back" class="ghost">返回上层</button><button id="dp-done" class="ghost">完成</button></div>
      ${d.error ? `<p class="hint" style="color:#f87171">${esc(d.error)}</p>` : ""}`;
    hidden($("modal"), false);
    $("modal-body").querySelectorAll("[data-enter]").forEach((el) => {
      el.onclick = () => { stack.push({ label: el.dataset.label, key: cur }); cur = el.dataset.enter; render().catch(() => {}); };
    });
    $("modal-body").querySelectorAll("[data-pick]").forEach((el) => {
      el.onclick = () => { const pth = el.dataset.pick; if (!selected.includes(pth)) selected.push(pth); renderSelectedDirs(); render().catch(() => {}); };
    });
    $("modal-body").querySelectorAll("[data-crumb]").forEach((el) => {
      el.onclick = () => { const i = Number(el.dataset.crumb); cur = stack[i].key; stack.length = i; render().catch(() => {}); };
    });
    $("dp-back").onclick = () => { if (stack.length) { cur = stack.pop().key; render().catch(() => {}); } };
    $("dp-pick-current").onclick = () => { const label = curPath(); if (label && !selected.includes(label)) selected.push(label); renderSelectedDirs(); render().catch(() => {}); };
    $("dp-done").onclick = () => hidden($("modal"), true);
  };
  await render();
}

async function showDebug() {
  const box = $("debug-output");
  if (!box) { console.error("debug-output 元素不存在"); return; }
  box.textContent = "正在检查…（约 7 秒）";
  const d = await japi("/api/debug");
  if (d.error) { box.textContent = `失败：${d.error}`; return; }
  const st = d.summary || {};
  const checks = (d.checks || []).map((c) => `
    <div class="diag-row">
      <span class="${c.ok ? "diag-ok" : "diag-bad"}">${c.ok ? "✓" : "✕"}</span>
      <span>${esc(c.name)}</span>
      <span class="hint">${esc(c.detail)}</span>
    </div>`).join("");
  const s = d.stats?.d1 || {};
  box.innerHTML = `<div class="diag-row"><b class="${st.ok ? "diag-ok" : "diag-bad"}">${esc(st.text || "")}</b></div>${checks}
    <hr><div class="hint">条目 ${s.items ?? 0}，有海报 ${s.withPoster ?? 0}，演员 ${s.persons ?? 0}（有简介 ${s.personsWithBio ?? 0}）</div>
    <div class="hint">${esc(d.generatedAt || "")}</div>`;
}

/* ---------- 事件 ---------- */
if ($("login-btn")) $("login-btn").onclick = () => login().catch((e) => { $("login-error").textContent = e.message; });
if ($("modal-close")) $("modal-close").onclick = () => hidden($("modal"), true);
document.querySelectorAll("[data-action]").forEach((b) => { b.onclick = () => triggerAction(b.dataset.action).catch((e) => { $("sync-state").textContent = e.message; }); });
if ($("lib-add")) $("lib-add").onclick = async (ev) => {
  ev.preventDefault();
  ev.stopPropagation();
  const card = ev.currentTarget.closest("details");
  if (card) card.open = true;
  const r = await askLibraryDialog();
  if (!r) return;
  try {
    const res = await japi("/api/libraries", { method: "POST", body: JSON.stringify(r) });
    $("library-state").textContent = res.error ? `失败：${res.error}` : `成功：已添加「${r.name}」`;
    if (!res.error) { loadLibraryAdmin().catch(() => {}); loadLibraries().catch(() => {}); }
  } catch (e) { $("library-state").textContent = e.message; }
};
if ($("user-add")) $("user-add").onclick = async (ev) => {
  ev.preventDefault();
  ev.stopPropagation();
  const card = ev.currentTarget.closest("details");
  if (card) card.open = true;
  const r = await askUserDialog();
  if (!r) return;
  try {
    const res = await japi("/api/users", { method: "POST", body: JSON.stringify(r) });
    $("users-state").textContent = res.error ? "失败：" + res.error : `成功：已添加 ${r.username}`;
    if (!res.error) loadUsers().catch(() => {});
  } catch (e) { $("users-state").textContent = e.message; }
};
if ($("sync-dirs-save")) $("sync-dirs-save").onclick = () => saveSyncDirs().catch((e) => { $("sync-dirs-state").textContent = e.message; });
if ($("sync-dirs-reload")) $("sync-dirs-reload").onclick = () => loadSyncDirs().catch((e) => { $("sync-dirs-state").textContent = e.message; });
if ($("actors-search")) $("actors-search").oninput = () => applyActorFilters();
if ($("actors-sort")) $("actors-sort").onchange = () => applyActorFilters();
if ($("actor-more")) $("actor-more").onclick = () => loadMoreActors();
if ($("actors-refresh-all")) $("actors-refresh-all").onclick = () => refreshActors("full").catch((e) => { $("actors-state").textContent = e.message; });
if ($("actors-reload")) $("actors-reload").onclick = () => reloadActors().catch((e) => { $("actors-state").textContent = e.message; });
/* 电影/剧集：筛选按钮 + 排序 */
for (const [page, p] of Object.entries(HOME_PREFIX)) {
  const fbtn = $(p + "-filter");
  if (fbtn) fbtn.onclick = () => {
    const panel = $(p + "-fpanel");
    if (panel) hidden(panel, !panel.classList.contains("hidden"));
  };
  const fdone = $(p + "f-done");
  if (fdone) fdone.onclick = () => hidden($(p + "-fpanel"), true);
  const freset = $(p + "f-reset");
  if (freset) freset.onclick = () => {
    if (state.page !== page) return;
    homeGenres.clear(); homeTags.clear(); homeYears.clear(); homeRatings.clear(); homeSort = "recent";
    const sel = $(p + "-sort");
    if (sel) sel.value = "recent";
    renderHomeFilters(); applyHomeFilters();
  };
  const selsort = $(p + "-sort");
  if (selsort) selsort.onchange = () => {
    if (state.page !== page) return;
    homeSort = selsort.value;
    applyHomeFilters();
  };
}

if ($("actors-select")) $("actors-select").onclick = () => setActorSelectMode(!actorSelectMode);
if ($("actors-filter")) $("actors-filter").onclick = () => {
  const p = $("actor-filter-panel");
  if (p) hidden(p, !p.classList.contains("hidden"));
};
if ($("fp-done")) $("fp-done").onclick = () => hidden($("actor-filter-panel"), true);
if ($("fp-reset")) $("fp-reset").onclick = () => {
  fpLib = 0; fpAvatar = ""; fpProfile = "";
  renderActorFilters(); applyActorFilters();
};
if ($("actor-sel-clear")) $("actor-sel-clear").onclick = () => { actorSel.clear(); setActorSelectMode(true); };
if ($("actor-sel-page")) $("actor-sel-page").onclick = () => {
  for (const a of actorsView.slice(0, actorShown)) actorSel.add(a.name);
  setActorSelectMode(true);
};
if ($("actor-sel-reload")) $("actor-sel-reload").onclick = () => reloadActors().catch((e) => toast(e.message, "err"));
if ($("actor-sel-refresh")) $("actor-sel-refresh").onclick = () => refreshSelectedActors().catch((e) => { const st = $("actors-state"); if (st) st.textContent = e.message; });
/** 115 扫码授权：账号名取自输入框，成功后凭据存到该账号 */
async function startV115(accountArg) {
  const app = $("v115-app") ? $("v115-app").value : "";
  const account = String(accountArg || "default").replace(/[^a-zA-Z0-9_-]/g, "") || "default";
  $("v115-qr").innerHTML = "正在获取二维码…";
  $("v115-poll").textContent = "";
  const r = await japi("/api/115/auth/start", { method: "POST", body: JSON.stringify({ app_id: app, account }) });
  if (r.error) { $("v115-qr").textContent = "获取失败：" + r.error; return; }
  if (r.qrcode) {
    $("v115-qr").innerHTML = `<div class="hint">用 115 App 扫码（账号：${esc(account)}）</div><div id="v115-qr-box"></div>`;
    renderQr("v115-qr-box", String(r.qrcode));
  }
  // 轮询扫码结果
  for (let i = 0; i < 60; i++) {
    await new Promise((res) => setTimeout(res, 3000));
    let p;
    try { p = await japi("/api/115/auth/poll"); } catch (e) { $("v115-poll").textContent = e.message; return; }
    if (p.status === 2) {
      $("v115-poll").textContent = `成功：账号「${account}」授权成功`;
      $("v115-qr").innerHTML = "";
      loadV115().catch(() => {});
      loadSyncDirs().catch(() => {});
      return;
    }
    if (p.status === 5) { $("v115-poll").textContent = "二维码已过期，请重新获取"; return; }
    $("v115-poll").textContent = p.status === -1 ? ("失败：" + (p.error || "未知错误")) : (p.error || "等待扫码并在手机上确认…");
  }
}

/** 139 扫码授权：账号名取自输入框 */
async function startD139Qr(accountArg) {
  const account = String(accountArg || "default").replace(/[^a-zA-Z0-9_-]/g, "") || "default";
  $("d139-qr").innerHTML = "正在获取二维码…";
  $("d139-poll").textContent = "";
  const r = await japi("/api/drive/139/qr/start", { method: "POST", body: JSON.stringify({ account }) });
  if (r.error) { $("d139-qr").textContent = "获取失败：" + r.error; return; }
  // 后端字段名是 qrUrl；轮询必须带上 token
  const q = r.qrUrl || r.qr || r.qrcode || r.url || "";
  const tok = r.token || "";
  if (q) {
    $("d139-qr").innerHTML = `<div class="hint">用移动云盘 App 扫码（账号：${esc(account)}）</div><div id="d139-qr-box"></div>`;
    renderQr("d139-qr-box", String(q));
  } else {
    $("d139-qr").textContent = "后端未返回二维码地址";
    return;
  }
  if (!tok) { $("d139-poll").textContent = "后端未返回会话 token"; return; }
  for (let i = 0; i < 80; i++) {
    await new Promise((res) => setTimeout(res, 3000));
    let p;
    try { p = await japi("/api/drive/139/qr/poll?token=" + encodeURIComponent(tok) + "&account=" + encodeURIComponent(account)); } catch (e) { $("d139-poll").textContent = e.message; return; }
    // 后端返回 {status, message, saved, authorization}；没有 ok 字段
    if (p.saved || p.status === "success") {
      $("d139-poll").textContent = `成功：账号「${account}」已授权`;
      $("d139-qr").innerHTML = "";
      loadD139().catch(() => {});
      renderDriveAccounts("139", "d139-accounts").catch(() => {});
      loadSyncDirs().catch(() => {});
      return;
    }
    if (p.status === "expired") { $("d139-poll").textContent = "二维码已过期，请重新获取"; return; }
    if (p.status === "failed") { $("d139-poll").textContent = "失败：" + (p.message || "扫码失败"); return; }
    $("d139-poll").textContent = p.message || "等待扫码并在手机上确认…";
  }
}

/**
 * 弹出「添加账号」面板，返回 Promise<{name, appId} | null>。
 * 添加账号、以及授权失效后重新扫码，都复用这一个面板。
 */
async function askAccountDialog({ title = "添加账号", withApp = false, defaultName = "" } = {}) {
  let apps = [];
  if (withApp) {
    try { apps = (await japi("/api/115/apps")).apps || []; } catch { apps = []; }
    if (!apps.length) apps = [{ id: "100197847", name: "MoviePilot-115" }];
  }
  const appOpts = apps.map((a) => `<option value="${esc(a.id)}">${esc(a.name)}</option>`).join("");

  return new Promise((resolve) => {
    const back = document.createElement("div");
    back.className = "modal";
    back.innerHTML = `
      <div class="modal-box" style="max-width:420px">
        <div style="display:flex;align-items:center;gap:8px">
          <b class="grow">${esc(title)}</b>
          <button class="ghost small" data-x>关闭</button>
        </div>
        <div class="modal-box-body" style="padding:0 16px 16px">
          <label class="flabel">账号名</label>
          <input id="acc-name-input" placeholder="如 main" autocomplete="off" value="${esc(defaultName)}">
          ${withApp ? `<label class="flabel" style="margin-top:12px">应用</label><select id="acc-app-input">${appOpts}</select>` : ""}
          <div class="btn-row" style="margin-top:16px">
            <button id="acc-ok" class="small">生成二维码</button>
          </div>
        </div>
      </div>`;
    document.body.appendChild(back);
    const input = back.querySelector("#acc-name-input");
    const done = (val) => { back.remove(); resolve(val); };
    back.querySelector("[data-x]").onclick = () => done(null);
    back.onclick = (e) => { if (e.target === back) done(null); };
    input.focus();
    input.onkeydown = (e) => { if (e.key === "Enter") back.querySelector("#acc-ok").click(); };
    back.querySelector("#acc-ok").onclick = () => {
      const name = String(input.value || "").trim().replace(/[^a-zA-Z0-9_-]/g, "") || "default";
      const appSel = back.querySelector("#acc-app-input");
      done({ name, appId: appSel ? appSel.value : "" });
    };
  });
}

/** 标题行的「+ 添加」：弹面板 → 直接进扫码流程 */
function bindAddAccount(btnId, cardSelector, starter, pollId, withApp) {
  const btn = $(btnId);
  if (!btn) return;
  btn.onclick = async (ev) => {
    ev.preventDefault();
    ev.stopPropagation();                 // 不要触发展开/收起
    const card = btn.closest("details");
    if (card) card.open = true;
    const r = await askAccountDialog({ withApp });
    if (!r) return;
    if (r.appId && $("v115-app")) $("v115-app").value = r.appId;
    const p = $(pollId);
    if (p) p.textContent = "";
    starter(r.name).catch((e) => { if (p) p.textContent = e.message; });
  };
}

bindAddAccount("v115-add", "#set-v115", startV115, "v115-poll", true);
bindAddAccount("d139-add", "#set-d139", startD139Qr, "d139-poll");


const olAddBtn = $("ol-add");
if (olAddBtn) olAddBtn.onclick = async (ev) => {
  ev.preventDefault();
  ev.stopPropagation();                 // 不要触发展开/收起
  const card = olAddBtn.closest("details");
  if (card) card.open = true;
  const r = await askOpenListDialog();
  if (r) await saveOpenList(r, "已添加");
};
/**
 * 渲染某个驱动的账号列表：一行一个账号。
 * 授权状态直接并到行内（本身就是和账号绑定的），不再单独占一行。
 */
/** 刷新某个账号的令牌；失败则直接引导重新扫码 */
async function refreshAccount(driver, name) {
  const st = driver === "115" ? $("v115-poll") : $("d139-poll");
  if (st) st.textContent = "正在刷新…";
  try {
    const url = driver === "115"
      ? "/api/115/refresh?account=" + encodeURIComponent(name)
      : "/api/drive/139/refresh";
    const r = await japi(url, { method: "POST" });
    if (r.ok) {
      if (st) st.textContent = "令牌已刷新";
      if (driver === "115") { loadV115().catch(() => {}); renderDriveAccounts("115", "v115-accounts").catch(() => {}); }
      else { loadD139().catch(() => {}); renderDriveAccounts("139", "d139-accounts").catch(() => {}); }
      return;
    }
    if (st) st.textContent = (r.error || "刷新失败") + " —— 请扫码重新授权";
    const pick = await askAccountDialog({
      title: driver === "115" ? "重新授权 115" : "重新授权 移动云盘",
      withApp: driver === "115",
      defaultName: name,
    });
    if (!pick) return;
    if (pick.appId && $("v115-app")) $("v115-app").value = pick.appId;
    await (driver === "115" ? startV115(pick.name) : startD139Qr(pick.name))
      .catch((e) => { if (st) st.textContent = e.message; });
  } catch (e) { if (st) st.textContent = e.message; }
}

/** 添加用户弹窗：返回 {username, password} 或 null */
function askUserDialog() {
  return new Promise((resolve) => {
    const back = document.createElement("div");
    back.className = "modal";
    back.innerHTML = `
      <div class="modal-box" style="max-width:420px">
        <div style="display:flex;align-items:center;gap:8px">
          <b class="grow">添加用户</b>
          <button class="ghost small" data-x type="button">关闭</button>
        </div>
        <div class="modal-box-body" style="padding:0 16px 16px">
          <label class="flabel" for="nu-name">用户名</label>
          <input id="nu-name" autocomplete="off" placeholder="至少 2 位">
          <label class="flabel" for="nu-pass" style="margin-top:12px">密码</label>
          <input id="nu-pass" type="password" autocomplete="new-password" placeholder="至少 4 位">
          <p class="error" id="nu-err"></p>
          <div class="btn-row" style="margin-top:16px">
            <button id="nu-ok" class="small" type="button">添加</button>
          </div>
        </div>
      </div>`;
    document.body.appendChild(back);
    const q = (x) => back.querySelector(x);
    const done = (v) => { back.remove(); resolve(v); };
    q("[data-x]").onclick = () => done(null);
    back.onclick = (e) => { if (e.target === back) done(null); };
    q("#nu-name").focus();
    q("#nu-ok").onclick = () => {
      const username = q("#nu-name").value.trim();
      const password = q("#nu-pass").value;
      if (username.length < 2) { q("#nu-err").textContent = "用户名至少 2 位"; return; }
      if (password.length < 4) { q("#nu-err").textContent = "密码至少 4 位"; return; }
      done({ username, password });
    };
    q("#nu-pass").onkeydown = (e) => { if (e.key === "Enter") q("#nu-ok").click(); };
  });
}

/** 新增 / 编辑实例的弹层。后端四个字段都要，编辑时密码需重填（不回显）。 */
function askOpenListDialog({ title = "添加 OpenList 实例", item = null } = {}) {
  return new Promise((resolve) => {
    const back = document.createElement("div");
    back.className = "modal";
    back.innerHTML = `
      <div class="modal-box" style="max-width:460px">
        <div style="display:flex;align-items:center;gap:8px">
          <b class="grow">${esc(title)}</b>
          <button class="ghost small" data-x type="button">关闭</button>
        </div>
        <div class="modal-box-body">
          <label class="flabel" for="ol-d-name">名称</label>
          <input id="ol-d-name" placeholder="如 alist-main" autocomplete="off" value="${esc(item?.name || "")}">
          <label class="flabel" for="ol-d-addr">地址</label>
          <input id="ol-d-addr" inputmode="url" autocapitalize="off" spellcheck="false"
                 placeholder="https://openlist.example.com" value="${esc(item?.address || "")}">
          <label class="flabel" for="ol-d-user">用户名</label>
          <input id="ol-d-user" autocomplete="off" value="${esc(item?.username || "")}">
          <label class="flabel" for="ol-d-pass">密码</label>
          <input id="ol-d-pass" type="password" autocomplete="new-password"
                 placeholder="${item ? "为安全起见请重新输入" : ""}">
          <p class="error" id="ol-d-err"></p>
          <div class="btn-row">
            <button id="ol-d-ok" class="small" type="button">${item ? "保存修改" : "添加"}</button>
          </div>
        </div>
      </div>`;
    document.body.appendChild(back);
    const q = (sel) => back.querySelector(sel);
    const done = (r) => { back.remove(); resolve(r); };
    const submit = () => {
      const name = String(q("#ol-d-name").value || "").trim();
      const address = String(q("#ol-d-addr").value || "").trim();
      const username = String(q("#ol-d-user").value || "").trim();
      const password = q("#ol-d-pass").value;
      const err = q("#ol-d-err");
      if (!name || !address || !username || !password) {
        err.textContent = "四项都要填；编辑时密码也需重新输入";
        return;
      }
      if (!/^https?:\/\//i.test(address)) { err.textContent = "地址要以 http:// 或 https:// 开头"; return; }
      done({ id: item?.id, name, address, username, password });
    };
    q("[data-x]").onclick = () => done(null);
    back.onclick = (e) => { if (e.target === back) done(null); };
    q("#ol-d-ok").onclick = submit;
    back.querySelectorAll("input").forEach((el) => {
      el.onkeydown = (e) => { if (e.key === "Enter") { e.preventDefault(); submit(); } };
    });
    q("#ol-d-name").focus();
  });
}

async function saveOpenList(payload, okMsg) {
  const st = $("ol-state");
  try {
    const r = await japi("/api/drive/openlist/accounts", { method: "POST", body: JSON.stringify(payload) });
    if (r.error) throw new Error(r.error);
    if (st) st.textContent = okMsg || "已保存";
    await loadOL();
    loadSyncDirs().catch(() => {});
  } catch (e) {
    if (st) st.textContent = "保存失败：" + e.message;
  }
}

async function renderDriveAccounts(driver, boxId) {
  const box = $(boxId);
  if (!box) return;

  let items = [];
  try { items = (await japi("/api/drive/accounts?driver=" + encodeURIComponent(driver))).Items || []; }
  catch (e) { box.innerHTML = `<div class="hint">读取失败：${esc(e.message)}</div>`; return; }

  // 各驱动的授权状态（按账号名索引）
  const state = {};
  try {
    if (driver === "115") {
      const st = await japi("/api/115/status");
      // 只按 access_token 是否仍有效来判定，不能一律 ok:true
      for (const a of st.accounts || []) {
        state[a.name] = { ok: a.valid === true && !!st.authorized, exp: Number(a.expires_at || 0) };
      }
    } else if (driver === "139") {
      const st = await japi("/api/drive/139/auth");
      const exp = st.expires ? Math.floor(Date.parse(st.expires) / 1000) : 0;
      for (const n of st.accounts || []) state[n] = { ok: true, exp };
    } else {
      for (const a of items) state[a.name] = { ok: true, exp: 0 };
    }
  } catch { /* 状态拿不到就只显示账号 */ }

  if (!items.length) {
    box.innerHTML = '<div class="hint" style="padding:6px 0">还没有账号，点右上角「+ 添加」扫码授权</div>';
    return;
  }

  const fmtDay = (sec) => {
    const d = new Date(sec * 1000);
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
  };
  /** 状态徽标只放「短状态」，到期日挪到下面一行的次要信息里，
   *  这样名字和状态能并排在一行，不会被长日期挤到第二行。 */
  const badgeText = (ok, expSec) => {
    if (!ok) return "未授权";
    if (!expSec) return "已授权";
    const days = (expSec * 1000 - Date.now()) / 86400000;
    if (days <= 0) return "已过期";
    if (days <= 7) return "即将过期";
    return "已授权";
  };
  const metaOf = (a, ok, exp) => {
    const bits = [driver === "115" ? "115" : "139"];
    if (ok && exp) bits.push(`到期 ${fmtDay(exp)}`);
    if (driver === "115" && ok && exp && exp * 1000 - Date.now() < 3 * 86400000) bits.push("自动续期");
    if (a.meta) bits.push(a.meta);
    return bits.map((x) => `<span>${esc(x)}</span>`).join("");
  };

  box.innerHTML = items.map((a) => {
    const st = state[a.name] || {};
    // 默认「未授权」：状态没取到（接口失败/账号名对不上）时不能显示成已授权
    const ok = st.ok === true;
    const exp = Number(st.exp || 0);
    const days = exp ? (exp * 1000 - Date.now()) / 86400000 : 999;
    const tone = !ok ? "bad" : (exp && days <= 7 ? "warn" : "ok");
    const badge = `<span class="estate ${tone}">${badgeText(ok, exp)}</span>`;
    return `
      <div class="erow">
        <div class="e-head">
          <span class="e-name">${esc(a.name)}</span>
          ${badge}
        </div>
        <div class="e-meta">${metaOf(a, ok, exp)}</div>
        <div class="e-act">
          ${driver === "115" || driver === "139"
            ? `<button class="ghost small" data-refresh="${esc(a.name)}">刷新</button>` : ""}
          <button class="ghost small" data-ren="${esc(a.name)}">改名</button>
          <button class="danger small" data-del="${esc(a.name)}">删除</button>
        </div>
      </div>`;
  }).join("");

  box.querySelectorAll("[data-refresh]").forEach((el) => {
    el.onclick = () => { refreshAccount(driver, el.dataset.refresh).catch(() => {}); };
  });
  box.querySelectorAll("[data-ren]").forEach((el) => {
    el.onclick = async () => {
      const from = el.dataset.ren;
      const to = prompt(`把账号「${from}」改名为：`, from);
      if (!to || to === from) return;
      const r = await japi("/api/drive/accounts", { method: "POST", body: JSON.stringify({ driver, from, to }) });
      if (r.error) { alert("改名失败：" + r.error); return; }
      await renderDriveAccounts(driver, boxId);
      loadSyncDirs().catch(() => {});
    };
  });
  box.querySelectorAll("[data-del]").forEach((el) => {
    el.onclick = async () => {
      if (!confirm(`删除账号「${el.dataset.del}」？凭据会被清除。`)) return;
      await japi("/api/drive/accounts?driver=" + encodeURIComponent(driver) + "&name=" + encodeURIComponent(el.dataset.del), { method: "DELETE" });
      await renderDriveAccounts(driver, boxId);
      loadSyncDirs().catch(() => {});
    };
  });
}

/**
 * 把文本渲染成二维码。
 * 优先用 SVG（纯字符串，不依赖 canvas，移动端最稳）；失败退回 canvas；
 * 都不行就显示可复制链接，避免"什么都没有"。
 */
function renderQr(boxId, text) {
  const box = $(boxId);
  if (!box) return;
  box.innerHTML = "";
  const wrap = document.createElement("div");
  wrap.style.cssText = "background:#fff;padding:10px;border-radius:10px;display:inline-block;max-width:100%;line-height:0";
  box.appendChild(wrap);

  const showLink = (why) => {
    box.innerHTML =
      `<div class="hint">二维码生成失败${why ? "：" + esc(String(why).slice(0, 60)) : ""}，请复制链接扫码：</div>` +
      `<div class="hint mono" style="word-break:break-all">${esc(text)}</div>` +
      `<div class="btn-row"><button class="ghost small" id="qr-copy">复制链接</button></div>`;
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
        wrap.innerHTML = svg;
        const el = wrap.querySelector("svg");
        if (el) { el.setAttribute("width", "200"); el.setAttribute("height", "200"); el.style.cssText = "display:block;width:200px;height:200px"; }
      });
      return;
    }
    if (Q && typeof Q.toCanvas === "function") {
      const cv = document.createElement("canvas");
      wrap.appendChild(cv);
      Q.toCanvas(cv, text, { width: 200, margin: 1, errorCorrectionLevel: "M" }, (err) => { if (err) showLink(err.message || err); });
      return;
    }
  } catch (e) { showLink(e.message); return; }
  showLink("二维码库未加载");
}

async function loadV115() {
  let r;
  try { r = await japi("/api/115/status"); } catch (e) { r = { error: e.message }; }
  renderDriveAccounts("115", "v115-accounts").catch(() => {});
  // 应用列表来自 /api/115/apps（与授权状态分开的接口）
  const sel = $("v115-app");
  if (sel && !sel.options.length) {
    try {
      const ap = await japi("/api/115/apps");
      if (Array.isArray(ap.apps) && ap.apps.length) {
        sel.innerHTML = ap.apps.map((a) =>
          `<option value="${esc(String(a.id || ""))}">${esc(a.name || String(a.id || ""))}</option>`).join("");
      }
    } catch (e) { /* 保持空 */ }
  }
}

async function loadD139() {
  let r;
  try { r = await japi("/api/drive/139/auth"); } catch (e) { r = { error: e.message }; }
  renderDriveAccounts("139", "d139-accounts").catch(() => {});
}

async function loadOL() {
  const box = $("ol-accounts");
  if (!box) return;
  const st = $("ol-state");
  let r;
  try { r = await japi("/api/drive/openlist/accounts"); } catch (e) { r = { error: e.message }; }
  if (r.error) {
    box.innerHTML = "";
    if (st) st.textContent = "读取失败：" + r.error;
    return;
  }
  if (st) st.textContent = "";
  const items = r.Items || [];
  box.innerHTML = items.map((a) => `
    <div class="erow">
      <div class="e-head">
        <span class="e-name">${esc(a.name)}</span>
        <span class="estate ok">已配置</span>
      </div>
      <div class="e-meta"><span>${esc(a.address)}</span><span>${esc(a.username)}</span></div>
      <div class="e-act">
        <button class="ghost small" data-oledit="${Number(a.id)}">编辑</button>
        <button class="danger small" data-odel="${Number(a.id)}">删除</button>
      </div>
    </div>`).join("") || '<div class="hint" style="padding:6px 0">还没有实例，点右上角「+ 添加」</div>';

  box.querySelectorAll("[data-oledit]").forEach((b) => {
    b.onclick = async () => {
      const it = items.find((x) => Number(x.id) === Number(b.dataset.oledit));
      if (!it) return;
      const r2 = await askOpenListDialog({ title: "编辑 OpenList 实例", item: it });
      if (r2) await saveOpenList(r2, "已保存修改");
    };
  });
  box.querySelectorAll("[data-odel]").forEach((b) => {
    b.onclick = async () => {
      if (!confirm("删除这个 OpenList 实例？它下面的同步目录也会一并移除。")) return;
      const rr = await japi("/api/drive/openlist/accounts?id=" + b.dataset.odel, { method: "DELETE" });
      if (rr.error && st) st.textContent = "删除失败：" + rr.error;
      await loadOL();
      loadSyncDirs().catch(() => {});
    };
  });
}

function loadDrives() { loadD139().catch(() => {}); loadOL().catch(() => {}); }
if ($("debug-btn")) $("debug-btn").onclick = () => showDebug().catch((e) => { $("debug-output").textContent = "诊断失败：" + e.message; });

window.__appReady = true;
clearTimeout(window.__bootWatch);

/* 键盘可达性：登录回车提交、Esc 关闭弹窗 */
if ($("password")) $("password").onkeydown = (e) => { if (e.key === "Enter" && $("login-btn")) $("login-btn").click(); };
if ($("username")) $("username").onkeydown = (e) => { if (e.key === "Enter" && $("login-btn")) $("login-btn").click(); };
document.addEventListener("keydown", (e) => {
  if (e.key !== "Escape") return;
  const m = $("modal");
  if (m && !m.classList.contains("hidden")) { hidden(m, true); return; }
  // 自建弹层（添加账号 / 重新授权）
  document.querySelectorAll(".modal").forEach((el) => {
    if (!el.id) el.remove();
  });
});

if (state.token) showApp();

