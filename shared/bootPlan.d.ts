export const BOOT_SPLASH_MAX_MS: number;
export const INDEX_REFRESH_DELAY_MS: number;
export function bootReady(s: { rtl: 'loading' | 'reloading' | 'ready'; storesHydrated: boolean; fontsLoaded?: boolean }): boolean;
export function indexRefreshDelay(o: { cached: boolean; force?: boolean }): number;
export function reuseIndexText<T>(prev: { text: string | null; index: T | null } | null, text: string, parse: (text: string) => T): { index: T; changed: boolean };
