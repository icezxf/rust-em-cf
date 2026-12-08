/**
 * QMS 同源字典（amane / mdcx），本地文件加载，供日系/欧美刮削共用：
 *   - mapping_actor.xml : 演员名中文化（jp/别名 → zh_cn）
 *   - mapping_info.xml  : tag / series / director / studio 中文化；zh_cn="删除" 表示丢弃
 *   - c_number.json     : 番号 → 中文标题
 * 未命中保留原值。加载一次后缓存。
 */
import fs from 'node:fs';
import path from 'node:path';

const DATA = path.resolve(import.meta.dirname, '../data');
let actorMap = null, infoDict = null, titleMap = null;
const jpMap = new Map();   // 中文名/别名/日文名 → 日文名（gfriends 头像按日文名索引）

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
const actors = () => (actorMap ||= parseXml('mapping_actor.xml', ['zh_cn', 'keyword']));
const info = () => (infoDict ||= parseXml('mapping_info.xml', ['zh_cn', 'keyword']));
const titles = () => {
  if (titleMap) return titleMap;
  titleMap = new Map();
  try { titleMap = new Map(Object.entries(JSON.parse(fs.readFileSync(path.join(DATA, 'c_number.json'), 'utf8')))); } catch {}
  return titleMap;
};

/** 中文名 → 日文名（未命中返回原名）。gfriends 头像索引用的是日文名 */
export function jpActor(name) {
  const n = String(name || '').trim();
  if (!n) return n;
  actors();                       // 确保 jpMap 已填充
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
export function infoMap(value) {
  const v = String(value || '').trim();
  if (!v) return null;
  const zh = info().get(v) || info().get(v.replace(/\s+/g, ''));
  if (!zh) return null;
  if (zh === '删除') return { drop: true };
  return { value: zh };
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
