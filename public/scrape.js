/**
 * 刮削模块（独立子模块）
 *
 * 与主功能零耦合：自己带请求封装、自己渲染，只复用网盘的浏览接口来选目录。
 * 依赖的后端：/api/scrape/{config,trigger,runs}（src/scrape.ts）
 * 复用的只读接口：/api/115/browse、/api/drive/139/browse、/api/drive/openlist/browse
 */
(function () {
  const TOKEN_KEY = "cfem_token";
  const KINDS = [
    { v: "movie", label: "电影", stills: 0 },
    { v: "tv", label: "剧集", stills: 0 },
    { v: "av", label: "日系 AV", stills: 20 },
    { v: "west", label: "欧美", stills: 20 },
  ];
  const DRIVERS = [
    { v: "115", label: "115" },
    { v: "139", label: "移动云盘 139" },
    { v: "openlist", label: "OpenList" },
  ];

  let cfg = { paths: [], net: {}, defaults: {}, sources: {} };
  let inited = false;

  const $ = (id) => document.getElementById(id);
  const esc = (s) => String(s == null ? "" : s)
    .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;").replace(/'/g, "&#39;");

  function authHeaders() {
    const t = localStorage.getItem(TOKEN_KEY) || "";
    return t ? { Authorization: "Bearer " + t } : {};
  }

  async function api(path, opts = {}) {
    const headers = Object.assign({ "Content-Type": "application/json" }, authHeaders(), opts.headers || {});
    const r = await fetch(path, Object.assign({}, opts, { headers }));
    const text = await r.text();
    let data = null;
    try { data = JSON.parse(text); } catch { /* ignore */ }
    if (!r.ok) throw new Error((data && (data.error || data.message)) || "HTTP " + r.status);
    return data;
  }

  function toast(msg, kind) {
    if (typeof window.toast === "function") return window.toast(msg, kind);
    console.log("[scrape]", msg);
  }

  /* ---------- 渲染 ---------- */
  function renderPaths() {
    const box = $("sc-paths");
    if (!box) return;
    box.innerHTML = cfg.paths.length ? cfg.paths.map((p, i) => {
      const kind = KINDS.find((k) => k.v === p.kind) || KINDS[0];
      const driver = DRIVERS.find((d) => d.v === p.driver) || DRIVERS[0];
      return '<div class="erow" data-i="' + i + '">' +
        '<div class="e-head"><span class="e-name">' + esc(p.name || kind.label) + '</span>' +
        '<span class="estate neutral">' + esc(kind.label) + '</span>' +
        '<span class="e-count">' + esc(driver.label) + '</span>' +
        (p.enabled === false ? '<span class="estate warn">已停用</span>' : '') + '</div>' +
        '<div class="e-meta"><span title="' + esc(p.source) + '">' + esc(p.source || "(未选)") + '</span>' +
        (p.dest ? '<span title="' + esc(p.dest) + '">→ ' + esc(p.dest) + '</span>' : "") + '</div>' +
        '<div class="e-act">' +
        '<button class="btn-ghost small" data-edit="' + i + '" type="button">编辑</button>' +
        '<button class="btn-danger small" data-del="' + i + '" type="button">删除</button></div>' +
        '</div>';
    }).join("") : '<div class="hint">还没有刮削路径。点「+ 添加路径」选一个待刮削目录。</div>';

    box.querySelectorAll("[data-del]").forEach((b) => {
      b.onclick = () => { cfg.paths.splice(Number(b.dataset.del), 1); renderPaths(); };
    });
    box.querySelectorAll("[data-edit]").forEach((b) => {
      b.onclick = () => editPath(Number(b.dataset.edit));
    });
  }

  /* ---------- 目录浏览器 ---------- */
  async function listDirs(driver, cur) {
    if (driver === "115") {
      const d = await api("/api/115/browse?cid=" + encodeURIComponent(cur.cid || "0"));
      return (d.entries || []).filter((e) => e.isDir !== false)
        .map((e) => ({ name: e.name, next: { cid: e.fid, path: "" } }));
    }
    const base = driver === "139" ? "/api/drive/139/browse?path=" : "/api/drive/openlist/browse?path=";
    const d = await api(base + encodeURIComponent(cur.path || "/"));
    return (d.entries || []).filter((e) => e.isDir !== false)
      .map((e) => ({ name: e.name, next: { path: (cur.path === "/" ? "/" : (cur.path || "") ) + "/" + e.name } }));
  }

  /** 打开目录浏览器；返回选中路径（字符串）或 null */
  function openDirPicker(driver, startPath, onPick) {
    const Modal = makeModal("选择目录 · " + driver);
    const cur = { path: startPath || "/", cid: startPath || "0" };
    const crumb = [cur.path];

    async function render() {
      Modal.body.innerHTML = '<div class="hint" id="dp-path">' + esc(crumb.join("")) + '</div><div id="dp-list" class="entity-list">加载中…</div>' +
        '<div class="btn-row" style="margin-top:var(--s3)">' +
        '<button class="btn-ghost small" id="dp-up" type="button">上一级</button>' +
        '<button class="btn-primary small" id="dp-ok" type="button">选这个目录</button></div>';
      Modal.body.querySelector("#dp-ok").onclick = () => { Modal.close(); onPick(cur.path === "/" ? "/" : crumb.join("")); };
      Modal.body.querySelector("#dp-up").onclick = () => {
        if (crumb.length <= 1) return;
        crumb.pop();
        cur.path = crumb.join("") || "/";
        cur.cid = cur.path === "/" ? "0" : cur.path;
        render();
      };
      try {
        const items = await listDirs(driver, cur);
        const box = Modal.body.querySelector("#dp-list");
        box.innerHTML = items.length ? items.map((x, i) =>
          '<button class="erow sc-diritem" data-i="' + i + '" type="button">' +
          '<svg class="ico"><use href="#i-folder"/></svg> ' + esc(x.name) + '</button>').join("")
          : '<div class="hint">（没有子目录）</div>';
        box.querySelectorAll("[data-i]").forEach((b) => {
          b.onclick = () => {
            const x = items[Number(b.dataset.i)];
            crumb.push("/" + x.name);
            cur.path = crumb.join("");
            cur.cid = driver === "115" ? x.next.cid : cur.path;
            render();
          };
        });
      } catch (e) {
        Modal.body.querySelector("#dp-list").innerHTML = '<div class="hint">列目录失败：' + esc(e.message) + '</div>';
      }
    }
    render();
  }

  /* ---------- 极简弹窗（复用现有 CSS，不依赖 app.js） ---------- */
  function makeModal(title) {
    const wrap = document.createElement("div");
    wrap.className = "modal";
    wrap.innerHTML = '<div class="modal-box"><div class="modal-head"><b>' + esc(title) + '</b>' +
      '<button class="btn-ghost small" type="button" data-x>关闭</button></div>' +
      '<div class="modal-content"></div></div>';
    document.body.appendChild(wrap);
    const close = () => wrap.remove();
    wrap.addEventListener("click", (e) => { if (e.target === wrap) close(); });
    wrap.querySelector("[data-x]").onclick = close;
    return { body: wrap.querySelector(".modal-content"), close };
  }

  /* ---------- 路径编辑弹窗 ---------- */
  function editPath(i) {
    const p = cfg.paths[i];
    const M = makeModal("刮削路径");
    const kindOpts = KINDS.map((k) => '<option value="' + k.v + '"' + (p.kind === k.v ? " selected" : "") + '>' + k.label + '</option>').join("");
    const drvOpts = DRIVERS.map((d) => '<option value="' + d.v + '"' + (p.driver === d.v ? " selected" : "") + '>' + d.label + '</option>').join("");
    M.body.innerHTML =
      '<div class="field"><label class="flabel">媒体类型</label><select id="pf-kind">' + kindOpts + '</select></div>' +
      '<div class="field"><label class="flabel">网盘驱动</label><select id="pf-driver">' + drvOpts + '</select></div>' +
      '<div class="field"><label class="flabel">来源路径（待刮削目录）</label>' +
      '<div class="row-inline"><input id="pf-source" value="' + esc(p.source || "") + '" placeholder="/片片/未完成"><button class="btn-ghost small" id="pf-source-pick" type="button">浏览</button></div></div>' +
      '<div class="field"><label class="flabel">目标路径（整理后目录，可留空=原地改名）</label>' +
      '<div class="row-inline"><input id="pf-dest" value="' + esc(p.dest || "") + '" placeholder="/片片/完成"><button class="btn-ghost small" id="pf-dest-pick" type="button">浏览</button></div></div>' +
      '<div class="field"><label class="flabel">文件夹重命名模板</label><input id="pf-folder" value="' + esc(p.folderTemplate || "") + '" placeholder="{actor}/{code}  或  {title} ({year})"></div>' +
      '<div class="field"><label class="flabel">文件重命名模板</label><input id="pf-file" value="' + esc(p.fileTemplate || "") + '" placeholder="留空保留原文件名"></div>' +
      '<div class="field"><label class="flabel">要删除的关键词（逗号分隔）</label><input id="pf-words" value="' + esc(p.removeWords || "") + '" placeholder="中文字幕,无码,4K"></div>' +
      '<div class="row-inline">' +
      '<div class="field"><label class="flabel">最小体积 (MB)</label><input id="pf-size" type="number" min="0" value="' + Number(p.minSizeMb || 0) + '"></div>' +
      '<div class="field"><label class="flabel">剧照张数</label><input id="pf-stills" type="number" min="0" max="20" value="' + Number(p.stillsMax ?? 20) + '"></div></div>' +
      '<div class="field"><label class="flabel">视频扩展名（逗号分隔）</label><input id="pf-exts" value="' + esc(p.exts || "") + '" placeholder="mp4,mkv,ts"></div>' +
      '<div class="field chk-row"><label><input id="pf-enabled" type="checkbox"' + (p.enabled === false ? "" : " checked") + '> 启用这条路径</label></div>' +
      '<div class="btn-row"><button class="btn-primary small" id="pf-save" type="button">保存</button></div>';

    const val = (id) => (M.body.querySelector(id) || {}).value || "";
    M.body.querySelector("#pf-source-pick").onclick = () =>
      openDirPicker(val("#pf-driver"), val("#pf-source") || "/", (picked) => { M.body.querySelector("#pf-source").value = picked; });
    M.body.querySelector("#pf-dest-pick").onclick = () =>
      openDirPicker(val("#pf-driver"), val("#pf-dest") || "/", (picked) => { M.body.querySelector("#pf-dest").value = picked; });
    M.body.querySelector("#pf-save").onclick = () => {
      p.kind = val("#pf-kind"); p.driver = val("#pf-driver");
      p.source = val("#pf-source").trim(); p.dest = val("#pf-dest").trim();
      p.folderTemplate = val("#pf-folder"); p.fileTemplate = val("#pf-file");
      p.removeWords = val("#pf-words"); p.minSizeMb = Number(val("#pf-size")) || 0;
      p.stillsMax = Number(val("#pf-stills")) || 0; p.exts = val("#pf-exts");
      p.enabled = !!M.body.querySelector("#pf-enabled").checked;
      M.close(); renderPaths();
    };
  }

  function addPath() {
    cfg.paths.push({
      id: "p" + Date.now(), kind: "av", driver: "115", name: "",
      source: "", dest: "", folderTemplate: "", stillsMax: 20, enabled: true,
    });
    renderPaths();
  }

  /** 网盘授权状态：直接用设置页已授权的账号，刮削不再单独配凭据 */
  async function loadDriveStatus() {
    const out = { v115: null, v139: null, openlist: null };
    await Promise.all([
      api("/api/115/status").then((d) => { out.v115 = Boolean(d.authorized); }).catch(() => { out.v115 = false; }),
      api("/api/drive/139/auth").then((d) => { out.v139 = Boolean(d.configured ?? d.authorized ?? d.ok); }).catch(() => { out.v139 = false; }),
      api("/api/drive/openlist/accounts").then((d) => { out.openlist = (d.Items || d.items || d.accounts || []).length; }).catch(() => { out.openlist = 0; }),
    ]);
    const el = $("sc-drives");
    if (el) {
      const parts = [
        "115 " + (out.v115 ? "已授权" : "未授权"),
        "139 " + (out.v139 ? "已授权" : "未授权"),
        "OpenList " + (out.openlist || 0) + " 个实例",
      ];
      el.textContent = "网盘授权（复用设置页）：" + parts.join(" · ");
      el.className = (out.v115 || out.v139 || out.openlist) ? "hint" : "hint";
    }
    return out;
  }

  async function loadConfig() {
    try {
      const d = await api("/api/scrape/config");
      cfg = {
        paths: d.paths || [], net: d.net || {}, defaults: d.defaults || {},
        sources: d.sources || {}, gh: d.gh || {},
      };
      renderPaths();
      const note = $("sc-run-note");
      if (note) note.textContent = (cfg.sources.tmdb?.configured ? "" : "TMDB 未配置 · ") + (cfg.gh.tokenConfigured ? "可触发" : "缺 GH_TOKEN");
      if (!cfg.gh.tokenConfigured) {
        const st = $("sc-state");
        if (st) st.textContent = "提示：后端缺 GH_TOKEN，无法触发 Actions。请先配置该 secret。";
      }
    } catch (e) {
      const st = $("sc-state");
      if (st) st.textContent = "加载失败：" + e.message;
    }
  }

  async function saveConfig() {
    const st = $("sc-state");
    if (st) st.textContent = "保存中…";
    try {
      await api("/api/scrape/config", { method: "POST", body: JSON.stringify({ patch: { paths: cfg.paths } }) });
      if (st) st.textContent = "已保存 " + cfg.paths.length + " 条路径";
      toast("刮削配置已保存", "ok");
    } catch (e) {
      if (st) st.textContent = "保存失败：" + e.message;
    }
  }

  async function trigger() {
    const st = $("sc-state");
    if (st) st.textContent = "触发中…";
    try {
      const d = await api("/api/scrape/trigger", {
        method: "POST",
        body: JSON.stringify({ kind: "all", dryRun: true, limit: 20 }),
      });
      if (st) st.textContent = "已触发：" + JSON.stringify(d.inputs || {});
      toast("已触发预演", "ok");
      setTimeout(loadRuns, 4000);
    } catch (e) {
      if (st) st.textContent = "触发失败：" + e.message;
    }
  }

  async function loadRuns() {
    const box = $("sc-runs");
    if (!box) return;
    try {
      const d = await api("/api/scrape/runs?limit=5");
      const runs = d.runs || [];
      box.innerHTML = runs.length ? runs.map((r) =>
        '<div class="erow"><div class="e-head"><span class="e-name">#' + esc(r.number) + '</span>' +
        '<span class="estate ' + (r.conclusion === "success" ? "neutral" : r.conclusion ? "warn" : "") + '">' +
        esc(r.status === "completed" ? (r.conclusion || "") : r.status) + '</span></div>' +
        '<div class="e-meta"><span>' + esc(String(r.createdAt || "").slice(0, 16).replace("T", " ")) + '</span>' +
        '<a href="' + esc(r.url || "#") + '" target="_blank" rel="noopener">详情</a></div></div>',
      ).join("") : '<div class="hint">' + esc(d.note || "还没有运行记录") + '</div>';
    } catch (e) {
      box.innerHTML = '<div class="hint">读取失败：' + esc(e.message) + '</div>';
    }
  }

  /* ---------- 刮削记录 ---------- */
  const STATUS_LABEL = {
    all: "全部", pending: "待处理", scraped: "已刮削", moved: "已整理", failed: "失败",
  };
  let curStatus = "all";

  function renderFilter(counts) {
    const box = $("sc-rec-filter");
    if (!box) return;
    const map = {};
    for (const c of counts || []) map[c.status] = c.n;
    const total = Object.values(map).reduce((a, b) => a + b, 0);
    box.innerHTML = Object.keys(STATUS_LABEL).map((k) => {
      const n = k === "all" ? total : (map[k] || 0);
      return '<button type="button" class="chip' + (curStatus === k ? " active" : "") + '" data-st="' + k + '">' +
        STATUS_LABEL[k] + (n ? ' ' + n : "") + '</button>';
    }).join("");
    box.querySelectorAll("[data-st]").forEach((b) => {
      b.onclick = () => { curStatus = b.dataset.st; loadRecords(); };
    });
  }

  async function loadRecords() {
    const box = $("sc-records");
    if (!box) return;
    const q = ($("sc-q") || {}).value || "";
    try {
      const d = await api("/api/scrape/records?status=" + encodeURIComponent(curStatus) +
        "&q=" + encodeURIComponent(q) + "&limit=50");
      renderFilter(d.counts);
      const rows = d.records || [];
      box.innerHTML = rows.length ? rows.map((r) =>
        '<div class="erow">' +
        '<div class="e-head"><span class="e-name">' + esc(r.title || r.src_name || r.code) + '</span>' +
        '<span class="estate ' + (r.status === "failed" ? "warn" : "neutral") + '">' + esc(STATUS_LABEL[r.status] || r.status) + '</span></div>' +
        '<div class="e-meta"><span>' + esc(r.code || "") + (r.year ? " · " + esc(r.year) : "") + '</span>' +
        (r.folder_preview ? '<span title="' + esc(r.folder_preview) + '">→ ' + esc(r.folder_preview) + '</span>' : "") + '</div>' +
        (r.message ? '<div class="e-meta"><span>' + esc(r.message) + '</span></div>' : "") +
        '</div>').join("") : '<div class="hint">' + esc(d.note || "还没有记录（跑一次刮削后这里会出现）") + '</div>';
    } catch (e) {
      box.innerHTML = '<div class="hint">读取失败：' + esc(e.message) + '</div>';
    }
  }

  async function saveKeys() {
    const tmdb = ($("sc-key-tmdb") || {}).value || "";
    const jst = ($("sc-key-javstash") || {}).value || "";
    const patch = {};
    const sources = {};
    if (tmdb.trim()) sources.tmdb = { key: tmdb.trim() };
    if (jst.trim()) sources.javstash = { key: jst.trim() };
    if (!Object.keys(sources).length) return toast("没有要保存的密钥", "err");
    patch.sources = sources;
    try {
      await api("/api/scrape/config", { method: "POST", body: JSON.stringify({ patch }) });
      toast("密钥已保存", "ok");
      if ($("sc-key-tmdb")) $("sc-key-tmdb").value = "";
      if ($("sc-key-javstash")) $("sc-key-javstash").value = "";
      loadConfig();
    } catch (e) { toast(e.message, "err"); }
  }

  window.initScrape = function initScrape() {
    if (!inited) {
      inited = true;
      const bind = (id, fn) => { const el = $(id); if (el) el.onclick = fn; };
      bind("sc-add", addPath);
      bind("sc-save", () => saveConfig());
      bind("sc-run", () => trigger());
      bind("sc-runs-reload", () => loadRuns());
      bind("sc-key-save", () => saveKeys());
      bind("sc-rec-reload", () => loadRecords());
      const q = $("sc-q");
      if (q) q.addEventListener("input", () => { clearTimeout(window.__scQT); window.__scQT = setTimeout(loadRecords, 350); });
    }
    loadConfig();
    loadRuns();
    loadDriveStatus().catch(() => {});
    loadRecords().catch(() => {});
  };
})();
