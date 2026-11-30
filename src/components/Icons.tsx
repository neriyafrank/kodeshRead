/** Tiny dependency-free icons drawn with Views (no icon font needed). */
import { StyleSheet, View } from 'react-native';

import { useAppTheme } from '../theme';

export function SearchIcon({ color: colorProp, size = 20 }: { color?: string; size?: number }) {
  const colors = useAppTheme();
  const color = colorProp ?? colors.accent;
  const ring = size * 0.68;
  return (
    <View style={{ width: size, height: size }} accessibilityElementsHidden importantForAccessibility="no">
      <View style={{ position: 'absolute', top: 0, start: 0, width: ring, height: ring, borderRadius: ring / 2, borderWidth: 2, borderColor: color }} />
      <View
        style={{
          position: 'absolute',
          width: size * 0.42,
          height: 2.4,
          borderRadius: 2,
          backgroundColor: color,
          top: size * 0.76,
          start: size * 0.52,
          transform: [{ rotate: '45deg' }],
        }}
      />
    </View>
  );
}

export function FolderIcon({ open, size = 18 }: { open?: boolean; size?: number }) {
  const colors = useAppTheme();
  const color = open ? colors.accent : colors.textMuted;
  return (
    <View style={{ width: size, height: size * 0.8, justifyContent: 'flex-end' }}>
      <View style={[styles.folderTab, { width: size * 0.45, height: size * 0.2, borderColor: color, backgroundColor: open ? color : 'transparent' }]} />
      <View style={{ width: size, height: size * 0.62, borderWidth: 1.6, borderColor: color, borderRadius: 2, borderTopStartRadius: 0, backgroundColor: open ? colors.accentSoft : 'transparent' }} />
    </View>
  );
}

export function BookIcon({ size = 16 }: { size?: number }) {
  const colors = useAppTheme();
  return (
    <View style={{ width: size * 0.72, height: size, borderWidth: 1.6, borderColor: colors.accent, borderRadius: 2, borderStartWidth: 3.5 }} />
  );
}

/**
 * Page with text lines over a divider and a shorter commentary block below ("commentary beside the text").
 * 2px strokes like SearchIcon / HistoryIcon; symmetric, no directional borders (identical in LTR / RTL).
 */
export function CommentaryIcon({ color: colorProp, size = 20 }: { color?: string; size?: number }) {
  const colors = useAppTheme();
  const color = colorProp ?? colors.accent;
  const w = Math.round(size * 0.86);
  const line = (top: number, width: number) => ({ position: 'absolute' as const, top, start: Math.round((w - 4 - width) / 2), width, height: 2, borderRadius: 1, backgroundColor: color });
  return (
    <View style={{ width: size, height: size, alignItems: 'center' }} accessibilityElementsHidden importantForAccessibility="no" testID="commentary-icon">
      <View style={{ width: w, height: size, borderRadius: 3, borderWidth: 2, borderColor: color }}>
        <View style={line(size * 0.14, w * 0.62)} />
        <View style={line(size * 0.3, w * 0.62)} />
        <View style={[line(size * 0.46, w - 4), { height: 1.5 }]} />
        <View style={line(size * 0.6, w * 0.4)} />
      </View>
    </View>
  );
}

/** Three slider tracks with knobs: "tools / display options". */
export function SlidersIcon({ color: colorProp, size = 20 }: { color?: string; size?: number }) {
  const colors = useAppTheme();
  const color = colorProp ?? colors.accent;
  const knob = Math.round(size * 0.3);
  const knobs = [0.68, 0.28, 0.52];
  return (
    <View style={{ width: size, height: size, justifyContent: 'space-evenly' }} accessibilityElementsHidden importantForAccessibility="no">
      {knobs.map((at, i) => (
        <View key={i} style={{ height: knob, justifyContent: 'center' }}>
          <View style={{ height: 2, borderRadius: 1, backgroundColor: color }} />
          <View
            style={{
              position: 'absolute',
              start: Math.round((size - knob) * at),
              width: knob,
              height: knob,
              borderRadius: knob / 2,
              borderWidth: 2,
              borderColor: color,
              backgroundColor: colors.surface,
            }}
          />
        </View>
      ))}
    </View>
  );
}

const styles = StyleSheet.create({
  folderTab: { borderWidth: 1.6, borderBottomWidth: 0, borderTopStartRadius: 2, borderTopEndRadius: 2 },
});

/** Clock face: "history / recent sources". */
export function HistoryIcon({ color: colorProp, size = 20 }: { color?: string; size?: number }) {
  const colors = useAppTheme();
  const color = colorProp ?? colors.accent;
  return (
    <View style={{ width: size, height: size }} accessibilityElementsHidden importantForAccessibility="no">
      <View style={{ width: size, height: size, borderRadius: size / 2, borderWidth: 2, borderColor: color }} />
      <View style={{ position: 'absolute', top: size * 0.2, start: size / 2 - 1, width: 2, height: size * 0.32, borderRadius: 1, backgroundColor: color }} />
      <View style={{ position: 'absolute', top: size / 2 - 1, start: size / 2 - 1, width: size * 0.26, height: 2, borderRadius: 1, backgroundColor: color }} />
    </View>
  );
}

/**
 * Simple house outline: "Home / Library root". The roof is two mirrored bars (translate + rotate, no directional
 * borders): a rotated square with `borderStart` / `borderTop` flips with the layout direction and drew a "<" back
 * chevron under RTL (Android).
 */
export function HomeIcon({ color: colorProp, size = 20 }: { color?: string; size?: number }) {
  const colors = useAppTheme();
  const color = colorProp ?? colors.textMuted;
  const bar = { position: 'absolute' as const, top: size * 0.28 - 1, width: size, alignItems: 'center' as const };
  const stroke = { width: size * 0.58, height: 2, borderRadius: 1, backgroundColor: color };
  return (
    <View style={{ width: size, height: size }} accessibilityElementsHidden importantForAccessibility="no" testID="home-icon">
      <View style={bar}>
        <View style={[stroke, { transform: [{ translateX: -size * 0.23 }, { rotate: '-38deg' }] }]} />
      </View>
      <View style={bar}>
        <View style={[stroke, { transform: [{ translateX: size * 0.23 }, { rotate: '38deg' }] }]} />
      </View>
      <View
        style={{
          position: 'absolute',
          bottom: size * 0.06,
          alignSelf: 'center',
          width: size * 0.62,
          height: size * 0.56,
          borderWidth: 2,
          borderTopWidth: 0,
          borderColor: color,
          borderBottomLeftRadius: 2,
          borderBottomRightRadius: 2,
        }}
      />
    </View>
  );
}

/**
 * Fold / unfold chevron (down = collapsed, up = expanded), two strokes meeting at a point, mirrored
 * with symmetric translations only so it looks the same in LTR and RTL (see HomeIcon).
 */
export function ChevronIcon({ up, color: colorProp, size = 18 }: { up?: boolean; color?: string; size?: number }) {
  const colors = useAppTheme();
  const color = colorProp ?? colors.textMuted;
  const len = size * 0.5;
  const stroke = { position: 'absolute' as const, top: size / 2 - 1, start: (size - len) / 2, width: len, height: 2, borderRadius: 1, backgroundColor: color };
  const dy = size * 0.08;
  const a = up ? 40 : -40;
  return (
    <View style={{ width: size, height: size }} accessibilityElementsHidden importantForAccessibility="no" testID={up ? 'chevron-up' : 'chevron-down'}>
      <View style={[stroke, { transform: [{ translateX: -len * 0.36 }, { translateY: up ? dy : -dy }, { rotate: `${a}deg` }] }]} />
      <View style={[stroke, { transform: [{ translateX: len * 0.36 }, { translateY: up ? dy : -dy }, { rotate: `${-a}deg` }] }]} />
    </View>
  );
}
