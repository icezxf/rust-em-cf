/**
 * 驱动层统一接口：刮削不绑定 115，任何网盘驱动都能接。
 *
 * 设计：所有方法围绕「目录 handle」这一个不透明字符串工作。
 *   - 115：handle = 目录 cid（如 "0" / "3432160353707661379"）
 *   - OpenList：handle = 目录路径（如 "/片片/完成"）
 * 这样上层（run.mjs）不需要关心驱动差异。
 *
 * listDir() 返回的每项带 handle（目录才有），上层递归时直接用它。
 *
 * 能力声明 capabilities：不支持的操作会明确抛错，而不是静默失败。
 */

/** @typedef {{ name: string, isDir: boolean, id: string, handle?: string, size?: number, pickcode?: string }} Entry */

/**
 * @param {string} driver '115' | 'openlist' | '139'
 * @param {object} opt
 */
export async function openDrive(driver, opt = {}) {
  const { wrapDrive } = await import('./limiter.mjs');
  const key = String(driver || '115').toLowerCase();
  const net = opt.net || {};
  const limits = { qps: net.qps ?? 1, qpm: net.qpm ?? 60, qph: net.qph ?? 900 };
  if (key === '115') {
    const { make115Driver } = await import('./drive115.mjs');
    return wrapDrive(await make115Driver(opt), limits);
  }
  if (key === 'openlist' || key === 'alist') {
    const { makeOpenListDriver } = await import('./openlist.mjs');
    return wrapDrive(await makeOpenListDriver(opt), limits);
  }
  if (key === '139' || key === 'mcloud') {
    const { make139Driver } = await import('./d139.mjs');
    return wrapDrive(await make139Driver(opt), limits);
  }
  throw new Error(`未知驱动: ${driver}（支持 115 / openlist / 139）`);
}
