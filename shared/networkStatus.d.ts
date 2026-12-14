export const OFFLINE_TITLE: string;
export const OFFLINE_BODY: string;
export const OFFLINE_MESSAGE: string;
export function isOfflineError(e: unknown, opts?: { navigator?: { onLine?: boolean } | null }): boolean;
export function friendlyErrorMessage(e: unknown, opts?: { navigator?: { onLine?: boolean } | null }): string;
export function offlineError(cause?: unknown): Error & { offline: true };
export function deviceReportsOffline(nav?: { onLine?: boolean } | null): boolean;
