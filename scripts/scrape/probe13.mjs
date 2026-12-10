// 在 Actions（Azure 出口）里跑完整 jav50 链：作品页 → 签名 srtUrl → 下载
const mod = await import('./lib/jav50.mjs');
for (const c of ['SONE-299', 'SSNI-658', 'IPX-398', 'PRED-500']) {
  try {
    const u = await mod.signedSubtitleUrl(c).catch((e) => 'ERR:' + String(e.message || e).slice(0, 40));
    if (!u || u.startsWith('ERR:')) { console.log(c.padEnd(10), '签名链接失败', u || '(空)'); continue; }
    const r = await fetch(u, { signal: AbortSignal.timeout(25000) });
    const t = await r.text();
    console.log(c.padEnd(10), 'HTTP', r.status, t.length + 'B', /-->/.test(t) ? '★SRT' : '(非字幕)');
  } catch (e) {
    console.log(c.padEnd(10), '异常', String(e.cause?.code || e.message || e).slice(0, 50));
  }
}
