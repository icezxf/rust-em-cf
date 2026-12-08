/**
 * 115（以及其它需要限速的网盘）统一节流：
 *   - 令牌桶：默认 2 req/s、最小间隔 500ms（QMS 的队列节奏）
 *   - 429/频控码触发全局冷却（默认 60s），期间所有请求等待
 * 只在本进程生效；GHA 每次运行为独立进程，足够覆盖同步/刮削的突发。
 */
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function createThrottle({ qps = 1, minIntervalMs = 1000, cooldownMs = 60000 } = {}) {
  let nextAt = 0;
  let coolingUntil = 0;
  const interval = Math.max(minIntervalMs, Math.ceil(1000 / Math.max(1, qps)));

  return {
    /** 取一个令牌；冷却期内会一直等到冷却结束 */
    async take() {
      const now = Date.now();
      const waitCool = Math.max(0, coolingUntil - now);
      if (waitCool > 0) await sleep(waitCool);
      const t = Date.now();
      const wait = Math.max(0, nextAt - t);
      if (wait > 0) await sleep(wait);
      nextAt = Date.now() + interval;
    },
    /** 命中频控：冷却一段时间（默认 60s） */
    async cooldown(ms = cooldownMs) {
      coolingUntil = Math.max(coolingUntil, Date.now() + ms);
      await sleep(Math.max(0, coolingUntil - Date.now()));
    },
  };
}

export const throttle115 = createThrottle({ qps: 1, minIntervalMs: 1000 });
