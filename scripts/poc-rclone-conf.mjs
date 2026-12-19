#!/usr/bin/env node
/** POC: 生成 rclone 配置（service principal 模式需要 drive_id/drive_type） */
import fs from 'node:fs';
import { d1Query } from './lib/d1.mjs';

const rows = await d1Query("SELECT value FROM settings WHERE key='onedrive_account'");
const c = JSON.parse(rows[0]?.value || '{}');
if (!c.tenant || !c.clientId || !c.clientSecret || !c.user) {
  console.error('缺少 OneDrive 凭据'); process.exit(1);
}
// 拿 token → drive_id/drive_type
const tokenRes = await fetch(`https://login.microsoftonline.com/${encodeURIComponent(c.tenant)}/oauth2/v2.0/token`, {
  method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
  body: new URLSearchParams({ client_id: c.clientId, client_secret: c.clientSecret, scope: 'https://graph.microsoft.com/.default', grant_type: 'client_credentials' }),
});
const tok = (await tokenRes.json()).access_token;
if (!tok) { console.error('取 token 失败'); process.exit(1); }
const driveRes = await fetch(`https://graph.microsoft.com/v1.0/users/${encodeURIComponent(c.user)}/drive?$select=id,driveType`, {
  headers: { Authorization: `Bearer ${tok}` },
});
const drive = await driveRes.json();
if (!drive.id) { console.error('取 drive 失败', JSON.stringify(drive).slice(0, 200)); process.exit(1); }
// rclone 的 onedrive service principal (auth_type=4) 仍需要 token 字段，
// 用 client credentials 拿到的 access_token 填入（1小时内有效，POC 足够）。
const expiry = new Date(Date.now() + 3500 * 1000).toISOString();
const tokenJson = JSON.stringify({ access_token: tok, token_type: 'Bearer', expiry });
const cfg = `[od]\ntype = onedrive\nclient_id = ${c.clientId}\nclient_secret = ${c.clientSecret}\ntenant = ${c.tenant}\nauth_type = 4\ndrive_id = ${drive.id}\ndrive_type = ${drive.driveType}\ntoken = ${tokenJson}\n`;
fs.writeFileSync(process.env.RCLONE_CONF || '/tmp/rclone.conf', cfg, { mode: 0o600 });
console.log('rclone config written (drive_type=' + drive.driveType + ')');
