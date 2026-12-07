/** Empty, whitespace-only or bidi-marks-only title. */
export function isBlankTitle(title: string | null | undefined): boolean;
/** toc_nodes rows without empty headings: their children promoted to their parent and level (document order kept). */
export function normalizeTocNodes<T extends { id: number; parent_id: number | null; level: number; title: string; start_line: number }>(nodes: T[]): T[];
/** "פרק א > פסוק ב" -> ['פרק א', 'פסוק ב'] (empty segments dropped). */
export function tocCrumbs(tocPath: string | null | undefined): string[];
/** The crumbs joined by `sep` (default ' › '). */
export function formatCrumbs(tocPath: string | null | undefined, sep?: string): string;
/** SQL expression: the column's title is blank (same rule as isBlankTitle). */
export function sqlBlank(column: string): string;
