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

  // 串行令牌队列：并发调用时，每个调用挂到上一个的尾部。
  // 关键：nextAt 的读+写在同一个同步 critical section 完成（无 await），
  // 否则多协程同时通过检查 → 都拿到同一时刻的令牌 → 突破 1 QPS（风控红线）。
  let tail = Promise.resolve();
  return {
    async take() {
      const turn = tail.then(async () => {
        const now = Date.now();
        const waitCool = Math.max(0, coolingUntil - now);
        if (waitCool > 0) await sleep(waitCool);
        const t = Date.now();
        const wait = Math.max(0, nextAt - t);
        if (wait > 0) await sleep(wait);
        nextAt = Date.now() + interval;   // 同步赋值，无竞争
      });
      // tail 永远指向最后一个令牌，且吞掉异常避免链式失败
      tail = turn.catch(() => {});
      return turn;
    },
    /** 命中频控：冷却一段时间（默认 60s） */
    async cooldown(ms = cooldownMs) {
      coolingUntil = Math.max(coolingUntil, Date.now() + ms);
      await sleep(Math.max(0, coolingUntil - Date.now()));
    },
  };
}

export const throttle115 = createThrottle({ qps: 1, minIntervalMs: 1000 });
