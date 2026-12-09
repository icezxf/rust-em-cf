// 判定 115 open API 是否封机房 IP：同一 token，分别从 Actions（Azure）调 downurl
const DB = process.env.CF_D1_DATABASE_ID;
const T = process.env.CLOUDFLARE_API_TOKEN;
const A = process.env.CLOUDFLARE_ACCOUNT_ID;
const { execFileSync } = await import('node:child_process');
const rows = (() => {
  try {
    const out = execFileSync('npx', ['wrangler', 'd1', 'execute', DB, '--remote', '--json',
      '--command', "SELECT access_token, app_id FROM drive_accounts WHERE driver='115' LIMIT 1"],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], env: { ...process.env, CLOUDFLARE_API_TOKEN: T, CLOUDFLARE_ACCOUNT_ID: A } });
    return JSON.parse(out)[0]?.results || [];
  } catch (e) { console.log('读 D1 失败', String(e.message).slice(0, 60)); return []; }
})();
const token = rows[0]?.access_token || '';
console.log('token 长度:', token.length, '| app_id:', rows[0]?.app_id || '(空)');
if (!token) process.exit(0);
const r = await fetch('https://proapi.115.com/open/ufile/downurl', {
  method: 'POST',
  headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/x-www-form-urlencoded', 'User-Agent': 'Mozilla/5.0' },
  body: new URLSearchParams({ pick_code: 'cspcu9qm76h5cdz0z' }).toString(),
});
const j = await r.json().catch(() => null);
console.log('downurl:', r.status, JSON.stringify(j).slice(0, 160));
// 再试官方 info 接口（只读，不需要额度）
const r2 = await fetch('https://proapi.115.com/open/user/info', { headers: { Authorization: `Bearer ${token}`, 'User-Agent': 'Mozilla/5.0' } });
console.log('user/info:', r2.status, (await r2.text()).slice(0, 120));
