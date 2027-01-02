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

/**
 * 跨 isolate 的短 TTL 缓存（Cache API，按机房共享）。
 * 进程内 Map 只在单个 isolate 生效；Worker 请求会被分到多个 isolate，所以
 * 鉴权/版本/映射类查询再放一层 Cache API，冷 isolate 也能省掉一次 D1 往返。
 * 只用于非敏感数据（name_ids 映射、图片版本、库归属、头像地址）。
 */
type Stored = { v: unknown; exp: number };
export async function memoizeEdge<T>(key: string, ttlMs: number, load: () => Promise<T>): Promise<T> {
  const mem = memoGet<T>(key);
  if (mem !== undefined) return mem;
  const cache = typeof caches !== "undefined" ? (caches as unknown as { default: Cache }).default : null;
  const cacheKey = `https://memo.internal/${encodeURIComponent(key)}`;
  if (cache) {
    try {
      const hit = await cache.match(cacheKey);
      if (hit) {
        const stored = await hit.json<Stored>();
        if (stored && typeof stored.exp === "number" && stored.exp > Date.now()) {
          const left = Math.min(ttlMs, stored.exp - Date.now());
          memoSet(key, stored.v as T, Math.max(1000, left));
          return stored.v as T;
        }
      }
    } catch { /* 读缓存失败退回加载 */ }
  }
  const v = await load();
  memoSet(key, v, ttlMs);
  if (cache) {
    try {
      const res = new Response(JSON.stringify({ v, exp: Date.now() + ttlMs } satisfies Stored), {
        headers: { "Content-Type": "application/json", "Cache-Control": `max-age=${Math.ceil(ttlMs / 1000)}` },
      });
      await cache.put(cacheKey, res);
    } catch { /* 写缓存失败不影响结果 */ }
  }
  return v;
}

/** 删除内存 + Cache API 的缓存条目（例如换头像后立刻失效旧的 persons.thumb 地址缓存）。 */
export async function memoDeleteEdge(key: string): Promise<void> {
  memoDelete(key);
  const cache = typeof caches !== "undefined" ? (caches as unknown as { default: Cache }).default : null;
  if (cache) {
    try { await cache.delete(`https://memo.internal/${encodeURIComponent(key)}`); } catch { /* ignore */ }
  }
}


/**
 * 和 memoizeEdge 一样：进程内 + Cache API 两层缓存；但只在 keep(value) 为真时才写入。
 * 用于「失败/空结果不缓存」的场景（目录浏览：上游偶发错误返回空，不该把这个空缓存下来）。
 */
export async function memoizeEdgeIf<T>(
  key: string,
  ttlMs: number,
  load: () => Promise<T>,
  keep: (value: T) => boolean,
): Promise<T> {
  const mem = memoGet<T>(key);
  if (mem !== undefined) return mem;
  const cache = typeof caches !== "undefined" ? (caches as unknown as { default: Cache }).default : null;
  const cacheKey = `https://memo.internal/${encodeURIComponent(key)}`;
  if (cache) {
    try {
      const hit = await cache.match(cacheKey);
      if (hit) {
        const stored = await hit.json<Stored>();
        if (stored && typeof stored.exp === "number" && stored.exp > Date.now()) {
          const left = Math.min(ttlMs, stored.exp - Date.now());
          memoSet(key, stored.v as T, Math.max(1000, left));
          return stored.v as T;
        }
      }
    } catch { /* 读缓存失败退回加载 */ }
  }
  const v = await load();
  if (!keep(v)) return v;
  memoSet(key, v, ttlMs);
  if (cache) {
    try {
      const res = new Response(JSON.stringify({ v, exp: Date.now() + ttlMs } satisfies Stored), {
        headers: { "Content-Type": "application/json", "Cache-Control": `max-age=${Math.ceil(ttlMs / 1000)}` },
      });
      await cache.put(cacheKey, res);
    } catch { /* 写缓存失败不影响结果 */ }
  }
  return v;
}
