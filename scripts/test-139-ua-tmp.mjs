#!/usr/bin/env node
// 临时只读测试：不同 UA/渠道调 139 getDownloadUrl，对比直链特征（不下载视频）
import crypto from 'node:crypto';
import { d1Query } from './lib/d1.mjs';

const fileId = process.env.TEST_FILE_ID || 'FknYYjI70BjPwlpPEd9JEzoGzyiSwdAyz';
const md5 = s => crypto.createHash('md5').update(Buffer.from(s,'utf8')).digest('hex');
const qe = s => encodeURIComponent(s).replace(/[!'()*]/g,c=>'%'+c.charCodeAt(0).toString(16).toUpperCase()).replace(/%20/g,'+');
const calcSign = (body,ts,rand) => {
  const sorted = qe(body).split('').sort().join('');
  const b64 = Buffer.from(sorted,'utf8').toString('base64');
  return md5(md5(b64)+md5(`${ts}:${rand}`)).toUpperCase();
};
const randStr = n => crypto.randomBytes(n).toString('base64url').slice(0,n);

const rows = await d1Query("SELECT credentials FROM drive_accounts WHERE driver='139' AND name='1616'");
const auth = JSON.parse(rows[0].credentials).authorization;
const info = JSON.parse(Buffer.from(auth.replace(/^Basic\s+/i,''),'base64').toString('utf8'));
const account = info.split(':')[1];

async function req(url, body, p) {
  const raw = JSON.stringify(body);
  const ts = new Date(Date.now()+8*3600*1000).toISOString().replace('T',' ').slice(0,19);
  const rand = randStr(16);
  const sign = calcSign(raw, ts, rand);
  const headers = {
    'Authorization':`Basic ${auth}`, 'Accept':'application/json, text/plain, */*',
    'CMS-DEVICE':'default','Content-Type':'application/json;charset=UTF-8',
    'Inner-Hcy-Router-Https':'1','Caller':p.caller,
    'mcloud-channel':p.channel,'mcloud-client':p.client,'mcloud-route':'001',
    'mcloud-sign':`${ts},${rand},${sign}`,'mcloud-version':p.version,
    'Origin':'https://yun.139.com','Referer':'https://yun.139.com/w/',
    'User-Agent':p.ua,'x-DeviceInfo':p.deviceInfo,'x-huawei-channelSrc':p.channelSrc,
    'x-inner-ntwk':'2','x-m4c-caller':p.m4cCaller,'x-m4c-src':p.m4cSrc,
    'x-SvcType':'1','x-yun-api-version':'v1','x-yun-app-channel':p.channelSrc,
    'x-yun-channel-source':p.channelSrc,'x-yun-client-info':p.clientInfo,
    'x-yun-module-type':'100','x-yun-svc-type':'1',
  };
  const r = await fetch(url,{method:'POST',headers,body:raw,signal:AbortSignal.timeout(25000)});
  const t = await r.text();
  if(!r.ok) return {http:r.status,body:t.slice(0,200)};
  try{return JSON.parse(t);}catch{return {parseErr:t.slice(0,200)};}
}
const web = {
  caller:'web',channel:'1000101',client:'10701',version:'7.14.0',
  ua:'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
  deviceInfo:'||9|7.14.0|chrome|120.0.0.0|||windows 10||zh-CN|||',
  channelSrc:'10000034',m4cCaller:'PC',m4cSrc:'10002',
  clientInfo:'||9|7.14.0|chrome|120.0.0.0|||windows 10||zh-CN|||dW5kZWZpbmVk||',
};
const app = {
  caller:'app',channel:'1000101',client:'10701',version:'7.14.0',
  ua:'Mozilla/5.0 (Linux; Android 13; T807D Build/BP2A.250605.031.A3) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/110.0.0.0 Mobile Safari/537.36',
  deviceInfo:'||9|7.14.0|android|13|||android||zh-CN|||',
  channelSrc:'10000034',m4cCaller:'APP',m4cSrc:'10002',
  clientInfo:'||9|7.14.0|android|13|||android||zh-CN|||dW5kZWZpbmVk||',
};

const route = await req('https://user-njs.yun.139.com/user/route/qryRoutePolicy',
  {userInfo:{userType:1,accountType:1,accountName:account},modAddrType:1}, web);
const personal = (route?.data?.routePolicyList||[]).find(x=>String(x.modName||'').toLowerCase()==='personal');
const host = personal?.httpsUrl || personal?.httpUrl || personal?.domain;
console.log('host=',host);
if(!host){console.log('NO HOST',JSON.stringify(route).slice(0,300));process.exit(1);}

for(const [name,p] of [['web',web],['app',app]]){
  const j = await req(`${host}/file/getDownloadUrl`,{fileId},p);
  const url = j?.data?.cdnUrl || j?.data?.url || '';
  if(!url){console.log(name,'FAIL',JSON.stringify(j).slice(0,250));continue;}
  const u=new URL(url); const q=u.searchParams;
  let ext='';try{ext=Buffer.from(q.get('ext')||'','base64').toString('utf8');}catch{}
  console.log(name, JSON.stringify({host:u.hostname, expires:q.get('X-Amz-Expires'), ext, ot:q.get('ot'), t:q.get('t'), u:q.get('u'), path:u.pathname.slice(0,30)}));
}
# trigger 1797574036
