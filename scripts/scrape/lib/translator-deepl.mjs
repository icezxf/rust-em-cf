/**
 * DeepL 批量翻译（对齐 QMS avscrape/translator.go 的 deeplBatch + TranslateResultBatch）。
 *
 * 关键点（省 API）：
 *   - 标题 + 简介 + 全部标签一次性收集，每批最多 50 条，**一批一次 HTTP 请求**
 *     （DeepL 的 form 里可以重复 text 参数：form.Add("text", s) × N）
 *   - 演员名用 __ACTOR_n__ 占位符保护，翻完还原（演员名走 Wiki 统一译名，不机翻）
 *   - 翻译前先存 originalTitle / plotOriginal，NFO 里译文+原文并存
 *   - 失败只记 warning，不重试、不中断刮削主流程
 */
import fs from 'node:fs';

/** DeepL 免费版 key 以 :fx 结尾 → 走 api-free 端点 */
function endpointFor(key) {
  return String(key).endsWith(':fx')
    ? 'https://api-free.deepl.com/v2/translate'
    : 'https://api.deepl.com/v2/translate';
}

function targetLang(target) {
  switch (String(target || 'zh').toLowerCase()) {
    case 'zh': case 'zh-hans': case 'zh-cn': return 'ZH';
    case 'zh-hant': case 'zh-tw': return 'ZH-HANT';
    case 'en': return 'EN-US';
    case 'ja': return 'JA';
    default: return String(target).toUpperCase();
  }
}

/** 一次请求翻一批（fail-soft：抛错由调用方捕获成 warning） */
export async function deeplBatch(texts, opts = {}) {
  if (!texts || !texts.length) return [];
  const key = String(opts.key || '').trim();
  if (!key) throw new Error('DeepL API Key 未配置');
  const form = new URLSearchParams();
  form.set('source_lang', String(opts.sourceLang || 'EN').toUpperCase());
  form.set('target_lang', targetLang(opts.target || 'zh'));
  for (const s of texts) form.append('text', s);
  const r = await fetch(endpointFor(key), {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', Authorization: `DeepL-Auth-Key ${key}` },
    body: form,
    signal: AbortSignal.timeout(Number(opts.timeoutMs || 30000)),
  });
  if (!r.ok) {
    const body = await r.text().catch(() => '');
    throw new Error(`DeepL HTTP ${r.status}: ${body.slice(0, 200)}`);
  }
  const j = await r.json();
  const arr = Array.isArray(j && j.translations) ? j.translations : [];
  if (arr.length !== texts.length) throw new Error(`DeepL 返回数量不匹配: want ${texts.length}, got ${arr.length}`);
  return arr.map((x) => String(x.text || ''));
}

const BATCH_SIZE = 50;

/**
 * 翻译欧美 meta（原地修改，返回 warning 数组）。
 * 一批一次 API；演员名占位保护；翻前存原文。
 */
export async function translateMeta(meta, opts = {}) {
  const warnings = [];
  if (!meta) return warnings;
  // 原文先存（QMS：PlotOriginal=Details、OriginalTitle=Title）
  if (!meta.originalTitle) meta.originalTitle = meta.title || '';
  if (!meta.plotOriginal) meta.plotOriginal = meta.plot || '';

  // ① 演员名占位符保护
  const phs = [];
  const actors = Array.isArray(meta.actors) ? meta.actors : [];
  const nameOf = (a) => (typeof a === 'string' ? a : a && a.name) || '';
  const protectIn = (text) => {
    let s = String(text || '');
    actors.forEach((a, i) => {
      const name = nameOf(a);
      if (!name || !s) return;
      const ph = `__ACTOR_${i}__`;
      const variants = [...(Array.isArray(a.aliases) ? a.aliases : []), name];
      for (const v of variants) if (v && s.includes(v)) s = s.split(v).join(ph);
      phs.push({ ph, name });
    });
    return s;
  };
  const origTitle = protectIn(meta.title || '');
  const origPlot = protectIn(meta.plot || '');
  const restore = (s) => {
    let out = String(s || '');
    for (const p of phs) out = out.split(p.ph).join(p.name);
    return out;
  };

  // ② 收集待翻译（标题 + 简介 + 标签）
  const items = [];
  if (origTitle) items.push({ field: 'title', text: origTitle });
  if (origPlot) items.push({ field: 'plot', text: origPlot });
  const tags = Array.isArray(meta.tags) ? meta.tags : [];
  tags.forEach((t, i) => { if (t) items.push({ field: 'tag', index: i, text: String(t) }); });
  if (!items.length) return warnings;

  // ③ 分批翻译（每批 50 条 = 一次 API 请求）
  const translated = [];
  for (let b = 0; b < items.length; b += BATCH_SIZE) {
    const batch = items.slice(b, b + BATCH_SIZE);
    try {
      const res = await deeplBatch(batch.map((x) => x.text), opts);
      batch.forEach((it, i) => {
        const out = String(res[i] || '').trim();
        // 空结果 / 与原文相同 → 不覆盖
        if (!out || out === it.text) return;
        translated.push({ ...it, out: restore(out) });
      });
    } catch (e) {
      // 整批失败：记 warning，不重试、不中断
      warnings.push(`[翻译错误] DeepL 第 ${Math.floor(b / BATCH_SIZE) + 1} 批失败: ${String(e.message || e).slice(0, 120)}`);
    }
  }
  // ④ 回填（用 restore 后的译文）
  for (const t of translated) {
    if (t.field === 'title') meta.title = t.out;
    else if (t.field === 'plot') meta.plot = t.out;
    else if (t.field === 'tag' && Number.isInteger(t.index)) meta.tags[t.index] = t.out;
  }
  return warnings;
}

/** 从 scrape 配置里取 DeepL 翻译配置（默认关闭，对齐 QMS） */
export function readTranslateConfig(cfg = {}, env = process.env) {
  const t = ((cfg.sources || {}).translate) || {};
  // 也兼容顶层 translate
  const merged = { ...t, ...((cfg.translate) || {}) };
  return {
    enabled: merged.enabled === true || merged.enabled === 1 || (typeof merged.enabled === 'string' && (merged.enabled === 'true' || merged.enabled === '1')),
    key: String(merged.key || env.DEEPL_API_KEY || '').trim(),
    target: merged.target || 'zh',
    sourceLang: merged.sourceLang || 'EN',
    title: merged.title !== false,
    plot: merged.plot !== false,
    tags: merged.tags !== false,
  };
}
