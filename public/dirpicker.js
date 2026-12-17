/* ============================================================
   DirPicker · 统一目录选择弹层（app.js / scrape.js 共用）
   - 移动优先：底部抽屉 / 桌面居中卡片
   - 文件夹 2 列网格（≥600px 3 列），大字号、大触控区，不再一行一个挤在一起
   - 面包屑可点击回上级；「上一级」「选当前目录」固定在底部
   - 支持可选「新建文件夹」（opts.mkdir）
   用法：
     DirPicker.open({
       title, driverLabel, startPath, startCid,
       fetchDir: async (path, cid) => ({ entries: [{ name, path, cid }] }),
       onPick: (path, cid) => {},        // 选定当前目录（会自动关闭）
       mkdir: async (curPath, name) => {}, // 可选：新建文件夹后自动刷新
     })
   ============================================================ */
(function () {
  const esc = (v) => String(v == null ? "" : v).replace(/[&<>"']/g, (c) => (
    { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]
  ));
  const FOLDER_ICO = '<svg class="ico" aria-hidden="true"><use href="#i-folder"/></svg>';

  function open(opts) {
    opts = opts || {};
    if (typeof opts.fetchDir !== "function") throw new Error("DirPicker: 缺少 fetchDir");
    const title = opts.title || "选择目录";
    const pickLabel = opts.pickLabel || "选择当前目录";
    const mkdir = typeof opts.mkdir === "function" ? opts.mkdir : null;

    // trail：每一级 { name, path, cid }；根节点显示 "/"
    const trail = [{ name: "/", path: "", cid: "0" }];
    (function initTrail() {
      const sp = String(opts.startPath || "");
      if (sp && sp !== "/") {
        const lead = sp.startsWith("/") ? "/" : "";
        const parts = sp.split("/").filter(Boolean);
        parts.forEach((name, i) => {
          const isLast = i === parts.length - 1;
          trail.push({
            name,
            path: lead + parts.slice(0, i + 1).join("/"),
            cid: isLast ? String(opts.startCid || "") : "",
          });
        });
      }
    })();
    // 115 这类 cid 模式：根 path "/"、起始 cid 由调用方给（名字未知时显示 cid）
    if (opts.startCid && String(opts.startCid) !== "0" && trail.length === 1) {
      trail[0] = { name: String(opts.startCid), path: "", cid: String(opts.startCid) };
    }

    let entries = [];
    let loading = false;
    let error = "";
    let reqSeq = 0;
    let mkdirOpen = false;
    let mkdirBusy = false;

    const overlay = document.createElement("div");
    overlay.className = "dp-overlay";
    overlay.innerHTML =
      '<div class="dp-panel" role="dialog" aria-modal="true" aria-label="' + esc(title) + '">' +
        '<div class="dp-head">' +
          '<div class="dp-title">' + esc(title) + '</div>' +
          (opts.driverLabel ? '<span class="dp-tag">' + esc(opts.driverLabel) + '</span>' : "") +
          (mkdir ? '<button class="btn-ghost small" type="button" data-dp-new>＋ 新建</button>' : "") +
          '<button class="btn-ghost small" type="button" data-dp-close>关闭</button>' +
        '</div>' +
        '<div class="dp-crumbs" data-dp-crumbs></div>' +
        (mkdir
          ? '<div class="dp-mkdir hidden" data-dp-mkdir>' +
              '<input type="text" placeholder="新文件夹名称" autocomplete="off" data-dp-mkdir-in>' +
              '<button class="btn-primary small" type="button" data-dp-mkdir-go>创建</button>' +
            '</div>'
          : "") +
        '<div class="dp-scroll" data-dp-scroll><div data-dp-list></div></div>' +
        '<div class="dp-foot">' +
          '<button class="btn-ghost" type="button" data-dp-up>← 上一级</button>' +
          '<span class="dp-spacer"></span>' +
          '<button class="btn-primary" type="button" data-dp-ok>' + esc(pickLabel) + '</button>' +
        '</div>' +
      '</div>';
    document.body.appendChild(overlay);

    const crumbsEl = overlay.querySelector("[data-dp-crumbs]");
    const scrollEl = overlay.querySelector("[data-dp-scroll]");
    const listEl = overlay.querySelector("[data-dp-list]");
    const upBtn = overlay.querySelector("[data-dp-up]");
    const okBtn = overlay.querySelector("[data-dp-ok]");
    const mkdirBox = overlay.querySelector("[data-dp-mkdir]");
    const mkdirIn = overlay.querySelector("[data-dp-mkdir-in]");

    const cur = () => trail[trail.length - 1];

    function onKey(e) {
      if (e.key === "Escape") { e.preventDefault(); close(); }
    }
    function close() {
      document.removeEventListener("keydown", onKey);
      overlay.remove();
      if (typeof opts.onClose === "function") { try { opts.onClose(); } catch { /* ignore */ } }
    }
    document.addEventListener("keydown", onKey);
    overlay.addEventListener("click", (e) => { if (e.target === overlay) close(); });
    overlay.querySelector("[data-dp-close]").addEventListener("click", close);

    function goTo(i) {
      if (i < 0 || i >= trail.length || i === trail.length - 1) return;
      trail.length = i + 1;
      load();
    }
    upBtn.addEventListener("click", () => { if (trail.length > 1) { trail.pop(); load(); } });
    okBtn.addEventListener("click", () => {
      const c = cur();
      try { opts.onPick(c.path || "/", c.cid || ""); } finally { close(); }
    });

    function renderCrumbs() {
      crumbsEl.innerHTML = trail.map((t, i) =>
        (i ? '<span class="dp-sep" aria-hidden="true">›</span>' : "") +
        '<button class="dp-crumb' + (i === trail.length - 1 ? " active" : "") + '" type="button" data-dp-crumb="' + i + '">' +
        esc(t.name || "/") + '</button>').join("");
      // 面包屑滚到最右，当前目录始终可见
      crumbsEl.scrollLeft = crumbsEl.scrollWidth;
    }

    function renderList() {
      if (loading) { listEl.innerHTML = '<div class="dp-note">加载中…</div>'; return; }
      if (error) { listEl.innerHTML = '<div class="dp-note bad">列目录失败：' + esc(error) + '</div>'; return; }
      if (!entries.length) { listEl.innerHTML = '<div class="dp-note">这里没有子文件夹</div>'; return; }
      listEl.innerHTML = '<div class="dp-grid">' + entries.map((e, i) =>
        '<button class="dp-tile" type="button" data-dp-enter="' + i + '">' +
          '<span class="dp-ico">' + FOLDER_ICO + '</span>' +
          '<span class="dp-name">' + esc(e.name) + '</span>' +
          '<span class="dp-chev" aria-hidden="true">›</span>' +
        '</button>').join("") + '</div>';
    }

    function renderChrome() {
      renderCrumbs();
      renderList();
      upBtn.disabled = trail.length <= 1;
      if (mkdirBox) mkdirBox.classList.toggle("hidden", !mkdirOpen);
    }

    async function load() {
      const my = ++reqSeq;
      loading = true; error = ""; entries = [];
      renderChrome();
      scrollEl.scrollTop = 0;
      try {
        const c = cur();
        const res = await opts.fetchDir(c.path || "/", c.cid || "0");
        if (my !== reqSeq) return;
        entries = Array.isArray(res && res.entries) ? res.entries.filter((x) => x && x.name) : [];
      } catch (e) {
        if (my !== reqSeq) return;
        error = (e && e.message) || String(e);
        entries = [];
      }
      loading = false;
      renderChrome();
    }

    crumbsEl.addEventListener("click", (e) => {
      const el = e.target.closest("[data-dp-crumb]");
      if (el) goTo(Number(el.dataset.dpCrumb));
    });
    listEl.addEventListener("click", (e) => {
      const el = e.target.closest("[data-dp-enter]");
      if (!el) return;
      const item = entries[Number(el.dataset.dpEnter)];
      if (!item) return;
      const c = cur();
      const base = String(c.path || "").replace(/\/+$/, "");
      const p = item.path != null ? String(item.path) : (base + "/" + item.name);
      trail.push({ name: item.name, path: p, cid: item.cid != null ? String(item.cid) : "" });
      load();
    });

    if (mkdir) {
      const newBtn = overlay.querySelector("[data-dp-new]");
      const goBtn = overlay.querySelector("[data-dp-mkdir-go]");
      newBtn.addEventListener("click", () => {
        mkdirOpen = !mkdirOpen;
        renderChrome();
        if (mkdirOpen && mkdirIn) setTimeout(() => mkdirIn.focus(), 30);
      });
      const doMkdir = async () => {
        if (mkdirBusy) return;
        const nm = String((mkdirIn && mkdirIn.value) || "").trim();
        if (!nm) { if (mkdirIn) mkdirIn.focus(); return; }
        mkdirBusy = true;
        if (goBtn) goBtn.disabled = true;
        try {
          await mkdir(cur().path || "", nm);
          if (mkdirIn) mkdirIn.value = "";
          mkdirOpen = false;
          mkdirBusy = false;
          if (goBtn) goBtn.disabled = false;
          await load();   // 重新列当前目录
          return;
        } catch (e) {
          loading = false;
          error = "新建失败：" + ((e && e.message) || String(e));
          mkdirOpen = false;
          renderChrome();
        }
        mkdirBusy = false;
        if (goBtn) goBtn.disabled = false;
      };
      goBtn.addEventListener("click", doMkdir);
      if (mkdirIn) mkdirIn.addEventListener("keydown", (e) => {
        if (e.key === "Enter") { e.preventDefault(); doMkdir(); }
      });
    }

    renderChrome();
    load();
  }

  window.DirPicker = { open };
})();
