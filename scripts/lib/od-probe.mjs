/** 用面板里配的 OneDrive 根（D1 library_root.odPath）做写入探针：seed / clean */
const A=process.env.CLOUDFLARE_ACCOUNT_ID,T=process.env.CLOUDFLARE_API_TOKEN,D=process.env.CF_D1_DATABASE_ID;
const act=process.argv[2]||'seed';
const q=async(sql)=>{const r=await fetch(`https://api.cloudflare.com/client/v4/accounts/${A}/d1/database/${D}/query`,{method:'POST',headers:{Authorization:`Bearer ${T}`,'Content-Type':'application/json'},body:JSON.stringify({sql})});const j=await r.json();if(!j.success)throw new Error(JSON.stringify(j.errors).slice(0,150));return j.result?.[0]?.results||[];};
const rows=await q("SELECT value FROM settings WHERE key='library_root'");
// 凭据以面板（D1）为准：odsync 不一定有 ONEDRIVE_* secrets，这里自己补齐
try{
  const cr=JSON.parse((await q("SELECT value FROM settings WHERE key='onedrive_account'"))[0]?.value||'{}');
  if(cr.tenant) process.env.ONEDRIVE_TENANT_ID=cr.tenant;
  if(cr.clientId) process.env.ONEDRIVE_CLIENT_ID=cr.clientId;
  if(cr.clientSecret) process.env.ONEDRIVE_CLIENT_SECRET=cr.clientSecret;
  if(cr.user) process.env.ONEDRIVE_USER=cr.user;
}catch{}
const cfg=JSON.parse(rows[0]?.value||'{}');
// 兼容两代配置：新的是 {backend,root}，旧的是 {target,repoDir,odPath}
const backend=(cfg.backend||(cfg.target==='onedrive'?'onedrive':'repo')).toLowerCase();
const root=String(cfg.root||cfg.odPath||'').replace(/^\/+|\/+$/g,'');
if(backend!=='onedrive'||!root){console.error('D1 里 library_root 不是 onedrive 或没有根目录：'+JSON.stringify(cfg));process.exit(1);}
process.env.ONEDRIVE_DEST=root; process.env.MEDIA_BACKEND='onedrive'; process.env.MEDIA_ROOT=root; process.env.LIBRARY_TARGET='onedrive';
const { openTreeAsync } = await import('./tree.mjs');
const tree=await openTreeAsync({ index: false });
const DIR='openlist/CF-openlist/电影/OD探针 (2024)';
const BASE='OD探针 (2024)';
const PNG=Buffer.from('89504e470d0a1a0a0000000d4948445200000001000000010802000000907753de0000000c4944415408d763f8cfc000000301010018dd8db00000000049454e44ae426082','hex');
if(act==='seed'){
  await tree.write(`${DIR}/${BASE}.strm`,'https://example.com/probe.m3u8\n');
  await tree.write(`${DIR}/${BASE}.nfo`,'<?xml version="1.0" encoding="utf-8"?>\n<movie><title>OD探针</title><year>2024</year><plot>OneDrive 直写探针</plot><genre>测试</genre></movie>\n');
  await tree.write(`${DIR}/${BASE}-poster.png`,PNG);
  console.log(`[probe] 根=${tree.root} 已写入 ${DIR}/`);
  console.log(`[probe] 图片地址：/api/media?p=strm/${DIR}/${BASE}-poster.png`);
}else{
  for(const f of [`${BASE}.strm`,`${BASE}.nfo`,`${BASE}-poster.png`]) await tree.remove(`${DIR}/${f}`).catch(()=>{});
  console.log('[probe] 已清理');
}
