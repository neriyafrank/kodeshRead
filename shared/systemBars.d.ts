export type BarIconStyle = 'dark' | 'light';
export function systemBarStyles(theme: string): { statusBar: BarIconStyle; navigationBar: BarIconStyle; lightNavigationBar: boolean };
export function bottomInsetPadding(owner: 'root' | 'modal' | 'screen', inset: number, extra?: number): number;
export const LIGHT_BACKGROUND_THEMES: Set<string>;
