#!/usr/bin/env node
/**
 * Google Drive OAuth 一次性授权助手（桌面应用类型 OAuth 客户端）
 *
 * 1) 打印授权链接：
 *      GDRIVE_CLIENT_ID=xxx node scripts/gdrive-auth.mjs url
 *
 * 2) 浏览器授权后会跳到 http://localhost/?code=xxxx&scope=...
 *    （页面打不开是正常的，把地址栏完整 URL 复制下来）
 *
 * 3) 用授权码换 refresh_token：
 *      GDRIVE_CLIENT_ID=xxx GDRIVE_CLIENT_SECRET=yyy \
 *      node scripts/gdrive-auth.mjs exchange "<粘贴的完整URL或code>"
 */
import process from 'node:process';

const CID = process.env.GDRIVE_CLIENT_ID || '';
const CSECRET = process.env.GDRIVE_CLIENT_SECRET || '';
const SCOPE = 'https://www.googleapis.com/auth/drive';
const mode = process.argv[2] || 'url';

if (!CID) {
  console.error('需要 GDRIVE_CLIENT_ID');
  process.exit(1);
}

if (mode === 'url') {
  const u = new URL('https://accounts.google.com/o/oauth2/v2/auth');
  u.searchParams.set('client_id', CID);
  u.searchParams.set('redirect_uri', 'http://localhost');
  u.searchParams.set('response_type', 'code');
  u.searchParams.set('scope', SCOPE);
  u.searchParams.set('access_type', 'offline');
  u.searchParams.set('prompt', 'consent');
  console.log('\n在浏览器打开这个链接，用你的 Google 账号授权：\n');
  console.log(u.toString());
  console.log('\n授权后浏览器会跳到 http://localhost/?code=... 页面打不开没关系，');
  console.log('把地址栏里的完整 URL 复制下来，执行：');
  console.log('  node scripts/gdrive-auth.mjs exchange "<粘贴的URL>"\n');
  process.exit(0);
}

if (mode === 'exchange') {
  const raw = process.argv[3] || '';
  if (!raw) { console.error('缺少授权 URL 或 code'); process.exit(1); }
  if (!CSECRET) { console.error('需要 GDRIVE_CLIENT_SECRET'); process.exit(1); }
  let code = raw.trim();
  try {
    const u = new URL(code);
    code = u.searchParams.get('code') || code;
  } catch { /* 直接当 code */ }

  const r = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      code,
      client_id: CID,
      client_secret: CSECRET,
      redirect_uri: 'http://localhost',
      grant_type: 'authorization_code',
    }).toString(),
  });
  const j = await r.json();
  if (!j.refresh_token) {
    console.error('换取失败:', JSON.stringify(j).slice(0, 500));
    console.error('提示：如果之前授权过，需要重新授权时带 prompt=consent（本脚本已带）。');
    process.exit(1);
  }
  console.log('\n✅ 拿到 refresh_token（保存好，只显示这一次）：\n');
  console.log(j.refresh_token);
  console.log('\n把它填入 GitHub Secret: GDRIVE_REFRESH_TOKEN\n');
  process.exit(0);
}

console.error('未知模式，可用：url | exchange');
process.exit(1);
