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
        '<button class="btn-ghost small" data-pick="' + i + '" type="button">选目录</button>' +
        '<button class="btn-danger small" data-del="' + i + '" type="button">删除</button></div>' +
        '</div>';
    }).join("") : '<div class="hint">还没有刮削路径。点「+ 添加路径」选一个待刮削目录。</div>';

    box.querySelectorAll("[data-del]").forEach((b) => {
      b.onclick = () => { cfg.paths.splice(Number(b.dataset.del), 1); renderPaths(); };
    });
    box.querySelectorAll("[data-pick]").forEach((b) => {
      b.onclick = () => pickDirs(Number(b.dataset.pick)).catch((e) => toast(e.message, "err"));
    });
  }

  /** 选目录：复用现有的网盘浏览接口 */
  async function browse(driver, path) {
    const q = encodeURIComponent(path || "/");
    if (driver === "115") {
      const d = await api("/api/115/browse?cid=" + encodeURIComponent(path === "/" ? "0" : path));
      return (d.entries || []).filter((e) => e.isDir).map((e) => ({ name: e.name, path: e.name }));
    }
    const url = driver === "139" ? "/api/drive/139/browse?path=" : "/api/drive/openlist/browse?path=";
    const d = await api(url + q);
    return (d.entries || d.items || []).filter((e) => e.isDir).map((e) => ({ name: e.name, path: e.name }));
  }

  async function pickDirs(i) {
    const p = cfg.paths[i];
    const driver = p.driver;
    let cur = "/";
    const stack = [];
    for (;;) {
      let list = [];
      try { list = await browse(driver, cur); } catch (e) { toast("列目录失败：" + e.message, "err"); return; }
      const opts = list.map((x, k) => (k + 1) + ". " + x.name).join("\n");
      const ans = prompt(
        "当前目录：" + cur + "\n\n输入序号进入子目录；直接输入完整路径可设为源目录；留空取消。\n\n" + opts,
        "",
      );
      if (ans === null || ans === "") return;
      const n = Number(ans);
      if (Number.isFinite(n) && n >= 1 && n <= list.length) {
        const child = list[n - 1];
        stack.push(child.name);
        cur = cur === "/" ? "/" + child.name : cur + "/" + child.name;
        const useIt = confirm("把 " + cur + " 设为这条路径的源目录？\n\n确定 = 选它；取消 = 继续进入子目录");
        if (useIt) { p.source = cur; renderPaths(); return; }
        continue;
      }
      if (ans.startsWith("/")) { p.source = ans.trim(); renderPaths(); return; }
      toast("没看懂输入：" + ans, "err");
      return;
    }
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
    }
    loadConfig();
    loadRuns();
    loadDriveStatus().catch(() => {});
  };
})();
