/* ---------- 演员 ---------- */
let selSync = { v115: [], v139: [], openlist: [] };  // 每项: {name, dirs:[]}
let actorsAll = [];
let actorsView = [];
let fpLib = 0;        // 0 = 全部媒体库
let fpAvatar = "";    // "" | yes | no
let fpProfile = "";   // "" | yes | no
let actorShown = 0;
let actorSelectMode = false;
const actorSel = new Set();
let actorsMap = new Map();
const ACTOR_PAGE = 120;

function actorState(a) {
  if (a.hasProfile) return "profile";
  if (a.hasThumb) return "thumb";
  return "empty";
}

function actorPhoto(a, w = 240) {
  if (!a.hasThumb) return "";
  const v = a.thumbTag ? `&v=${a.thumbTag}` : "";
  return `/emby/Items/person_${encodeURIComponent(a.name)}/Images/Primary?maxWidth=${w}${v}`;
}

async function initActors() {
  if (actorsAll.length) { renderActorFilters(); applyActorFilters(); return; }
  const d = await japi("/api/actors");
  actorsAll = d.items || [];
  renderActorFilters();
  applyActorFilters();
}

function fpChips(containerId, opts, active, onPick) {
  const box = $(containerId);
  if (!box) return;
  box.innerHTML = opts.map((o) =>
    `<button class="fchip ${String(active) === String(o.value) ? "active" : ""}" data-v="${esc(String(o.value))}">${esc(o.label)}</button>`
  ).join("");
  box.querySelectorAll("[data-v]").forEach((el) => {
    el.onclick = () => onPick(el.dataset.v);
  });
}

function renderActorFilters() {
  const libs = state.libraries || [];
  fpChips("fp-libs", [{ value: "0", label: "全部" }, ...libs.map((l) => ({ value: String(l.id), label: l.name }))],
    String(fpLib), (v) => { fpLib = Number(v); renderActorFilters(); applyActorFilters(); });
  fpChips("fp-avatar", [{ value: "", label: "全部" }, { value: "yes", label: "有头像" }, { value: "no", label: "无头像" }],
    fpAvatar, (v) => { fpAvatar = v; renderActorFilters(); applyActorFilters(); });
  fpChips("fp-profile", [{ value: "", label: "全部" }, { value: "yes", label: "有档案" }, { value: "no", label: "无档案" }],
    fpProfile, (v) => { fpProfile = v; renderActorFilters(); applyActorFilters(); });
}

function actorFilterCount() {
  return (fpLib ? 1 : 0) + (fpAvatar ? 1 : 0) + (fpProfile ? 1 : 0);
}

function applyActorFilters() {
  const kw = ($("actors-search")?.value || "").trim().toLowerCase();
  const sort = $("actors-sort")?.value || "works";
  actorsView = actorsAll.filter((a) => {
    if (kw && !a.name.toLowerCase().includes(kw)) return false;
    if (fpLib && !(a.libraryIds || []).includes(fpLib)) return false;
    if (fpAvatar === "yes" && !a.hasThumb) return false;
    if (fpAvatar === "no" && a.hasThumb) return false;
    if (fpProfile === "yes" && !a.hasProfile) return false;
    if (fpProfile === "no" && a.hasProfile) return false;
    return true;
  });
  if (sort === "works") actorsView.sort((a, b) => (b.workCount - a.workCount) || a.name.localeCompare(b.name, "zh"));
  else if (sort === "birthday") actorsView.sort((a, b) => String(b.birthday || "").localeCompare(String(a.birthday || "")));
  else actorsView.sort((a, b) => a.name.localeCompare(b.name, "zh"));

  const n = actorFilterCount();
  const badge = $("actor-fbadge");
  if (badge) { badge.textContent = String(n); hidden(badge, n === 0); }
  const fc = $("fp-count");
  if (fc) fc.textContent = `${actorsAll.length} 位 → 筛出 ${actorsView.length} 位`;

  actorsMap = new Map(actorsView.map((a) => [a.name, a]));
  actorShown = 0;
  const box = $("actor-grid");
  if (box) box.innerHTML = "";
  loadMoreActors();
}

function actorCardHtml(a) {
  const t = actorPhoto(a);
  const st = actorState(a);
  const on = actorSel.has(a.name);
  return `
    <div class="actor-tile ${on ? "selected" : ""}" data-aname="${esc(a.name)}">
      <div class="actor-photo">
        ${t ? `<img src="${esc(t)}" loading="lazy" alt="${esc(a.name)}">` : '<div class="noimg">无头像</div>'}
        ${a.workCount ? `<span class="actor-works">${a.workCount}</span>` : ""}
        <span class="actor-dot ${st === "profile" ? "ok" : st === "thumb" ? "warn" : "bad"}"></span>
        ${actorSelectMode ? `<span class="actor-check ${on ? "on" : ""}"></span>` : ""}
      </div>
      <div class="actor-tile-name">${esc(a.name)}</div>
      <div class="actor-tile-sub">${a.birthday ? esc(String(a.birthday).slice(0, 4)) : a.workCount ? a.workCount + " 部作品" : "—"}</div>
    </div>`;
}

function loadMoreActors() {
  const box = $("actor-grid");
  if (!box) return;
  if (!actorsView.length) { box.innerHTML = '<p class="hint">没有匹配的演员</p>'; hidden($("actor-more-wrap"), true); return; }
  const next = actorsView.slice(actorShown, actorShown + ACTOR_PAGE);
  actorShown += next.length;
  box.insertAdjacentHTML("beforeend", next.map(actorCardHtml).join(""));
  box.querySelectorAll(".actor-tile").forEach((el) => {
    if (el.dataset.bound) return;
    el.dataset.bound = "1";
    el.onclick = () => {
      if (lpFired) { lpFired = false; return; }
      const name = el.dataset.aname;
      if (actorSelectMode) { toggleActorSelect(name); return; }
      openActor(name).catch(() => {});
    };
    bindActorContext(el, el.dataset.aname);
  });
  hidden($("actor-more-wrap"), actorShown >= actorsView.length);
}

async function openActor(name) {
  const d = await japi(`/api/actor?name=${encodeURIComponent(name)}`);
  if (d.error) throw new Error(d.error);
  const photo = `/emby/Items/person_${encodeURIComponent(d.name)}/Images/Primary?maxWidth=500${d.thumbTag ? `&v=${d.thumbTag}` : ""}`;
  const facts = [];
  if (d.birthday) facts.push(`生日 ${esc(d.birthday)}`);
  if (d.birthplace) facts.push(`出生地 ${esc(d.birthplace)}`);
  if (d.heightCm) facts.push(`身高 ${d.heightCm}cm`);
  if (d.weightKg) facts.push(`体重 ${d.weightKg}kg`);
  if (d.measurements) facts.push(`尺寸 ${esc(d.measurements)}`);
  if (d.cupSize) facts.push(`${esc(d.cupSize)}`);
  if (d.productionYear) facts.push(`作品 ${d.productionYear} 出道`);
  if (d.gender) facts.push(d.gender === "female" ? "女" : d.gender === "male" ? "男" : esc(d.gender));
  const works = d.works || [];
  $("modal-body").innerHTML = `
    <div class="actor-detail">
      <div class="actor-hero" id="actor-hero" style="background-image:url('${esc(photo)}')">
        <div class="actor-hero-mask"></div>
        <div class="actor-hero-in">
          <div class="actor-hero-photo-wrap">
            <img class="actor-hero-photo" id="actor-hero-photo" src="${esc(photo)}" alt="">
            <button class="actor-cam" id="actor-avatar-btn" title="换头像">换头像</button>
          </div>
          <div class="actor-hero-txt">
            <h2>${esc(d.name)}</h2>
            ${d.originalTitle && d.originalTitle !== d.name ? `<div class="actor-orig">${esc(d.originalTitle)}</div>` : ""}
            ${facts.length ? `<div class="actor-facts">${facts.map((f) => `<span>${f}</span>`).join("")}</div>` : ""}
          </div>
        </div>
      </div>
      <div id="actor-avatar-panel" class="avatar-panel hidden">
        <div class="avatar-panel-head">
          <span id="actor-avatar-state" class="hint">点一张设为头像</span>
          <button id="actor-avatar-close" class="ghost small">收起</button>
        </div>
        <div id="actor-avatar-grid" class="avatar-grid"></div>
      </div>
      ${(d.tags || []).length ? `<div class="actor-tags">${d.tags.slice(0, 20).map((t) => `<span class="fchip">${esc(t)}</span>`).join("")}</div>` : ""}
      ${d.overview ? `<p class="detail-overview">${esc(d.overview)}</p>` : (!facts.length ? '<p class="hint">这位演员还没有简介、生日等资料。</p>' : "")}
      ${(d.links || []).length ? `<div class="actor-links">${d.links.map((l) => `<a class="fchip" href="${esc(l.url)}" target="_blank" rel="noopener">${esc(l.name)} ↗</a>`).join("")}</div>` : ""}
      <h3 class="sec-title">作品 <span class="hint">${works.length}</span></h3>
      ${works.length ? `<div class="hscroll">${works.map((w) => `
        <div class="poster-card" data-work="${w.id}">
          <div class="poster-wrap">
            ${w.poster ? `<img src="${esc(w.poster)}" decoding="async" alt="">` : '<div class="noimg">无海报</div>'}
            ${w.rating ? `<span class="poster-rating">★ ${w.rating}</span>` : ""}
          </div>
          <div class="poster-title">${esc(w.title)}</div>
          <div class="poster-sub">${esc(w.year)}</div>
        </div>`).join("")}</div>` : '<p class="hint">（暂无作品）</p>'}
      <div class="btn-row"><button id="modal-close3" class="ghost">关闭</button></div>
    </div>`;
  hidden($("modal"), false);
  $("modal-body").querySelectorAll("[data-work]").forEach((el) => {
    el.onclick = () => openItem(el.dataset.work).catch(() => {});
  });
  const c = $("modal-close3");
  if (c) c.onclick = () => hidden($("modal"), true);
  const cam = $("actor-avatar-btn");
  if (cam) cam.onclick = () => pickActorAvatar(d.name).catch((e) => {
    const st = $("actor-avatar-state");
    if (st) st.textContent = `失败：${e.message}`;
  });
  const ac = $("actor-avatar-close");
  if (ac) ac.onclick = () => hidden($("actor-avatar-panel"), true);
}

/** 独立的换头像弹层：不从详情页走，避免"点了长按菜单却跳到详情页"的困惑 */
async function openAvatarPicker(name) {
  const body = $("modal-body");
  if (!body) return;
  body.innerHTML = `
    <div class="dir-wrap">
      <div class="dir-head"><span class="dir-crumb">给「${esc(name)}」换头像</span></div>
      <p class="hint" id="avp-state">正在从 actor-em 拉候选图…</p>
      <div id="avp-grid" class="avatar-grid"></div>
      <div class="dir-foot"><button id="avp-close" class="ghost block-btn">关闭</button></div>
    </div>`;
  hidden($("modal"), false);
  const close = $("avp-close");
  if (close) close.onclick = () => hidden($("modal"), true);

  const st = $("avp-state");
  const grid = $("avp-grid");
  const d = await japi(`/api/actor/avatars?name=${encodeURIComponent(name)}`);
  if (d.error) { if (st) st.textContent = `失败：${d.error}`; return; }
  const cands = d.candidates || [];
  if (!cands.length) {
    if (st) st.textContent = d.key
      ? "这位演员在 StashDB / JavStash 里没有候选图"
      : "这位演员没有 JavStash/StashDB/TPDB ID，定位不到 actor-em 的记录";
    return;
  }
  if (st) st.textContent = `${cands.length} 张候选 · 点一张设为头像`;
  grid.innerHTML = cands.map((c, i) => `
    <div class="avatar-cand" data-i="${i}">
      <img src="${esc(c.url)}" loading="lazy" alt="">
      <span class="avatar-cand-site">${esc(c.site)}</span>
    </div>`).join("");
  grid.querySelectorAll(".avatar-cand").forEach((el) => {
    el.onclick = () => applyAvatarFromPicker(name, cands[Number(el.dataset.i)].url).catch(() => {});
  });
}

async function applyAvatarFromPicker(name, url) {
  const st = $("avp-state");
  if (st) st.textContent = "正在保存…";
  const r = await japi("/api/actor/avatar", { method: "POST", body: JSON.stringify({ name, url }) });
  if (r.error) { if (st) st.textContent = `失败：${r.error}`; return; }
  hidden($("modal"), true);
  toast(r.dispatched ? "头像已更新，并已同步给 actor-em" : `头像已更新（actor-em 未同步：${r.error || "未知"}）`, r.dispatched ? "ok" : "err");
  bumpActorTileThumb(name, url);
}

async function pickActorAvatar(name) {
  const panel = $("actor-avatar-panel");
  const grid = $("actor-avatar-grid");
  const st = $("actor-avatar-state");
  if (!panel || !grid) return;
  hidden(panel, false);
  grid.innerHTML = "";
  if (st) st.textContent = "正在从 actor-em 拉候选图…";
  const d = await japi(`/api/actor/avatars?name=${encodeURIComponent(name)}`);
  if (d.error) { if (st) st.textContent = `失败：${d.error}`; return; }
  const cands = d.candidates || [];
  if (!cands.length) {
    if (st) st.textContent = d.key
      ? "这位演员在 StashDB / JavStash 里没有候选图"
      : "这位演员没有 JavStash/StashDB/TPDB ID，定位不到 actor-em 的记录";
    return;
  }
  if (st) st.textContent = `${cands.length} 张候选 · 点一张设为头像`;
  grid.innerHTML = cands.map((c, i) => `
    <div class="avatar-cand" data-i="${i}">
      <img src="${esc(c.url)}" loading="lazy" alt="">
      <span class="avatar-cand-site">${esc(c.site)}</span>
    </div>`).join("");
  grid.querySelectorAll(".avatar-cand").forEach((el) => {
    el.onclick = () => applyActorAvatar(name, cands[Number(el.dataset.i)].url).catch((e) => {
      if (st) st.textContent = `失败：${e.message}`;
    });
  });
}

async function applyActorAvatar(name, url) {
  const st = $("actor-avatar-state");
  if (st) st.textContent = "正在保存…";
  const r = await japi("/api/actor/avatar", { method: "POST", body: JSON.stringify({ name, url }) });
  if (r.error) { if (st) st.textContent = `失败：${r.error}`; return; }
  if (st) {
    st.textContent = r.dispatched
      ? "成功：已生效，并已同步给 actor-em（那边会自动写回数据库并重建页面）"
      : `成功：本地已生效；actor-em 未同步：${r.error || "未知原因"}`;
  }
  const img = $("actor-hero-photo");
  if (img) img.src = url;
  const hero = $("actor-hero");
  if (hero) hero.style.backgroundImage = `url('${url}')`;
  bumpActorTileThumb(name, url);
}

function bumpActorTileThumb(name, url) {
  const a = actorsMap.get(name);
  if (a) { a.hasThumb = true; a.thumbTag = "n" + Date.now().toString(36); }
  const box = $("actor-grid");
  if (!box) return;
  box.querySelectorAll(".actor-tile").forEach((el) => {
    if (el.dataset.aname !== name) return;
    const img = el.querySelector(".actor-photo img");
    if (img) img.src = url;
  });
}

/* ---------- 演员长按 / 右键快捷菜单 ---------- */
let lpTimer = null;
let lpFired = false;

/** 菜单关闭后短时间内吞掉一次 click，避免穿透到下面的卡片 */
function swallowNextClick(ms = 600) {
  const stop = (e) => { e.preventDefault(); e.stopPropagation(); };
  document.addEventListener("click", stop, { capture: true, once: true });
  setTimeout(() => document.removeEventListener("click", stop, true), ms);
}

function hideActorMenu() {
  const el = document.getElementById("actor-menu");
  if (el) el.remove();
  if (hideActorMenu._closer) {
    document.removeEventListener("pointerdown", hideActorMenu._closer, true);
    hideActorMenu._closer = null;
  }
}

async function refreshOneActor(name) {
  // 手动刷新就是「不信旧数据，整条重拉」，所以固定用 full 覆盖
  toast(`正在重新拉取「${name}」…`);
  const r = await japi("/api/actors/refresh", { method: "POST", body: JSON.stringify({ only_names: [name], mode: "full" }) });
  const ok = !r.error;
  toast(ok ? `已提交「${name}」，几分钟后点「重新载入」` : `提交失败：${r.error || "未知错误"}`, ok ? "ok" : "err");
}

function showActorMenu(name, x, y) {
  hideActorMenu();
  const el = document.createElement("div");
  el.id = "actor-menu";
  el.className = "ctx-menu";
  el.innerHTML = `
    <div class="ctx-title">${esc(name)}</div>
    <button data-act="refresh">刷新这位演员</button>
    <button data-act="detail">查看资料</button>
    <button data-act="avatar">换头像</button>`;
  document.body.appendChild(el);

  const w = 180, h = 190;
  const left = Math.min(Math.max(8, x - w / 2), window.innerWidth - w - 8);
  const top = Math.min(Math.max(8, y - h - 10), window.innerHeight - h - 8);
  el.style.left = left + "px";
  el.style.top = top + "px";

  // 用 pointerdown 而不是 click：长按之后部分安卓浏览器不会再派发 click
  el.querySelectorAll("button").forEach((b) => {
    b.addEventListener("pointerdown", async (e) => {
      e.preventDefault();
      e.stopPropagation();
      const act = b.dataset.act;
      hideActorMenu();
      swallowNextClick();
      if (act === "refresh") { await refreshOneActor(name); return; }
      if (act === "detail") { await openActor(name).catch(() => {}); return; }
      if (act === "avatar") { await openAvatarPicker(name).catch((e) => toast(e.message, "err")); }
    });
  });

  requestAnimationFrame(() => el.classList.add("show"));
  // 点外面关闭：capture 阶段监听，点菜单内部不受影响
  const closer = (ev) => {
    if (!el.contains(ev.target)) hideActorMenu();
  };
  hideActorMenu._closer = closer;
  setTimeout(() => document.addEventListener("pointerdown", closer, true), 0);
  window.addEventListener("scroll", hideActorMenu, { once: true, capture: true });
}

/** 给一张演员卡挂上 右键 / 长按 */
function bindActorContext(el, name) {
  el.addEventListener("contextmenu", (e) => {
    e.preventDefault();
    if (actorSelectMode) return;
    showActorMenu(name, e.clientX, e.clientY);
  });
  el.addEventListener("touchstart", (e) => {
    if (actorSelectMode) return;
    const t = e.touches[0];
    lpFired = false;
    clearTimeout(lpTimer);
    lpTimer = setTimeout(() => {
      lpFired = true;
      showActorMenu(name, t.clientX, t.clientY);
    }, 1200);   // 1.2 秒，避免轻划被误判成长按
  }, { passive: true });
  const cancel = () => clearTimeout(lpTimer);
  el.addEventListener("touchend", cancel);
  el.addEventListener("touchmove", cancel, { passive: true });
  el.addEventListener("touchcancel", cancel);
}

function toggleActorSelect(name) {
  if (actorSel.has(name)) actorSel.delete(name); else actorSel.add(name);
  const box = $("actor-grid");
  if (box) {
    box.querySelectorAll(".actor-tile").forEach((el) => {
      if (el.dataset.aname !== name) return;
      const on = actorSel.has(name);
      el.classList.toggle("selected", on);
      const c = el.querySelector(".actor-check");
      if (c) c.classList.toggle("on", on);
    });
  }
  renderActorSelBar();
}

function renderActorSelBar() {
  const bar = $("actor-selbar");
  if (!bar) return;
  hidden(bar, !actorSelectMode);
  const cnt = $("actor-selcount");
  if (cnt) cnt.textContent = `已选 ${actorSel.size} 位`;
  const btn = $("actor-sel-refresh");
  if (btn) btn.disabled = actorSel.size === 0;
}

function setActorSelectMode(on) {
  actorSelectMode = on;
  const btn = $("actors-select");
  if (btn) { btn.textContent = on ? "完成" : "选择"; btn.classList.toggle("active", on); }
  const box = $("actor-grid");
  if (box) {
    box.querySelectorAll(".actor-tile").forEach((el) => {
      const name = el.dataset.aname;
      const photo = el.querySelector(".actor-photo");
      let c = el.querySelector(".actor-check");
      if (on && !c && photo) {
        photo.insertAdjacentHTML("beforeend", `<span class="actor-check ${actorSel.has(name) ? "on" : ""}"></span>`);
      } else if (!on && c) {
        c.remove();
      }
      el.classList.toggle("selected", on && actorSel.has(name));
    });
  }
  renderActorSelBar();
}

async function refreshSelectedActors() {
  const names = [...actorSel];
  const st = $("actors-state");
  if (!names.length) { toast("还没有勾选演员", "err"); return; }
  toast(`正在提交 ${names.length} 位演员…`);
  if (st) st.textContent = `正在提交 ${names.length} 位演员…`;
  const r = await japi("/api/actors/refresh", { method: "POST", body: JSON.stringify({ only_names: names, mode: "full" }) });
  const ok = !r.error;
  const msg = ok
    ? `已提交 ${names.length} 位，Actions 跑完点「重新载入」`
    : `提交失败：${r.error || "未知错误"}`;
  if (st) st.textContent = (ok ? "成功：" : "失败：") + msg;
  toast(msg, ok ? "ok" : "err");
}

async function reloadActors() {
  const st = $("actors-state");
  toast("正在重新载入演员数据…");
  if (st) st.textContent = "正在重新载入…";
  const d = await japi("/api/actors");
  actorsAll = d.items || [];
  actorSel.clear();
  renderActorFilters();
  applyActorFilters();
  const msg = `已载入 ${actorsAll.length} 位，其中 ${d.withProfile ?? "-"} 位有档案`;
  if (st) st.textContent = "成功：" + msg;
  toast(msg, "ok");
}

async function refreshActors(mode) {
  const body = { mode: "incremental" };
  if (mode === "missing") {
    const names = actorsAll.filter((a) => !a.hasProfile).map((a) => a.name);
    if (!names.length) { $("actors-state").textContent = "没有缺资料的演员"; toast("没有缺资料的演员", "ok"); return; }
    body.only_names = names;
  } else {
    body.mode = "full";
  }
  $("actors-state").textContent = "正在提交刷新任务…";
  toast("正在提交刷新任务…");
  const r = await japi("/api/actors/refresh", { method: "POST", body: JSON.stringify(body) });
  const ok = !r.error;
  const msg = ok ? "已触发刷新任务，稍后点「重新载入」" : `提交失败：${r.error || "未知错误"}`;
  $("actors-state").textContent = (ok ? "成功：" : "失败：") + msg;
  toast(msg, ok ? "ok" : "err");
}
