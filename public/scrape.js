/**
 * 刮削模块（独立子模块）：四类分区，各自字段与数据源不同
 * 影视(movie/tv) → TMDB；日系(av) → JavStash；欧美(west) → StashDB + TPDB
 */
(function () {
  const TOKEN_KEY = "cfem_token";

  // 每类的字段集合与数据源
  // 前端分区：影视（电影+剧集）合一，刮削逻辑仍按 kind 区分
  const GROUPS = [
    { id: "video", label: "影视（电影 / 剧集）", icon: "i-movie", kinds: ["movie", "tv"], sources: ["tmdb"],
      fields: ["kindPick", "organizeMethod", "source", "dest", "folderTemplate", "fileTemplate", "secondary", "categoryRules", "minSize", "generateStrm", "cleanupSource"] },
    { id: "av", label: "日系 AV", icon: "i-user", kinds: ["av"], sources: ["javstash", "javdb", "jav8", "jav50", "hbook", "metatube"],
      fields: ["organizeMethod", "source", "dest", "naming", "removeWords", "minSize", "exts", "stills", "skipNoAvatar", "generateStrm", "cleanupSource", "isVr", "actorSets"] },
    { id: "west", label: "欧美", icon: "i-user", kinds: ["west"], sources: ["stashdb", "tpdb", "translate"],
      fields: ["organizeMethod", "source", "dest", "naming", "removeWords", "minSize", "exts", "skipNoAvatar", "generateStrm", "cleanupSource", "actorSets"] },
  ];

  const FIELD = {
    source:        { label: "来源路径（待刮削）", type: "dir", ph: "/片片/未完成" },
    dest:          { label: "目标路径（整理后，可留空）", type: "dir", ph: "/片片/完成" },
    naming:        { label: "命名模板（可用 / 分层）", type: "text", ph: "默认 {resolution}/{actors}/{code}（欧美 code 为「片商-日期」）" },
    folderTemplate: { label: "目录命名模板（影视）", type: "text", ph: "留空 = {title} ({year})；也支持 {genre} 等变量与 / 分层" },
    fileTemplate:   { label: "文件命名模板（影视）", type: "text", ph: "留空 = 电影 {title} ({year})；剧集 {title} - {season_episode} - 第 {episode_number} 集" },
    secondary:      { label: "按类型建二级目录（影视）", type: "bool" },
    categoryRules:  { label: "二级分类规则（影视）", type: "area", ph: "每行一条：名称: 流派ID | 语言,国家\n例：\n动画: 16\n日本动画: 16 | ja\n其他: *" },
    removeWords:   { label: "要删除的关键词", type: "text", ph: "中文字幕,无码,4K" },
    minSize:       { label: "最小体积 (MB)", type: "num", ph: "100" },
    exts:          { label: "视频扩展名", type: "text", ph: "mp4,mkv,ts（留空=默认）" },
    stills:        { label: "剧照张数", type: "num", ph: "0-20" },
    skipNoAvatar:  { label: "过滤无头像演员", type: "bool" },
    cleanupSource: { label: "整理后清理无视频的源目录", type: "bool" },
    isVr: { label: "VR 路径（封面走官网/DMM兜底，不做 fanart 裁剪）", type: "bool" },
    actorSets: { label: "生成演员合集（共演 + 每个演员一个合集）", type: "bool" },
    generateStrm: { label: "同步生成 strm（免去整库 strm 同步）", type: "bool" },
    kindPick:      { label: "媒体类型", type: "select", options: [
      { v: "movie", t: "电影" },
      { v: "tv", t: "剧集" },
    ] },
    organizeMethod: { label: "整理方式", type: "select", options: [
      { v: "move", t: "移动（源文件删除）" },
      { v: "copy", t: "复制（保留源文件）" },
    ] },
  };
  const SOURCE_LABEL = { tmdb: "TMDB", javstash: "JavStash", javdb: "JavDB", jav8: "Jav8", stashdb: "StashDB", tpdb: "TPDB", metatube: "MetaTube", translate: "DeepL 翻译" };
  // 每个数据源的配置项：fields=输入框；toggle=是否显示启用开关；defaultOn=默认启用
  const SOURCE_SPEC = {
    tmdb: { fields: { key: { label: "API Key", ph: "TMDB API Key" } } },
    javstash: { fields: { key: { label: "API Key", ph: "JavStash / stash-box API Key" } } },
    javdb: { fields: { cookie: { label: "Cookie（可选）", ph: "不填也会尝试；被 Cloudflare 拦时再填" } }, toggle: true, defaultOn: true },
    jav8: { fields: {}, toggle: true, defaultOn: true, note: "固定地址 jav8.me，无需配置" },
    hbook: { fields: {}, toggle: true, defaultOn: true, note: "hbook.tv 中文标题/简介兜底（人工翻译）" },
    jav50: { fields: {}, toggle: true, defaultOn: true, note: "jav50.com 中文标题 + 中文字幕直链（覆盖 SONE/START/VR，无需验证码）" },
    metatube: { fields: { server: { label: "服务器地址", ph: "https://metatube.example.com" } }, toggle: true, defaultOn: false },
    // endpoint 类字段平时用内置默认地址，不渲染输入框（避免一排空框）；保存时保留已存值
    stashdb: { fields: { key: { label: "API Key", ph: "stash-box API Key" }, endpoint: { label: "服务地址", ph: "https://stashdb.org/graphql", hidden: true } } },
    tpdb: { fields: { key: { label: "API Key", ph: "TPDB API Key" }, endpoint: { label: "服务地址", ph: "", hidden: true } } },
    translate: { fields: {
      key: { label: "DeepL API Key", ph: "DeepL-Auth-Key（:fx 结尾为免费版）" },
      target: { label: "目标语言", ph: "zh（默认简体中文）" }
    }, toggle: true, defaultOn: false, note: "开启后把标题/简介/标签批量翻成中文（一次 API 翻多条）；默认关闭" },
  };
  const DRIVERS = [
    { v: "115", label: "115" },
    { v: "139", label: "移动云盘 139" },
    { v: "openlist", label: "OpenList" },
  ];

  // 与 index.html 的 window.APP_VERSION 同源：诊断信息里的版本 = 缓存版本
  const BUILD = (typeof window !== "undefined" && window.APP_VERSION) || "20261213a";
  let cfg = { paths: [], sources: {}, gh: {} };
  let inited = false;
  let lastActed = 0;           // 最近一次「动作真的跑起来了」的时间戳（点按自检用）

  const $ = (id) => document.getElementById(id);
  const esc = (v) => String(v == null ? "" : v)
    .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;").replace(/'/g, "&#39;");
  // 自定义 toast 兜底：主脚本没挂 window.toast（旧版本/加载失败）时也不能「点了没反应」
  function toast(m, k) {
    if (typeof window.toast === "function") { window.toast(m, k); return; }
    let el = document.getElementById("sc-toast");
    if (!el) {
      el = document.createElement("div");
      el.id = "sc-toast";
      el.className = "toast";
      document.body.appendChild(el);
    }
    el.textContent = String(m == null ? "" : m);
    el.className = "toast show " + (k === "err" ? "err" : k === "ok" ? "ok" : "");
    clearTimeout(toast._t);
    toast._t = setTimeout(() => { el.className = "toast"; }, 4000);
  }

  /** 任何点按里的异常都必须可见：写进状态行 + toast + 控制台，绝不静默 */
  function reportErr(err) {
    const msg = (err && err.message) || String(err);
    const st = $("sc-state");
    if (st) st.textContent = "出错了：" + msg;
    toast("出错了：" + msg, "err");
    try { console.error(err); } catch { /* ignore */ }
  }

  /**
   * 统一「点按」派发。
   *
   * 背景：手机上实测到「事件明明打在按钮上（elementFromPoint 也命中同一个按钮），
   * 但绑在容器上的 pointerup / click 监听器收不到」，即事件在从 document 往下的
   * 传播途中被截断（<details>/<summary> 等原生交互行为最可疑）。
   *
   * 对策：所有点按都注册到全局表里，由 document 的捕获阶段统一派发。
   * 捕获阶段从 document 开始，任何中间元素都拦不住；触摸走 touchstart/touchmove/touchend，
   * 桌面走 mousedown/mouseup，两者用 350ms 去重，不会重复触发。
   */
  // 能触发「动作」的元素：点按判定只认这些，避免误触空白/输入框
  const ACT_SEL = "[data-edit],[data-runone],[data-del],[data-add],[data-edit-rec],[data-st]," +
    "#sc-run,#sc-sources,#sc-rec-reload";

  const WATCHERS = [];        // [{ el, fn }] 逆序匹配：最后注册的最具体
  let watcherReady = false;
  let lastFiredAt = 0;
  const tapLog = [];          // 诊断用：最近几次点按判定过程
  let seenCount = 0;          // 收到的点按次数
  let claimedCount = 0;       // 真的触发动作的次数
  let lastTargetDesc = "";

  // 调试状态行默认关闭；排查点按问题时访问 #diag 或在控制台执行
  // localStorage.setItem('sc_diag','1') 再刷新即可看到
  const DIAG_ON = (() => {
    try {
      return location.hash.indexOf("diag") >= 0 || localStorage.getItem("sc_diag") === "1";
    } catch { return false; }
  })();

  /** 页面上的实时状态行（仅调试开关打开时显示） */
  function updateDiag(prefix) {
    if (!DIAG_ON) return;
    let el = document.getElementById("sc-diag");
    if (!el) {
      el = document.createElement("p");
      el.id = "sc-diag";
      el.className = "hint";
      el.style.cssText = "font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:12px;opacity:.85";
      const st = $("sc-state");
      if (st && st.parentNode) st.parentNode.insertBefore(el, st.nextSibling);
      else document.body.appendChild(el);
    }
    el.textContent = (prefix ? prefix + " · " : "") + "[" + BUILD + "] 点按 " + seenCount +
      " / 命中 " + claimedCount + " · 注册 " + WATCHERS.length +
      (lastTargetDesc ? " · 最近 " + lastTargetDesc : "");
  }

  function logTap(msg) {
    tapLog.push(msg);
    if (tapLog.length > 8) tapLog.shift();
  }

  function wireTap(el, handler) {
    if (!el || typeof handler !== "function") return;
    WATCHERS.push({ el, fn: handler });
    // 双保险：元素自身的原生 click（桌面端一直靠它工作）。
    // 与捕获派发共用 lastFiredAt 去重，所以不会跑两遍；这样即使捕获派发在
    // 某些内核上没生效，原生点击仍然能触发动作。
    if (!el.__scClick) {
      el.__scClick = true;
      el.addEventListener("click", (e) => {
        if (Date.now() - lastFiredAt < 150) return;
        dispatchTap(e.target, e.clientX, e.clientY, "原生点击");
      });
    }
    if (WATCHERS.length > 240) {
      for (let i = WATCHERS.length - 1; i >= 0; i -= 1) {
        const e2 = WATCHERS[i].el;
        if (!e2 || e2.isConnected === false) WATCHERS.splice(i, 1);
      }
    }
    installWatcher();
  }

  /** 找到命中元素对应的已注册处理函数并执行（所有判定路径最终都走这里） */
  function dispatchTap(targetEl, x, y, from) {
    if (!targetEl || typeof targetEl.closest !== "function") { logTap(from + ":无目标"); return false; }
    const now = Date.now();
    // 只挡「同一次手势的重复派发」：真正的双保险是 consumed 标记与 noMouse()；
    // 窗口留小一点，免得连点两个不同按钮时第二次被吃掉。
    if (now - lastFiredAt < 150) { logTap(from + ":去重"); return false; }
    // 同一个容器上可能注册了多个不同属性的处理函数（data-add / data-edit / …），
    // 必须全部试一遍：后注册的（更具体）优先，谁先认领谁执行。
    const matched = [];
    for (let i = WATCHERS.length - 1; i >= 0; i -= 1) {
      const w = WATCHERS[i];
      if (w.el === targetEl || (w.el.contains && w.el.contains(targetEl))) matched.push(w);
    }
    if (!matched.length) { logTap(from + ":未注册"); return false; }
    lastFiredAt = now;
    const ev = {
      target: targetEl,
      clientX: x || 0,
      clientY: y || 0,
      preventDefault() {},
      stopPropagation() {},
    };
    for (const w of matched) {
      try {
        const r = w.fn(ev);
        if (r && typeof r.catch === "function") r.catch(reportErr);
        if (r) { logTap(from + ":执行"); lastActed = Date.now(); claimedCount += 1; updateDiag(); return true; }
      } catch (err) { reportErr(err); return false; }
    }
    logTap(from + ":无人认领");
    return false;
  }

  function installWatcher() {
    if (watcherReady) return;
    watcherReady = true;

    /* 手机拇指落点会漂移十几像素，浏览器也常因此不派发 click；
       主路径不等抬手：pointerdown 命中动作元素后 160ms 内没有明显滑动就直接执行。 */
    const SLOP = 26;
    let startEl = null, sx = 0, sy = 0, moved = false, holdTimer = 0;
    let consumed = false;      // 本次手势已经执行过动作，抬手不再重复执行
    let lastTouchAt = 0;       // 触摸之后浏览器会补发一套鼠标事件，800ms 内忽略它们

    const clearHold = () => { if (holdTimer) { clearTimeout(holdTimer); holdTimer = 0; } };
    const begin = (x, y, target) => {
      clearHold();
      startEl = target || null; sx = x || 0; sy = y || 0; moved = false; consumed = false;
      seenCount += 1;
      lastTargetDesc = describeEl(target);
      updateDiag();
    };
    const move = (x, y) => {
      if (!startEl) return;
      if (Math.abs((x || 0) - sx) > SLOP || Math.abs((y || 0) - sy) > SLOP) {
        if (!moved) logTap("滑动取消");
        moved = true;
        clearHold();
      }
    };
    const finish = (x, y) => {
      const t = startEl;
      startEl = null;
      clearHold();
      if (!t || moved || consumed) return;
      dispatchTap(t, x, y, "抬手");
    };

    document.addEventListener("pointerdown", (e) => {
      const t = e.target;
      begin(e.clientX, e.clientY, t);
      if (!t || !t.closest) return;
      const act = t.closest(ACT_SEL);
      if (!act) return;
      const x = e.clientX || 0, y = e.clientY || 0;
      holdTimer = setTimeout(() => {
        holdTimer = 0;
        if (moved || consumed) return;   // 已经滑动了就不算点按
        // 复核手指仍落在原控件上：长按复制/选中文本时 elementFromPoint 会变，
        // 不能只靠 moved（原地长按 500ms 也会被当成点击触发删除/刮削）
        const under = typeof document.elementFromPoint === "function"
          ? document.elementFromPoint(x, y) : null;
        if (under && under !== act && !act.contains(under) && !under.contains(act)) return;
        if (dispatchTap(act, x, y, "保持")) consumed = true;
      }, 500);   // 160ms 太短：手指在按钮上开始滚动列表时会被误判成点按
    }, true);
    document.addEventListener("pointermove", (e) => move(e.clientX, e.clientY), true);
    document.addEventListener("pointerup", (e) => finish(e.clientX, e.clientY), true);
    document.addEventListener("pointercancel", () => { clearHold(); startEl = null; }, true);

    document.addEventListener("touchstart", (e) => {
      lastTouchAt = Date.now();
      const p = e.touches && e.touches[0];
      if (p && !startEl) begin(p.clientX, p.clientY, e.target);
    }, { capture: true, passive: true });
    document.addEventListener("touchmove", (e) => {
      const p = e.touches && e.touches[0];
      if (p) move(p.clientX, p.clientY);
    }, { capture: true, passive: true });
    document.addEventListener("touchend", (e) => {
      lastTouchAt = Date.now();
      const p = (e.changedTouches && e.changedTouches[0]) || null;
      if (startEl) finish(p ? p.clientX : 0, p ? p.clientY : 0);
    }, true);
    document.addEventListener("touchcancel", () => { clearHold(); startEl = null; }, true);

    const noMouse = () => Date.now() - lastTouchAt < 800;
    document.addEventListener("mousedown", (e) => { if (!noMouse()) begin(e.clientX, e.clientY, e.target); }, true);
    document.addEventListener("mousemove", (e) => { if (!noMouse() && startEl) move(e.clientX, e.clientY); }, true);
    document.addEventListener("mouseup", (e) => { if (!noMouse() && startEl) finish(e.clientX, e.clientY); }, true);
  }

  /** 单个元素点按：直接认领（返回 true 表示已处理） */
  const onTap = (el, fn) => wireTap(el, (e) => { const r = fn(e); return r || true; });

  /** 容器内事件委托：[attr] 元素被点时回调 fn(el, ev)，重渲染后依然有效 */
  function onTapBox(box, attr, fn) {
    if (!box) return;
    wireTap(box, (e) => {
      const t = e.target;
      const el = t && t.closest ? t.closest("[" + attr + "]") : null;
      if (!el || !box.contains(el)) return undefined;   // 不是我的属性，让别的处理函数认领
      return fn(el, e) || true;
    });
  }

  /* ---------- 点按自检：只在「点了却没生效」时把真相写到状态行 ---------- */
  function describeEl(el) {
    if (!el || !el.tagName) return String(el == null ? "(空)" : el);
    let s = el.tagName.toLowerCase();
    if (el.id) s += "#" + el.id;
    const cls = String(el.className || "").trim().split(/\s+/).filter(Boolean).slice(0, 2);
    if (cls.length) s += "." + cls.join(".");
    for (const a of Array.from(el.attributes || [])) {
      if (a.name.indexOf("data-") === 0) { s += "[" + a.name.slice(5) + "=" + a.value + "]"; break; }
    }
    const txt = String(el.textContent || "").replace(/\s+/g, "").slice(0, 6);
    return s + (txt ? "「" + txt + "」" : "");
  }

  /**
   * 手机上「刮削模块里按钮点了没反应」的自检。
   * 只在点按没有产生任何动作时说话，判断三件事：
   *   1) 事件是不是根本没落到刮削区（被别的元素挡住）
   *   2) 落到了按钮上但动作没跑（事件链缺 click / 被吞）
   *   3) elementFromPoint 命中谁（挡板现形）
   */
  function installTapWatch() {
    const sec = document.querySelector('section[data-page="scrape"]');
    if (!sec) return;
    const evs = [];
    document.addEventListener("pointerdown", () => { evs.length = 0; evs.push("down"); }, true);
    document.addEventListener("pointercancel", () => { evs.push("cancel"); }, true);
    document.addEventListener("click", () => { evs.push("click"); }, true);
    document.addEventListener("pointerup", (e) => {
      evs.push("up");
      const x = e.clientX || 0, y = e.clientY || 0;
      let r;
      try { r = sec.getBoundingClientRect(); } catch { return; }
      if (!r.width || x < r.left || x > r.right || y < r.top || y > r.bottom) return;
      const t = e.target;
      const inside = !!(t && sec.contains(t));
      const inModal = !!(t && t.closest && t.closest(".modal"));
      const isAct = !!(t && t.closest && t.closest(ACT_SEL));
      // 只对「本来就该有动作的元素」自检：
      // 空白处、表单字段、弹层背景板（点它关闭弹层是正常行为）都不该报错
      if (!isAct) {
        if (inside || inModal) return;
        // 落在刮削区之外、又不是弹层 —— 才说明有东西挡住/根本不是这页
      }
      const seen = evs.join(">");
      const mark = lastActed;
      setTimeout(() => {
        if (lastActed !== mark) return;          // 动作跑起来了，正常
        let hit = null;
        try { hit = document.elementFromPoint(x, y); } catch { /* ignore */ }
        const trail = tapLog.length ? "；判定 " + tapLog.join("→") : "；判定（空：派发入口都没进）";
        const modalOpen = document.querySelectorAll(".modal:not(#modal-root)").length;
        const msg = !inside
          ? "[" + BUILD + "] 点按没打到按钮：落到了 " + describeEl(t) + "；命中 " + describeEl(hit) + trail
          : "[" + BUILD + "] 点到了 " + describeEl(t) + " 却没触发动作；事件 " + seen + "；命中 " + describeEl(hit) + trail + "；弹层 " + modalOpen;
        // 只在控制台留痕：面板上不再显示这类点按诊断（会长期占着状态行）
        try { console.warn("[scrape tap]", msg); } catch { /* ignore */ }
      }, 700);
    }, true);
    updateDiag("模块就绪");
  }

  async function api(path, opts) {
    if (typeof window.japi === "function") return window.japi(path, opts || {});
    // 这是 app.js 未加载时的兜底路径，不能用 app.js 里的 TOKEN_KEY 常量（那时它不存在）
    const t = localStorage.getItem("cfem_token") || "";
    const r = await fetch(path, Object.assign({}, opts, {
      headers: Object.assign({ "Content-Type": "application/json" }, t ? { Authorization: "Bearer " + t } : {}, (opts && opts.headers) || {}),
    }));
    const text = await r.text();
    let d = null; try { d = JSON.parse(text); } catch { /* ignore */ }
    if (!r.ok) throw new Error((d && (d.error || d.message)) || "HTTP " + r.status);
    return d;
  }

  /* ---------- 弹窗 ---------- */
  function makeModal(title) {
    const wrap = document.createElement("div");
    wrap.className = "modal";
    // 贴顶 + 外层滚动。手机上「布局视口 ≠ 可视视口」（缩放 / WebView）时，
    // inset:0 + align-items:flex-end 会把弹层推到可视区之外——用户看着像「没反应」。
    wrap.style.cssText = "position:fixed;top:0;left:0;right:0;bottom:0;z-index:1000;display:block;" +
      "background:rgba(0,0,0,.62);overflow-y:auto;padding:8px 8px calc(8px + env(safe-area-inset-bottom,0px))";
    wrap.innerHTML = '<div class="modal-box"><div class="modal-head"><b>' + esc(title) + '</b>' +
      '<button class="btn-ghost small" type="button" data-x>关闭</button></div><div class="modal-content"></div></div>';
    document.body.appendChild(wrap);

    // 关键：把遮罩锚到「可视视口」而不是布局视口，弹层就一定能出现在屏幕上
    const vv = window.visualViewport || null;
    const fit = () => {
      if (!vv) return;
      wrap.style.top = (vv.offsetTop || 0) + "px";
      wrap.style.left = (vv.offsetLeft || 0) + "px";
      wrap.style.width = vv.width + "px";
      wrap.style.height = vv.height + "px";
      wrap.style.right = "auto";
      wrap.style.bottom = "auto";
    };
    fit();
    if (vv) {
      vv.addEventListener("resize", fit);
      vv.addEventListener("scroll", fit);
    }
    wrap.scrollTop = 0;
    const close = () => {
      if (vv) { vv.removeEventListener("resize", fit); vv.removeEventListener("scroll", fit); }
      wrap.remove();
    };
    onTap(wrap, (e) => { if (e.target === wrap) close(); });
    onTap(wrap.querySelector("[data-x]"), close);
    return { body: wrap.querySelector(".modal-content"), close };
  }

  /* ---------- 目录浏览（刮削自己的接口） ---------- */
  async function listDirs(driver, cur) {
    const d = await api("/api/scrape/browse?driver=" + encodeURIComponent(driver) +
      "&path=" + encodeURIComponent(cur.path || "/") + "&cid=" + encodeURIComponent(cur.cid || "0"));
    if (d.error) throw new Error(d.error);
    return (d.entries || []).map((e) => ({
      name: e.name,
      next: { path: e.path || ((cur.path === "/" ? "" : cur.path) + "/" + e.name), cid: e.cid || e.id || e.fid || "" },
    }));
  }

  function openDirPicker(driver, startPath, onPick) {
    const M = makeModal("选择目录 · " + driver);
    const cur = { path: startPath || "/", cid: startPath || "0" };
    const crumb = [cur.path];
    async function render() {
      M.body.innerHTML = '<div class="hint" id="dp-path">' + esc(crumb.join("")) + '</div>' +
        '<div id="dp-list" class="entity-list">加载中…</div>' +
        '<div class="btn-row" style="margin-top:var(--s3)">' +
        '<button class="btn-ghost small" id="dp-up" type="button">上一级</button>' +
        '<button class="btn-primary small" id="dp-ok" type="button">选这个目录</button></div>';
      onTap(M.body.querySelector("#dp-ok"), () => { M.close(); onPick(cur.path === "/" ? "/" : crumb.join("")); });
      onTap(M.body.querySelector("#dp-up"), () => {
        if (crumb.length <= 1) return;
        crumb.pop(); cur.path = crumb.join("") || "/"; cur.cid = cur.path === "/" ? "0" : cur.path; render();
      });
      try {
        const items = await listDirs(driver, cur);
        const box = M.body.querySelector("#dp-list");
        box.innerHTML = items.length ? items.map((x, i) =>
          '<button class="erow sc-diritem" data-i="' + i + '" type="button">' +
          '<svg class="ico"><use href="#i-folder"/></svg> ' + esc(x.name) + '</button>').join("")
          : '<div class="hint">（没有子目录）</div>';
        onTapBox(box, "data-i", (b) => {
          const x = items[Number(b.dataset.i)];
          if (!x) return;
          crumb.push("/" + x.name); cur.path = crumb.join("");
          cur.cid = x.next.cid || cur.path; render();
        });
      } catch (e) {
        M.body.querySelector("#dp-list").innerHTML = '<div class="hint">列目录失败：' + esc(e.message) + '</div>';
      }
    }
    render();
  }

  /* ---------- 路径编辑（按类型出字段） ---------- */
  function editPath(kinds, idx, group, isNew = false) {
    const p = cfg.paths[idx];
    // 新建路径先 push 占位；若用户关闭弹层没保存（source 仍为空），回滚掉这条假路径，
    // 否则界面上会残留一条永远不会被保存的空行
    let committed = !isNew;
    const meta = { fields: group.fields, label: group.label };
    const M = makeModal(meta.label + " · 刮削路径");
    const baseClose = M.close;
    M.close = () => {
      if (!committed && !p.source) {
        const i = cfg.paths.indexOf(p);
        if (i >= 0) cfg.paths.splice(i, 1);
      }
      baseClose();
    };
    const drvOpts = DRIVERS.map((d) => '<option value="' + d.v + '"' + (p.driver === d.v ? " selected" : "") + '>' + d.label + '</option>').join("");
    let html = '<div class="field"><label class="flabel">名称</label><input id="pf-name" value="' + esc(p.name || "") + '" placeholder="给这条路径起个名字"></div>' +
      '<div class="field"><label class="flabel">网盘驱动</label><select id="pf-driver">' + drvOpts + '</select></div>' +
      '<div class="field"><label class="flabel">网盘账号（必须明确选择）</label><select id="pf-account"><option value="">— 请选择账号 —</option></select></div>';
    for (const f of meta.fields) {
      const spec = FIELD[f];
      if (spec.type === "dir") {
        html += '<div class="field"><label class="flabel">' + spec.label + '</label>' +
          '<div class="row-inline"><input id="pf-' + f + '" value="' + esc(p[f] || "") + '" placeholder="' + spec.ph + '">' +
          '<button class="btn-ghost small" data-pick="' + f + '" type="button">浏览</button></div></div>';
      } else if (spec.type === "dirpick") {
        html += '<div class="field"><label class="flabel">' + spec.label + '</label>' +
          '<div class="row-inline"><input id="pf-' + f + '" value="' + esc(p[f] || "") + '" placeholder="' + spec.ph + '">' +
          '<button class="btn-ghost small" data-dirpick="' + f + '" type="button">选择…</button></div></div>';
      } else if (spec.type === "select") {
        const cur = f === "kindPick" ? (p.kind || kinds[0]) : (p[f] || spec.options[0].v);
        html += '<div class="field"><label class="flabel">' + spec.label + '</label><select id="pf-' + f + '">' +
          spec.options.map((o) => '<option value="' + o.v + '"' + (cur === o.v ? " selected" : "") + '>' + o.t + '</option>').join("") +
          '</select></div>';
      } else if (spec.type === "area") {
        html += '<div class="field"><label class="flabel">' + spec.label + '</label>' +
          '<textarea id="pf-' + f + '" rows="4" placeholder="' + spec.ph.replace(/"/g, "&quot;") + '">' + esc(p[f] || "") + '</textarea></div>';
      } else if (spec.type === "bool") {
        html += '<div class="field chk-row"><label><input id="pf-' + f + '" type="checkbox"' + (p[f] ? " checked" : "") + '> ' + spec.label + '</label></div>';
      } else {
        const val = spec.type === "num" ? Number(p[f] || 0) : esc(p[f] || "");
        html += '<div class="field"><label class="flabel">' + spec.label + '</label>' +
          '<input id="pf-' + f + '" type="' + (spec.type === "num" ? "number" : "text") + '" value="' + val + '" placeholder="' + spec.ph + '"></div>';
      }
    }
    html += '<div class="field chk-row"><label><input id="pf-enabled" type="checkbox"' + (p.enabled === false ? "" : " checked") + '> 启用</label></div>' +
      '<div class="btn-row modal-actions"><button class="btn-primary small" id="pf-save" type="button">保存</button></div>';
    M.body.innerHTML = html;
    if (!M.body.children.length) {
      const st = $("sc-state");
      if (st) st.textContent = "弹层没渲染出内容（字段模板为空）";
      toast("弹层没渲染出内容", "err");
    }

    // 按驱动加载已授权账号
    const loadAccounts = async () => {
      const drv = M.body.querySelector("#pf-driver").value;
      const sel = M.body.querySelector("#pf-account");
      try {
        const d = await api("/api/scrape/accounts?driver=" + encodeURIComponent(drv));
        const list = d.accounts || [];
        sel.innerHTML = '<option value="">— 请选择账号 —</option>' + list.map((a) =>
          '<option value="' + esc(a.name) + '"' + (p.account === a.name ? " selected" : "") + '>' + esc(a.label || a.name) + '</option>').join("");
        if (!list.length) sel.innerHTML = '<option value="">（该驱动还没有已授权账号，请先去网盘驱动授权）</option>';
      } catch { sel.innerHTML = '<option value="">（读取账号列表失败）</option>'; }
    };
    loadAccounts();
    M.body.querySelector("#pf-driver").onchange = loadAccounts;

    M.body.querySelectorAll("[data-dirpick]").forEach((b) => {
      onTap(b, () => {
        // 目录浏览跟随全局媒体根驱动（这条路径不再单独指定媒体库根）
        const driver = (typeof libraryRoot !== "undefined" && libraryRoot.backend) || "repo";
        const LABEL = { repo: "仓库", onedrive: "OneDrive", "139": "139 云盘", "115": "115", openlist: "OpenList" };
        const inp = M.body.querySelector("#pf-" + b.dataset.dirpick);
        let cur = (inp.value || "").trim();
        const box = document.createElement("div");
        box.className = "modal-inner";
        const mm = makeModal("选择目录 · " + (LABEL[driver] || driver));
        mm.body.appendChild(box);
        const render = async () => {
          let d = {};
          try {
            // api() 直接返回已解析的 JSON（主脚本 japi），不能再 .json()
            d = await api("/api/library-root/browse?driver=" + encodeURIComponent(driver) + (cur ? "&path=" + encodeURIComponent(cur) : ""));
          } catch (e) { d = { error: e.message }; }
          const ents = (d.entries || []).map((e) => ({
            name: e.name,
            path: e.path != null ? e.path : ((cur || "").replace(/\/$/, "") + "/" + e.name),
          }));
          box.innerHTML = '<div class="hint">' + esc(LABEL[driver] || driver) + "：" + esc(cur || "/") + "</div>" +
            (ents.length ? ents.map((e) => '<button class="acc-row" data-go="' + esc(e.path) + '" type="button">📁 ' + esc(e.name) + "</button>").join("") : "") +
            (d.entries && !ents.length ? '<p class="hint">（没有子目录）</p>' : "") +
            '<div class="btn-row"><button class="btn-ghost small" data-up type="button">上一级</button>' +
            '<button class="btn-primary small" data-ok type="button">选当前目录</button></div>' +
            (d.error ? '<p class="error">' + esc(d.error) + "</p>" : "");
          onTapBox(box, "data-go", (el) => { cur = el.dataset.go || ""; render(); });
          onTap(box.querySelector("[data-up]"), () => { const a = cur.split("/").filter(Boolean); a.pop(); cur = a.join("/"); render(); });
          onTap(box.querySelector("[data-ok]"), () => { if (inp) inp.value = cur; mm.close(); });
        };
        render();
      });
    });
    M.body.querySelectorAll("[data-pick]").forEach((b) => {
      onTap(b, () => openDirPicker(M.body.querySelector("#pf-driver").value,
        M.body.querySelector("#pf-" + b.dataset.pick).value || "/",
        (picked) => { M.body.querySelector("#pf-" + b.dataset.pick).value = picked; }));
    });
    onTap(M.body.querySelector("#pf-save"), () => {
      p.name = M.body.querySelector("#pf-name").value.trim();
      if (kinds.length > 1) p.kind = M.body.querySelector("#pf-kindPick").value;
      p.driver = M.body.querySelector("#pf-driver").value;
      p.account = M.body.querySelector("#pf-account").value;
      if (!p.account) { toast("请选择网盘账号（不要用默认账号，避免不知道用的是哪个）", "err"); return; }
      for (const f of meta.fields) {
        const el = M.body.querySelector("#pf-" + f);
        if (!el) continue;
        if (el.tagName === "SELECT") p[f] = el.value;
        else if (el.type === "checkbox") p[f] = el.checked;
        else if ((FIELD[f] || {}).type === "num") p[f] = Number(el.value) || 0;
        else p[f] = el.value.trim();
      }
      // 媒体库根统一用全局设置（这条路径不再覆盖）
      delete p.libraryRoot;
      p.enabled = M.body.querySelector("#pf-enabled").checked;
      committed = true;
      M.close(); renderAll(); autoSave();
    });
  }

  /* ---------- 数据源配置（统一入口：所有数据源一次配置） ---------- */
  function editSources() {
    // 全部数据源（去重，按 SOURCE_SPEC 声明顺序），不再按刮削类别分开配
    const allSources = Object.keys(SOURCE_SPEC);
    const groupOf = {};
    for (const g of GROUPS) for (const s of g.sources) { if (!groupOf[s]) groupOf[s] = []; groupOf[s].push(g.label); }
    const M = makeModal("数据源配置（统一管理）");
    const rows = allSources.map((s) => {
      const st = (cfg.sources || {})[s] || {};
      const spec = SOURCE_SPEC[s] || { fields: { key: { label: "API Key", ph: "" } } };
      // 一行一个数据源：隐藏字段（如内置服务地址）不渲染，避免一排空输入框
      const inputs = Object.entries(spec.fields || {})
        .filter(([, fo]) => !fo.hidden)
        .map(([f, fo]) =>
          '<input id="ks-' + s + '-' + f + '" class="src-input" type="text" autocomplete="off" spellcheck="false" value="' + esc(st[f] || "") + '" placeholder="' + esc(fo.ph || "") + '">'
        ).join("");
      const toggle = spec.toggle
        ? '<label class="src-toggle"><input id="ks-' + s + '-enabled" type="checkbox"' +
          (String(st.enabled || (spec.defaultOn ? "1" : "0")) === "1" ? " checked" : "") + '> <span>启用</span></label>'
        : "";
      const filled = Object.keys(spec.fields || {}).some((f) => String(st[f] || "").trim());
      const on = spec.toggle ? String(st.enabled || (spec.defaultOn ? "1" : "0")) === "1" : filled;
      const noFields = inputs === "";
      return '<div class="src-row" title="' + esc(spec.note || "") + '">' +
        '<span class="src-name">' + esc(SOURCE_LABEL[s] || s) + '</span>' +
        '<span class="src-fields">' + (noFields ? '<span class="hint">无需配置</span>' : inputs) + toggle + '</span>' +
        '<span class="src-state ' + (on ? "ok" : "") + '">' + (on ? "✓" : "—") + '</span>' +
        '</div>';
    }).join("");
    M.body.innerHTML = rows + '<div class="btn-row modal-actions"><button class="btn-primary small" id="ks-save" type="button">保存</button></div>';
    onTap(M.body.querySelector("#ks-save"), async () => {
      const sources = JSON.parse(JSON.stringify(cfg.sources || {}));
      let changed = false;
      for (const s of allSources) {
        const spec = SOURCE_SPEC[s] || { fields: {} };
        const obj = { ...(sources[s] || {}) };
        for (const f of Object.keys(spec.fields || {})) {
          const fo = spec.fields[f] || {};
          if (fo.hidden) continue;              // 未渲染的字段：保留已存值
          const el = M.body.querySelector("#ks-" + s + "-" + f);
          const v = String((el || {}).value || "").trim();
          if (v) obj[f] = v; else delete obj[f];
        }
        if (spec.toggle) {
          const cb = M.body.querySelector("#ks-" + s + "-enabled");
          obj.enabled = cb && cb.checked ? "1" : "0";
        }
        if (Object.keys(obj).length) { sources[s] = obj; changed = true; }
      }
      if (!changed) return toast("没有要保存的内容", "err");
      try {
        await api("/api/scrape/config", { method: "POST", body: JSON.stringify({ patch: { sources } }) });
        toast("已保存", "ok"); M.close(); loadConfig();
      } catch (e) { toast(e.message, "err"); }
    });
  }

  /* ---------- 渲染 ---------- */
  function pathCard(idx) {
    const p = cfg.paths[idx];
    const drv = (DRIVERS.find((d) => d.v === p.driver) || DRIVERS[0]).label;
    return '<div class="erow" data-kind="' + (p.kind || "movie") + '"><div class="e-head">' +
      '<span class="e-name">' + esc(p.name || KIND_LABEL(p.kind)) + '</span>' +
      '<span class="e-count">' + esc(drv) + '</span>' +
      (p.enabled === false ? '<span class="estate warn">已停用</span>' : '') + '</div>' +
      '<div class="e-meta"><span title="' + esc(p.source || "") + '">' + esc(p.source || "(未选源)") + '</span>' +
      (p.dest ? '<span title="' + esc(p.dest) + '">→ ' + esc(p.dest) + '</span>' : "") + '</div>' +
      '<div class="e-act"><button class="btn-primary small" data-runone="' + idx + '" type="button">开始</button>' +
      '<button class="btn-ghost small" data-edit="' + idx + '" type="button">编辑</button>' +
      '<button class="btn-danger small" data-del="' + idx + '" type="button">删除</button></div></div>';
  }
  const KIND_LABEL = (k) => ({ movie: "电影", tv: "剧集", av: "日系 AV", west: "欧美" }[k] || k);

  /** 刮削页手风琴：分组与记录面板同时只展开一个（renderAll 重渲染后要重新挂） */
  function wireAccordion() {
    const sec = document.querySelector('section[data-page="scrape"]');
    if (!sec) return;
    const all = () => [...sec.querySelectorAll('details[data-group]')];   // 分组在 #sc-kinds 里，不能用 :scope >
    for (const d of all()) {
      if (d.__accBound) continue;
      d.__accBound = true;
      d.addEventListener('toggle', () => {
        if (!d.open) return;
        setTimeout(() => {
          if (!d.open) return;
          for (const other of all()) if (other !== d && other.open) other.open = false;
        }, 0);
      });
    }
  }

  function renderAll() {
    const box = $("sc-kinds");
    if (!box) return;
    box.innerHTML = GROUPS.map((g) => {
      const idxs = cfg.paths.map((p, i) => ({ p, i })).filter((x) => g.kinds.indexOf(x.p.kind || "movie") >= 0).map((x) => x.i);
      return '<details class="card admin-panel" data-group="' + g.id + '">' +
        '<summary><svg class="ico"><use href="#' + g.icon + '"/></svg><span class="sum-title">' + g.label + '</span>' +
        '<button class="btn-ghost small summary-act" data-add="' + g.id + '" type="button">+ 添加路径</button></summary>' +
        '<div class="entity-list">' + (idxs.length ? idxs.map((i) => pathCard(i)).join("") : '<div class="hint">还没有路径</div>') + '</div>' +
        '</details>';
    }).join("");
    wireAccordion();
    // 点按处理统一在 initScrape 里用事件委托绑一次（见 bindScrapeUI），
    // 这样每次重渲染都不用重新挂 listener，也不会出现「渲染成功但按钮没绑上」
  }

  /** 卡片区 + 记录区 + 顶部按钮的点按绑定：只在首次进入刮削页时绑一次 */
  function bindScrapeUI() {
    const kinds = $("sc-kinds");
    onTapBox(kinds, "data-add", (b) => {
      const g = GROUPS.find((x) => x.id === b.dataset.add);
      if (!g) return;
      const kind = g.kinds[0];
      const defaults = { id: "p" + Date.now(), kind, driver: "115", name: "", source: "", dest: "", enabled: true };
      if (g.id === "av") { defaults.stills = 20; defaults.naming = "{resolution}/{actors}/{code}"; }
      // 欧美不生成剧照（数据源只有 1-2 张，见 west.mjs），表单也不再给这个字段
      if (g.id === "west") { defaults.naming = "{resolution}/{actors}/{title}"; }
      cfg.paths.push(defaults);
      editPath(g.kinds, cfg.paths.length - 1, g, true);
    });

    onTapBox(kinds, "data-edit", (b) => {
      const i = Number(b.dataset.edit);
      const p = cfg.paths[i];
      if (!p) return;
      const pk = p.kind || "movie";
      const g = GROUPS.find((x) => x.kinds.indexOf(pk) >= 0) || GROUPS[0];
      editPath(g.kinds, i, g);
    });
    onTapBox(kinds, "data-del", async (b) => {
      const idx = Number(b.dataset.del);
      const p = cfg.paths[idx];
      const label = p ? (p.name || p.source || "这条路径") : "这条路径";
      // 删除会立刻 autoSave 写进 D1，无法撤销 → 必须二次确认
      // 删除会立刻 autoSave 写 D1，必须有二次确认。
      // 以前用 `typeof askConfirm === "function" && ...`：万一 app.js 没加载成功（网络抖动），
      // 确认框缺失就**静默跳过确认直接删** —— 安全操作不该在依赖缺失时降级成不安全。
      // 这里改成：确认函数不在就中止删除，宁可不删也不能误删。
      if (typeof askConfirm !== "function") {
        toast("删除确认组件未就绪，请刷新页面后重试", "err");
        return;
      }
      if (!await askConfirm("删除刮削路径", "确定删除「" + label + "」？删除后立即保存。")) return;
      cfg.paths.splice(idx, 1); renderAll(); autoSave();
    });
    onTapBox(kinds, "data-runone", async (b) => {
      const p = cfg.paths[Number(b.dataset.runone)];
      const st = $("sc-state");
      if (!p) return;
      if (!p.source) { if (st) st.textContent = "这条路径还没选源目录"; toast("这条路径还没选源目录", "err"); return; }
      if (typeof askConfirm !== "function") { toast("确认组件未就绪，请刷新后重试", "err"); return; }
      const label = p.name || p.source;
      if (!await askConfirm("开始刮削（单条）", "将真实执行「" + label + "」并可能移动源文件，确定？")) return;
      // 确认后立刻给反馈：按钮变「触发中…」+ toast，别让用户以为点了没反应
      const btn = b.closest("[data-runone]") || b;
      const oldText = btn.textContent;
      btn.textContent = "触发中…";
      btn.disabled = true;
      if (st) st.textContent = "正在触发：" + label;
      toast("正在提交刮削任务：" + label, "info");
      try {
        await api("/api/scrape/config", { method: "POST", body: JSON.stringify({ patch: { paths: cfg.paths } }) });
        const r = await api("/api/scrape/trigger", { method: "POST", body: JSON.stringify({ kind: p.kind || "movie", pathIds: [p.id], dryRun: false, limit: 20 }) });
        if (st) st.textContent = "✅ 已开始刮削：" + label + "（去 Actions 看进度）";
        toast("✅ 已开始刮削：" + label + " · 去 Actions 看进度", "ok");
      } catch (e) {
        if (st) st.textContent = "触发失败：" + e.message;
        toast("触发失败：" + e.message, "err");
      } finally {
        btn.textContent = oldText;
        btn.disabled = false;
      }
    });

    onTapBox($("sc-rec-filter"), "data-st", (b) => { curStatus = b.dataset.st; loadRecords(); });
    onTapBox($("sc-records"), "data-edit-rec", (b) => {
      const i = Number(b.dataset.editRec);
      const r = curRecords[i];
      if (r) editRecord(r);
    });
  }

  async function loadConfig() {
    try {
      const d = await api("/api/scrape/config");
      cfg = { paths: d.paths || [], sources: d.sources || {}, gh: d.gh || {} };
      renderAll();
      const note = $("sc-run-note");
      if (note) note.textContent = cfg.gh.tokenConfigured ? "可触发" : "缺 GH_TOKEN";
    } catch (e) {
      const st = $("sc-state");
      if (st) st.textContent = "加载失败：" + e.message;
    }
  }

  let saveTimer = null;
  function autoSave() {
    clearTimeout(saveTimer);
    saveTimer = setTimeout(async () => {
      try {
        await api("/api/scrape/config", { method: "POST", body: JSON.stringify({ patch: { paths: cfg.paths } }) });
        const st = $("sc-state");
        if (st) st.textContent = "已自动保存 " + cfg.paths.length + " 条路径";
      } catch (e) {
        const st = $("sc-state");
        if (st) st.textContent = "自动保存失败：" + e.message;
        toast("自动保存失败：" + e.message, "err");
      }
    }, 400);
  }

  async function trigger() {
    const st = $("sc-state");
    if (!cfg.paths.length) { if (st) st.textContent = "还没有刮削路径，先添加一条"; toast("还没有刮削路径", "err"); return; }
    // 开始刮削会真实移动源文件（organizeMethod 默认 move），不可撤销 —— 必须二次确认。
    // 和删除一样：确认组件没就绪就中止，不降级成静默执行。
    if (typeof askConfirm !== "function") { toast("确认组件未就绪，请刷新后重试", "err"); return; }
    if (!await askConfirm("开始刮削", "将真实执行并可能移动源文件，确定开始？")) return;
    if (st) st.textContent = "保存路径并触发中…";
    toast("正在提交全部刮削任务…", "info");
    try {
      // 先落库，避免"加了路径但没保存"导致跑了个空任务
      await api("/api/scrape/config", { method: "POST", body: JSON.stringify({ patch: { paths: cfg.paths } }) });
      await api("/api/scrape/trigger", { method: "POST", body: JSON.stringify({ kind: "all", dryRun: false, limit: 20 }) });
      if (st) st.textContent = "✅ 已开始全部刮削（去 Actions 看进度）";
      toast("✅ 已开始全部刮削 · 去 Actions 看进度", "ok");
    } catch (e) { if (st) st.textContent = "触发失败：" + e.message; toast("触发失败：" + e.message, "err"); }
  }

  /* ---------- 刮削记录（可人工修正识别结果） ---------- */
  const STATUS_LABEL = { all: "全部", pending: "待处理", no_match: "无匹配", scraped: "已刮削", incomplete: "缺件", moved: "已整理", failed: "失败" };
  let curStatus = "all";
  let curRecords = [];   // 当前列表快照：修正按钮靠下标取记录，委托绑定要用它

  function renderFilter(counts) {
    const box = $("sc-rec-filter");
    if (!box) return;
    const map = {};
    for (const c of counts || []) map[c.status] = c.n;
    const total = Object.values(map).reduce((a, b) => a + b, 0);
    box.innerHTML = Object.keys(STATUS_LABEL).map((k) => {
      const n = k === "all" ? total : (map[k] || 0);
      return '<button type="button" class="chip' + (curStatus === k ? " active" : "") + '" data-st="' + k + '">' +
        STATUS_LABEL[k] + (n ? " " + n : "") + '</button>';
    }).join("");
    // 点按由 bindScrapeUI 的委托处理，这里只负责画
  }

  function editRecord(r) {
    const M = makeModal("修正识别结果");
    M.body.innerHTML =
      '<div class="field"><label class="flabel">识别名称</label><input id="rc-title" value="' + esc(r.title || "") + '"></div>' +
      '<div class="field"><label class="flabel">识别年份</label><input id="rc-year" value="' + esc(r.year || "") + '" placeholder="如 2012"></div>' +
      '<div class="field"><label class="flabel">类型</label><select id="rc-kind">' +
      ["movie", "tv", "av", "west"].map((k) => '<option value="' + k + '"' + ((r.kind || "movie") === k ? " selected" : "") + '>' + (KIND_LABEL(k)) + '</option>').join("") +
      '</select></div>' +
      '<p class="hint">保存后会重置为「待处理」，下次运行按修正后的信息重跑。</p>' +
      '<div class="btn-row modal-actions"><button class="btn-primary small" id="rc-save" type="button">保存并重试</button></div>';
    onTap(M.body.querySelector("#rc-save"), async () => {
      await api("/api/scrape/records/update", { method: "POST", body: JSON.stringify({
        id: r.id,
        title: M.body.querySelector("#rc-title").value.trim(),
        year: M.body.querySelector("#rc-year").value.trim(),
        kind: M.body.querySelector("#rc-kind").value,
        status: "pending",
      }) });
      toast("已保存，下次运行生效", "ok"); M.close(); loadRecords();
    });
  }

  async function loadRecords() {
    const box = $("sc-records");
    if (!box) return;
    const q = ($("sc-q") || {}).value || "";
    try {
      const d = await api("/api/scrape/records?status=" + encodeURIComponent(curStatus) + "&q=" + encodeURIComponent(q) + "&limit=50");
      renderFilter(d.counts);
      const rows = d.records || [];
      curRecords = rows;
      box.innerHTML = rows.length ? rows.map((r, i) =>
        '<div class="erow"><div class="e-head"><span class="e-name">' + esc(r.title || r.src_name || r.code) + '</span>' +
        '<span class="estate ' + ((r.status === "failed" || r.status === "no_match") ? "warn" : "neutral") + '">' + esc(STATUS_LABEL[r.status] || r.status) + '</span></div>' +
        '<div class="e-meta"><span>' + esc(r.code || "") + (r.year ? " · " + esc(r.year) : "") + '</span>' +
        (r.folder_preview ? '<span>→ ' + esc(r.folder_preview) + '</span>' : "") + '</div>' +
        (r.missing ? '<div class="e-meta"><span>缺：' + esc(r.missing) + '</span></div>' : "") +
        (r.message ? '<div class="e-meta"><span>' + esc(r.message) + '</span></div>' : "") +
        '<div class="e-act"><button class="btn-ghost small" data-edit-rec="' + i + '" type="button">修正</button></div></div>').join("")
        : '<div class="hint">' + esc(d.note || "还没有记录（跑一次刮削后这里会出现）") + '</div>';
    } catch (e) { box.innerHTML = '<div class="hint">读取失败：' + esc(e.message) + '</div>'; }
  }

  window.initScrape = function () {
    if (!inited) {
      inited = true;
      const bind = (id, fn) => onTap($(id), fn);
      bind("sc-sources", editSources);
      bind("sc-run", trigger);
      bind("sc-rec-reload", loadRecords);
      const q = $("sc-q");
      if (q) q.addEventListener("input", () => { clearTimeout(window.__recT); window.__recT = setTimeout(loadRecords, 350); });
      bindScrapeUI();
      installTapWatch();
      wireAccordion();
    }
    loadConfig();
    loadRecords();
  };
})();
