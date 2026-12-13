/**
 * 扫描器的「增量跳过」判定（纯函数，便于单测）。
 *
 * 必须同时满足「mtime 没变」和「strm 里播放地址没变」才跳过。
 * 只看 mtime 会漏掉「同步重新签链、内容变了但文件 mtime 没变」的情况，
 * 表现为客户端拿旧直链播放 403，而且永远不会自愈。
 *
 * @param {{full:boolean, old:any, mtime:number, curUrl:string, miStale:boolean, partsCount:number}} p
 * @returns {boolean} true = 可以跳过（不重扫）
 */
export function canSkipItem({ full, old, mtime, curUrl, miStale, partsCount }) {
  if (full) return false;
  if (!old) return false;
  if (!old.type || old.type === 'Series' || old.type === 'Season') return false;
  // 内容维度：播放地址变了必须重扫
  if (String(old.url || '').trim() !== String(curUrl || '').trim()) return false;
  if (miStale) return false;
  if (Number(old.mtime) < Number(mtime)) return false;
  // 多分片条目不参与跳过（Item 级时长/大小取自主源，规则变更后必须能重写）
  if (partsCount !== 1) return false;
  if ((Number(old.parts) || 0) !== (partsCount > 1 ? partsCount : 0)) return false;
  return true;
}
