export function createSafeSleep(o?: { native?: () => ((ms: number) => Promise<unknown>) | null; timer?: (fn: () => void, ms: number) => unknown }): (ms: number) => Promise<void>;
