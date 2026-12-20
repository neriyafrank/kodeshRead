import { forwardRef, useCallback, useEffect, useRef, useState, type ComponentRef, type ReactNode } from 'react';
import {
  ActivityIndicator,
  Pressable as RNPressable,
  StyleSheet,
  View,
  type GestureResponderEvent,
  type PressableProps as RNPressableProps,
  type PressableStateCallbackType,
  type StyleProp,
  type ViewStyle,
} from 'react-native';

import { SPINNER_DELAY_MS, effectiveState, feedbackStyle, runTap } from '../../shared/tapFeedback';
import { useAppTheme } from '../theme';

export interface PressableProps extends RNPressableProps {
  /**
   * 'auto' (default): a plain style gets the app's pressed look; a style function draws its own.
   * 'none': no pressed / busy look (full-screen backdrops: a tap outside a sheet).
   */
  feedback?: 'auto' | 'none';
}

/**
 * The app's ONLY pressable (`react-native`'s Pressable is never imported elsewhere, self-tested): every tap shows that it
 * was received, and a tap whose `onPress` returns a Promise stays dimmed + `aria-busy` until the work ends (a spinner after
 * a short delay; repeated taps are ignored meanwhile). Rules: `shared/tapFeedback.js`.
 */
export const Pressable = forwardRef<ComponentRef<typeof RNPressable>, PressableProps>(function Pressable(
  { feedback = 'auto', style, children, onPress, ...rest },
  ref,
) {
  // busy = the id of the running async tap (0 = idle); the spinner shows once its delay passed for THAT run.
  const [busy, setBusy] = useState(0);
  const [spinFor, setSpinFor] = useState(0);
  const alive = useRef(true);
  const busyRef = useRef(0);
  const runs = useRef(0);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);
  useEffect(() => {
    if (!busy || feedback === 'none') return;
    const t = setTimeout(() => setSpinFor(busy), SPINNER_DELAY_MS);
    return () => clearTimeout(t);
  }, [busy, feedback]);
  const spinner = busy !== 0 && spinFor === busy && feedback !== 'none';

  const handlePress = useCallback(
    (e: GestureResponderEvent) => {
      runTap({
        busy: busyRef.current !== 0,
        handler: onPress as ((e: GestureResponderEvent) => unknown) | null | undefined,
        args: [e],
        setBusy: (b) => {
          busyRef.current = b ? ++runs.current : 0;
          setBusy(busyRef.current);
        },
        alive: () => alive.current,
      });
    },
    [onPress],
  );

  const custom = typeof style === 'function';
  const styleFn = useCallback(
    (state: PressableStateCallbackType): StyleProp<ViewStyle> => {
      const st = effectiveState(state, busy !== 0);
      const base = typeof style === 'function' ? style(st) : style;
      const extra = feedbackStyle({ pressed: state.pressed, busy: busy !== 0, custom, feedback });
      return extra ? [base, extra] : base;
    },
    [style, busy, custom, feedback],
  );

  const renderChildren = (state: PressableStateCallbackType): ReactNode => {
    const inner = typeof children === 'function' ? children(effectiveState(state, busy !== 0)) : children;
    if (!spinner) return inner;
    return (
      <>
        {inner}
        <BusySpinner />
      </>
    );
  };

  return (
    <RNPressable
      ref={ref}
      {...rest}
      onPress={onPress ? handlePress : undefined}
      style={styleFn}
      aria-busy={busy !== 0 || undefined}
      accessibilityState={busy !== 0 ? { ...rest.accessibilityState, busy: true } : rest.accessibilityState}
    >
      {renderChildren}
    </RNPressable>
  );
});

function BusySpinner() {
  const c = useAppTheme();
  return (
    <View pointerEvents="none" style={styles.spinner} testID="tap-busy">
      <ActivityIndicator size="small" color={c.accent} />
    </View>
  );
}

const styles = StyleSheet.create({
  spinner: { position: 'absolute', top: 0, bottom: 0, start: 0, end: 0, alignItems: 'center', justifyContent: 'center' },
});
