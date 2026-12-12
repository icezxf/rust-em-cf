/** 真实浏览器里的布局审计（不是代码推断） */
// 依赖：npm i puppeteer（本机用 npmmirror 镜像；浏览器路径可用 PUPPETEER_EXECUTABLE_PATH 覆盖）
import puppeteer from 'puppeteer';
const BIN = process.env.PUPPETEER_EXECUTABLE_PATH || undefined;
const URL = 'https://re.icefire000.eu.org/';
const browser = await puppeteer.launch({ ...(BIN ? { executablePath: BIN } : {}),
  headless: true,
  args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage', '--no-zygote'] });

for (const s of [{n:'desktop',w:1440,h:900},{n:'tablet',w:768,h:1024},{n:'mobile',w:375,h:812}]) {
  const page = await browser.newPage();
  await page.setViewport({ width: s.w, height: s.h, deviceScaleFactor: 1 });
  await page.goto(URL, { waitUntil: 'networkidle2', timeout: 60000 });
  await new Promise(r=>setTimeout(r,800));
  const r = await page.evaluate(() => {
    const out = {};
    const login = document.querySelector('#login');
    const card = document.querySelector('.login-card');
    const btn = document.querySelector('#login-btn');
    const inputs = [...document.querySelectorAll('#login input')];
    const rect = (e) => { if(!e) return null; const b=e.getBoundingClientRect(); return {x:Math.round(b.x),y:Math.round(b.y),w:Math.round(b.width),h:Math.round(b.height)}; };
    const cs = (e,p) => e ? getComputedStyle(e)[p] : null;
    out.login = rect(login); out.card = rect(card); out.btn = rect(btn);
    out.btnBg = cs(btn,'backgroundColor'); out.btnColor = cs(btn,'color');
    out.bodyFont = cs(document.body,'fontSize');
    out.inputs = inputs.map(i=>({...rect(i), fs: cs(i,'fontSize')}));
    // 溢出检查：任何元素右边缘超出 viewport
    // 溢出检测：排除被祖先 overflow:hidden/auto 裁剪的元素（视觉上不可见，属误报）
    const over = [...document.querySelectorAll('body *')].filter(e=>{
      const b=e.getBoundingClientRect();
      if (!(b.width>0 && (b.right > innerWidth+1 || b.left < -1))) return false;
      let n=e.parentElement;
      while(n && n!==document.body){
        const ov=getComputedStyle(n).overflowX;
        if(ov==='hidden'||ov==='clip'||ov==='auto'||ov==='scroll') return false;
        n=n.parentElement;
      }
      return true;
    }).slice(0,6).map(e=>`${e.tagName.toLowerCase()}.${e.className||''}`.slice(0,50));
    out.overflow = over;
    out.scrollW = document.documentElement.scrollWidth; out.viewW = innerWidth;

    // 【隐藏元素真实性】带 hidden/.hidden 的元素必须真的 display:none
    // 曾经踩过：.modal{display:grid} 覆盖了 .hidden{display:none}，
    // 导致 z-index:100 的模糊遮罩盖住登录页，视觉审计（配色/字号/溢出）却全绿。
    const hiddenLeaks = [...document.querySelectorAll('[hidden], .hidden')]
      .filter((e) => getComputedStyle(e).display !== 'none')
      .slice(0, 6)
      .map((e) => `${e.tagName.toLowerCase()}#${e.id || '-'}.${String(e.className||'').slice(0,20)} → display:${getComputedStyle(e).display}`);
    out.hiddenLeaks = hiddenLeaks;

    // 【命中测试】页面中心点击应落在当前可见内容上，不能被隐藏遮罩/弹窗截获
    const loginVisible = !!document.querySelector('#login:not([hidden])') &&
      getComputedStyle(document.querySelector('#login')).display !== 'none';
    const cx = Math.round(innerWidth / 2), cy = Math.round(innerHeight / 2);
    const hit = document.elementFromPoint(cx, cy);
    const hitIntoHidden = hit ? !!hit.closest('[hidden], .hidden') : false;
    out.hitTest = loginVisible
      ? { hit: `${hit?.tagName.toLowerCase() || '-'}#${hit?.id || '-'}`, blocked: hitIntoHidden }
      : { skipped: '非登录页' };
    return out;
  });
  console.log(`\n=== ${s.n} ${s.w}x${s.h} ===`);
  console.log(' login卡:', JSON.stringify(r.card), '| 按钮:', JSON.stringify(r.btn));
  console.log(' 按钮配色:', r.btnBg, '/', r.btnColor, '| 正文字号:', r.bodyFont);
  console.log(' 输入框:', JSON.stringify(r.inputs));
  console.log(' 横向溢出:', r.overflow.length? r.overflow.join(', ') : '无', '| scrollW/viewW:', r.scrollW+'/'+r.viewW);
  console.log(' 隐藏元素泄漏:', r.hiddenLeaks.length? r.hiddenLeaks.join(', ') : '无');
  if (r.hitTest.skipped) console.log(' 命中测试:', r.hitTest.skipped);
  else console.log(' 命中测试:', r.hitTest.hit, r.hitTest.blocked? '✗ 被隐藏层拦截' : '✓ 正常');
  await page.close();
}
await browser.close();
