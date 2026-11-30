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

/** Simple house outline: "Home / Library root". */
export function HomeIcon({ color: colorProp, size = 20 }: { color?: string; size?: number }) {
  const colors = useAppTheme();
  const color = colorProp ?? colors.textMuted;
  const roof = size * 0.5;
  return (
    <View style={{ width: size, height: size, alignItems: 'center' }} accessibilityElementsHidden importantForAccessibility="no">
      <View
        style={{
          marginTop: size * 0.08,
          width: roof,
          height: roof,
          borderTopWidth: 2,
          borderStartWidth: 2,
          borderColor: color,
          transform: [{ rotate: '45deg' }],
        }}
      />
      <View
        style={{
          position: 'absolute',
          bottom: size * 0.06,
          width: size * 0.62,
          height: size * 0.42,
          borderWidth: 2,
          borderTopWidth: 0,
          borderColor: color,
          borderBottomStartRadius: 2,
          borderBottomEndRadius: 2,
        }}
      />
    </View>
  );
}
