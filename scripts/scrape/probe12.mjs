// 用我们自己的 javzimu 实现（含 SVG 验证码）在 Actions 里实测
const mod = await import('./lib/subtitles.mjs');
const codes = ['ssni-658', 'SONE-299'];
for (const c of codes) {
  try {
    const r = await mod.fetchSubtitle(c).catch((e) => ({ err: String(e.message || e).slice(0, 80) }));
    if (r && r.buf) console.log(c, '→', r.ext, r.buf.length + 'B', r.lang || '');
    else console.log(c, '→ 失败', JSON.stringify(r).slice(0, 120));
  } catch (e) {
    console.log(c, '→ 异常', String(e.message || e).slice(0, 120));
  }
}
