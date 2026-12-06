// 把仓库里 meta/actors/<sha1>.jpg 改成 meta/actors/<演员名>.jpg
// 依据：D1 persons 表的 name + thumb（thumb 是 TMDB URL），旧文件名 = sha1(thumb) 前 16 位。
import fs from 'node:fs';
import { LAYOUT, actorsAbs } from './lib/paths.mjs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execSync } from 'node:child_process';

const ROOT = LAYOUT.root;
const ACTORS_DIR = actorsAbs();
const DB_ID = process.env.CF_D1_DATABASE_ID || '';

const sha1key = (u) => crypto.createHash('sha1').update(String(u).trim()).digest('hex').slice(0, 16);

function safeActorFile(name) {
  let n = String(name || '').trim();
  n = n.replace(/[\\/:*?"<>|\x00-\x1f]/g, '_');
  n = n.replace(/\s+/g, ' ').trim();
  n = n.replace(/^\.+/, '').slice(0, 80);
  return n || 'unknown';
}

function query(sql) {
  const out = execSync(
    `npx wrangler d1 execute ${DB_ID} --remote --json --command ${JSON.stringify(sql)}`,
    { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] },
  );
  const j = JSON.parse(out);
  return (j[0] && j[0].results) || [];
}

let rows = [];
try {
  rows = query("SELECT name, thumb FROM persons WHERE COALESCE(thumb,'')!='' AND thumb LIKE 'http%'");
} catch (e) {
  console.error('读取 D1 persons 失败：', e.message);
  process.exit(1);
}
console.log(`  persons 有头像的记录: ${rows.length}`);

let renamed = 0, missing = 0, kept = 0;
const used = new Map();
for (const r of rows) {
  const thumb = String(r.thumb || '').trim();
  const name = String(r.name || '').trim();
  if (!thumb || !name) continue;
  const oldFile = path.join(ACTORS_DIR, sha1key(thumb) + '.jpg');
  if (!fs.existsSync(oldFile)) { missing++; continue; }
  // 同名去重
  const base = safeActorFile(name);
  const n = (used.get(base) || 0) + 1;
  used.set(base, n);
  const target = path.join(ACTORS_DIR, (n === 1 ? base : `${base}-${n}`) + '.jpg');
  if (path.resolve(oldFile) === path.resolve(target)) { kept++; continue; }
  if (fs.existsSync(target)) { kept++; continue; }
  try {
    fs.renameSync(oldFile, target);
    renamed++;
  } catch { /* ignore */ }
}
console.log(`  [migrate] 重命名 ${renamed}，已存在 ${kept}，未找到源文件 ${missing}`);
