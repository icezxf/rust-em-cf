/**
 * jav50.com 数据源：中文标题 + 中文字幕直链（无验证码）。
 *
 * 页面结构（2026-12 实测）：
 *   GET /zh-Hans/work/<CODE>
 *     <h1>CODE — 中文标题 [演员]</h1>
 *     JSON-LD: "CODE (中文标题) released on YYYY-MM-DD by 片商. Cast: 演员. Themes: 标签."
 *     字幕按钮: href="/subtitles/<code 小写>-zh-Hans.srt"（还有 zh-Hant / en，静态文件直链）
 *   注意：**没有中文简介**（页面只有标题/元信息/播放器/广告）。
 *
 * 字幕文件开头有一条自家广告字幕（「免费四语 AI 字幕 & 高清在线：JAV50.com」），下载后要剥掉。
 *
 * 价值：c_number 字典里 0 条的系列（SONE / START / 部分 VR）它能给出中文标题，
 *       而且字幕不需要过验证码，比 javzimu 更适合当首选。
 */
import { cleanTitle } from './hbook.mjs';

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36';
const BASE = 'https://jav50.com';
// Actions 的 IP 访问 jav50 是 451（地区封锁），所以默认走我们自己的 Worker 代理
const PROXY = process.env.SCRAPE_PROXY || 'https://rust-em-cf.2435817633.workers.dev';

const cache = new Map();

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function get(url, tries = 3) {
  for (let i = 0; i < tries; i += 1) {
    try {
      const r = await fetch(url, {
        headers: { 'User-Agent': UA, 'Accept-Language': 'zh-CN,zh;q=0.9' },
        signal: AbortSignal.timeout(25000),
        redirect: 'follow',
      });
      if (r.status === 404) return null;
      return r;
    } catch (e) {
      if (i === tries - 1) return null;
      await sleep(1500);
    }
  }
  return null;
}

/** 字幕直链（语言：zh-Hans / zh-Hant / en） */
export function subtitleUrl(code, lang = 'zh-Hans') {
  const c = String(code || '').trim().toLowerCase().replace(/[\s_]+/g, '-');
  return `${BASE}/subtitles/${c}-${lang}.srt`;
}

/**
 * 按番号取中文标题（+ 元信息）。
 * @returns {Promise<{title:string, date:string, studio:string, actors:string[], tags:string[], hasSubtitle:boolean, url:string}|null>}
 */
export async function infoByCode(code, { actors = [] } = {}) {
  const c = String(code || '').trim();
  if (!c) return null;
  const key = c.toUpperCase();
  if (cache.has(key)) return cache.get(key);

  // ① Worker 代理（Actions 里直连是 451）
  if (PROXY) {
    for (let i = 0; i < 2; i += 1) {
      try {
        const pr = await fetch(`${PROXY.replace(/\/+$/, '')}/jav50work?code=${encodeURIComponent(c)}`, {
          headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(25000),
        });
        if (pr.ok) {
          const j = await pr.json();
          if (j && j.title) {
            const out2 = {
              title: cleanTitle(String(j.title), c, actors),
              date: String(j.date || ''),
              studio: String(j.studio || ''),
              actors: [], tags: [],
              hasSubtitle: Boolean(j.hasSubtitle),
              url: `${BASE}/zh-Hans/work/${encodeURIComponent(c)}`,
            };
            cache.set(key, out2);
            return out2;
          }
          break;
        }
      } catch { /* 重试一次 */ }
      await sleep(1200);
    }
  }
  const url = `${BASE}/zh-Hans/work/${encodeURIComponent(c)}`;
  const r = await get(url);
  let out = null;
  if (r && r.ok) {
    const html = await r.text();
    const h1 = html.match(/<h1[^>]*>([\s\S]{0,400}?)<\/h1>/);
    const title = h1 ? cleanTitle(h1[1].replace(/<[^>]+>/g, ''), c, actors) : '';
    // JSON-LD：拿发售日/片商/演员/题材
    let date = '';
    let studio = '';
    const ldActors = [];
    const tags = [];
    for (const m of html.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)) {
      try {
        const d = JSON.parse(m[1]);
        const flat = Array.isArray(d) ? d : (d['@graph'] || [d]);
        for (const g of flat) {
          const desc = String((g && g.description) || '');
          if (!desc) continue;
          const dm = desc.match(/released on (\d{4}-\d{2}-\d{2})/);
          if (dm) date = dm[1];
          const sm = desc.match(/by ([^.]+)\./);
          if (sm) studio = sm[1].trim();
          const cm = desc.match(/Cast: ([^.]+)\./);
          if (cm) ldActors.push(...cm[1].split(/[,、]/).map((x) => x.trim()).filter(Boolean));
          const tm = desc.match(/Themes: ([^.]+)\./);
          if (tm) tags.push(...tm[1].split(/[·,、]/).map((x) => x.trim()).filter(Boolean));
        }
      } catch { /* JSON-LD 解析失败忽略 */ }
    }
    const hasSubtitle = /\/subtitles\/[a-z0-9\-]+-(?:zh-Hans|zh-Hant|en)\.srt/i.test(html);
    if (title && [...title].length >= 2) {
      out = { title, date, studio, actors: ldActors, tags, hasSubtitle, url };
    } else if (date || studio) {
      out = { title: '', date, studio, actors: ldActors, tags, hasSubtitle, url };
    }
  }
  cache.set(key, out);
  return out;
}

/** 剥掉字幕里的自家广告条（JAV50 的每条字幕开头都有一条） */
export function stripAds(text) {
  const blocks = String(text || '').replace(/\r\n/g, '\n').split(/\n{2,}/);
  const AD = /jav50|高清在线|免费四语|请到这里|访问我们的商店|我们的商店|网址|官网|广告|telegram|t\.me/i;
  const HARD = /jav50|高清在线|免费四语/i;
  const kept = [];
  let idx = 0;
  for (const b of blocks) {
    const lines = b.split('\n').filter(Boolean);
    if (!lines.length) continue;
    idx += 1;
    const hasIndex = /^\d+$/.test(lines[0].trim());
    const body = (hasIndex ? lines.slice(2) : lines.slice(1)).join(' ');
    if (HARD.test(body)) continue;
    if (idx <= 3 && AD.test(body)) continue;
    kept.push(lines);
  }
  return kept.map((lines, i) => [String(i + 1), ...lines.slice(1)].join('\n')).join('\n\n') + '\n';
}

/**
 * 下载中文字幕（zh-Hans 优先，退回 zh-Hant）。
 * @returns {Promise<{ext:string, buf:Buffer, lang:string}|null>}
 */
export async function downloadSubtitle(code, { prefer = ['zh-Hans', 'zh-Hant'] } = {}) {
  // ① Worker 代理
  if (PROXY) {
    for (const lang of prefer) {
      for (let i = 0; i < 2; i += 1) {
        try {
          const pr = await fetch(`${PROXY.replace(/\/+$/, '')}/sub/jav50?code=${encodeURIComponent(code)}&lang=${lang}`, {
            headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(30000),
          });
          if (pr.ok) {
            const text = await pr.text();
            if (/-->/.test(text)) return { ext: 'srt', buf: Buffer.from(text, 'utf-8'), lang, via: 'worker' };
            break;
          }
          break;   // 该语言没有，换下一个
        } catch { /* 重试 */ }
        await sleep(1200);
      }
    }
  }
  // ② 直连：先走**签名链接**（2026-12 起 jav50 要求 exp/sig，裸 URL 一律 404）
  for (const lang of prefer) {
    const signed = await signedSubtitleUrl(code, lang).catch(() => '');
    const urls = signed ? [signed, subtitleUrl(code, lang)] : [subtitleUrl(code, lang)];
    for (const u of urls) {
      const r = await get(u);
      if (!r || !r.ok) continue;
      const raw = Buffer.from(await r.arrayBuffer());
      if (!raw.length || raw.length > 8 * 1024 * 1024) continue;
      const text = stripAds(raw.toString('utf-8'));
      if (!/-->/.test(text)) continue;
      return { ext: 'srt', buf: Buffer.from(text, 'utf-8'), lang };
    }
  }
  return null;
}

export function clearCache() {
  cache.clear();
}

/**
 * 从作品页解析**签名**字幕地址。
 * 2026-12 起 jav50 改了：直接 GET /subtitles/<code>-<lang>.srt 一律 404，
 * 页面里会给带 exp/sig 的临时链接，例如：
 *   /subtitles/sone-299-zh-Hans.srt?exp=1796875200&sig=xxxx
 * 所以必须先抓作品页，取出 srtUrl 再下载（exp 有时效，取到就立刻下）。
 */
export async function signedSubtitleUrl(code, lang = 'zh-Hans') {
  const c = String(code || '').trim().toUpperCase();
  const page = `${BASE}/zh-Hans/work/${encodeURIComponent(c)}`;
  const r = await get(page);
  if (!r || !r.ok) return '';
  const raw = await r.text();
  // 页面里的 JSON 是转义过的（\"lang\":\"zh-Hans\"），先还原再解析
  const html = raw.replace(/\\"/g, '"').replace(/&amp;/g, '&').replace(/\\u0026/g, '&');
  // 形如 {"lang":"zh-Hans","label":"简体中文 (JAVSub)",...,"srtUrl":"/subtitles/xxx.srt?exp=..&sig=.."}
  const items = [...html.matchAll(/\{"lang":"([a-zA-Z-]+)"[^{}]*?"srtUrl":"([^"]+)"/g)]
    .map((m) => ({ lang: m[1], url: m[2] }));
  if (!items.length) return '';
  const pick = items.find((x) => x.lang === lang)
    || items.find((x) => x.lang === 'zh-Hant')
    || items.find((x) => x.lang === 'zh')
    || items.find((x) => x.lang === 'en')
    || items[0];
  if (!pick?.url) return '';
  return pick.url.startsWith('http') ? pick.url : `${BASE}${pick.url}`;
}
