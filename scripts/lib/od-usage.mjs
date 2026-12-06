/** 列 OneDrive 占用：根下一层各目录/文件的大小 + 配额（U 盘容量告警用） */
const T = process.env.ONEDRIVE_TENANT_ID, C = process.env.ONEDRIVE_CLIENT_ID;
const S = process.env.ONEDRIVE_CLIENT_SECRET, U = process.env.ONEDRIVE_USER;
if (!T || !C || !S || !U) { console.error('缺 OneDrive 凭据'); process.exit(1); }
const tok = await (async () => {
  const r = await fetch(`https://login.microsoftonline.com/${T}/oauth2/v2.0/token`, {
    method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ client_id: C, client_secret: S, scope: 'https://graph.microsoft.com/.default', grant_type: 'client_credentials' }),
  });
  const j = await r.json(); if (!j.access_token) throw new Error(JSON.stringify(j)); return j.access_token;
})();
const base = `https://graph.microsoft.com/v1.0/users/${encodeURIComponent(U)}/drive`;
const g = async (u) => (await fetch(u, { headers: { Authorization: `Bearer ${tok}` } })).json();
const d = await g(`${base}?$select=driveType,quota`);
console.log(`网盘：${d.driveType}  总 ${(d.quota.total / 1024 ** 3).toFixed(1)}GB  已用 ${((d.quota.total - d.quota.remaining) / 1024 ** 3).toFixed(2)}GB  剩余 ${(d.quota.remaining / 1024 ** 3).toFixed(2)}GB`);
const ents = await g(`${base}/root/children?$select=name,folder,file,size&$top=200`);
const rows = (ents.value || []).map((e) => ({ name: e.name, dir: Boolean(e.folder), size: Number(e.size) || 0 }));
rows.sort((a, b) => b.size - a.size);
const gb = (n) => (n / 1024 ** 3).toFixed(2) + 'GB';
console.log('根目录（按大小）:');
for (const r of rows.slice(0, 15)) console.log(`  ${r.dir ? '📁' : '📄'} ${r.name}  ${gb(r.size)}`);
const total = rows.reduce((s, r) => s + r.size, 0);
console.log(`根下一层合计：${gb(total)}（已用 ${((d.quota.total - d.quota.remaining) / 1024 ** 3).toFixed(2)}GB，差额多为回收站/版本历史）`);
// 该账号下的所有驱动器（business 账号可能还有 SharePoint 库，配额分别算）
try {
  const dv = await g(`https://graph.microsoft.com/v1.0/users/${encodeURIComponent(U)}/drives?$select=id,name,driveType,quota`);
  console.log('驱动器列表:');
  for (const x of (dv.value || [])) {
    const used = x.quota ? ((x.quota.total - x.quota.remaining) / 1024 ** 3).toFixed(2) : '?';
    console.log(`  ${x.driveType} | ${x.name} | 已用 ${used}GB / 总 ${x.quota ? (x.quota.total / 1024 ** 3).toFixed(1) : '?'}GB | ${x.id.slice(0, 20)}…`);
  }
} catch (e) { console.log('驱动器列表：读不到（' + e.message + '）'); }

// 回收站
try {
  const rb = await g(`${base}/special/recycleBin/children?$select=name,size&$top=200`);
  const items = rb.value || [];
  const rbs = items.reduce((s, e) => s + (Number(e.size) || 0), 0);
  console.log(`回收站：${items.length} 项，约 ${gb(rbs)}`);
} catch { console.log('回收站：读不到（权限不足）'); }
