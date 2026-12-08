/**
 * 日文 → 中文翻译（QMS translator.go 的等价实现，用免密钥的 Google 翻译端点）
 *
 * QMS 支持 google/deepl/bing/gemini 四种引擎；用户 QMS 的成品里标题和简介都是中文，
 * 而 MetaTube 的 FANZA/JavBus/JAV321 对同一部片都只给日文，所以那必然是翻译出来的。
 *
 * 这里只用免密钥端点，失败就返回原文（fail-open，绝不因为翻译失败而中断整理）。
 */
import crypto from 'node:crypto';

const ENDPOINT = 'https://translate.googleapis.com/translate_a/single';
const MAX_CHUNK = 1200;          // 单次请求的最大字符数（端点上限定）
const memo = new Map();          // 进程内缓存：hash → 译文

const kana = /[\u3040-\u309f\u30a0-\u30ff]/;
const cjk = /[\u4e00-\u9fff]/;

/** 像日文（有假名）才需要翻译 */
export function looksJapanese(s) {
  return kana.test(String(s || ''));
}

/** 含中文（有汉字、无假名） */
export function looksChinese(s) {
  const t = String(s || '');
  return !kana.test(t) && cjk.test(t);
}

async function fetchOnce(text, { from = 'ja', to = 'zh-CN', timeoutMs = 20000 } = {}) {
  const url = `${ENDPOINT}?client=gtx&sl=${from}&tl=${to}&dt=t&q=${encodeURIComponent(text)}`;
  const r = await fetch(url, { headers: { 'User-Agent': 'Mozilla/5.0' }, signal: AbortSignal.timeout(timeoutMs) });
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  const j = await r.json();
  if (!Array.isArray(j) || !Array.isArray(j[0])) throw new Error('响应格式异常');
  return j[0].map((seg) => (Array.isArray(seg) ? seg[0] : '')).join('');
}

/** 按长度切块，逐块翻（端点对长文本不稳定） */
async function translateChunked(text, opts) {
  const out = [];
  let rest = String(text);
  while (rest.length) {
    let cut = Math.min(MAX_CHUNK, rest.length);
    if (cut < rest.length) {
      // 尽量在句号/换行处断开，避免把句子切两半
      const window = rest.slice(0, cut);
      const at = Math.max(window.lastIndexOf('。'), window.lastIndexOf('\n'), window.lastIndexOf('！'), window.lastIndexOf('？'));
      if (at > MAX_CHUNK * 0.5) cut = at + 1;
    }
    const part = rest.slice(0, cut);
    rest = rest.slice(cut);
    out.push(await fetchOnce(part, opts));
  }
  return out.join('');
}

/**
 * 翻译一段文本（已像中文或为空则原样返回）。
 * @returns {Promise<string>} 翻译结果；失败返回原文
 */
export async function translateToZh(text, opts = {}) {
  const src = String(text || '').trim();
  if (!src) return src;
  if (!looksJapanese(src)) return src;          // 已经不是日文就别翻
  const key = crypto.createHash('sha1').update(src).digest('hex');
  if (memo.has(key)) return memo.get(key);
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      const out = await translateChunked(src, opts);
      const val = String(out || '').trim() || src;
      memo.set(key, val);
      return val;
    } catch {
      await new Promise((r) => setTimeout(r, 1200 * (attempt + 1)));
    }
  }
  memo.set(key, src);
  return src;
}

/**
 * 批量翻译标签：一次请求翻整串（用换行分隔），省调用次数。
 * @returns {Promise<string[]>} 与输入一一对应；失败返回原数组
 */
export async function translateTags(tags = [], opts = {}) {
  const list = (tags || []).map((t) => String(t || '').trim());
  const idx = list.map((t, i) => (looksJapanese(t) ? i : -1)).filter((i) => i >= 0);
  if (!idx.length) return list;
  // 逐个翻（批量用换行分隔会被翻译接口合并成一行，行数对不上就废了）
  // 只翻前 12 个，避免标签多时请求过多
  const out = list.slice();
  for (const i of idx.slice(0, 12)) {
    const zh = await translateToZh(list[i], opts);
    if (zh && zh !== list[i]) out[i] = zh;
  }
  return out;
}
