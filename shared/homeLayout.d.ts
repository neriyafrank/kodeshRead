export interface HomeLayout {
  daily: true;
  tree: true;
  order: ('daily' | 'tree')[];
  notice: 'index-error' | null;
}
export function homeLayout(s: { onDemand?: boolean; indexReady?: boolean; indexError?: boolean }): HomeLayout;

export interface LibraryNotice {
  kind: 'empty' | 'downloading' | 'partial';
  title: string;
  body: string;
  action: string | null;
}

export function libraryNotice(s: {
  onDemand?: boolean;
  indexReady?: boolean;
  installed?: number;
  total?: number;
  downloading?: boolean;
  screen?: 'home' | 'search';
}): LibraryNotice | null;
