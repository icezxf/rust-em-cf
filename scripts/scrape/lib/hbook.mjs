/**
 * hbook.tv（小黄书）中文标题兜底源。
 *
 * 为什么要它：c_number.json 从 2023-11 就没再更新（SONE/新片全缺），jav8 是机翻。
 * hbook 的标题来自同一批中文翻译（与 c_number 同源），库更新更近，
 * 实测能补上字典缺失的部分番号（JUQ-500、FSDSS-900 这类）。
 *
 * 页面结构（2026-12 实测）：
 *   /search?q=CODE  → 结果卡片；没有结果时整页含「没有找到相关纪录」
 *   /v/<code 小写>  → 详情页，<h1> 形如「番号 标题 演员」或「番号 标题 - 演员」
 *   注意：详情页**没有中文简介**（只有页脚），剧情仍需 jav8。
 *
 * 标题里的演员名需要调用方传进来才能切掉（hbook 原文没有固定分隔符）。
 */
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36';

const cache = new Map();

function unescapeHtml(s) {
  return String(s || '')
    .replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&nbsp;/g, ' ');
}

/** 从 h1 文本里剥掉番号、演员名、尾部分隔符，得到纯标题 */
export function cleanTitle(raw, code, actors = []) {
  let t = unescapeHtml(raw).replace(/\s+/g, ' ').trim();
  const codeRe = new RegExp(`^${String(code || '').replace(/[-_]/g, '[-_ ]?')}\\s*`, 'i');
  t = t.replace(codeRe, '');
  for (const a of actors) {
    const name = String(a || '').trim();
    if (name.length >= 2) t = t.split(name).join(' ');
  }
  // 去掉剥离演员后留下的残余：尾部的一串分隔符/空括号，以及中间的空括号
  t = t.replace(/\(\s*\)/g, ' ').replace(/（\s*）/g, ' ');
  t = t.replace(/[-–—()（）\s]+$/g, '').trim();
  t = t.replace(/^[-–—()（）\s]+/g, '').trim();
  return t.replace(/\s{2,}/g, ' ');
}

/**
 * 按番号取中文标题。
 * @param {string} code 番号（如 FSDSS-900）
 * @param {{ actors?: string[], timeoutMs?: number }} opts
 * @returns {Promise<{title: string, url: string}|null>}
 */
export async function titleByCode(code, { actors = [], timeoutMs = 20000 } = {}) {
  const c = String(code || '').trim();
  if (!c) return null;
  const key = c.toUpperCase();
  if (cache.has(key)) return cache.get(key);
  const url = `https://hbook.tv/v/${c.toLowerCase().replace(/[\s_]+/g, '-')}`;
  let out = null;
  try {
    const r = await fetch(url, {
      headers: { 'User-Agent': UA, 'Accept-Language': 'zh-CN,zh;q=0.9' },
      signal: AbortSignal.timeout(timeoutMs),
      redirect: 'follow',
    });
    if (r.ok) {
      const html = await r.text();
      // 404/无结果页没有 h1 或 h1 是通用文案
      const m = html.match(/<h1[^>]*>([\s\S]{0,300}?)<\/h1>/);
      if (m) {
        const title = cleanTitle(m[1].replace(/<[^>]+>/g, ''), c, actors);
        if (title && [...title].length >= 4) out = { title, url };
      }
    }
  } catch { out = null; }
  cache.set(key, out);
  return out;
}

export function clearCache() {
  cache.clear();
}
