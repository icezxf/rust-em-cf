#!/usr/bin/env node
/**
 * 把一个 115 账号的凭据从 D1 导出到 GITHUB_ENV，供后续步骤使用。
 *
 * 凭据来源与 sync-openlist.yml:100-116 完全一致（drive_accounts.driver='115'），
 * 不新增 Secret、不新增表。
 *
 * 用法：
 *   node scripts/scrape/lib/load-115-env.mjs                # 取第一个 115 账号
 *   node scripts/scrape/lib/load-115-env.mjs --account default
 *
 * 导出：V115_ACCESS_TOKEN / V115_REFRESH_TOKEN / V115_UID / V115_APPID / SYNC_ACCOUNT
 * 取不到时打印 NO_TOKEN 并以 0 退出（由调用方用 if: 判断是否继续）。
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { d1Query as q } from '../../lib/d1.mjs';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '../../..');
const argv = process.argv.slice(2);
const arg = (name, def = '') => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 ? (argv[i + 1] || def) : def;
};
const ACCOUNT = arg('account', process.env.SYNC_ACCOUNT || '');

const DB = process.env.CF_D1_DATABASE_ID;
const TOKEN = process.env.CLOUDFLARE_API_TOKEN;
const ACCOUNT_ID = process.env.CLOUDFLARE_ACCOUNT_ID;
if (!DB || !TOKEN || !ACCOUNT_ID) {
  console.error('缺少 CF_D1_DATABASE_ID / CLOUDFLARE_API_TOKEN / CLOUDFLARE_ACCOUNT_ID');
  process.exit(1);
}

function d1Rows(sql) {
  const out = execFileSync('npx', ['wrangler', 'd1', 'execute', DB, '--remote', '--json', '--command', sql], {
    cwd: ROOT, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024,
    env: { ...process.env, CLOUDFLARE_API_TOKEN: TOKEN, CLOUDFLARE_ACCOUNT_ID: ACCOUNT_ID },
  });
  try { return JSON.parse(out)[0]?.results || []; } catch { return []; }
}

const sql = ACCOUNT
  ? `SELECT name, credentials FROM drive_accounts WHERE driver='115' AND name='${ACCOUNT.replace(/'/g, "''")}'`
  : "SELECT name, credentials FROM drive_accounts WHERE driver='115' ORDER BY id LIMIT 1";
const rows = d1Rows(sql);
const row = rows[0] || null;

if (!row) {
  console.log('NO_TOKEN（drive_accounts 里没有 115 账号，请先在设置页授权）');
  process.exit(0);
}

let cred = null;
try { cred = JSON.parse(row.credentials); } catch { cred = null; }
if (!cred || !cred.access_token) {
  console.log('NO_TOKEN（drive_accounts 里的 credentials 解析失败或没有 access_token）');
  process.exit(0);
}

if (!row.name || !String(row.name).trim()) {
  console.error('115 账号名为空（drive_accounts.name）：请在面板里给账号命名，不做 default 兜底');
  process.exit(1);
}
const lines = [
  `V115_UID=${cred.uid || ''}`,
  `V115_APPID=${cred.app_id || cred.appid || '100197303'}`,
  `V115_ACCESS_TOKEN=${cred.access_token}`,
  `V115_REFRESH_TOKEN=${cred.refresh_token || ''}`,
  `V115_ACCOUNT=${row.name}`,
  `SYNC_ACCOUNT=${row.name}`,
];
const envFile = process.env.GITHUB_ENV;
if (envFile) fs.appendFileSync(envFile, lines.join('\n') + '\n');
else {
  // 绝不打印 token 明文：只回显 key 名和长度
  for (const l of lines) {
    const [k, v = ""] = l.split("=");
    console.log(`${k}=<${String(v).length} 字符，已隐藏>`);
  }
}
// 主动注册掩码：即使后续步骤误把 env 打出来，GitHub 也会替换成 ***
for (const l of lines) {
  const v = l.split("=").slice(1).join("=");
  if (v) console.log(`::add-mask::${v}`);
}
console.log(`已导出 115 账号: ${row.name}（token 长度 ${String(cred.access_token).length}）`);
