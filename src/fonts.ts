/**
 * Bundled Hebrew reading fonts (regular + bold of each family).
 *
 * Taamey Frank CLM (assets/fonts, Culmus project) is the default: its OpenType GPOS mark-to-base
 * and mark-to-mark tables position niqqud and te'amim, which Android's system fonts and most web
 * fonts do not, so the marks never collide or clip. The .ttf files are embedded natively by the
 * `expo-font` config plugin (app.json; family name = file name) and also loaded with `useFonts`
 * (web @font-face, Expo Go). "מערכת" uses the platform font.
 */
import * as Font from 'expo-font';
import { useMemo, useSyncExternalStore } from 'react';
import { Platform } from 'react-native';
import { Assistant_400Regular } from '@expo-google-fonts/assistant/400Regular';
import { Assistant_700Bold } from '@expo-google-fonts/assistant/700Bold';
import { DavidLibre_400Regular } from '@expo-google-fonts/david-libre/400Regular';
import { DavidLibre_700Bold } from '@expo-google-fonts/david-libre/700Bold';
import { FrankRuhlLibre_400Regular } from '@expo-google-fonts/frank-ruhl-libre/400Regular';
import { FrankRuhlLibre_700Bold } from '@expo-google-fonts/frank-ruhl-libre/700Bold';
import { Heebo_400Regular } from '@expo-google-fonts/heebo/400Regular';
import { Heebo_700Bold } from '@expo-google-fonts/heebo/700Bold';

import { DEFAULT_FONT } from '../shared/typography';

export type FontFamilyKey = 'taameyFrank' | 'frankRuhl' | 'david' | 'assistant' | 'heebo' | 'system';

export interface ReaderFont {
  key: FontFamilyKey;
  label: string;
  hebrewLabel: string;
  /** Family names (undefined = the platform font). */
  regular: string | undefined;
  bold: string | undefined;
  /** Full cantillation support (GPOS mark positioning). */
  biblical?: boolean;
}

export const TAAMEY_FRANK = { regular: 'TaameyFrankCLM-Medium', bold: 'TaameyFrankCLM-Bold' } as const;

export const READER_FONTS: ReaderFont[] = [
  { key: 'taameyFrank', label: 'Taamey Frank CLM', hebrewLabel: 'טעמי פרנק', regular: TAAMEY_FRANK.regular, bold: TAAMEY_FRANK.bold, biblical: true },
  { key: 'frankRuhl', label: 'Frank Ruhl Libre', hebrewLabel: 'פרנק רוהל', regular: 'FrankRuhlLibre_400Regular', bold: 'FrankRuhlLibre_700Bold' },
  { key: 'david', label: 'David Libre', hebrewLabel: 'דוד', regular: 'DavidLibre_400Regular', bold: 'DavidLibre_700Bold' },
  { key: 'assistant', label: 'Assistant', hebrewLabel: 'אסיסטנט', regular: 'Assistant_400Regular', bold: 'Assistant_700Bold' },
  { key: 'heebo', label: 'Heebo', hebrewLabel: 'היבו', regular: 'Heebo_400Regular', bold: 'Heebo_700Bold' },
  { key: 'system', label: 'System', hebrewLabel: 'מערכת', regular: undefined, bold: undefined },
];

export const fontAssets = {
  [TAAMEY_FRANK.regular]: require('../assets/fonts/TaameyFrankCLM-Medium.ttf'),
  [TAAMEY_FRANK.bold]: require('../assets/fonts/TaameyFrankCLM-Bold.ttf'),
  FrankRuhlLibre_400Regular,
  FrankRuhlLibre_700Bold,
  DavidLibre_400Regular,
  DavidLibre_700Bold,
  Assistant_400Regular,
  Assistant_700Bold,
  Heebo_400Regular,
  Heebo_700Bold,
};

/**
 * Font loading never gates the app shell (cold start): the root layout starts it at module load and renders at once.
 * Home / Library / Search chrome use the platform font; only the reader-text surfaces (reader, commentary drawer,
 * search result snippets, the Aa sheet) name a bundled family, and they subscribe with `useReaderFont` so they
 * re-render the moment the files are registered. Until then a family that is not available yet renders with the
 * platform font: on Android the default Taamey Frank CLM is embedded natively (expo-font config plugin) and is always
 * available; the web preview swaps @font-face faces by itself, so the family is named from the first frame there.
 */
type FontsState = 'loading' | 'ready' | 'failed';
let fontsState: FontsState = 'loading';
let fontsLoad: Promise<void> | null = null;
const fontListeners = new Set<() => void>();
const setFontsState = (next: FontsState) => {
  if (fontsState === next) return;
  fontsState = next;
  fontListeners.forEach((l) => l());
};

/** Starts registering the bundled fonts (idempotent; never rejects: a failure falls back to the system font). */
export function loadReaderFonts(): Promise<void> {
  if (!fontsLoad) {
    fontsLoad = Font.loadAsync(fontAssets).then(
      () => setFontsState('ready'),
      (e) => {
        console.warn('font loading failed, using system font', e);
        setFontsState('failed');
      },
    );
  }
  return fontsLoad;
}

export const readerFontsState = (): FontsState => fontsState;

/** Called if font loading failed (fall back to the system font). */
export function setFontsAvailable(ok: boolean) {
  setFontsState(ok ? 'ready' : 'failed');
}

const subscribeFonts = (l: () => void) => {
  fontListeners.add(l);
  return () => {
    fontListeners.delete(l);
  };
};

/** Families usable right now: embedded natively (Android / iOS builds) or named on the web (the browser swaps faces). */
const EMBEDDED = new Set<string>([TAAMEY_FRANK.regular, TAAMEY_FRANK.bold]);
function usable(name: string | undefined): string | undefined {
  if (!name || fontsState === 'ready') return name;
  if (fontsState === 'failed') return undefined;
  return Platform.OS === 'web' || EMBEDDED.has(name) ? name : undefined;
}

export function readerFont(key: FontFamilyKey): { regular: string | undefined; bold: string | undefined } {
  if (fontsState === 'failed') return { regular: undefined, bold: undefined };
  const f = READER_FONTS.find((x) => x.key === key) ?? READER_FONTS.find((x) => x.key === DEFAULT_FONT)!;
  return { regular: usable(f.regular), bold: usable(f.bold) };
}

/** `readerFont` for a component: re-renders once the bundled fonts are registered (or failed). */
export function useReaderFont(key: FontFamilyKey): { regular: string | undefined; bold: string | undefined } {
  const state = useSyncExternalStore(subscribeFonts, readerFontsState, readerFontsState);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  return useMemo(() => readerFont(key), [key, state]);
}
