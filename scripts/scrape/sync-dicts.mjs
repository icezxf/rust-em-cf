#!/usr/bin/env node
/**
 * 字典同步：从上游拉取刮削用的四份字典，和本地比字节，变了就写回。
 *
 * 上游（2026-12 实测可用）：
 *   mapping_info.xml      ← sqzw-x/amane  resources/mapping_table/mapping_info.xml   （与 QMS 同源）
 *   mapping_actor.xml     ← sqzw-x/amane  resources/mapping_table/mapping_actor.xml
 *   c_number.json         ← sqzw-x/mdcx   resources/c_number/c_number.json           （master 分支）
 *   mapping_info_ext.xml  ← DragonSouls233/AllAVManager MDCX-Server/app/resources/mapping_table/mapping_info.xml
 *                            （补充字典：435 条 / 2974 关键词，含 ギリモザ/ハイビジョン/4時間以上作品）
 *
 * 用法：
 *   node scripts/scrape/sync-dicts.mjs            # 有变化就写回
 *   node scripts/scrape/sync-dicts.mjs --check    # 只报告，不写
 *   node scripts/scrape/sync-dicts.mjs --force    # 允许大幅缩水（默认缩水 >20% 视为上游异常，拒绝写入）
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DATA = path.join(HERE, 'data');

const SOURCES = [
  {
    file: 'mapping_info.xml',
    url: 'https://raw.githubusercontent.com/sqzw-x/amane/main/resources/mapping_table/mapping_info.xml',
    kind: 'xml',
    label: '标签/系列/导演（amane，与 QMS 同源）',
  },
  {
    file: 'mapping_actor.xml',
    url: 'https://raw.githubusercontent.com/sqzw-x/amane/main/resources/mapping_table/mapping_actor.xml',
    kind: 'xml',
    label: '演员名中文化（amane）',
  },
  {
    file: 'c_number.json',
    url: 'https://raw.githubusercontent.com/sqzw-x/mdcx/master/resources/c_number/c_number.json',
    kind: 'json',
    label: '番号→中文标题（mdcx）',
  },
  {
    file: 'mapping_info_ext.xml',
    url: 'https://raw.githubusercontent.com/DragonSouls233/AllAVManager/main/MDCX-Server/app/resources/mapping_table/mapping_info.xml',
    kind: 'xml',
    label: '补充字典（AllAVManager）',
  },
];

const md5 = (buf) => crypto.createHash('md5').update(buf).digest('hex').slice(0, 8);

/** XML 里统计词条数（<a …/> 的数量）与关键词数 */
function xmlStats(text) {
  const entries = (text.match(/<a\s+[^>]*\/>/g) || []).length;
  const keys = new Set();
  for (const m of text.matchAll(/keyword="([^"]*)"/g)) {
    for (const k of m[1].split(',')) {
      const t = k.trim();
      if (t) keys.add(t);
    }
  }
  return { entries, keys: keys.size };
}

function jsonStats(text) {
  const o = JSON.parse(text);
  return { entries: Object.keys(o).length, keys: Object.keys(o).length };
}

async function fetchText(url) {
  for (let i = 0; i < 3; i += 1) {
    try {
      const r = await fetch(url, { signal: AbortSignal.timeout(60000), headers: { 'User-Agent': 'rust-em-cf-dict-sync' } });
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      return await r.text();
    } catch (e) {
      if (i === 2) throw e;
      await new Promise((x) => setTimeout(x, 2000 * (i + 1)));
    }
  }
  return '';
}

const checkOnly = process.argv.includes('--check');
const force = process.argv.includes('--force');

let changed = 0;
let failed = 0;
const rows = [];

for (const src of SOURCES) {
  const dest = path.join(DATA, src.file);
  const oldBuf = fs.existsSync(dest) ? fs.readFileSync(dest) : Buffer.alloc(0);
  let text = '';
  try {
    text = await fetchText(src.url);
  } catch (e) {
    console.log(`✗ ${src.file}: 下载失败 ${(e.message || '').slice(0, 60)}`);
    failed += 1;
    rows.push({ file: src.file, state: '下载失败', from: '', to: '', note: (e.message || '').slice(0, 40) });
    continue;
  }
  const newBuf = Buffer.from(text, 'utf8');
  if (!newBuf.length) {
    console.log(`✗ ${src.file}: 上游返回空`);
    failed += 1;
    continue;
  }
  // 基本校验
  let oldStats = null;
  let newStats = null;
  try {
    oldStats = src.kind === 'xml' ? xmlStats(oldBuf.toString('utf8')) : jsonStats(oldBuf.toString('utf8') || '{}');
    newStats = src.kind === 'xml' ? xmlStats(text) : jsonStats(text);
  } catch (e) {
    console.log(`✗ ${src.file}: 上游内容解析失败（可能是网页/错误页），跳过`);
    failed += 1;
    continue;
  }
  if (newStats.entries === 0) {
    console.log(`✗ ${src.file}: 上游解析出 0 条，跳过（防止写坏）`);
    failed += 1;
    continue;
  }
  const same = oldBuf.equals(newBuf);
  const shrink = oldStats.entries > 0 && newStats.entries < oldStats.entries * 0.8;
  const note = shrink ? `⚠ 缩水 ${oldStats.entries} → ${newStats.entries}` : '';
  if (same) {
    console.log(`= ${src.file}: 无变化（${newStats.entries} 条 / ${newStats.keys} 关键词，${md5(newBuf)}）`);
    rows.push({ file: src.file, state: '无变化', from: String(oldStats.entries), to: String(newStats.entries), note });
    continue;
  }
  if (shrink && !force) {
    console.log(`⚠ ${src.file}: 上游条目从 ${oldStats.entries} 掉到 ${newStats.entries}（>20%），本次不写回（确认无误可用 --force）`);
    rows.push({ file: src.file, state: '疑似异常，跳过', from: String(oldStats.entries), to: String(newStats.entries), note });
    continue;
  }
  console.log(`✓ ${src.file}: ${oldStats.entries} → ${newStats.entries} 条（关键词 ${oldStats.keys} → ${newStats.keys}，${md5(oldBuf)} → ${md5(newBuf)}）`);
  rows.push({ file: src.file, state: '已更新', from: `${oldStats.entries} 条`, to: `${newStats.entries} 条`, note: `${oldStats.keys} → ${newStats.keys} 关键词` });
  if (!checkOnly) {
    fs.writeFileSync(dest, newBuf);
    changed += 1;
  }
}

console.log('');
if (checkOnly) console.log(`检查完成：${changed} 个待更新，${failed} 个失败` + (changed ? '（ --check 模式未写入）' : ''));
else console.log(`同步完成：更新 ${changed} 个，失败 ${failed} 个`);
process.exit(failed > 0 && changed === 0 ? 1 : 0);
