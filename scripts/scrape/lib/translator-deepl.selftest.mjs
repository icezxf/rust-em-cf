/**
 * DeepL 批量翻译自检（本地 mock，无真实网络/key）。
 *   node scripts/scrape/lib/translator-deepl.selftest.mjs
 * 覆盖：批量次数（一批一次 API）/ 占位符保护演员名 / 原文保留 / 失败不中断。
 */
import http from 'node:http';
import { translateMeta } from './translator-deepl.mjs';

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) pass++; else { fail++; console.log('FAIL:', m); } };

// mock DeepL：统计请求次数与 text 条数
let calls = 0, textsReceived = 0;
let failMode = false;
const srv = http.createServer((req, res) => {
  calls++;
  let body = '';
  req.on('data', (c) => { body += c; });
  req.on('end', () => {
    const p = new URLSearchParams(body);
    const texts = p.getAll('text');
    textsReceived += texts.length;
    if (failMode) { res.writeHead(500); res.end('boom'); return; }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ translations: texts.map((t) => ({ text: '译:' + t })) }));
  });
});
await new Promise((r) => srv.listen(0, '127.0.0.1', r));
const port = srv.address().port;
const realFetch = globalThis.fetch;
globalThis.fetch = (url, init) => realFetch(String(url).replace(/https:\/\/api\.deepl\.com/, `http://127.0.0.1:${port}`), init);
const opt = { key: 'test-key', target: 'zh', sourceLang: 'EN' };

// ① 批量：1 标题 + 1 简介 + 3 标签 = 5 条，1 次请求
{
  calls = 0; textsReceived = 0; failMode = false;
  const meta = { title: 'Scene with Alice', plot: 'Alice in Paris', actors: [{ name: 'Alice' }], tags: ['A', 'B', 'C'] };
  const w = await translateMeta(meta, opt);
  ok(calls === 1, `5 条文本应 1 次 API 请求，实际 ${calls}`);
  ok(textsReceived === 5, `应收到 5 条 text，实际 ${textsReceived}`);
  ok(w.length === 0, '成功时无 warning');
}

// ② 原文保留 + 演员名占位保护
{
  const meta = { title: 'Alice and Bob play', plot: 'x', actors: [{ name: 'Alice' }, { name: 'Bob' }], tags: [] };
  await translateMeta(meta, opt);
  ok(meta.originalTitle === 'Alice and Bob play', 'originalTitle 应为原文');
  ok(meta.plotOriginal === 'x', 'plotOriginal 应为原文');
  ok(meta.title.includes('Alice') && meta.title.includes('Bob'), '演员名应还原，不被机翻');
  ok(!meta.originalTitle.includes('__ACTOR'), '原文不应含占位符');
}

// ③ 整批失败：记 warning，不抛错、不中断
{
  failMode = true;
  const meta = { title: 'Fail me', plot: '', actors: [], tags: [] };
  let threw = false;
  let w = [];
  try { w = await translateMeta(meta, opt); } catch { threw = true; }
  ok(!threw, '整批失败不应抛异常');
  ok(w.length === 1 && w[0].startsWith('[翻译错误]'), '整批失败应记 warning');
  ok(meta.title === 'Fail me', '失败时原文不应被覆盖');
  failMode = false;
}

globalThis.fetch = realFetch;
srv.close();
console.log(`translator-deepl 自检：${pass} 通过 / ${fail} 失败`);
process.exit(fail ? 1 : 0);
