export interface StringStorage {
  getItem(name: string): string | null | Promise<string | null>;
  setItem(name: string, value: string): unknown;
  removeItem(name: string): unknown;
}

export interface DeferredStorage<S = unknown> {
  getItem(name: string): { state: S; version?: number } | null | Promise<{ state: S; version?: number } | null>;
  setItem(name: string, value: { state: S; version?: number }): void;
  removeItem(name: string): unknown;
  /** Writes every pending value now (e.g. when the app goes to the background). */
  flush(): Promise<void>;
  readonly pendingCount: number;
  readonly stats: { sets: number; writes: number };
}

export function createDeferredStorage<S = unknown>(
  backend: StringStorage,
  opts?: { delayMs?: number; setTimeout?: (fn: () => void, ms: number) => unknown; clearTimeout?: (t: unknown) => void; onError?: (e: unknown) => void },
): DeferredStorage<S>;
