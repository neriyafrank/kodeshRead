export interface HomeLayout {
  daily: true;
  tree: true;
  order: ('daily' | 'tree')[];
  notice: 'index-error' | null;
}
export function homeLayout(s: { onDemand?: boolean; indexReady?: boolean; indexError?: boolean }): HomeLayout;
