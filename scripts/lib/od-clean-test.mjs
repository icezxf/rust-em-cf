/** 清掉网盘上的「测试」产物：<root>/139/1616/测试（permanentDelete，不进回收站） */
const A=process.env.CLOUDFLARE_ACCOUNT_ID,T=process.env.CLOUDFLARE_API_TOKEN,D=process.env.CF_D1_DATABASE_ID;
const q=async(sql)=>{const r=await fetch(`https://api.cloudflare.com/client/v4/accounts/${A}/d1/database/${D}/query`,{method:'POST',headers:{Authorization:`Bearer ${T}`,'Content-Type':'application/json'},body:JSON.stringify({sql})});const j=await r.json();if(!j.success)throw new Error(JSON.stringify(j.errors).slice(0,150));return j.result?.[0]?.results||[];};
try{
  const cr=JSON.parse((await q("SELECT value FROM settings WHERE key='onedrive_account'"))[0]?.value||'{}');
  if(cr.tenant) process.env.ONEDRIVE_TENANT_ID=cr.tenant;
  if(cr.clientId) process.env.ONEDRIVE_CLIENT_ID=cr.clientId;
  if(cr.clientSecret) process.env.ONEDRIVE_CLIENT_SECRET=cr.clientSecret;
  if(cr.user) process.env.ONEDRIVE_USER=cr.user;
}catch{}
const cfg=JSON.parse((await q("SELECT value FROM settings WHERE key='library_root'"))[0]?.value||'{}');
const backend=cfg.backend||(cfg.target==='onedrive'?'onedrive':'repo');
const root=String(cfg.root||cfg.odPath||'').replace(/^\/+|\/+$/g,'');
if(backend!=='onedrive'){console.error('当前后端 '+backend+'，只处理 onedrive');process.exit(1);}
process.env.ONEDRIVE_DEST=root; process.env.MEDIA_BACKEND='onedrive'; process.env.MEDIA_ROOT=root;
const { openTree } = await import('./tree.mjs');
const tree=openTree({target:'onedrive'});
const target='139/1616/测试';
console.log(`[clean] 根=${tree.root} 目标=${target}`);
const r=await tree.remove(target).catch(e=>({err:e.message}));
console.log('[clean] 结果:', JSON.stringify(r).slice(0,120));
const left=await tree.list('139/1616').catch(()=>[]);
console.log('[clean] 139/1616 下剩余:', left.map(x=>x.name).join(', ')||'(空)');
