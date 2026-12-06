/** 清空 OneDrive 回收站（默认只列出；CONFIRM=1 才真正 permanentDelete） */
const T=process.env.ONEDRIVE_TENANT_ID,C=process.env.ONEDRIVE_CLIENT_ID,S=process.env.ONEDRIVE_CLIENT_SECRET,U=process.env.ONEDRIVE_USER;
if(!T||!C||!S||!U){console.error('缺 OneDrive 凭据');process.exit(1);}
const tk=(await (await fetch(`https://login.microsoftonline.com/${T}/oauth2/v2.0/token`,{method:'POST',headers:{'Content-Type':'application/x-www-form-urlencoded'},body:new URLSearchParams({client_id:C,client_secret:S,scope:'https://graph.microsoft.com/.default',grant_type:'client_credentials'})})).json()).access_token;
if(!tk){console.error('取 token 失败');process.exit(1);}
const base=`https://graph.microsoft.com/v1.0/users/${encodeURIComponent(U)}/drive`;
const H={Authorization:`Bearer ${tk}`};
const j=await (await fetch(`${base}/special/recycleBin/children?$select=id,name,size&$top=200`,{headers:H})).json();
const items=j.value||[];
console.log(`回收站：${items.length} 项，共 ${(items.reduce((s,e)=>s+(Number(e.size)||0),0)/1024**3).toFixed(2)}GB`);
for(const e of items.slice(0,10)) console.log(`  - ${e.name} ${((Number(e.size)||0)/1024**2).toFixed(1)}MB`);
if(process.env.CONFIRM!=='1'){console.log('（只列出；CONFIRM=1 才真正删除）');process.exit(0);}
let ok=0;
for(const e of items){
  const r=await fetch(`${base}/items/${e.id}/permanentDelete`,{method:'POST',headers:H});
  if(r.ok)ok++; else console.log(`  删除失败 ${e.name}: ${r.status}`);
}
const q=await (await fetch(`${base}?$select=quota`,{headers:H})).json();
console.log(`已永久删除 ${ok}/${items.length}；当前已用 ${((q.quota.total-q.quota.remaining)/1024**3).toFixed(2)}GB / ${(q.quota.total/1024**3).toFixed(1)}GB`);
