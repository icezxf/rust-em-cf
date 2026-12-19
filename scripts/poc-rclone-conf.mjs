#!/usr/bin/env node
/** POC: 生成 rclone 配置（从 D1 onedrive_account 读，凭据不回显） */
import fs from 'node:fs';
import { d1Query } from './lib/d1.mjs';

const rows = await d1Query("SELECT value FROM settings WHERE key='onedrive_account'");
const c = JSON.parse(rows[0]?.value || '{}');
if (!c.tenant || !c.clientId || !c.clientSecret || !c.user) {
  console.error('缺少 OneDrive 凭据'); process.exit(1);
}
const cfg = `[od]\ntype = onedrive\nclient_id = ${c.clientId}\nclient_secret = ${c.clientSecret}\ntenant = ${c.tenant}\nauth_type = 4\n`;
// 写到临时目录（不进仓库）
fs.writeFileSync(process.env.RCLONE_CONF || '/tmp/rclone.conf', cfg, { mode: 0o600 });
console.log('rclone config written (od remote, user=' + c.user + ')');
