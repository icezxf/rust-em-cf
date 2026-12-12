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
    const over = [...document.querySelectorAll('body *')].filter(e=>{
      const b=e.getBoundingClientRect(); return b.width>0 && (b.right > innerWidth+1 || b.left < -1);
    }).slice(0,6).map(e=>`${e.tagName.toLowerCase()}.${e.className||''}`.slice(0,50));
    out.overflow = over;
    out.scrollW = document.documentElement.scrollWidth; out.viewW = innerWidth;
    return out;
  });
  console.log(`\n=== ${s.n} ${s.w}x${s.h} ===`);
  console.log(' login卡:', JSON.stringify(r.card), '| 按钮:', JSON.stringify(r.btn));
  console.log(' 按钮配色:', r.btnBg, '/', r.btnColor, '| 正文字号:', r.bodyFont);
  console.log(' 输入框:', JSON.stringify(r.inputs));
  console.log(' 横向溢出:', r.overflow.length? r.overflow.join(', ') : '无', '| scrollW/viewW:', r.scrollW+'/'+r.viewW);
  await page.close();
}
await browser.close();
