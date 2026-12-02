/**
 * `safeSleep(ms)`: a sleep that also ends while the app is in the background. RN's JS timers are frozen once the Activity
 * is paused (see shared/safeSleep.js); on Android the wait is done by a native thread (StreamingDownload.sleep) and
 * answered through the module's promise. Use it for every wait on the library install / download completion path.
 */
import { requireOptionalNativeModule } from 'expo';
import { Platform } from 'react-native';

import { createSafeSleep } from '../../shared/safeSleep';

interface NativeSleep {
  sleep?(ms: number): Promise<boolean>;
}

const native = Platform.OS === 'android' ? requireOptionalNativeModule<NativeSleep>('StreamingDownload') : null;

export const safeSleep = createSafeSleep({ native: () => (native && typeof native.sleep === 'function' ? (ms: number) => native.sleep!(ms) : null) });
