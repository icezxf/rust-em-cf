const HOME_PREFIX = { movies: "m", tvshows: "t" };

/**
 * 通用弹层外壳：新建/关闭/遮罩点击与 Esc 统一处理。
 * 现有 4 个弹窗各自维护事件绑定，暂不改造；新弹层优先用这个。
 * @param {string} innerHTML 弹层内容（含 .modal-box）
 * @param {{maxWidth?:number, onClose?:Function}} opts
 * @returns {{root:HTMLElement, q:Function, close:Function}}
 */
function openSheet(innerHTML, opts = {}) {
  const back = document.createElement("div");
  back.className = "modal";
  const width = Number(opts.maxWidth) || 420;
  back.innerHTML = `<div class="modal-box" style="max-width:${width}px">${innerHTML}</div>`;
  document.body.appendChild(back);
  const q = (sel) => back.querySelector(sel);
  const close = () => {
    if (opts.onClose) opts.onClose();
    back.remove();
    document.removeEventListener("keydown", onKey);
  };
  const onKey = (e) => { if (e.key === "Escape") close(); };
  document.addEventListener("keydown", onKey);
  back.onclick = (e) => { if (e.target === back) close(); };
  const x = q("[data-x]");
  if (x) x.onclick = close;
  return { root: back, q, close };
}

/** 生成筛选面板内容（电影/剧集共用），id 前缀由页面决定 */
function renderFilterPanel(p) {
  const box = $(p + "-fpanel");
  if (!box || box.childElementCount) return;   // 已渲染过就不重复
  box.innerHTML = `
    <div class="fp-group"><span class="fp-label">类型</span><div class="fp-opts" id="${p}f-genres"></div></div>
    <div class="fp-group"><span class="fp-label">标签</span><div class="fp-opts" id="${p}f-tags"></div></div>
    <div class="fp-group"><span class="fp-label">年份</span><div class="fp-opts" id="${p}f-years"></div></div>
    <div class="fp-group"><span class="fp-label">评分</span><div class="fp-opts" id="${p}f-rating"></div></div>
    <div class="fp-foot">
      <span id="${p}f-count" class="hint"></span>
      <button id="${p}f-reset" class="ghost small">重置</button>
      <button id="${p}f-done" class="small">完成</button>
    </div>`;
}
renderFilterPanel("m");
renderFilterPanel("t");
const homeGenres = new Set();
const homeTags = new Set();
const homeYears = new Set();
const homeRatings = new Set();
let homeSort = "recent";
let homeRaw = [];

function libsOf(type) {
  return (state.libraries || []).filter((l) => l.type === type);
}

function renderLibChips(type) {
  const box = $(type === "movies" ? "movie-libs" : "tv-libs");
  if (!box) return;
  const libs = libsOf(type);
  box.innerHTML = libs.map((l) =>
    `<button class="chip ${l.id === state.libId ? "active" : ""}" data-lib="${l.id}">${esc(l.name)} <span class="hint">${l.itemCount ?? 0}</span></button>`
  ).join("") || '<span class="hint">（还没有该类型的媒体库，去设置里添加）</span>';
  box.querySelectorAll("[data-lib]").forEach((el) => {
    el.onclick = () => {
      state.libId = Number(el.dataset.lib);
      state.nav = [];
      resetHomeFilters();
      renderLibChips(type);
      renderTvBreadcrumb();
      loadGrid(true).catch(() => {});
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
  loadGrid(true).catch(() => {});
}

function resetHomeFilters() {
  homeGenres.clear(); homeTags.clear(); homeYears.clear(); homeRatings.clear();
  homeSort = "recent";
  const p = HOME_PREFIX[state.page];
  if (!p) return;
  const sel = $(p + "-sort");
  if (sel) sel.value = "recent";
  const panel = $(p + "-fpanel");
  if (panel) hidden(panel, true);
}

/** 多选 chip：value="" 是「全部」，点了清空该组 */
function fpChipsMulti(containerId, opts, activeSet, onChange) {
  const box = $(containerId);
  if (!box) return;
  box.innerHTML = opts.map((o) => {
    const on = o.value === "" ? activeSet.size === 0 : activeSet.has(String(o.value));
    return `<button class="fchip ${on ? "active" : ""}" data-v="${esc(String(o.value))}">${esc(o.label)}</button>`;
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
  const page = state.page;
  const p = HOME_PREFIX[page];
  if (!p) return;
  const tally = (pick) => {
    const m = new Map();
    for (const it of homeRaw) for (const v of pick(it) || []) if (v) m.set(v, (m.get(v) || 0) + 1);
    return [...m.entries()].sort((a, b) => b[1] - a[1] || String(a[0]).localeCompare(String(b[0]), "zh"));
  };
  const genres = tally((x) => x.genres).slice(0, 30);
  const tags = tally((x) => x.tags).slice(0, 30);
  const years = [...new Set(homeRaw.map((x) => String(x.year || "")).filter(Boolean))].sort().reverse().slice(0, 15);

  fpChipsMulti(p + "f-genres", [{ value: "", label: "全部" }, ...genres.map(([g, n]) => ({ value: g, label: `${g} ${n}` }))],
    homeGenres, () => { renderHomeFilters(); applyHomeFilters(); });
  fpChipsMulti(p + "f-tags", [{ value: "", label: "全部" }, ...tags.map(([g, n]) => ({ value: g, label: `${g} ${n}` }))],
    homeTags, () => { renderHomeFilters(); applyHomeFilters(); });
  fpChipsMulti(p + "f-years", [{ value: "", label: "全部" }, ...years.map((y) => ({ value: y, label: y }))],
    homeYears, () => { renderHomeFilters(); applyHomeFilters(); });
  fpChipsMulti(p + "f-rating",
    [{ value: "", label: "全部" }, { value: "8", label: "★8+" }, { value: "7", label: "★7+" }, { value: "6", label: "★6+" }],
    homeRatings, () => { renderHomeFilters(); applyHomeFilters(); });
}

function applyHomeFilters() {
  const page = state.page;
  const p = HOME_PREFIX[page];
  if (!p) return;
  const rowsId = page === "movies" ? "movie-rows" : "tv-rows";
  const gSel = [...homeGenres], tSel = [...homeTags], ySel = [...homeYears], rSel = [...homeRatings].map(Number);
  let items = homeRaw.filter((x) => {
    const g = x.genres || [];
    const t = x.tags || [];
    // 不同类型之间 AND；同一类型：标签 AND，其余 OR
    if (gSel.length && !gSel.some((v) => g.includes(v))) return false;
    if (tSel.length && !tSel.every((v) => t.includes(v))) return false;
    if (ySel.length && !ySel.includes(String(x.year || ""))) return false;
    if (rSel.length && !rSel.some((v) => (x.rating || 0) >= v)) return false;
    return true;
  });
  if (homeSort === "title") items.sort((a, b) => a.title.localeCompare(b.title, "zh"));
  else if (homeSort === "year") items.sort((a, b) => String(b.year || "").localeCompare(String(a.year || "")) || a.title.localeCompare(b.title, "zh"));
  else if (homeSort === "rating") items.sort((a, b) => (b.rating || 0) - (a.rating || 0) || a.title.localeCompare(b.title, "zh"));
  state.items = items;

  const n = homeGenres.size + homeTags.size + homeYears.size + homeRatings.size;
  const badge = $(p + "-fbadge");
  if (badge) { badge.textContent = String(n); hidden(badge, n === 0); }
  const cnt = $(p + "-count");
  if (cnt) cnt.textContent = `${items.length} 部`;
  const fc = $(p + "f-count");
  if (fc) fc.textContent = `${homeRaw.length} 项 → 筛出 ${items.length} 项`;

  renderHomeFilters();
  renderGrid(rowsId, items);
}

function renderTvBreadcrumb() {
  const box = $("tv-breadcrumb");
  if (!box) return;
  if (!state.nav.length) { box.innerHTML = ""; return; }
  const cur = state.nav[state.nav.length - 1];
  const backTo = state.nav.length > 1 ? state.nav[state.nav.length - 2].title : "全部剧集";
  box.innerHTML = `<button class="chip" id="tv-back">← ${esc(backTo)}</button><span class="crumb-now">${esc(cur.title)}</span>`;
  const btn = $("tv-back");
  if (btn) btn.onclick = () => goUpTv();
}

function goUpTv() {
  state.nav.pop();
  state.offset = 0; state.items = [];
  renderTvBreadcrumb();
  loadGrid(true).catch(() => {});
}

async function loadGrid(reset = true) {
  const type = state.page;
  if (type !== "movies" && type !== "tvshows") return;
  const rowsId = type === "movies" ? "movie-rows" : "tv-rows";
  const p = HOME_PREFIX[type];
  if (reset) { state.offset = 0; state.items = []; homeRaw = []; }
  const parent = state.nav.length ? state.nav[state.nav.length - 1] : null;
  const pid = parent ? `&parent_id=${parent.id}` : "";
  const d = await japi(`/api/home?library_id=${state.libId}&limit=500${pid}`);
  state.total = d.total || 0;
  state.level = d.level || "library";
  state.parentTitle = d.parentTitle || "";

  // 只在库一级显示筛选工具条；下钻到季/集时收起
  const bar = document.querySelector(`[data-page="${type}"] .lib-bar`);
  if (bar) hidden(bar, state.level !== "library");
  const panel = $(p + "-fpanel");
  if (panel && state.level !== "library") hidden(panel, true);

  if (state.level === "episodes") {
    state.items = d.items || [];
    renderEpisodes(rowsId, state.items);
    renderTvBreadcrumb();
    return;
  }
  if (state.level === "seasons") {
    state.items = d.items || [];
    renderGrid(rowsId, state.items);
    renderTvBreadcrumb();
    return;
  }
  homeRaw = d.items || [];
  applyHomeFilters();
  renderTvBreadcrumb();
}

function renderGrid(containerId, items) {
  const box = $(containerId);
  if (!box) return;
  if (!items.length) { box.innerHTML = '<p class="hint">（没有匹配的内容）</p>'; return; }
  box.innerHTML = `<div class="poster-grid">${items.map(posterCard).join("")}</div>`;
  bindCards(box);
}

function posterSub(it) {
  const bits = [];
  if (it.type === "Season" && it.episodeCount) bits.push(`${it.episodeCount} 集`);
  if (it.year) bits.push(it.year);
  if (it.type === "Series" && it.seasonCount) bits.push(`${it.seasonCount} 季`);
  return esc(bits.join(" · "));
}

function posterCard(it) {
  const isSeason = it.type === "Season";
  return `
    <div class="poster-card" data-id="${it.id}" data-type="${esc(it.type)}">
      <div class="poster-wrap">
        ${it.poster ? `<img src="${esc(it.poster)}" loading="lazy">` : '<div class="noimg">无海报</div>'}
        ${it.rating ? `<span class="poster-rating">★ ${it.rating}</span>` : ""}
        ${isSeason && it.episodeCount ? `<span class="poster-badge">${it.episodeCount} 集</span>` : ""}
      </div>
      <div class="poster-title">${esc(it.title)}</div>
      <div class="poster-sub">${posterSub(it)}</div>
    </div>`;
}

function bindCards(box) {
  box.querySelectorAll(".poster-card").forEach((el) => {
    const item = state.items.find((x) => String(x.id) === el.dataset.id);
    el.onclick = () => {
      const level = state.level;
      if (level === "library" && item?.type === "Series") {
        state.nav.push({ id: item.id, title: item.title, level: "seasons" });
        state.offset = 0; state.items = [];
        renderTvBreadcrumb(); loadGrid(true).catch(() => {});
        return;
      }
      if (level === "seasons" && item?.type === "Season") {
        state.nav.push({ id: item.id, title: item.title, level: "episodes" });
        state.offset = 0; state.items = [];
        renderTvBreadcrumb(); loadGrid(true).catch(() => {});
        return;
      }
      openItem(el.dataset.id).catch(() => {});
    };
  });
}

function renderEpisodes(containerId, items) {
  const box = $(containerId);
  if (!box) return;
  if (!items.length) { box.innerHTML = '<p class="hint">（本季暂无剧集）</p>'; return; }
  const sorted = items.slice().sort((a, b) => (a.episodeNumber || 0) - (b.episodeNumber || 0));
  // 标准 Emby 的选集区会同时给出「剧名 · 第几季」，不只列集名
  const where = state.parentTitle || "";
  box.innerHTML = `
    <div class="ep-head">
      <div class="ep-head-txt">
        ${where ? `<div class="ep-series">${esc(where)}</div>` : ""}
        <h3>选集 <span class="hint">共 ${sorted.length} 集</span></h3>
      </div>
      <button class="chip" id="ep-play-first">▶ 从第 1 集开始</button>
    </div>
    <div class="ep-grid">${sorted.map((it) => `
      <div class="ep-card" data-id="${it.id}">
        <div class="ep-thumb">
          ${it.poster ? `<img src="${esc(it.poster)}" loading="lazy">` : '<div class="noimg">无图</div>'}
          <span class="ep-num">第 ${it.episodeNumber || "?"} 集</span>
        </div>
        <div class="ep-title">${esc(it.title)}</div>
        ${it.runtime ? `<div class="ep-sub">${Math.round(it.runtime / 60)} 分钟</div>` : ""}
      </div>`).join("")}</div>`;
  box.querySelectorAll(".ep-card").forEach((el) => {
    el.onclick = () => play(Number(el.dataset.id));
  });
  const first = $("ep-play-first");
  if (first && sorted.length) first.onclick = () => play(Number(sorted[0].id));
}

async function openItem(id) {
  const d = await japi(`/emby/Items/${id}`);
  const sources = d.MediaSources || [];
  const ms = sources[0];
  const streams = (ms?.MediaStreams || []);
  const v = streams.find((s) => s.Type === "Video");
  const audios = streams.filter((s) => s.Type === "Audio");
  const subs = streams.filter((s) => s.Type === "Subtitle");
  const people = (d.People || []).slice(0, 12);
  $("modal-body").innerHTML = `
    <div class="detail">
      <div class="detail-cover" style="background-image:url('${esc(d.BackdropImageTags?.length ? `/emby/Items/${id}/Images/Backdrop?maxWidth=900` : `/emby/Items/${id}/Images/Primary?maxWidth=400`)}')"></div>
      ${d.Type === "Episode" && d.SeriesName
        ? `<div class="detail-crumb">${esc(d.SeriesName)} · 第 ${d.ParentIndexNumber || 1} 季 第 ${d.IndexNumber || "?"} 集</div>`
        : ""}
      <h2>${esc(d.Name || "")}</h2>
      <div class="detail-meta">
        ${d.CommunityRating ? `<span class="hero-rating">★ ${d.CommunityRating}</span>` : ""}
        <span>${esc(d.ProductionYear || "")}</span>
        <span>${esc((d.Genres || []).slice(0, 4).join(" · "))}</span>
        ${d.RunTimeTicks ? `<span>${Math.round(d.RunTimeTicks / 6e8)} 分钟</span>` : ""}
      </div>
      <p class="detail-overview">${esc(d.Overview || "")}</p>
      ${people.length ? `<div class="detail-people">${people.map((p) => `<span class="chip">${esc(p.Name)}<span class="hint"> ${esc(p.Type === "Director" ? "导演" : "演员")}</span></span>`).join("")}</div>` : ""}
      ${v || audios.length || subs.length ? `<div class="detail-streams">
        ${v ? `<div>视频：${esc(v.DisplayTitle || v.Codec || "-")}</div>` : ""}
        ${audios.length ? `<div>音轨：${audios.map((a) => esc(a.DisplayLanguage || a.Language || a.Codec || "")).join(" / ")}</div>` : ""}
        ${subs.length ? `<div>字幕：${subs.map((x) => esc(x.DisplayLanguage || x.Language || "")).join(" / ")}</div>` : ""}
      </div>` : ""}
      <div class="btn-row">
        ${sources.length > 1
          ? sources.map((x, i) => `<button data-ms="${esc(x.Id)}">${esc(x.Name || ("第 " + (i + 1) + " 段"))}</button>`).join("")
          : `<button id="modal-play">播放</button>`}
        <button id="modal-close2" class="ghost">关闭</button>
      </div>
    </div>`;
  hidden($("modal"), false);
  const pbtn = $("modal-play");
  if (pbtn) pbtn.onclick = () => { play(id); hidden($("modal"), true); };
  // 多分片：每段一个按钮，避免只能播第一段
  $("modal-body").querySelectorAll("[data-ms]").forEach((el) => {
    el.onclick = () => { play(id, el.dataset.ms); hidden($("modal"), true); };
  });
  $("modal-close2").onclick = () => hidden($("modal"), true);
}

function play(id, mediaSourceId) {
  const q = mediaSourceId ? `?MediaSourceId=${encodeURIComponent(mediaSourceId)}` : "";
  window.open(`/emby/Videos/${id}/stream${q}`, "_blank");
}

