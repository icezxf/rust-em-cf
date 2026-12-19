/**
 * 直播（LiveTV）管理：M3U 订阅地址配置 + 频道解析。
 * 地址存 D1 settings，不进公开仓库；解析结果存 settings，供 Worker 的 LiveTv API 读取。
 */
import type { Env } from '../../infra/types';
import { json } from '../../infra/util';
import { requireAdmin } from '../web';
import { getSetting, setSetting } from '../../infra/db';

const M3U_URL_KEY = 'livetv_m3u_url';
const M3U_CACHE_KEY = 'livetv_channels';

export interface LiveChannel {
  id: string;
  name: string;
  group: string;
  logo: string;
  url: string;
}

/** 解析 M3U 文本 → 频道数组。支持 #EXTINF 的 tvg-id/tvg-logo/group-title 与 #EXTGRP。 */
export function parseM3u(text: string): LiveChannel[] {
  const lines = String(text || '').split(/\r?\n/);
  const out: LiveChannel[] = [];
  let pending: { name: string; group: string; logo: string; id: string } | null = null;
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
      out.push({
        id: pending.id || `ch_${out.length + 1}`,
        name: pending.name || `频道 ${out.length + 1}`,
        group: pending.group || lastGroup || '未分类',
        logo: pending.logo || '',
        url: line,
      });
      pending = null;
    }
  }
  return out;
}

/** 面板：GET 读地址+频道数；POST 保存地址并立即拉取解析。 */
export async function webLiveTvM3u(request: Request, env: Env): Promise<Response> {
  const admin = await requireAdmin(request, env);
  if (!admin) return json({ error: 'forbidden' }, 403);
  if (request.method === 'GET') {
    const url = (await getSetting(env, M3U_URL_KEY)) || '';
    let count = 0;
    try { count = JSON.parse((await getSetting(env, M3U_CACHE_KEY)) || '[]').length; } catch { /* ignore */ }
    return json({ url, channels: count });
  }
  // POST：保存地址 + 解析
  const body = (await request.json().catch(() => ({}))) as { url?: string };
  const url = String(body.url || '').trim();
  if (url && !/^https?:\/\//i.test(url)) return json({ error: 'M3U 地址必须是 http(s) 开头' }, 400);
  await setSetting(env, M3U_URL_KEY, url);
  if (!url) {
    await setSetting(env, M3U_CACHE_KEY, '[]');
    return json({ url: '', channels: 0 });
  }
  try {
    const r = await fetch(url, {
      headers: { 'User-Agent': 'Mozilla/5.0 (Linux; Android 13) AppleWebKit/537.36 Chrome/120 Mobile Safari/537.36' },
      signal: AbortSignal.timeout(30000),
    });
    if (!r.ok) return json({ error: `拉取失败 HTTP ${r.status}`, url }, 400);
    const text = await r.text();
    const channels = parseM3u(text);
    await setSetting(env, M3U_CACHE_KEY, JSON.stringify(channels));
    return json({ url, channels: channels.length });
  } catch (e) {
    return json({ error: `解析失败：${(e as Error).message}`, url }, 400);
  }
}

/** Worker 侧读缓存频道（供 LiveTv API 使用） */
export async function loadLiveChannels(env: Env): Promise<LiveChannel[]> {
  try { return JSON.parse((await getSetting(env, M3U_CACHE_KEY)) || '[]'); } catch { return []; }
}
