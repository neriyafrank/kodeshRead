export const STACK_LINES: number;
export const MAX_REPORT_CHARS: number;
export function errorMessage(error: unknown): string;
export function stackSnippet(error: unknown, max?: number): string[];
export function formatErrorReport(error: unknown, ctx?: { where?: string | null; platform?: string | null; version?: string | null; time?: string | null }): string;
