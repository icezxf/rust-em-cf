/**
 * oshash（OpenSubtitles hash）—— 全项目**唯一实现**，直接委托给 mediainfo。
 *
 * 之前这里是第二套实现（自己的 Range 逻辑、容忍 200、HEAD 取大小），
 * 与 av.mjs 用的 mediainfo.hashUrl 不一致（那边只认 206 + 支持 sizeHint）。
 * 现在统一走 mediainfo：头 2MB + 尾 64KB 一次取，既给 ffprobe 兜底也算 oshash。
 */
import { hashUrl, computeOshash as computeFromBuffers } from './mediainfo.mjs';

/** 用已经拿到的头/尾字节算（给单测或已有缓冲的场景用） */
export function oshashFromBuffers(first, last, size) {
  return computeFromBuffers(first, last, size);
}

/**
 * 从直链算 oshash。
 * @param {string} url 直链（115 必须带 115 的 UA，否则 403）
 * @param {number} sizeHint 已知文件大小（Content-Range 缺失时兜底）
 * @param {{userAgent?: string}} opts
 */
export async function computeOshash(url, sizeHint = 0, { userAgent = '' } = {}) {
  return hashUrl(url, { sizeHint, userAgent });
}
