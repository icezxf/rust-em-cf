// 探测镜像域名：Actions（美国 IP）上哪些 javdb / jav50 / javzimu 入口可用
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';
const code = 'SSNI-658';
const targets = [
  ...['javdb.com', 'javdb001.com', 'javdb002.com', 'javdb003.com', 'javdb004.com', 'javdb005.com', 'javdb006.com', 'javdb007.com', 'javdb008.com', 'javdb009.com']
    .map((h) => [`javdb ${h}`, `https://${h}/search?f=all&q=${code}`]),
  ...['jav50.com', 'jav50.net', 'jav50.cc', 'jav50.tv', 'jav50.vip', 'jav50.app']
    .map((h) => [`jav50 ${h}`, `https://${h}/subtitles/ssni-658-zh-Hans.srt`]),
  ...['javzimu.com', 'javzimu.net', 'javzimu.cc']
    .map((h) => [`javzimu ${h}`, `https://${h}/api/captcha/challenge`]),
];
for (const [name, url] of targets) {
  let line = `${name.padEnd(22)} → `;
  try {
    const r = await fetch(url, { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(18000), redirect: 'follow' });
    const t = await r.text();
    const hasScore = /([\d.]+)\s*分[,，]\s*由\s*(\d+)\s*人/.test(t);
    const isSrt = /-->/.test(t);
    const isCaptcha = /captchaId/.test(t);
    line += `HTTP ${r.status} ${t.length}B${hasScore ? ' ★评分' : ''}${isSrt ? ' ★SRT' : ''}${isCaptcha ? ' ★验证码' : ''}`;
  } catch (e) {
    line += `失败 ${(e.cause && (e.cause.code || e.cause.message) || e.message || '').slice(0, 30)}`;
  }
  console.log(line);
  await new Promise((x) => setTimeout(x, 800));
}
