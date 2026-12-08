/**
 * 115 统一客户端：所有 115 API 请求都走这里。
 *   - 单进程内统一令牌桶（默认 1 QPS，QMS 同款）
 *   - 频控码（770004 / 406 / 590031 / 429）触发全局冷却 60s
 * 其它模块不要再各自 fetch 115 接口，否则限速会失效。
 */
import { createThrottle } from './throttle.mjs';

export const RATE_LIMIT_CODES = new Set([770004, 406, 590031, 429]);
export const throttle115 = createThrottle({ qps: 1, minIntervalMs: 1000, cooldownMs: 60000 });

export async function v115Fetch(url, init = {}) {
  await throttle115.take();
  return fetch(url, init);
}

/** JSON 请求；命中频控码时先冷却再返回（由调用方决定是否重试） */
export async function v115Json(url, init = {}) {
  const r = await v115Fetch(url, init);
  const j = await r.json().catch(() => null);
  const code = Number(j && j.code);
  if (RATE_LIMIT_CODES.has(code)) await throttle115.cooldown(60000);
  return { res: r, json: j };
}

export const v115Cooldown = (ms = 60000) => throttle115.cooldown(ms);
export const isRateLimited = (code) => RATE_LIMIT_CODES.has(Number(code));
