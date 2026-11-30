/** 把 .sync-115-state.json 里刷新后的 token 写成 D1 UPDATE SQL */
import fs from 'node:fs';
const st = JSON.parse(fs.readFileSync('.sync-115-state.json', 'utf8'));
if (!st.token) {
  console.log('无新 token，跳过');
  process.exit(0);
}
const esc = (v) => "'" + String(v ?? '').replace(/'/g, "''") + "'";
const sql = `UPDATE v115_auth SET access_token=${esc(st.token)}, refresh_token=${esc(st.refreshToken || '')} WHERE id=1;`;
fs.writeFileSync('/tmp/tok.sql', sql);
console.log('token 写回 SQL 已生成');
