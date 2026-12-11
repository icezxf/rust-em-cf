/**
 * 图片流水线（日系 av / 欧美 west 共用）
 *
 * 两个刮削器有 6 个步骤是完全一样的，之前各写一份，已经漂移过两次
 * （水印实现不同、mediainfo 结构不同）。这里收敛成两个函数：
 *
 *   classifyArtwork()  候选图 → 按宽高重挑 poster/fanart/thumb（QMS ImageCandidates 口径）
 *   finishArtwork()    从 fanart 裁 poster → 放大到 500x750 → 贴仓库水印 PNG
 *
 * **个性化的东西留在各自的刮削器里**：
 *   · 日系：DMM ps.jpg/pl.jpg/jp-1、厂商官网 og:image、DMM 剧照兜底
 *   · 欧美：TPDB background（fanart）、TPDB image（剧照）
 * 这样共用的不会漂移，特有的也不会被硬塞进通用函数。
 */

const MIN_POSTER_WIDTH = 500;

/**
 * QMS ImageCandidates 口径：候选图按宽高分类
 *   · 竖版且宽 >= 500 → poster（只取第一张）
 *   · 横版            → fanart，同时作为 thumb（QMS thumbData=fanartData）
 *
 * @param {object} art         { poster, fanart, thumb } 就地修改
 * @param {object} meta        元数据（读 meta.images / meta.poster / meta.fanart）
 * @param {Function} fetchImage URL → Buffer
 * @param {object} opts
 *   · validatePoster  先用 isUsablePoster 校验已有 poster，不合格就丢掉（日系用，防止糊图挡住兜底）
 *   · poolWithPoster  meta.images 为空时是否退化为 [meta.poster, meta.fanart]
 * @returns {{ posterdropped: boolean, classified: number }}
 */
export async function classifyArtwork(art, meta, fetchImage, { validatePoster = false, poolWithPoster = false } = {}) {
  const out = { posterDropped: false, classified: 0 };
  const avm = await import('./av-meta.mjs');

  if (validatePoster && art.poster) {
    try {
      const { isUsablePoster } = await import('./image-ops.mjs');
      if (!(await isUsablePoster(art.poster))) {
        art.poster = null;
        out.posterDropped = true;
      }
    } catch { /* 校验失败按可用处理 */ }
  }

  const images = Array.isArray(meta && meta.images) ? meta.images.filter(Boolean) : [];
  // 先把已经下载到内存的图放进候选队首：
  // downloadArtwork 用的是带尺寸参数的 URL（sized(url,780)），与这里的原始 URL 不同 →
  // fetchImage 的缓存按完整 URL 命中不了，直接重下会白下两遍。
  const preloaded = [art.poster, art.fanart].filter(Boolean);
  const pool = [...preloaded, ...images];
  if (!pool.length && poolWithPoster) pool.push(...[meta.poster, meta.fanart].filter(Boolean));
  if (!pool.length) return out;

  const cls = await avm.classifyImages(pool, fetchImage || (async () => null));
  out.classified = cls.dims ? cls.dims.length : pool.length;
  // poster 只在「原本没有」或「被判为不可用」时才采用候选值，
  // 避免把 TPDB/DMM 给的成品海报覆盖成站点缩略图
  if (!art.poster && cls.poster) art.poster = cls.poster;
  if (cls.fanart) art.fanart = cls.fanart;
  if (cls.thumb) art.thumb = cls.thumb;
  else if (cls.fanart) art.thumb = cls.fanart;   // QMS：thumb 与 fanart 同一份
  return out;
}

/**
 * 图片收尾：QMS prepareMetaFiles 的顺序 —— 裁剪 → 放大 → 水印
 *
 * @param {object} art       { poster, fanart, thumb } 就地修改
 * @param {object} meta      元数据（水印读 resolution / isUncensored / hasChineseSub / tags）
 * @param {object} pathCfg   路径配置（watermark4K…、watermarkWidth）
 * @param {object} opts
 *   · isVr     VR 不裁 poster（QMS 口径：VR 是横版，裁 2:3 会切掉画面）
 *   · minW/minH 放大下限，默认 500x750
 * @returns {Promise<string[]>} 已贴的水印标签（用于日志）
 */
export async function finishArtwork(art, meta, pathCfg = {}, { isVr = false, minW = 500, minH = 750 } = {}) {
  const { cropPosterFromFanart, resizeToMin } = await import('./image-ops.mjs');

  // ① 没有 poster 时从 fanart 右侧裁一张 2:3（VR 跳过）
  if (!art.poster && art.fanart && !isVr) {
    try {
      const cropped = await cropPosterFromFanart(art.fanart);
      if (cropped) art.poster = cropped;
    } catch { /* 裁剪失败不影响主流程 */ }
  }
  // ② 放大到客户端要求的下限
  if (art.poster) {
    try { art.poster = await resizeToMin(art.poster, minW, minH); } catch { /* ignore */ }
  }
  // ③ 贴水印（仓库 PNG 贴图，poster/fanart/thumb 都打）
  const { buildWatermarks, applyWatermark } = await import('./watermark.mjs');
  const wms = buildWatermarks(meta, pathCfg);
  if (!wms.length) return [];
  const pct = Number(pathCfg.watermarkWidth) || 15;
  // 必须在贴图**之前**判定同源：贴完 fanart 引用就换成新 Buffer 了，
  // 之后再比 === 永远为 false → thumb 会被重复贴一遍（多一次 sharp 合成）
  const thumbIsFanart = Boolean(art.thumb && art.fanart && art.thumb === art.fanart);
  if (art.poster) art.poster = await applyWatermark(art.poster, wms, pct);
  if (art.fanart) art.fanart = await applyWatermark(art.fanart, wms, pct);
  if (art.thumb) {
    art.thumb = thumbIsFanart ? art.fanart : await applyWatermark(art.thumb, wms, pct);
  }
  return wms.map((x) => x.label);
}

export { MIN_POSTER_WIDTH };
