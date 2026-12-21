/**
 * gfriends 演员头像（https://github.com/gfriends/gfriends）
 *
 * 索引 Filetree.json 结构：{ Content: { 目录名: { 文件名: "实际文件名?t=时间戳" } } }
 * 图片地址：https://cdn.jsdelivr.net/gh/gfriends/gfriends@master/Content/<目录>/<实际文件名>
 *
 * gfriends 的键是**日文名**，所以调用方先用 dict.jpCandidates() 把中文名转成日文候选。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const MIRRORS = [
  'https://cdn.jsdelivr.net/gh/gfriends/gfriends@master/Filetree.json',
  'https://raw.githubusercontent.com/gfriends/gfriends/master/Filetree.json',
];
const CACHE_FILE = path.join(os.tmpdir(), 'gfriends-filetree.json');
const CACHE_SHA_FILE = CACHE_FILE + '.sha';
// 注意：Filetree.json 每天更新，不能用固定 TTL 缓存（会陈旧）。
// 用 GitHub commit SHA 判断：SHA 未变才复用缓存，变了就重新下载。

let avatars = null;
let loading = null;

const strip = (n) => String(n || '')
  .replace(/\.(jpg|jpeg|png|webp)$/i, '')
  .replace(/^AI-Fix-/i, '')          // 同一个人常同时有原图与 AI-Fix 版
  .trim();

function buildUrl(dir, value) {
  const [file, query] = String(value || '').split('?');
  const safe = (s) => encodeURIComponent(s).replace(/%2F/gi, '/');
  const url = `https://cdn.jsdelivr.net/gh/gfriends/gfriends@master/Content/${safe(dir)}/${safe(file)}`;
  return query ? `${url}?${query}` : url;
}

/** 拉索引（带磁盘缓存 + 镜像回退），压平成 名字 → 头像 URL */
async function loadIndex() {
  let raw = null;
  let currentSha = '';
  try {
    const rr = await fetch('https://api.github.com/repos/gfriends/gfriends/commits?path=Filetree.json&per_page=1', {
      headers: { Accept: 'application/vnd.github+json', ...(process.env.GITHUB_TOKEN ? { Authorization: `Bearer ${process.env.GITHUB_TOKEN}` } : {}) },
      signal: AbortSignal.timeout(30000),
    });
    if (rr.ok) { const arr = await rr.json(); currentSha = Array.isArray(arr) && arr[0] ? arr[0].sha : ''; }
  } catch { /* 查询失败 → 保守下载 */ }
  if (currentSha) {
    try {
      if (fs.readFileSync(CACHE_SHA_FILE, 'utf8').trim() === currentSha) raw = fs.readFileSync(CACHE_FILE);
    } catch { /* 无缓存 */ }
  }
  if (!raw) {
    for (const url of MIRRORS) {
      try {
        const r = await fetch(url, { signal: AbortSignal.timeout(60000) });
        if (!r.ok) continue;
        const buf = Buffer.from(await r.arrayBuffer());
        if (buf.length < 1024 * 100) continue;      // 明显不对
        raw = buf;
        try {
          fs.writeFileSync(CACHE_FILE, buf);
          if (currentSha) fs.writeFileSync(CACHE_SHA_FILE, currentSha);
        } catch { /* 写不进缓存不影响 */ }
        break;
      } catch { /* 换下一个镜像 */ }
    }
  }
  if (!raw) return new Map();

  let data = null;
  try { data = JSON.parse(raw.toString('utf8')); } catch { return new Map(); }
  const content = data && data.Content;
  if (!content || typeof content !== 'object') return new Map();

  const out = new Map();
  for (const [dir, files] of Object.entries(content)) {
    if (!files || typeof files !== 'object') continue;
    for (const [fname, value] of Object.entries(files)) {
      if (!value) continue;
      const url = buildUrl(dir, value);
      const key = strip(fname);
      if (key && !out.has(key)) out.set(key, url);
    }
  }
  return out;
}

/** 确保索引已加载（并发安全：多次调用只拉一次） */
export function ensureIndex() {
  if (avatars) return Promise.resolve(avatars);
  if (!loading) {
    loading = loadIndex()
      .then((m) => { avatars = m; return m; })
      .catch(() => { avatars = new Map(); return avatars; })
      .finally(() => { loading = null; });
  }
  return loading;
}

/** 按候选名（日文优先）找头像 URL，找不到返回空串 */
export async function avatarFor(names = []) {
  const map = await ensureIndex();
  if (!map.size) return '';
  for (const n of names) {
    const key = strip(n);
    if (key && map.has(key)) return map.get(key);
  }
  return '';
}
