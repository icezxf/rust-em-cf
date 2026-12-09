const P = process.env.SCRAPE_PROXY || 'https://rust-em-cf.2435817633.workers.dev';
const code = process.argv[2] || '3DSVR-1572';
const t = async (name, url) => {
  try {
    const r = await fetch(url, { signal: AbortSignal.timeout(30000) });
    const body = await r.text();
    console.log(`${name.padEnd(22)} HTTP ${r.status} ${body.length}B | ${body.slice(0, 90).replace(/\s+/g, ' ')}`);
  } catch (e) {
    console.log(`${name.padEnd(22)} 失败 ${(e.cause && (e.cause.code || e.cause.message) || e.message || '').slice(0, 50)}`);
  }
};
await t('worker /javdb', `${P}/javdb/search?q=${code}`);
await t('worker /sub/jav50work', `${P}/sub/jav50work?code=${code}`);
await t('worker /sub/jav50', `${P}/sub/jav50?code=${code}`);
await t('worker /sub/javzimu', `${P}/sub/javzimu?code=${code}`);
await t('直连 hbook', `https://hbook.tv/v/${code.toLowerCase()}`);
await t('直连 jav8', `https://jav8.me/search?type=id&q=${code}`);
