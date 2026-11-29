export const HOME: 'home';
export type NavHref = string | { pathname: string; params?: Record<string, unknown> };
export function screenOf(href: NavHref): string;
export function createHistory(): string[];
export function open(stack: string[], href: NavHref): string[];
export function systemBack(stack: string[]): { stack: string[]; handled: boolean };
export function appBack(): string[];
export function collapse(stack: string[]): string[];
export function openAction(stack: string[], href: NavHref): 'replace' | 'dismissTo' | 'push';
export function backPlan(stack: string[]): { pop: number; home: boolean; stack: string[] };
export function appBackOne(stack: string[]): string[];
export function hrefKey(href: NavHref): string;
export interface NavGuard {
  /** true = perform the action; false = a duplicate tap on an unchanged navigation state. */
  allow(action: string, stateToken: unknown): boolean;
  reset(): void;
}
export function createNavGuard(opts?: { windowMs?: number; now?: () => number }): NavGuard;
