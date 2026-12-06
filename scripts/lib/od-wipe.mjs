/** 清空 OneDrive 根下的所有目录（文件保留：ddd.txt 之类），删完打印配额变化 */
const T=process.env.ONEDRIVE_TENANT_ID,C=process.env.ONEDRIVE_CLIENT_ID,S=process.env.ONEDRIVE_CLIENT_SECRET,U=process.env.ONEDRIVE_USER;
if(!T||!C||!S||!U){console.error('缺凭据');process.exit(1);}
const tk=(await (await fetch(`https://login.microsoftonline.com/${T}/oauth2/v2.0/token`,{method:'POST',headers:{'Content-Type':'application/x-www-form-urlencoded'},body:new URLSearchParams({client_id:C,client_secret:S,scope:'https://graph.microsoft.com/.default',grant_type:'client_credentials'})})).json()).access_token;
if(!tk){console.error('取 token 失败');process.exit(1);}
const base=`https://graph.microsoft.com/v1.0/users/${encodeURIComponent(U)}/drive`;
const H={Authorization:`Bearer ${tk}`};
const quota=async()=>{const d=await (await fetch(`${base}?$select=quota`,{headers:H})).json();return {used:(d.quota.total-d.quota.remaining)/1024**3,total:d.quota.total/1024**3};};
const before=await quota();
console.log(`清空前：已用 ${before.used.toFixed(2)}GB / 总 ${before.total.toFixed(1)}GB`);
const kids=await (await fetch(`${base}/root/children?$select=id,name,folder,size`,{headers:H})).json();
const dirs=(kids.value||[]).filter(e=>e.folder);
if(!dirs.length) console.log('根下没有目录');
for(const d of dirs){
  // permanentDelete：跳过回收站直接删（Graph 动作，业务版支持）
  let r=await fetch(`${base}/items/${d.id}/permanentDelete`,{method:'POST',headers:H});
  let how='permanentDelete';
  if(!r.ok){ r=await fetch(`${base}/items/${d.id}`,{method:'DELETE',headers:H}); how='DELETE(进回收站)'; }
  console.log(`  删除 📁 ${d.name}（${(Number(d.size||0)/1024**3).toFixed(2)}GB）→ ${how} HTTP ${r.status}`);
}
const after=await quota();
console.log(`清空后：已用 ${after.used.toFixed(2)}GB / 总 ${after.total.toFixed(1)}GB（释放 ${(before.used-after.used).toFixed(2)}GB）`);
console.log('注意：permanentDelete 直接释放；若是 DELETE(进回收站)，要在网页版「回收站」清空（business 还有二级回收站）才真正释放；版本历史也随清空一并释放。');
