/**
 * JAV 外挂字幕下载（javzimu.com）。
 *
 * 站方接口（2026-12 实测）：
 *   GET  /api/captcha/challenge        → { captchaId, image(data:svg+xml;base64) }
 *        SVG 里就是 <text> 字母，直接拼出来即可（无需 OCR）
 *   POST /api/captcha/verify {captchaId, answer} → { success, remaining }（一次验证可查 5 次）
 *   GET  /api/search?name=<番号>        → { code:0, data:[{ name, ext, languages, duration, cid, _ts, _sig }] }
 *   GET  /api/download?cid&ext&name&_ts&_sig → 字幕文件字节（application/octet-stream）
 *
 * 注意：搜索/下载都要在验证后的会话里（用 Cookie 维持），所以这里做了简单的会话封装。
 */
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36';
const BASE = 'https://javzimu.com';

const jar = new Map();
let remaining = 0;
let lastCallAt = 0;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const cookieHeader = () => [...jar].map(([k, v]) => `${k}=${v}`).join('; ');

async function req(url, opts = {}, tries = 3) {
  for (let i = 0; i < tries; i += 1) {
    try {
      // 频控：每次请求间隔至少 1.2 秒，避免被站点封
      const wait = 1200 - (Date.now() - lastCallAt);
      if (wait > 0) await sleep(wait);
      lastCallAt = Date.now();
      const r = await fetch(url, {
        ...opts,
        headers: {
          'User-Agent': UA,
          ...(jar.size ? { Cookie: cookieHeader() } : {}),
          ...(opts.headers || {}),
        },
        signal: AbortSignal.timeout(30000),
      });
      for (const c of (r.headers.getSetCookie?.() || [])) {
        const [kv] = c.split(';');
        const j = kv.indexOf('=');
        if (j > 0) jar.set(kv.slice(0, j).trim(), kv.slice(j + 1).trim());
      }
      return r;
    } catch (e) {
      if (i === tries - 1) throw e;
      await sleep(2000);
    }
  }
  return null;
}

/** 解 SVG 验证码：字母就是 <text> 的内容 */
function solveFromSvg(svg) {
  const parts = [...String(svg).matchAll(/<text[^>]*>([^<]*)<\/text>/g)].map((m) => m[1].trim());
  return parts.join('');
}

/** 拿一次验证（可查 5 次） */
async function ensureVerified() {
  if (remaining > 0) return true;
  const r = await req(`${BASE}/api/captcha/challenge`);
  if (!r || !r.ok) return false;
  const ch = await r.json();
  if (!ch?.captchaId || !ch?.image) return false;
  const svg = Buffer.from(String(ch.image).split(',')[1] || '', 'base64').toString('utf-8');
  const answer = solveFromSvg(svg);
  if (!answer) return false;
  const v = await req(`${BASE}/api/captcha/verify`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ captchaId: ch.captchaId, answer }),
  });
  if (!v || !v.ok) return false;
  const vt = await v.json().catch(() => ({}));
  remaining = Number(vt.remaining) || 0;
  return Boolean(vt.success);
}

/** 语言偏好：简体 > 简繁/双语 > 繁体 > 其他 */
function langScore(languages = []) {
  const s = languages.join('/');
  if (/简体/.test(s) && !/繁体|繁體/.test(s)) return 3;
  if (/简|简繁|双语|雙語/i.test(s)) return 2;
  if (/繁/.test(s)) return 1;
  return 0;
}

/** 格式偏好：srt > ass > ssa > 其它（播放器兼容性） */
function extScore(ext) {
  const e = String(ext || '').toLowerCase();
  if (e === 'srt') return 3;
  if (e === 'ass') return 2;
  if (e === 'ssa') return 1;
  return 0;
}

/**
 * 按番号搜字幕。
 * @returns {Promise<Array<{name:string,ext:string,languages:string[],duration:number,size:number}>>}
 */
export async function searchSubtitles(code) {
  const c = String(code || '').trim();
  if (!c) return [];
  if (!(await ensureVerified())) return [];
  const r = await req(`${BASE}/api/search?name=${encodeURIComponent(c)}`);
  if (!r || !r.ok) return [];
  const j = await r.json().catch(() => null);
  if (!j || j.code !== 0) return [];
  if (typeof j.remaining === 'number') remaining = j.remaining;
  return (j.data || []).map((x) => ({
    name: String(x.name || ''),
    ext: String(x.ext || '').toLowerCase(),
    languages: Array.isArray(x.languages) ? x.languages : [],
    duration: Number(x.duration) || 0,
    cid: x.cid,
    ts: x._ts,
    sig: x._sig,
  }));
}

/** 从候选里挑最合适的一条（简体优先、srt 优先） */
export function pickBest(list = []) {
  const sorted = [...list].sort((a, b) => (langScore(b.languages) - langScore(a.languages)) || (extScore(b.ext) - extScore(a.ext)));
  return sorted[0] || null;
}

/**
 * 下载一条字幕。
 * @returns {Promise<{ext:string, buf:Buffer, name:string}|null>}
 */
export async function downloadSubtitle(item) {
  if (!item || !item.cid) return null;
  if (!(await ensureVerified())) return null;
  const qs = new URLSearchParams({ cid: item.cid, ext: item.ext, name: item.name });
  if (item.ts !== undefined && item.ts !== null) qs.append('_ts', String(item.ts));
  if (item.sig) qs.append('_sig', item.sig);
  const r = await req(`${BASE}/api/download?${qs}`);
  if (!r || !r.ok) return null;
  const buf = Buffer.from(await r.arrayBuffer());
  if (!buf.length || buf.length > 8 * 1024 * 1024) return null;
  // 简单校验：SRT 含 "-->"，ASS 含 "[Script Info]" 或 "Dialogue:"
  const head = buf.toString('utf-8').slice(0, 4000);
  const ok = /-->/.test(head) || /\[Script Info\]|Dialogue:/i.test(head);
  if (!ok) return null;
  return { ext: item.ext, buf, name: item.name };
}

/** 一体化：按番号取最佳字幕 */
/**
 * subtitlecat：搜索 → 中文详情页 → zh-CN/zh-TW 的 srt（3 次请求）。
 * Actions 可以直接访问，不需要 Worker。
 */
export async function fetchSubtitleCatDirect(code) {
  const H = { 'User-Agent': UA, 'Accept-Language': 'zh-CN,zh;q=0.9' };
  const get = async (u) => {
    try {
      const r = await fetch(u, { headers: H, signal: AbortSignal.timeout(25000), redirect: 'follow' });
      return r.ok ? await r.text() : '';
    } catch { return ''; }
  };
  const s1 = await get(`https://subtitlecat.com/index.php?search=${encodeURIComponent(code)}`);
  if (!s1) return null;
  const detail = [...s1.matchAll(/href="(subs\/\d+\/[^"]*\.zh\.html)"/g)].map((m) => m[1])[0];
  if (!detail) return null;
  const s2 = await get(`https://subtitlecat.com/${detail}`);
  if (!s2) return null;
  const pick = [...s2.matchAll(/href="([^"]*\.zh-zh-CN\.srt)"/g)].map((m) => m[1])[0]
    || [...s2.matchAll(/href="([^"]*\.zh-zh-TW\.srt)"/g)].map((m) => m[1])[0];
  if (!pick) return null;
  const s3 = await get(`https://subtitlecat.com${pick.startsWith('/') ? '' : '/'}${pick}`);
  if (!s3 || !/-->/.test(s3)) return null;
  return { ext: 'srt', buf: Buffer.from(s3, 'utf-8'), name: `${code}.srt`, candidates: 0, languages: ['中文'], via: 'subtitlecat' };
}

export async function fetchSubtitle(code) {
  // ① 先试 Worker 代理（Actions 直连会撞 Cloudflare 挑战）
  const PROXY = process.env.SCRAPE_PROXY || 'https://rust-em-cf.2435817633.workers.dev';
  if (PROXY) {
    for (let i = 0; i < 2; i += 1) {
      try {
        const r = await fetch(`${PROXY.replace(/\/+$/, '')}/sub/javzimu?code=${encodeURIComponent(code)}`, {
          headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(40000),
        });
        if (r.ok) {
          const text = await r.text();
          if (/-->/.test(text)) return { ext: 'srt', buf: Buffer.from(text, 'utf-8'), name: `${code}.srt`, candidates: 0, languages: [], via: 'worker' };
        }
        break;
      } catch { /* 重试 */ }
      await sleep(1200);
    }
  }
  // ② subtitlecat（Actions 能直连，覆盖窄但能补一些）
  try {
    const sc = await fetchSubtitleCatDirect(code);
    if (sc) return sc;
  } catch { /* 忽略 */ }
  const list = await searchSubtitles(code);
  if (!list.length) return null;
  const best = pickBest(list);
  if (!best) return null;
  const dl = await downloadSubtitle(best);
  if (!dl) return null;
  return { ...dl, candidates: list.length, languages: best.languages };
}

export function resetSession() {
  jar.clear();
  remaining = 0;
}
