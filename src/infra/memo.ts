/**
 * 进程内短 TTL 缓存（每个 Worker isolate 独立，isolate 回收即失效）。
 *
 * 为什么要它：图片热路径上每张图都要先做鉴权和版本查询，而 D1 主库在 ENAM，
 * 一次查询约 200-400ms；一次详情页会并发请求十几张图，光查询就能把响应拖到 1-3 秒。
 * 这些数据（token→用户、用户库权限、name_ids 映射、图片版本、演员头像地址）
 * 在短时间窗口内不变，放进内存后命中路径只需 0~1 次 D1。
 * 只缓存读结果，TTL 很短；删除 token 时显式失效。
 */
type Entry = { value: unknown; expiresAt: number };
const store = new Map<string, Entry>();
const MAX_ENTRIES = 2000;

export function memoGet<T>(key: string): T | undefined {
  const hit = store.get(key);
  if (!hit) return undefined;
  if (hit.expiresAt <= Date.now()) { store.delete(key); return undefined; }
  return hit.value as T;
}

export function memoSet<T>(key: string, value: T, ttlMs: number): T {
  if (store.size >= MAX_ENTRIES && !store.has(key)) {
    for (const [k, e] of store) { if (e.expiresAt <= Date.now()) store.delete(k); }
    if (store.size >= MAX_ENTRIES) {
      const first = store.keys().next().value;
      if (first !== undefined) store.delete(first);
    }
  }
  store.set(key, { value, expiresAt: Date.now() + ttlMs });
  return value;
}

export function memoDelete(key: string): void {
  store.delete(key);
}

export async function memoize<T>(key: string, ttlMs: number, load: () => Promise<T>): Promise<T> {
  const hit = memoGet<T>(key);
  if (hit !== undefined) return hit;
  const value = await load();
  return memoSet(key, value, ttlMs);
}
