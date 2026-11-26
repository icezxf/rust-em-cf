import fs from 'node:fs';
const TOK=fs.readFileSync('/tmp/tok.txt','utf8');
const B='https://ali.icefire000.eu.org';
const H={Authorization:TOK,'Content-Type':'application/json','User-Agent':'Mozilla/5.0'};
const list=async p=>{
  const s=Date.now();
  try{
    const r=await fetch(B+'/api/fs/list',{method:'POST',headers:H,body:JSON.stringify({path:p,password:'',page:1,per_page:500,refresh:false}),signal:AbortSignal.timeout(25000)});
    const d=await r.json();
    return {ms:Date.now()-s, ok:d.code===200, items:(d.data?.content||[]), msg:d.message};
  }catch(e){return {ms:Date.now()-s, ok:false, items:[], msg:e.message.slice(0,30)}}
};
const walk=async(p,d,maxD)=>{
  const r=await list(p);
  const dirs=r.items.filter(x=>x.is_dir), files=r.items.filter(x=>!x.is_dir);
  console.log(`${'  '.repeat(d)}${p.split('/').pop()} (${r.ms}ms) ${r.ok?'':'ERR '+r.msg} 目录${dirs.length} 文件${files.length} strm${files.filter(f=>/\.strm$/i.test(f.name)).length}`);
  if(d<maxD) for(const sd of dirs.slice(0,6)) await walk(p+'/'+sd.name, d+1, maxD);
};
await walk('/strm/移动/整理完成/b站',0,3);
