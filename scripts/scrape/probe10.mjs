// 从 GitHub Actions（Azure 出口）测字幕源可达性
const cases = [
  ['jav50 SSNI-658', 'https://jav50.com/subtitles/ssni-658-zh.srt'],
  ['jav50 首页', 'https://jav50.com/'],
  ['subtitlecat SSNI-658', 'https://subtitlecat.com/index.php?search=SSNI-658'],
  ['zimuku', 'https://www.zimuku.cn/'],
  ['subhd', 'https://subhd.tv/'],
  ['opensubtitles api', 'https://api.opensubtitles.com/api/v1/subtitles?query=SSNI-658'],
];
for (const [name, url] of cases) {
  try {
    const r = await fetch(url, { headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120 Safari/537.36' }, signal: AbortSignal.timeout(25000) });
    const t = await r.text();
    console.log(`${name.padEnd(22)} HTTP ${String(r.status).padEnd(4)} ${String(t.length).padStart(7)}B isSrt=${/-->/.test(t)}`);
  } catch (e) {
    console.log(`${name.padEnd(22)} 失败 ${(e.cause?.code || e.message || '').slice(0, 40)}`);
  }
}
