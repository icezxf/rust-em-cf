/**
 * 统一限流 + 串行队列（对标 QMS 的 executor：QPS/QPM/QPH 三级令牌桶 + 请求队列）
 *
 * 所有驱动方法（list/move/copy/rename/mkdir/upload/remove/directUrl）
 * 都经过这里，保证同一账号不会被并发放大请求量。
 *
 * 三级同时生效：
 *   qps  每秒最多 N 次（默认 1）
 *   qpm  每分钟最多 N 次（默认 60）
 *   qph  每小时最多 N 次（默认 900）
 */

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function makeLimiter({ qps = 1, qpm = 60, qph = 900, label = '' } = {}) {
  const stamps = [];            // 最近请求时间戳（毫秒）
  let chain = Promise.resolve(); // 串行链：同一账号同一时刻只有一个请求在飞

  const within = (windowMs) => stamps.filter((t) => Date.now() - t < windowMs).length;

  /** 等待到满足三级配额为止 */
  async function waitQuota() {
    for (;;) {
      const now = Date.now();
      // 清理过期
      while (stamps.length && now - stamps[0] > 3600_000) stamps.shift();

      const inSec = within(1000);
      const inMin = within(60_000);
      const inHour = within(3600_000);

      if (qps > 0 && inSec >= qps) { await sleep(Math.max(80, 1000 - (now - stamps[stamps.length - qps] || 0))); continue; }
      if (qpm > 0 && inMin >= qpm) { await sleep(1200); continue; }
      if (qph > 0 && inHour >= qph) { await sleep(5000); continue; }
      return;
    }
  }

  /** 入队执行：串行 + 配额 */
  function schedule(fn, name = '') {
    const run = chain.then(async () => {
      let attempt = 0;
      for (;;) {
        await waitQuota();
        stamps.push(Date.now());
        try {
          return await fn();
        } catch (e) {
          const msg = e instanceof Error ? e.message : String(e);
          const transient = /fetch failed|网络失败|ETIMEDOUT|ECONNRESET|socket|timeout/i.test(msg);
          // 网络抖动（fetch failed）比限流更常见，多给几次机会；2026-12-06 实测 3 次不够，
          // 一次抖动就把整个 kind 跳过
          if (transient && attempt < 5) {
            attempt++;
            const backoff = 3000 * attempt;
            if (label) console.log(`    [限流] ${label} ${name} 失败（${msg.slice(0, 40)}），${backoff / 1000}s 后重试`);
            await sleep(backoff);
            continue;
          }
          throw e;
        }
      }
    });
    // 让链继续走，不因单次失败中断后续
    chain = run.catch(() => {});
    return run;
  }

  return { schedule, stats: () => ({ inSec: within(1000), inMin: within(60_000), inHour: within(3600_000) }) };
}

/** 把驱动所有方法包上限流；返回新对象 */
export function wrapDrive(drive, opts = {}) {
  const lim = makeLimiter({ qps: opts.qps ?? 1, qpm: opts.qpm ?? 60, qph: opts.qph ?? 900, label: drive.kind });
  const methods = ['resolveDir', 'listDir', 'move', 'copy', 'rename', 'mkdir', 'upload', 'remove', 'directUrl'];
  const wrapped = {
    kind: drive.kind,
    capabilities: drive.capabilities,
    // 115 的直链与 UA 绑定：探测/下载必须沿用同一个 UA，所以要把适配器的 userAgent 透传出去
    userAgent: drive.userAgent || '',
    limiter: lim,
    close: () => drive.close && drive.close(),
  };
  for (const m of methods) {
    if (typeof drive[m] !== 'function') continue;
    wrapped[m] = (...args) => lim.schedule(() => drive[m](...args), m);
  }
  return wrapped;
}
