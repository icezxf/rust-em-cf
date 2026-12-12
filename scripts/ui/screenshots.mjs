/**
 * 用 puppeteer + 本地 headless shell 给线上页面截图（桌面 + 移动端）
 * 用法：node /tmp/shots.mjs
 */
// 依赖：npm i puppeteer（本机用 npmmirror 镜像；浏览器路径可用 PUPPETEER_EXECUTABLE_PATH 覆盖）
import puppeteer from 'puppeteer';

const BIN = process.env.PUPPETEER_EXECUTABLE_PATH || undefined;
const URL = 'https://re.icefire000.eu.org/';

const browser = await puppeteer.launch({
  ...(BIN ? { executablePath: BIN } : {}),
  headless: true,
  args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage', '--no-zygote'],
});

const sizes = [
  { name: 'desktop', width: 1440, height: 900 },
  { name: 'tablet', width: 768, height: 1024 },
  { name: 'mobile', width: 375, height: 812 },
];

for (const s of sizes) {
  const page = await browser.newPage();
  await page.setViewport({ width: s.width, height: s.height, deviceScaleFactor: 1 });
  const errs = [];
  page.on('pageerror', (e) => errs.push(String(e.message).slice(0, 120)));
  try {
    await page.goto(URL, { waitUntil: 'networkidle2', timeout: 60000 });
    await new Promise((r) => setTimeout(r, 1500));
    await page.screenshot({ path: `/tmp/shot-${s.name}.png`, fullPage: false });
    const title = await page.title();
    const info = await page.evaluate(() => ({
      bodyW: document.body.scrollWidth,
      viewW: window.innerWidth,
      navVisible: getComputedStyle(document.querySelector('.side-nav') || document.body).display,
      bottomNav: getComputedStyle(document.querySelector('.bottom-nav') || document.body).display,
      loginShown: !!document.querySelector('#login:not([hidden])'),
    }));
    console.log(`${s.name}: ${s.width}x${s.height} | 页面宽 ${info.bodyW}/${info.viewW} | 登录页=${info.loginShown} | 顶部导航=${info.navVisible} 底部导航=${info.bottomNav} | JS错误=${errs.length}`);
    if (errs.length) console.log('  ', errs.join(' | '));
  } catch (e) {
    console.log(`${s.name}: 失败 ${String(e.message).slice(0, 150)}`);
  }
  await page.close();
}
await browser.close();
