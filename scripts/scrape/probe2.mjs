const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36';
const targets = [
  ['jav50 页面', 'https://jav50.com/zh-Hans/work/SSNI-658'],
  ['jav50 字幕', 'https://jav50.com/subtitles/ssni-658-zh-Hans.srt'],
  ['hbook 详情', 'https://hbook.tv/v/ssni-658'],
  ['javzimu 挑战', 'https://javzimu.com/api/captcha/challenge'],
];
for (const [name, url] of targets) {
  try {
    const r = await fetch(url, { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(20000) });
    const t = await r.text();
    console.log(`${name.padEnd(12)} HTTP ${r.status} ${t.length}B | ${t.slice(0, 60).replace(/\s+/g, ' ')}`);
  } catch (e) {
    console.log(`${name.padEnd(12)} 失败 ${(e.cause && (e.cause.code || e.cause.message) || e.message || '').slice(0, 40)}`);
  }
}
