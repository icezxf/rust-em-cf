/**
 * QMS 同源字典（amane / mdcx），本地文件加载，供日系/欧美刮削共用：
 *   - mapping_actor.xml : 演员名中文化（jp/别名 → zh_cn）
 *   - mapping_info.xml  : tag / series / director / studio 中文化；zh_cn="删除" 表示丢弃
 *   - c_number.json     : 番号 → 中文标题
 * 未命中保留原值。加载一次后缓存。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const DATA = path.resolve(import.meta.dirname, '../data');
let actorMap = null, infoDict = null, titleMap = null;
const jpMap = new Map();   // 中文名/别名/日文名 → 日文名（gfriends 头像按日文名索引）
let csvMap = null;         // actor_dict.csv：别名/日文名 → {zh, jp}
let csvText = null;        // 汇总字典原文（运行时下载，见 warmActorDict）
let mdcxByJp = null;       // mdcx 行的「日文名 → 中文名」，作为最终中文名裁决

function parseXml(file, attrNames) {
  const m = new Map();
  try {
    const xml = fs.readFileSync(path.join(DATA, file), 'utf8');
    const re = /<a\s+[^>]*\/>/g;
    for (const hit of xml.matchAll(re)) {
      const tag = hit[0];
      const attrs = {};
      for (const a of attrNames.concat(['jp'])) {
        const mm = tag.match(new RegExp(`${a}="([^"]*)"`));
        attrs[a] = mm ? mm[1] : '';
      }
      const zh = (attrs.zh_cn || '').trim();
      const kw = (attrs.keyword || '').trim();
      if (!zh || !kw) continue;
      const jp = (attrs.jp || '').trim();
      if (jp) { if (!jpMap.has(zh)) jpMap.set(zh, jp); if (!jpMap.has(jp)) jpMap.set(jp, jp); }
      for (const k of kw.split(',')) {
        const key = k.trim();
        if (key && !m.has(key)) m.set(key, zh);
        if (key && jp && !jpMap.has(key)) jpMap.set(key, jp);
      }
    }
  } catch { /* 字典缺失保持空 */ }
  return m;
}
/**
 * 预热演员汇总字典（actor-em 的 actor_dict.csv）。
 * 字典 3.4MB 不适合放进仓库，所以运行时下载并缓存；
 * 抓取流程开始前调用一次即可（调用方 await）。
 */
export async function warmActorDict() {
  if (csvText !== null) return;
  csvText = await ensureActorCsv();
  csvMap = null;                      // 让下次 actorCsv() 重新构建
  // 打日志：确认汇总字典到底有没有加载（拿不到就只能退回 amane，名字会不一致）
  const rows = csvText ? csvText.split('\n').length : 0;
  if (rows > 1000) console.log(`     · 演员汇总字典：actor-em actor_dict.csv（${rows} 行，mdcx 优先）`);
  else console.log('     ! 演员汇总字典未加载（回退 mapping_actor.xml / amane 口径）');
}

/** 极简 CSV 解析（支持双引号包裹与转义） */
function parseCsvLine(line) {
  const out = [];
  let cur = '';
  let q = false;
  for (let i = 0; i < line.length; i += 1) {
    const c = line[i];
    if (q) {
      if (c === '"' && line[i + 1] === '"') { cur += '"'; i += 1; }
      else if (c === '"') q = false;
      else cur += c;
    } else if (c === '"') q = true;
    else if (c === ',') { out.push(cur); cur = ''; }
    else cur += c;
  }
  out.push(cur);
  return out;
}

/**
 * actor_dict.csv（来自 actor-em）：别名,日文名,中文名,来源
 * QMS 用的是 **mdcx** 的中文名（如 伊賀まこ → 伊贺真子），
 * 我们原来只用 mapping_actor.xml（amane → 伊贺まこ），所以名字对不上。
 * 这里 amane 先、mdcx 后覆盖 → mdcx 胜出。
 */
/** actor-em 的汇总字典（mdcx+amane 合并，3.4MB）：不 vendored，运行时下载并缓存 7 天 */
const ACTOR_CSV_URL = 'https://raw.githubusercontent.com/icezxf/actor-em/main/actor_dict.csv';
const ACTOR_CSV_CACHE = path.join(os.tmpdir(), 'actor_dict.csv');
const ACTOR_CSV_TTL_MS = 7 * 24 * 3600 * 1000;

async function ensureActorCsv() {
  const local = path.join(DATA, 'actor_dict.csv');
  try { return fs.readFileSync(local, 'utf8'); } catch { /* 没有本地副本 */ }
  try {
    const st = fs.statSync(ACTOR_CSV_CACHE);
    if (Date.now() - st.mtimeMs < ACTOR_CSV_TTL_MS) return fs.readFileSync(ACTOR_CSV_CACHE, 'utf8');
  } catch { /* 没缓存 */ }
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      const r = await fetch(ACTOR_CSV_URL, { signal: AbortSignal.timeout(90000) });
      if (!r.ok) { await new Promise((res) => setTimeout(res, 2000)); continue; }
      const text = await r.text();
      if (text.length < 1024 * 100) continue;      // 明显不完整
      try { fs.writeFileSync(ACTOR_CSV_CACHE, text); } catch { /* 写不进缓存不影响 */ }
      return text;
    } catch { await new Promise((res) => setTimeout(res, 2000)); }
  }
  return '';
}

function actorCsv() {
  if (csvMap) return csvMap;
  csvMap = new Map();
  mdcxByJp = new Map();
  try {
    const text = csvText || '';
    const lines = text.split(/\r?\n/).filter(Boolean);
    const rows = lines.slice(1).map(parseCsvLine);   // 跳过表头
    for (const pass of ['amane', 'mdcx']) {
      for (const r of rows) {
        if (String(r[3] || '').trim() !== pass) continue;
        const alias = String(r[0] || '').trim();
        const jp = String(r[1] || '').trim();
        const zh = String(r[2] || '').trim();
        if (!zh) continue;
        const val = { zh, jp: jp || alias };
        if (alias) csvMap.set(alias, val);
        if (jp) csvMap.set(jp, val);
        // mdcx 行额外记录：日文名 → 中文名（QMS 口径，用它做最终裁决）
        if (pass === 'mdcx' && jp) mdcxByJp.set(jp, zh);
      }
    }
  } catch { /* 缺文件就当空 */ }
  return csvMap;
}

const actors = () => (actorMap ||= parseXml('mapping_actor.xml', ['zh_cn', 'keyword']));
const info = () => {
  if (infoDict) return infoDict;
  // 主字典：amane（与 QMS 同源同版本）；补充字典：AllAVManager（435 条 / 2974 关键词）
  // 合并策略：主字典优先，ext 只补「主字典没有的 keyword」，避免改变与 QMS 一致的结果
  infoDict = parseXml('mapping_info.xml', ['zh_cn', 'keyword']);
  try {
    const ext = parseXml('mapping_info_ext.xml', ['zh_cn', 'keyword']);
    for (const [k, v] of ext) if (!infoDict.has(k)) infoDict.set(k, v);
  } catch { /* 没有补充字典就用主字典 */ }
  return infoDict;
};
const titles = () => {
  if (titleMap) return titleMap;
  titleMap = new Map();
  try { titleMap = new Map(Object.entries(JSON.parse(fs.readFileSync(path.join(DATA, 'c_number.json'), 'utf8')))); } catch {}
  return titleMap;
};

/**
 * QMS service.go:47 片商硬编码表（mapping_info.xml 不含片商翻译，所以先过这张表）
 * 逐字照抄 QMS 的 5 条。
 */
const STUDIO_OVERRIDES = new Map([
  ['エスワン ナンバーワンスタイル', 'S1'],
  ['エスワン', 'S1'],
  ['ムーディーズ', 'Moodyz'],
  ['プレステージ', 'Prestige'],
  ['アイデアポケット', 'IP社'],
]);

/** QMS translateStudio：命中硬编码就返回，否则原样 */
export function translateStudio(name) {
  const n = String(name || '').trim();
  if (!n) return n;
  return STUDIO_OVERRIDES.get(n) || n;
}

/** 中文名 → 日文名（未命中返回原名）。gfriends 头像索引用的是日文名 */
export function jpActor(name) {
  const n = String(name || '').trim();
  if (!n) return n;
  const c = actorCsv();
  const hit = c.get(n) || c.get(n.replace(/\s+/g, ''));
  if (hit && hit.jp) return hit.jp;               // CSV 直接给了日文名
  actors();                                        // 确保 jpMap 已填充
  return jpMap.get(n) || jpMap.get(n.replace(/\s+/g, '')) || n;
}

/** 一个演员可能的所有日文候选名（日文名 + 原名 + 去空格） */
export function jpCandidates(name) {
  const n = String(name || '').trim();
  if (!n) return [];
  actors();
  const out = new Set();
  const jp = jpMap.get(n) || jpMap.get(n.replace(/\s+/g, ''));
  if (jp) out.add(jp);
  out.add(n);
  out.add(n.replace(/\s+/g, ''));
  return [...out].filter(Boolean);
}

/** 演员名中文化（精确 → 去空格），未命中保留原名 */
export function zhActor(name) {
  const n = String(name || '').trim();
  if (!n) return n;
  const c = actorCsv();
  const hit = c.get(n) || c.get(n.replace(/\s+/g, ''));
  if (hit) {
    // 还要过一道 mdcx 裁决：同一个人可能有 amane 的「伊贺まこ」和 mdcx 的「伊贺真子」，
    // 拿到日文名后用 mdcx 表统一成 QMS 口径
    const final = (mdcxByJp && hit.jp) ? mdcxByJp.get(hit.jp) : '';
    if (final) return final;
    if (hit.zh) return hit.zh;
  }
  const d = actors();
  return d.get(n) || d.get(n.replace(/\s+/g, '')) || n;
}
export function zhActors(list = []) {
  return (list || []).map((a) => {
    if (typeof a === 'string') return zhActor(a);
    return { ...a, name: zhActor(a.name), aliases: Array.isArray(a.aliases) ? a.aliases.map(zhActor) : a.aliases };
  });
}

/**
 * info 字典翻译：命中「删除」返回 {drop:true}；命中翻译返回 {value}；未命中 null
 */
/**
 * 字典匹配的候选变体：字典的 keyword 用的是「・」，而各 provider 给的分隔符
 * 可能是「、」「·」「・」混用（658 的 ファン感謝、訪問 就因此没命中「感谢祭」）。
 * 另外像 blu-ray（ブルーレイ）这种「英文（日文）」写法，要去括号里的部分再试一次。
 */
function infoVariants(v) {
  const out = new Set();
  const push = (x) => { const t = String(x || '').trim(); if (t) out.add(t); };
  push(v);
  push(v.replace(/\s+/g, ''));
  for (const base of [...out]) {
    push(base.replace(/[・·]/g, '、'));
    push(base.replace(/[、·]/g, '・'));
    push(base.replace(/[、・]/g, '·'));
  }
  for (const base of [...out]) {
    const inner = base.match(/[（(]([^）)]+)[）)]/);
    if (inner) push(inner[1]);
    const outer = base.replace(/[（(][^）)]*[）)]/g, '').trim();
    if (outer) push(outer);
  }
  return [...out];
}

export function infoMap(value) {
  const v = String(value || '').trim();
  if (!v) return null;
  for (const cand of infoVariants(v)) {
    const zh = info().get(cand) || info().get(cand.replace(/\s+/g, ''));
    if (!zh) continue;
    if (zh === '删除') return { drop: true };
    return { value: zh };
  }
  return null;
}

/** 番号 → 中文标题（含去前导零备用 key） */
export function titleForCode(code, originalTitle = '') {
  const c = String(code || '').toUpperCase();
  if (!c) return originalTitle;
  const d = titles();
  const hit = d.get(c) || d.get(String(Number(c.replace(/^0+/, '')) || c));
  return hit || originalTitle;
}

/** QMS 片商硬编码映射（service.go translateStudio） */
const STUDIO_FIX = {
  'エスワン ナンバーワンスタイル': 'S1', 'エスワン': 'S1',
  'ムーディーズ': 'Moodyz', 'プレステージ': 'Prestige', 'アイデアポケット': 'IP社',
};
export function zhStudio(studio) {
  const s = String(studio || '').trim();
  if (!s) return s;
  if (STUDIO_FIX[s]) return STUDIO_FIX[s];
  const hit = infoMap(s);
  return hit && !hit.drop ? hit.value : s;
}

/** 对整条元数据应用字典（QMS service.go 后处理顺序） */
export function applyDictionaries(meta) {
  const logs = [];
  if (!meta) return logs;
  if (meta.code && meta.title) {
    const t = titleForCode(meta.code, meta.title);
    if (t !== meta.title) { logs.push(`标题: ${meta.code} → ${t}`); meta.title = t; }
  }
  meta.actors = zhActors(meta.actors);
  // 厂牌 label 也过一遍字典（QMS 没做，但同一个字典里有片商/厂牌条目，映射了更统一）
  if (meta.label) {
    const before = meta.label;
    const hit = infoMap(meta.label);
    if (hit && hit.drop) meta.label = '';
    else if (hit && hit.value) meta.label = hit.value;
    if (meta.label !== before) logs.push(`厂牌: ${before} → ${meta.label || '(删除)'}`);
  }
  // QMS service.go:324-337：片商先过硬编码表，再走字典
  // 片商：先硬编码 studioOverrides，再用字典兜底（QMS service.go:324-334）
  if (meta.studio) {
    const before = meta.studio;
    let s2 = translateStudio(meta.studio);
    const hit = infoMap(s2);
    if (hit && !hit.drop && hit.value) s2 = hit.value;
    if (s2 !== before) logs.push(`片商: ${before} → ${s2}`);
    meta.studio = s2;
  }
  // 系列：字典映射，命中「删除」就丢弃（QMS service.go:294-307）
  if (meta.series) {
    const hit = infoMap(meta.series);
    if (hit && hit.drop) { logs.push(`系列: 丢弃 ${meta.series}`); meta.series = ''; }
    else if (hit && hit.value) { logs.push(`系列: ${meta.series} → ${hit.value}`); meta.series = hit.value; }
  }
  // 导演：可能是 / 分隔的多人，逐个映射（QMS service.go:310-322）
  if (meta.director) {
    const out = [];
    for (const d of String(meta.director).split('/').map((x) => x.trim()).filter(Boolean)) {
      const hit = infoMap(d);
      if (hit && hit.drop) { logs.push(`导演: 丢弃 ${d}`); continue; }
      if (hit && hit.value) { logs.push(`导演: ${d} → ${hit.value}`); out.push(hit.value); }
      else out.push(d);
    }
    meta.director = out.join('/');
  }
  // 标签 / 系列 / 导演：命中删除则丢弃，命中翻译则替换
  if (Array.isArray(meta.tags)) {
    const out = [];
    for (const g of meta.tags) {
      const hit = infoMap(g);
      if (!hit) { out.push(g); continue; }
      if (hit.drop) { logs.push(`标签: 丢弃 ${g}`); continue; }
      out.push(hit.value); logs.push(`标签: ${g} → ${hit.value}`);
    }
    meta.tags = out;
  }
  for (const key of ['series', 'director']) {
    if (!meta[key]) continue;
    const hit = infoMap(meta[key]);
    if (!hit) continue;
    if (hit.drop) { logs.push(`${key}: 丢弃 ${meta[key]}`); meta[key] = ''; }
    else { logs.push(`${key}: ${meta[key]} → ${hit.value}`); meta[key] = hit.value; }
  }
  if (meta.studio) meta.studio = zhStudio(meta.studio);
  meta.dictLogs = logs;
  return logs;
}
