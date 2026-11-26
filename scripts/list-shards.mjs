#!/usr/bin/env node
/**
 * 列出所有分片（顶层目录名），供 workflow 循环使用。
 * 逐个根列一层目录，输出每行一个名字。
 */
import fs from 'node:fs';

const BASE = (process.env.OPENLIST_URL || '').replace(/\/+$/, '');
const TOKEN = process.env.OPENLIST_TOKEN || '';
const ROOTS = (process.env.ALIST_STRM_ROOT || '/strm').split(',').map((x) => x.trim()).filter(Boolean);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function listDir(p) {
  let last;
  for (let i = 0; i < 4; i++) {
    try {
      const r = await fetch(`${BASE}/api/fs/list`, {
        method: 'POST',
        headers: { Authorization: TOKEN, 'Content-Type': 'application/json', 'User-Agent': 'Mozilla/5.0' },
        body: JSON.stringify({ path: p, password: '', page: 1, per_page: 500, refresh: false }),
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
