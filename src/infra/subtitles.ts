/**
 * 字幕代理（给 GitHub Actions 用）。
 *
 * 为什么需要：
 *   · jav50.com 对 Actions 的美国 IP 返回 451（地区封锁）
 *   · javzimu.com 对 Actions 返回 Cloudflare 挑战（403 Just a moment）
 *   Worker 的出口不受这两个限制（实测 jav50 字幕 200/115KB、javzimu 验证码 200），
 *   所以把「取字幕」这一步放到 Worker 里做。
 *
 * 路由：
 *   GET /sub/jav50?code=<番号>&lang=zh-Hans|zh-Hant|en   → SRT 文本
 *   GET /sub/javzimu?code=<番号>                          → SRT 文本（Worker 内部解验证码）
 *   GET /sub/search?code=<番号>                           → 两个源的可达性/候选数（排查用）
 *
 * javzimu 的验证码是 SVG 里的 <text>，直接读出来即可（无需 OCR）。
 */

export type FetchVia = (url: string, headers?: Record<string, string>) => Promise<{ status: number; text: string }>;

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';

const srt = (body: string) =>
  new Response(body, { headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'public, max-age=604800' } });
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json; charset=utf-8' } });

/** 去掉 jav50 字幕开头的自家广告条 */
export function stripAds(text: string): string {
  const blocks = String(text || '').replace(/\r\n/g, '\n').split(/\n{2,}/);
  const AD = /jav50|高清在线|免费四语|请到这里|访问我们的商店|我们的商店|网址|官网|广告|telegram|t\.me/i;
  const HARD = /jav50|高清在线|免费四语/i;
  const kept: string[][] = [];
  let idx = 0;
  for (const b of blocks) {
    const lines = b.split('\n').filter(Boolean);
    if (!lines.length) continue;
    idx += 1;
    // 结构： [序号, 时间轴, ...文本]
    const hasIndex = /^\d+$/.test(lines[0].trim());
    const body = (hasIndex ? lines.slice(2) : lines.slice(1)).join(' ');
    if (HARD.test(body)) continue;                       // 站名/口号，任意位置都丢
    if (idx <= 3 && AD.test(body)) continue;             // 开头三条里的广告（如「请到这里」「访问我们的商店」）
    kept.push(lines);
  }
  return kept.map((lines, i) => [String(i + 1), ...lines.slice(1)].join('\n')).join('\n\n') + '\n';
}

/** 解 javzimu 的 SVG 验证码：字母就是 <text> 的内容 */
export function solveSvgCaptcha(svg: string): string {
  const parts = [...String(svg).matchAll(/<text[^>]*>([^<]*)<\/text>/g)].map((m) => (m[1] || '').trim());
  return parts.join('');
}

/** jav50 字幕直链代理 */
export async function handleJav50Sub(code: string, lang: string, via?: FetchVia, relay = ''): Promise<Response> {
  const c = String(code || '').trim().toLowerCase().replace(/[\s_]+/g, '-');
  if (!c) return json({ error: 'missing code' }, 400);
  const l = ['zh-Hans', 'zh-Hant', 'en'].includes(lang) ? lang : 'zh-Hans';
  // ① 优先走 EdgeOne 中继：jav50 现在只给带 exp/sig 的临时链接（裸 URL 404），
  //    而且对 Cloudflare / GitHub 出口有地域限制（451）。中继负责「抓作品页→取签名→下载」。
  if (relay) {
    try {
      const base = String(relay).replace(/\/+$/, '');
      const r = await fetch(`${base}/sub`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ code: c.toUpperCase(), lang: l }),
      });
      const j = (await r.json()) as { ok?: boolean; text?: string; error?: string };
      if (j?.ok && j.text && /-->/.test(j.text)) return srt(stripAds(j.text));
    } catch { /* 中继失败再走下面的直连/DO */ }
  }
  const target = `https://jav50.com/subtitles/${c}-${l}.srt`;
  const out = via
    ? await via(target, { Referer: 'https://jav50.com/' })
    : await (async () => {
      const r = await fetch(target, { headers: { 'User-Agent': UA, Referer: 'https://jav50.com/' } });
      return { status: r.status, text: r.ok ? await r.text() : '' };
    })();
  if (out.status !== 200) return json({ error: `jav50 HTTP ${out.status}` }, 404);
  const text = out.text;
  if (!/-->/.test(text)) return json({ error: 'jav50 返回不是字幕' }, 404);
  return srt(stripAds(text));
}

/** subtitlecat：搜索页 → 中文详情页 → zh-CN/zh-TW 的 .srt（3 次请求，覆盖窄但能补一些） */
export async function handleSubtitleCatSub(code: string): Promise<Response> {
  const c = String(code || '').trim();
  if (!c) return json({ error: 'missing code' }, 400);
  const H = { 'User-Agent': UA, 'Accept-Language': 'zh-CN,zh;q=0.9' };
  const get = async (u: string) => {
    const r = await fetch(u, { headers: H, redirect: 'follow' });
    return { status: r.status, text: r.ok ? await r.text() : '' };
  };
  try {
    const s1 = await get(`https://subtitlecat.com/index.php?search=${encodeURIComponent(c)}`);
    if (s1.status !== 200) return json({ error: `subtitlecat 搜索 HTTP ${s1.status}` }, 502);
    const detail = [...s1.text.matchAll(/href="(subs\/\d+\/[^"]*\.zh\.html)"/g)].map((m) => m[1])[0];
    if (!detail) return json({ error: 'subtitlecat 无中文条目' }, 404);
    const s2 = await get(`https://subtitlecat.com/${detail}`);
    const pick = [...s2.text.matchAll(/href="([^"]*\.zh-zh-CN\.srt)"/g)].map((m) => m[1])[0]
      || [...s2.text.matchAll(/href="([^"]*\.zh-zh-TW\.srt)"/g)].map((m) => m[1])[0];
    if (!pick) return json({ error: 'subtitlecat 详情页没有中文 srt' }, 404);
    const s3 = await get(`https://subtitlecat.com${pick.startsWith('/') ? '' : '/'}${pick}`);
    if (s3.status !== 200 || !/-->/.test(s3.text)) return json({ error: 'subtitlecat 字幕下载失败' }, 404);
    return srt(s3.text);
  } catch (e) {
    return json({ error: `subtitlecat 异常：${String((e as Error)?.message || e).slice(0, 80)}` }, 502);
  }
}

/** jav50 详情页代理：返回中文标题 / 日期 / 片商 / 有无字幕（Actions 直连是 451） */
export async function handleJav50Work(code: string, via?: FetchVia): Promise<Response> {
  const c = String(code || '').trim();
  if (!c) return json({ error: 'missing code' }, 400);
  const target = `https://jav50.com/zh-Hans/work/${encodeURIComponent(c)}`;
  const out = via
    ? await via(target, { Referer: 'https://jav50.com/' })
    : await (async () => {
      const r = await fetch(target, { headers: { 'User-Agent': UA, Referer: 'https://jav50.com/' } });
      return { status: r.status, text: r.ok ? await r.text() : '' };
    })();
  if (out.status !== 200) return json({ code: c, title: '', upstream: out.status }, 200);
  const html = out.text;
  const h1 = html.match(/<h1[^>]*>([\s\S]{0,400}?)<\/h1>/);
  let title = h1 ? h1[1].replace(/<[^>]+>/g, '') : '';
  title = title.replace(/\s+/g, ' ').trim();
  // 去掉「番号 — 」前缀
  const codeRe = new RegExp(`^${c.replace(/[-_]/g, '[-_ ]?')}\\s*[—–-]?\\s*`, 'i');
  title = title.replace(codeRe, '').trim();
  let date = '';
  let studio = '';
  for (const m of html.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)) {
    try {
      const d = JSON.parse(m[1]);
      const flat = Array.isArray(d) ? d : (d['@graph'] || [d]);
      for (const g of flat) {
        const desc = String((g && g.description) || '');
        const dm = desc.match(/released on (\d{4}-\d{2}-\d{2})/);
        if (dm) date = dm[1];
        const sm = desc.match(/by ([^.]+)\./);
        if (sm) studio = sm[1].trim();
      }
    } catch { /* 忽略 */ }
  }
  const hasSubtitle = /\/subtitles\/[a-z0-9\-]+-(?:zh-Hans|zh-Hant|en)\.srt/i.test(html);
  return json({ code: c, title, date, studio, hasSubtitle, upstream: 200 });
}

/** javzimu：一次请求内完成 验证码 → 搜索 → 下载（Worker 无状态，全流程在内存里跑完） */
export async function handleJavzimuSub(code: string): Promise<Response> {
  const c = String(code || '').trim();
  if (!c) return json({ error: 'missing code' }, 400);
  const jar: string[] = [];
  const call = async (url: string, init: RequestInit = {}) => {
    // 注意：Workers 里 new Headers().set('User-Agent', …) 会被丢掉（forbidden header），
    // 请求会带着 Cloudflare 默认 UA 出去 → javzimu 直接 403。必须用普通对象传。
    const headers: Record<string, string> = {
      'User-Agent': UA,
      ...(jar.length ? { Cookie: jar.join('; ') } : {}),
      ...((init.headers as Record<string, string>) || {}),
    };
    const r = await fetch(url, { ...init, headers, redirect: 'follow' });
    const setCookie = r.headers.get('set-cookie') || '';
    for (const part of setCookie.split(/,(?=[^;]+=)/)) {
      const kv = part.split(';')[0].trim();
      if (kv.includes('=')) jar.push(kv);
    }
    return r;
  };

  try {
    const chRes = await call('https://javzimu.com/api/captcha/challenge');
    if (!chRes.ok) return json({ error: `javzimu 验证码 HTTP ${chRes.status}` }, 502);
    const ch = (await chRes.json()) as { captchaId?: string; image?: string };
    if (!ch.captchaId || !ch.image) return json({ error: 'javzimu 验证码格式异常' }, 502);
    const b64 = String(ch.image).split(',')[1] || '';
    const svg = atob(b64);
    const answer = solveSvgCaptcha(svg);
    if (!answer) return json({ error: 'javzimu 验证码解析失败' }, 502);

    const vRes = await call('https://javzimu.com/api/captcha/verify', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ captchaId: ch.captchaId, answer }),
    });
    if (!vRes.ok) return json({ error: `javzimu 验证失败 HTTP ${vRes.status}` }, 502);

    const sRes = await call(`https://javzimu.com/api/search?name=${encodeURIComponent(c)}`);
    if (!sRes.ok) return json({ error: `javzimu 搜索 HTTP ${sRes.status}` }, 502);
    const sj = (await sRes.json()) as { code?: number; data?: Array<Record<string, unknown>> };
    const list = (sj && sj.data) || [];
    if (!list.length) return json({ error: 'javzimu 无字幕' }, 404);

    // 简体 srt 优先
    const score = (x: Record<string, unknown>) => {
      const langs = String((x.languages as string[]) || []);
      const langScore = /简体/.test(langs) && !/繁体|繁體/.test(langs) ? 3 : /简|繁|双语/i.test(langs) ? 2 : 1;
      const ext = String(x.ext || '').toLowerCase();
      const extScore = ext === 'srt' ? 3 : ext === 'ass' ? 2 : 1;
      return langScore * 10 + extScore;
    };
    const best = [...list].sort((a, b) => score(b) - score(a))[0];
    const qs = new URLSearchParams({ cid: String(best.cid || ''), ext: String(best.ext || 'srt'), name: String(best.name || '') });
    if (best._ts !== undefined) qs.set('_ts', String(best._ts));
    if (best._sig) qs.set('_sig', String(best._sig));
    const dRes = await call(`https://javzimu.com/api/download?${qs.toString()}`);
    if (!dRes.ok) return json({ error: `javzimu 下载 HTTP ${dRes.status}` }, 502);
    const text = await dRes.text();
    if (!/-->/.test(text)) return json({ error: 'javzimu 返回不是字幕' }, 404);
    return srt(text);
  } catch (e) {
    return json({ error: `javzimu 异常：${String((e as Error)?.message || e).slice(0, 80)}` }, 502);
  }
}
