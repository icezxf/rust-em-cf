/** Jav8：只补中文标题/中文简介（地址固定 jav8.me，QMS 同源） */
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36';
const cache = new Map();
const decode = (s) => String(s || '')
  .replace(/<[^>]+>/g, '')
  .replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
  .replace(/&quot;/g, '"').replace(/&#39;/g, "'")
  .replace(/\s+/g, ' ').trim();

export async function jav8Info(code) {
  const key = String(code || '').toUpperCase();
  if (!key) return null;
  if (cache.has(key)) return cache.get(key);
  try {
    const s = await fetch(`https://jav8.me/search?type=id&q=${encodeURIComponent(code)}`, {
      headers: { 'User-Agent': UA, Referer: 'https://jav8.me/' }, signal: AbortSignal.timeout(15000),
    });
    if (!s.ok) return null;
    const html = await s.text();
    const link = html.match(/href="(\/v\/\d+)"/);
    if (!link) return null;
    const d = await fetch(`https://jav8.me${link[1]}`, {
      headers: { 'User-Agent': UA, Referer: 'https://jav8.me/' }, signal: AbortSignal.timeout(15000),
    });
    if (!d.ok) return null;
    const page = await d.text();
    const title = decode((page.match(/<title>([^<]+)<\/title>/) || [])[1] || '');
    const plotM = page.match(/class="[^"]*text-zh[^"]*"[\s\S]*?<p[^>]*class="[^"]*intro-text[^"]*"[^>]*>([\s\S]*?)<\/p>/);
    const plot = plotM ? decode(plotM[1]) : '';
    const out = { title: title.replace(/^[\s\S]*?[-|]/, '').trim(), plot };
    cache.set(key, out);
    return out;
  } catch { return null; }
}
