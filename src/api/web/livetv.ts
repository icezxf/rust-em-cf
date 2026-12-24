/**
 * 直播（LiveTV）管理：M3U 订阅 + XMLTV 电子节目单（EPG）配置与解析。
 * 地址存 D1 settings，不进公开仓库；解析结果存 settings，供 Worker 的 LiveTv API 读取。
 */
import type { Env } from '../../infra/types';
import { json } from '../../infra/util';
import { requireAdmin } from '../web';
import { getSetting, setSetting } from '../../infra/db';

const M3U_URL_KEY = 'livetv_m3u_url';
const M3U_CACHE_KEY = 'livetv_channels';
const EPG_URL_KEY = 'livetv_epg_url';
const EPG_CACHE_KEY = 'livetv_epg';
const SUB_USER_KEY = 'livetv_sub_user';
const SUB_PASS_KEY = 'livetv_sub_pass';

export interface LiveChannel {
  id: string;
  name: string;
  group: string;
  logo: string;
  url: string;
  urls?: string[];   // 多M3U源合并时同一频道的多条线路（url=第一条，urls=全部）
}

export interface LiveProgram {
  channelId: string;       // XMLTV channel id（与 M3U tvg-id 配对）
  title: string;
  start: number;           // 毫秒时间戳
  stop: number;
  desc: string;
  category: string;
}

/** 合并多个源解析出的频道：同名/同 tvg-id 的频道合并为一个，线路存 urls[]。
 *  分组/logo 取第一个非空值。 */
export function mergeChannels(...lists: LiveChannel[][]): LiveChannel[] {
  const out: LiveChannel[] = [];
  const byKey = new Map<string, LiveChannel>();
  for (const list of lists) {
    for (const ch of list) {
      // 必须按「频道名」合并：parseTxt 给每个源的 id 都是 txt_1..N，两个 txt 源按 id
      // 合并会按序号错配（CCTV1 吃到对方 CCTV-1综合 的线路、CCTV10 吃到别的频道），
      // 新增频道也会因撞 id 被吞掉。CCTV-1综合 / CCTV-2财经 这类归一化成 CCTV1/2。
      const key = chanKey(ch.name) || normKey(ch.id);
      const exist = byKey.get(key);
      if (exist) {
        exist.urls = exist.urls || [exist.url];
        if (ch.url && !exist.urls.includes(ch.url)) exist.urls.push(ch.url);
        if (!exist.logo && ch.logo) exist.logo = ch.logo;
        if ((!exist.group || exist.group === '未分类') && ch.group) exist.group = ch.group;
      } else {
        const c = { ...ch, urls: [ch.url] };
        byKey.set(key, c); out.push(c);
      }
    }
  }
  // 多源合并后重排内部 id（不同源 txt_1.. 撞号 → channelPublicId 也会撞，客户端按 id 反查会拿错频道）
  out.forEach((c, i) => {
    if (!c.id || /^(?:txt|ch)_\d+$/i.test(String(c.id))) c.id = `txt_${i + 1}`;
  });
  return out;
}
const normKey = (v: string) => String(v || '').toLowerCase().replace(/[-\s·•・()（）]/g, '');
const CCTV_RE = /^cctv(\d+)(\+?)(.*)$/i;
/** 跨源命名差异的别名（左=新源写法，右=已有源写法）：
 *  同一频道不同源的简称/全称（上海第一财经 ↔ 第一财经 等），按 normKey 后匹配。 */
const CHANNEL_ALIAS: Array<[string, string]> = [
  ['上海第一财经', '第一财经'],
  ['江苏公共新闻', '江苏新闻'],
  ['南京十八', '南京十八生活'],
  ['淮安新闻综合', '淮安综合'],
  ['宿迁新闻综合', '宿迁综合'],
  ['赛事睛彩竞技', '睛彩竞技'],
  ['赛事睛彩篮球', '睛彩篮球'],
];
function aliasName(name: string): string {
  const k = normKey(name);
  for (const [a, b] of CHANNEL_ALIAS) if (normKey(a) === k) return b;
  return name;
}
/** 合并用频道标识：CCTV-1综合 / CCTV-1 / CCTV1 → cctv1（CCTV5+ 保留 +） */
function chanKey(name: string): string {
  const k = normKey(aliasName(name));
  const m = k.match(CCTV_RE);
  // 后缀须为空或中文（综合/财经/体育赛事…）才归并：CCTV4K / CCTV8K 的 "k"
  // 是频道本身的一部分，不能并进 CCTV4 / CCTV8（实测被并掉过一次）。
  if (m && (!m[3] || /^[\u4e00-\u9fff]/.test(m[3]))) return `cctv${m[1]}${m[2]}`;
  return k;
}

/** 解析「频道名,地址」TXT 订阅（xisohi/CHINA-IPTV 等运营商源）。
 *  #genre# 行表示分组；空地址跳过；同名多线路合并为一个频道（取第一条）。
 *  与 M3U 统一输出 LiveChannel[]，面板里直接填 txt 地址即可。 */
export function parseTxt(text: string): LiveChannel[] {
  const lines = String(text || '').split(/\r?\n/);
  const out: LiveChannel[] = [];
  const seen = new Set<string>();
  let group = '未分类';
  for (const raw of lines) {
    const line = raw.trim();
    if (!line) continue;
    if (/#genre#/i.test(line)) { group = line.replace(/#genre#/gi, '').replace(/[,\s]+$/, '').trim() || '未分类'; continue; }
    const comma = line.indexOf(',');
    if (comma < 0) continue;
    const name = line.slice(0, comma).trim();
    const url = line.slice(comma + 1).trim();
    if (!name || !url) continue;                       // 空地址（组播模板）跳过
    if (!/^(https?:\/\/|udp:\/\/|rtp:\/\/)/i.test(url)) continue; // 只收可播放地址
    if (seen.has(name)) continue;                      // 同名去重（多条线路取第一条）
    seen.add(name);
    out.push({ id: `txt_${out.length + 1}`, name, group, logo: '', url });
  }
  return out;
}

/** 解析 M3U 文本 → 频道数组。支持 #EXTINF 的 tvg-id/tvg-logo/group-title 与 #EXTGRP。 */
export function parseM3u(text: string): LiveChannel[] {
  // 自动识别 TXT（「频道名,地址」+ #genre#，无 #EXTINF）→ 走 parseTxt
  const head = String(text || '').slice(0, 4000);
  if (!/#EXTINF/i.test(head) && (/#genre#/i.test(head) || /^[^#\r\n]+,https?:\/\//im.test(head))) {
    return parseTxt(text);
  }
  const lines = String(text || '').split(/\r?\n/);
  const out: LiveChannel[] = [];
  const seen = new Set<string>();   // 按 tvg-id 去重（标准 Emby：同一频道多线路合并为一个）
  let pending: { name: string; group: string; logo: string; id: string; tvgName: string } | null = null;
  let lastGroup = '';
  const pick = (line: string, key: string): string => {
    const m = line.match(new RegExp(`${key}="([^"]*)"`, 'i'));
    return m ? m[1] : '';
  };
  for (const raw of lines) {
    const line = raw.trim();
    if (!line) continue;
    if (line.startsWith('#EXTINF')) {
      const comma = line.indexOf(',');
      const name = comma >= 0 ? line.slice(comma + 1).trim() : '';
      pending = {
        name,
        group: pick(line, 'group-title'),
        logo: pick(line, 'tvg-logo'),
        id: pick(line, 'tvg-id'),
        tvgName: pick(line, 'tvg-name'),
      };
      continue;
    }
    if (line.startsWith('#EXTGRP:')) {
      lastGroup = line.slice(8).trim();
      if (pending && !pending.group) pending.group = lastGroup;
      continue;
    }
    if (line.startsWith('#')) continue;   // 其它 EXT 标签
    if (pending && /^https?:\/\//i.test(line)) {
      const group = pending.group || lastGroup || '未分类';
      // 跳过「更新时间」占位行（名字是日期，不是真实频道）
      if (/更新时间|更新時|🕘/.test(group)) { pending = null; continue; }
      // 频道名优先 tvg-name（比逗号后的显示名干净），回退 comma 名
      const chName = pending.tvgName || pending.name || `频道 ${out.length + 1}`;
      // 按 tvg-id 去重：同一频道只保留第一条有效线路
      const dedupKey = pending.id || chName;
      if (seen.has(dedupKey)) { pending = null; continue; }
      seen.add(dedupKey);
      out.push({
        id: dedupKey,
        name: chName,
        group,
        logo: pending.logo || '',
        url: line,
      });
      pending = null;
    }
  }
  return out;
}

/** XMLTV 时间 "20261219120000 +0800" → 毫秒时间戳 */
function xmltvTime(s: string): number {
  const m = String(s || '').match(/^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})\s*([+-])(\d{2})(\d{2})/);
  if (!m) return 0;
  const [, Y, M, D, h, mi, se, sign, oh, om] = m;
  const iso = `${Y}-${M}-${D}T${h}:${mi}:${se}${sign}${oh}:${om}`;
  const t = Date.parse(iso);
  return Number.isFinite(t) ? t : 0;
}

/** 解析 XMLTV（.xml 或 .xml.gz）→ 节目数组。只取需要的字段，正则解析避免引入 XML 库。 */
export function parseXmltv(xml: string): LiveProgram[] {
  const out: LiveProgram[] = [];
  // <programme ... start="..." stop="..." channel="..."> ... </programme>
  const re = /<programme\b([^>]*)>([\s\S]*?)<\/programme>/gi;
  const attr = (attrs: string, key: string): string => {
    const m = attrs.match(new RegExp(`${key}="([^"]*)"`, 'i'));
    return m ? m[1] : '';
  };
  const tag = (body: string, key: string): string => {
    const m = body.match(new RegExp(`<${key}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/${key}>`, 'i'));
    return m ? m[1].replace(/<[^>]*>/g, '').trim() : '';
  };
  let m: RegExpExecArray | null;
  while ((m = re.exec(xml)) !== null) {
    const start = xmltvTime(attr(m[1], 'start'));
    const stop = xmltvTime(attr(m[1], 'stop'));
    const channelId = attr(m[1], 'channel');
    if (!start || !stop || !channelId) continue;
    out.push({
      channelId,
      title: tag(m[2], 'title') || '（无标题）',
      start, stop,
      desc: tag(m[2], 'desc'),
      category: tag(m[2], 'category'),
    });
  }
  return out;
}

/** 拉取文本：http(s)，.gz 自动解压（Worker DecompressionStream） */
async function fetchText(url: string): Promise<string> {
  const r = await fetch(url, {
    headers: { 'User-Agent': 'Mozilla/5.0 (Linux; Android 13) AppleWebKit/537.36 Chrome/120 Mobile Safari/537.36' },
    signal: AbortSignal.timeout(30000),
  });
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  if (/\.gz(\?|$)/i.test(url) && typeof DecompressionStream !== 'undefined') {
    const ds = new DecompressionStream('gzip');
    const dec = new Response(r.body?.pipeThrough(ds) as ReadableStream).arrayBuffer();
    return new TextDecoder('utf-8').decode(await dec);
  }
  return await r.text();
}

/** 把 GitHub 网页链接转成 raw 原始文件链接（用户常直接复制页面地址）。 */
function normalizeSourceUrl(u: string): string {
  let s = String(u || '').trim();
  try {
    const x = new URL(s);
    // github.com/<owner>/<repo>/blob/<branch>/<path> → raw.githubusercontent.com/<owner>/<repo>/<branch>/<path>
    if (/^github\.com$/i.test(x.hostname)) {
      const m = x.pathname.match(/^\/([^/]+)\/([^/]+)\/blob\/(.+)$/);
      if (m) {
        const [, owner, repo, rest] = m;
        const branch = rest.split('/')[0];
        const filePath = rest.split('/').slice(1).map((seg) => decodeURIComponent(seg)).join('/');
        return `https://raw.githubusercontent.com/${owner}/${repo}/${branch}/${filePath}`;
      }
    }
    // gist.github.com/<user>/<id> → 原始文件（取第一个 raw 链接需额外请求，这里只处理带 /raw/ 的）
    if (/^gist\.github\.com$/i.test(x.hostname) && x.pathname.includes('/raw/')) {
      return s.replace('gist.github.com', 'gist.githubusercontent.com');
    }
  } catch { /* 非完整URL，交给后续校验 */ }
  return s;
}

/** 导出合并后的频道为标准 M3U 订阅（供其它播放器/服务器直接引用）。
 *  每个频道每个线路一个 #EXTINF；多线路都输出，播放器可自选。
 *  x-tvg-url 指向面板配的 EPG。无需鉴权（就是给外部播放器用的订阅地址）。 */
export async function exportM3u(env: Env, request?: Request): Promise<Response> {
  // 订阅凭据（可选）：配置了用户名密码后，必须带 Basic Auth 或 ?username=&password= 才能取。
  const subUser = (await getSetting(env, SUB_USER_KEY)) || '';
  const subPass = (await getSetting(env, SUB_PASS_KEY)) || '';
  if (subUser || subPass) {
    let ok = false;
    const u = request ? new URL(request.url) : null;
    if (u && u.searchParams.get('username') === subUser && u.searchParams.get('password') === subPass) ok = true;
    if (!ok && request) {
      const auth = request.headers.get('Authorization') || '';
      if (/^Basic\s+/i.test(auth)) {
        try {
          const dec = atob(auth.replace(/^Basic\s+/i, '').trim());
          const i = dec.indexOf(':');
          if (i >= 0 && dec.slice(0, i) === subUser && dec.slice(i + 1) === subPass) ok = true;
        } catch { /* ignore */ }
      }
    }
    if (!ok) {
      return new Response('Unauthorized', {
        status: 401,
        headers: { 'WWW-Authenticate': 'Basic realm="livetv"', 'Cache-Control': 'no-store' },
      });
    }
  }
  let channels: LiveChannel[] = [];
  try { channels = JSON.parse((await getSetting(env, M3U_CACHE_KEY)) || '[]'); } catch { /* ignore */ }
  const epgUrl = (await getSetting(env, EPG_URL_KEY)) || '';
  const lines: string[] = [];
  const head = epgUrl ? `#EXTM3U x-tvg-url="${epgUrl}"` : '#EXTM3U';
  lines.push(head);
  const esc = (v: string) => String(v || '').replace(/,/g, '，').replace(/"/g, "'");
  for (const c of channels) {
    const urls = (c.urls && c.urls.length ? c.urls : [c.url]).filter(Boolean);
    // tvg-id 必须能对上 EPG 的 channelId（否则外部播放器拿 x-tvg-url 也匹配不到节目单）。
    // txt 源的 id 是 txt_N（EPG 里没有这个 id），EPG 的 channelId 就是频道名（CCTV10 等）→
    // 内部生成的 id 用频道名；m3u 源自带的 tvg-id（如 CCTV-1）保留。
    const syntheticId = /^(?:txt|ch)_\d+$/i.test(String(c.id || ""));
    const tvgId = esc(syntheticId ? (c.name || c.id) : (c.id || c.name));
    const tvgName = esc(c.name);
    // 与频道 DTO 台标规则一致：源无 logo 时按频道名自动补台标库地址
    // （主用 112114，CF 出口可达；xn--rgv465a.top 偶发 521）
    const logo = c.logo || `https://epg.112114.xyz/logo/${encodeURIComponent(c.name)}.png`;
    const tvgLogo = ` tvg-logo="${esc(logo)}"`;
    const group = c.group ? ` group-title="${esc(c.group)}"` : '';
    for (const u of urls) {
      lines.push(`#EXTINF:-1 tvg-id="${tvgId}" tvg-name="${tvgName}"${tvgLogo}${group},${tvgName}`);
      lines.push(u);
    }
  }
  return new Response(lines.join('\n') + '\n', {
    headers: {
      'Content-Type': 'application/vnd.apple.mpegurl; charset=utf-8',
      'Content-Disposition': 'inline; filename="livetv.m3u8"',
      'Cache-Control': 'public, max-age=300',
      'Access-Control-Allow-Origin': '*',
    },
  });
}

/** 面板：GET 读地址+频道数+EPG节目数；POST 保存并拉取解析（field=m3u|epg）。 */
export async function webLiveTvM3u(request: Request, env: Env): Promise<Response> {
  // D1 写入额度可能临时耗尽：保存失败不应阻断解析，只记 warning。
  const warnings: string[] = [];
  const safeSet = async (key: string, value: string) => {
    try { await setSetting(env, key, value); }
    catch (e) { warnings.push(`保存失败(D1额度?): ${(e as Error).message.slice(0, 60)}`); }
  };
  const admin = await requireAdmin(request, env);
  if (!admin) return json({ error: 'forbidden' }, 403);
  if (request.method === 'GET') {
    const url = (await getSetting(env, M3U_URL_KEY)) || '';
    const epgUrl = (await getSetting(env, EPG_URL_KEY)) || '';
    let count = 0, epgCount = 0;
    try { count = JSON.parse((await getSetting(env, M3U_CACHE_KEY)) || '[]').length; } catch { /* ignore */ }
    try { epgCount = JSON.parse((await getSetting(env, EPG_CACHE_KEY)) || '[]').length; } catch { /* ignore */ }
    const subUser = (await getSetting(env, SUB_USER_KEY)) || '';
    const subPass = (await getSetting(env, SUB_PASS_KEY)) || '';
    return json({ url, channels: count, epgUrl, epgPrograms: epgCount, subUser, subPass });
  }
  // POST：保存地址 + 解析
  const body = (await request.json().catch(() => ({}))) as { url?: string; epgUrl?: string; field?: string };
  const field = body.field || 'm3u';
  if (field === 'sub') {
    const b = body as { subUser?: string; subPass?: string };
    await safeSet(SUB_USER_KEY, String(b.subUser ?? '').trim());
    await safeSet(SUB_PASS_KEY, String(b.subPass ?? '').trim());
    return json({ subUser: String(b.subUser ?? '').trim(), subPass: String(b.subPass ?? '').trim(), warnings });
  }
  if (field === 'epg') {
    const epgUrl = String(body.epgUrl ?? body.url ?? '').trim();
    if (epgUrl && !/^https?:\/\//i.test(epgUrl)) return json({ error: 'EPG 地址必须是 http(s) 开头' }, 400);
    await safeSet(EPG_URL_KEY, epgUrl);
    if (!epgUrl) { await safeSet(EPG_CACHE_KEY, '[]'); return json({ epgUrl: '', epgPrograms: 0, warnings }); }
    try {
      const programs = parseXmltv(await fetchText(normalizeSourceUrl(epgUrl)));
      await safeSet(EPG_CACHE_KEY, JSON.stringify(programs));
      return json({ epgUrl, epgPrograms: programs.length, warnings });
    } catch (e) {
      return json({ error: `EPG 解析失败：${(e as Error).message}`, epgUrl }, 400);
    }
  }
  // 默认 m3u：支持多个地址（每行一个，或逗号/分号分隔），逐个解析后合并
  const rawUrl = String(body.url || '').trim();
  const urls = rawUrl.split(/[\n\r,;]+/).map((x) => x.trim()).filter(Boolean);
  if (urls.some((u) => !/^https?:\/\//i.test(u))) return json({ error: 'M3U 地址必须是 http(s) 开头（多个用换行分隔）' }, 400);
  await safeSet(M3U_URL_KEY, rawUrl);
  if (!urls.length) { await safeSet(M3U_CACHE_KEY, '[]'); try { await safeSet('livetv_channels_ver', String(Date.now())); } catch { /* ignore */ } return json({ url: '', channels: 0, warnings }); }
  try {
    const lists: ReturnType<typeof parseM3u>[] = [];
    const errors: string[] = [];
    // 频道列表保存成功 → 更新台标缓存版本（Worker 图片缓存键用它，换源/换台标即时失效）
    const bumpChanVer = async () => { try { await safeSet('livetv_channels_ver', String(Date.now())); } catch { /* ignore */ } };
    for (const u of urls) {
      try {
        const text = await fetchText(normalizeSourceUrl(u));
        // HTML 页面（网页链接/登录页）不是有效源，给明确错误而不是静默 0 频道
        if (/^\s*<(?:!doctype html|html)/i.test(text)) {
          errors.push(`${u.slice(0, 50)}: 返回的是网页而非原始列表，请用 raw 链接`);
          continue;
        }
        lists.push(parseM3u(text));
      }
      catch (e) { errors.push(`${u.slice(0, 50)}: ${(e as Error).message}`); }
    }
    if (!lists.length) return json({ error: `所有M3U源解析失败：${errors.join('; ')}`, url: rawUrl }, 400);
    const channels = mergeChannels(...lists);
    await safeSet(M3U_CACHE_KEY, JSON.stringify(channels));
    await bumpChanVer();
    return json({ url: rawUrl, channels: channels.length, sources: urls.length, errors, warnings });
  } catch (e) {
    return json({ error: `解析失败：${(e as Error).message}`, url: rawUrl }, 400);
  }
}

/** Worker 侧读缓存频道（供 LiveTv API 使用） */
export async function loadLiveChannels(env: Env): Promise<LiveChannel[]> {
  try { return JSON.parse((await getSetting(env, M3U_CACHE_KEY)) || '[]'); } catch { return []; }
}

/** Worker 侧读缓存节目 */
export async function loadLivePrograms(env: Env): Promise<LiveProgram[]> {
  try { return JSON.parse((await getSetting(env, EPG_CACHE_KEY)) || '[]'); } catch { return []; }
}
