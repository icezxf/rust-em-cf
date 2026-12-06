/**
 * 把 GitHub Secrets 里的 OneDrive 凭据写进 D1 settings.onedrive_account，
 * 这样面板/Worker 和 Actions 用同一份（面板也可以自己改）。
 * 用法（只在 Actions 里跑，因为 secrets 只在那里）：node scripts/lib/od-creds-sync.mjs
 */
const A = process.env.CLOUDFLARE_ACCOUNT_ID || '';
const T = process.env.CLOUDFLARE_API_TOKEN || '';
const D = process.env.CF_D1_DATABASE_ID || '';
const creds = {
  tenant: process.env.ONEDRIVE_TENANT_ID || '',
  clientId: process.env.ONEDRIVE_CLIENT_ID || '',
  clientSecret: process.env.ONEDRIVE_CLIENT_SECRET || '',
  user: process.env.ONEDRIVE_USER || '',
};
const miss = Object.entries(creds).filter(([, v]) => !v).map(([k]) => k);
if (miss.length) { console.error('缺少：' + miss.join(', ')); process.exit(1); }

const sql = `INSERT INTO settings (key, value) VALUES ('onedrive_account', '${JSON.stringify(creds).replace(/'/g, "''")}') ` +
  `ON CONFLICT(key) DO UPDATE SET value = excluded.value`;
const r = await fetch(`https://api.cloudflare.com/client/v4/accounts/${A}/d1/database/${D}/query`, {
  method: 'POST',
  headers: { Authorization: `Bearer ${T}`, 'Content-Type': 'application/json' },
  body: JSON.stringify({ sql }),
  signal: AbortSignal.timeout(30000),
});
const j = await r.json();
if (!j.success) { console.error('写 D1 失败：' + JSON.stringify(j.errors || j).slice(0, 200)); process.exit(1); }
console.log(`已写入 D1：tenant=${creds.tenant} user=${creds.user} secret 长度=${creds.clientSecret.length}`);
