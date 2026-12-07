export function tabLocation(tocPath: string | null | undefined, max?: number, book?: { title: string; categoryPath?: string | null; part?: string | null }): string;
export function tabSubtitle(tocPath: string | null | undefined, book?: { title: string; categoryPath?: string | null; part?: string | null }): string;
export function filterTabs<T extends { bookTitle: string; tocPath?: string | null }>(tabs: T[], query: string, categoryOf?: (tab: T) => string | undefined): T[];
