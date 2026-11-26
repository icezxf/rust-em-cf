import fs from 'node:fs';
const TOK=fs.readFileSync('/tmp/tok.txt','utf8');
const B='https://ali.icefire000.eu.org';
const H={Authorization:TOK,'Content-Type':'application/json','User-Agent':'Mozilla/5.0'};
for (const refresh of [false,true,false,true]) {
  const s=Date.now();
  try{
    const r=await fetch(B+'/api/fs/list',{method:'POST',headers:H,body:JSON.stringify({path:'/strm/115/片片',password:'',page:1,per_page:500,refresh}),signal:AbortSignal.timeout(50000)});
    const d=await r.json();
    console.log(`refresh=${refresh}: ${Date.now()-s}ms code=${d.code} 项数=${(d.data?.content||[]).length} ${d.code!==200?(d.message||'').slice(0,40):''}`);
  }catch(e){console.log(`refresh=${refresh}: ${Date.now()-s}ms ERR ${e.message.slice(0,30)}`)}
}
