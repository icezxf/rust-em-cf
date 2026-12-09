// 决定性实验：用 Worker 自己那份 token（v115_auth.id=1），从 Actions 的 IP 调 115 downurl
const DB = process.env.CF_D1_DATABASE_ID;
const T = process.env.CLOUDFLARE_API_TOKEN;
const A = process.env.CLOUDFLARE_ACCOUNT_ID;
const { execFileSync } = await import('node:child_process');
const rows = (() => {
  try {
    const out = execFileSync('node', ['node_modules/wrangler/bin/wrangler.js', 'd1', 'execute', DB, '--remote', '--json',
      '--command', 'SELECT uid, app_id, access_token, length(access_token) AS len, expires_at FROM v115_auth WHERE id=1'],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], env: { ...process.env, CLOUDFLARE_API_TOKEN: T, CLOUDFLARE_ACCOUNT_ID: A } });
    const parsed = JSON.parse(out);
    // wrangler 输出可能是 [{results:[...]}] 也可能是 [{result:[...]}]，两者都兼容
    const arr = Array.isArray(parsed) ? parsed : [parsed];
    return arr.flatMap((x) => x?.results || x?.result || []).filter(Boolean);
  } catch (e) { console.log('读 D1 失败:', String(e.message).slice(0, 80)); return []; }
})();
const row = rows[0] || {};
console.log('v115_auth: uid=', row.uid, 'app_id=', row.app_id, 'token长度=', row.len ?? row.access_token?.length, 'expires_at=', row.expires_at);
if (!row.access_token) { console.log('未读到 token，原始输出片段:', String(rows).slice(0, 200)); }
if (!row.access_token) process.exit(0);
const call = async (name, url, init) => {
  try {
    const r = await fetch(url, { ...init, signal: AbortSignal.timeout(30000) });
    const t = await r.text();
    console.log(`${name.padEnd(18)} HTTP ${r.status} | ${t.slice(0, 130)}`);
  } catch (e) { console.log(`${name.padEnd(18)} 失败 ${String(e.cause?.code || e.message).slice(0, 40)}`); }
};
await call('user/info', 'https://proapi.115.com/open/user/info', { headers: { Authorization: `Bearer ${row.access_token}`, 'User-Agent': 'Mozilla/5.0' } });
await call('downurl', 'https://proapi.115.com/open/ufile/downurl', {
  method: 'POST',
  headers: { Authorization: `Bearer ${row.access_token}`, 'Content-Type': 'application/x-www-form-urlencoded', 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36' },
  body: new URLSearchParams({ pick_code: 'cspcu9qm76h5cdz0z' }).toString(),
});
