export interface QueryCache<T> {
  /** Cached value / the in-flight load / a new load (owner change clears the cache; failures are not cached). */
  get(owner: unknown, key: string, load: () => Promise<T> | T): Promise<T>;
  /** Settled value of the key for this owner, or undefined. */
  peek(owner: unknown, key: string): T | undefined;
  has(owner: unknown, key: string): boolean;
  delete(key: string): void;
  clear(): void;
  readonly size: number;
  readonly stats: { hits: number; misses: number; shared: number; evictions: number; failures: number };
}

export function createQueryCache<T = unknown>(opts?: { maxEntries?: number }): QueryCache<T>;

export interface Latest {
  next(): number;
  is(id: number): boolean;
  cancel(): void;
  readonly current: number;
}
export function createLatest(): Latest;

export interface TapGuard {
  /** Runs `fn` unless `key` ran less than `windowMs` ago; returns whether it ran. */
  run(key: string, fn: () => void): boolean;
  reset(): void;
}
export function createTapGuard(opts?: { windowMs?: number; now?: () => number }): TapGuard;
