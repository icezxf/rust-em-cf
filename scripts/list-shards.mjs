#!/usr/bin/env node
/**
 * 列出所有分片（顶层目录名），供 workflow 循环使用。
 * 逐个根列一层目录，输出每行一个名字。
 */
import fs from 'node:fs';

import { execFileSync } from 'node:child_process';

// 和 sync-openlist.mjs 一样：优先读 config/openlist.yml 的账号密码登录，
// 避免依赖可能过期的 OPENLIST_TOKEN secret。
let BASE = (process.env.OPENLIST_URL || '').replace(/\/+$/, '');
let TOKEN = process.env.OPENLIST_TOKEN || '';
try {
  const cfg = fs.readFileSync(new URL('../config/openlist.yml', import.meta.url), 'utf8');
  const g = (k) => (cfg.match(new RegExp(`${k}:\\s*(.+)`)) || [])[1]?.trim().replace(/^["\x27]|["\x27]$/g, '') || '';
  if (g('url')) BASE = g('url').replace(/\/+$/, '');
  if (g('username') && g('password')) {
    const r = await fetch(`${BASE}/api/auth/login`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: g('username'), password: g('password') }),
      signal: AbortSignal.timeout(20000),
    });
    const j = await r.json();
    if (j.data?.token) TOKEN = j.data.token;
  }
} catch { /* 用 env 兜底 */ }
const ROOTS = (process.env.ALIST_STRM_ROOT || '/strm').split(',').map((x) => x.trim()).filter(Boolean);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function listDir(p) {
  let last;
  for (let i = 0; i < 4; i++) {
    try {
      const r = await fetch(`${BASE}/api/fs/list`, {
        method: 'POST',
        headers: { Authorization: TOKEN, 'Content-Type': 'application/json', 'User-Agent': 'Mozilla/5.0' },
        body: JSON.stringify({ path: p, password: '', page: 1, per_page: 500, refresh: true }),
        signal: AbortSignal.timeout(45000),
      });
      const d = await r.json();
      if (d.code === 200) return d.data.content || [];
      last = new Error(`${d.code} ${d.message || ''}`);
    } catch (e) {
      last = e;
    }
    await sleep(3000 * (i + 1));   // 网盘偶发超时/限流，退避重试
  }
  throw last || new Error('列目录失败');
}

// 优先读固定清单文件（CI 稳定，不依赖列目录）；读不到再动态列
const FORCE_DYNAMIC = process.argv.includes('--dynamic');
const SHARDS_FILE = new URL('../config/shards.txt', import.meta.url);
if (!FORCE_DYNAMIC) try {
  const lines = fs.readFileSync(SHARDS_FILE, 'utf8').split(/\r?\n/);
  const names = lines.map((x) => x.trim()).filter((x) => x && !x.startsWith('#'));
  if (names.length) { names.forEach((n) => console.log(n)); process.exit(0); }
} catch { /* 没有清单文件则动态列 */ }

const seen = new Set();
for (const root of ROOTS) {
  try {
    for (const e of await listDir(root)) {
      if (!e.is_dir || seen.has(e.name)) continue;
      seen.add(e.name);
      console.log(e.name);
    }
  } catch (e) {
    console.error(`列目录失败 ${root}: ${e.message}`);
  }
}
