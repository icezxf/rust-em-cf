/**
 * 演员名中文化：QMS 同源的 amane 完整字典（mapping_actor.xml，约 860KB）。
 * 字典在 GHA 运行时从仓库读取并解析成 Map（别名匹配）；未命中保留原名。
 */
import fs from 'node:fs';
import path from 'node:path';

const DICT = path.resolve(import.meta.dirname, '../data/mapping_actor.xml');
let map = null;

function load() {
  if (map) return map;
  map = new Map();
  try {
    const xml = fs.readFileSync(DICT, 'utf8');
    // <a zh_cn="中文" zh_tw="..." jp="..." keyword=",别名1,别名2," ... />
    const re = /<a\s+[^>]*zh_cn="([^"]*)"[^>]*keyword="([^"]*)"[^>]*\/>/g;
    for (const m of xml.matchAll(re)) {
      const zh = m[1].trim();
      if (!zh) continue;
      for (const k of m[2].split(',')) {
        const key = k.trim();
        if (key && !map.has(key)) map.set(key, zh);
      }
    }
  } catch { /* 字典缺失时保持空 map */ }
  return map;
}

/** 单个名字中文化（精确匹配，其次去空格） */
export function zhActor(name) {
  const n = String(name || '').trim();
  if (!n) return n;
  const d = load();
  return d.get(n) || d.get(n.replace(/\s+/g, '')) || n;
}

export function zhActors(actors = []) {
  return (actors || []).map((a) => {
    if (typeof a === 'string') return zhActor(a);
    return { ...a, name: zhActor(a.name), aliases: Array.isArray(a.aliases) ? a.aliases.map(zhActor) : a.aliases };
  });
}
