/**
 * jav8 中文标题 / 中文简介（QMS internal/avscrape/jav8.go 逐行移植）
 *
 *   search: https://jav8.me/search?type=id&q=<番号>   → 取第一个 href="/v/<数字>"
 *   detail: https://jav8.me/v/<数字>
 *     title: <title>番号 中文标题 - JAV8</title>（校验含番号，去掉番号前缀）
 *     plot : <div class="…text-zh…"><p class="…intro-text…">…</p>
 *
 * 任何一步失败都返回空串，不抛错（静默兜底）。
 */
const BASE = 'https://jav8.me';
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const DETAIL_RE = /href="(\/v\/\d+)"/;
const TITLE_RE = /<title>([^<]+)<\/title>/;
const PLOT_RE = /<div[^>]*class="[^"]*text-zh[^"]*"[^>]*>\s*<p[^>]*class="[^"]*intro-text[^"]*"[^>]*>([\s\S]*?)<\/p>/;

/** 最小 HTML 实体解码（QMS 用 html.UnescapeString，这里覆盖常见实体） */
export function unescapeHtml(s) {
  const named = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', '#39': "'" };
  return String(s || '')
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d)))
    .replace(/&([a-z]+|#39);/gi, (m, name) => (named[String(name).toLowerCase()] !== undefined ? named[String(name).toLowerCase()] : m));
}

async function get(url, timeoutMs = 15000) {
  const r = await fetch(url, {
    headers: { 'User-Agent': UA, 'Accept-Language': 'zh-CN,zh;q=0.9' },
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  const buf = Buffer.from(await r.arrayBuffer());
  if (buf.length > 4 << 20) throw new Error('响应过大');
  return buf.toString('utf8');
}

function extractTitle(htmlStr, code) {
  const m = String(htmlStr).match(TITLE_RE);
  if (!m) return '';
  let raw = unescapeHtml(m[1]).trim();
  raw = raw.replace(/\s*-\s*JAV8\s*$/i, '').trim();
  const upperCode = String(code || '').toUpperCase();
  if (upperCode && !raw.toUpperCase().includes(upperCode)) return '';   // 防搜错片
  if (upperCode && raw.toUpperCase().startsWith(upperCode)) raw = raw.slice(String(code).length).trim();
  return raw;
}

export function extractPlot(htmlStr) {
  const html = String(htmlStr);
  let raw = '';
  // ① QMS 原式：<div class="…text-zh…"><p class="…intro-text…">
  const m = html.match(PLOT_RE);
  if (m) raw = m[1];
  // ② VR 等页面结构不同：剧情在 <div class="intro …"> 里的若干 <p>，末尾跟 zh-tip
  if (!raw) {
    const idx = html.search(/<div[^>]*class="[^"]*\bintro\b[^"]*"/);
    if (idx >= 0) {
      const seg = html.slice(idx, idx + 12000);
      const cut = seg.search(/class="zh-tip"|class="article-more"/);
      const body = cut > 0 ? seg.slice(0, cut) : seg;
      const paras = [...body.matchAll(/<p[^>]*>([\s\S]*?)<\/p>/g)].map((x) => x[1]);
      raw = paras.join('\n');
    }
  }
  if (!raw) return '';
  const text = unescapeHtml(raw.replace(/<[^>]+>/g, '')).replace(/\n{3,}/g, '\n\n').trim();
  // 去掉「中文简介来自机翻」这类提示行
  const clean = text.replace(/中文简介来自机翻[^\n]*/g, '').trim();
  // 放宽到 6 个字符：VR/早期作品的简介常常只有一句话（如「我们夫妻搬到了某栋公寓。」）
  return [...clean].length >= 6 ? clean : '';
}

/**
 * 抓取 jav8 的中文标题与中文简介。
 * @returns {Promise<{title:string, plot:string}>} 失败时对应字段为空串
 */
export async function fetchJav8(code) {
  const c = String(code || '').trim();
  if (!c) return { title: '', plot: '' };
  try {
    const list = await get(`${BASE}/search?type=id&q=${encodeURIComponent(c)}`);
    const m = list.match(DETAIL_RE);
    if (!m) return { title: '', plot: '' };
    await sleep(200);                       // QMS 同样限速，避免连续请求
    const detail = await get(BASE + m[1]);
    return { title: extractTitle(detail, c), plot: extractPlot(detail) };
  } catch {
    return { title: '', plot: '' };
  }
}
