/**
 * File store of the cloud book index (books-index.json, ~2.4 MB: too big for AsyncStorage's 6 MB budget). Lives in the
 * document directory so the whole library tree also shows offline. The web preview (no file system) uses AsyncStorage.
 */
import AsyncStorage from '@react-native-async-storage/async-storage';
import { File, Paths } from 'expo-file-system';
import { Platform } from 'react-native';

const NAME = 'books-index.cache.json';
const WEB_KEY = 'kodeshread.booksIndex.v1';

export async function readIndexCache(): Promise<string | null> {
  try {
    if (Platform.OS === 'web') return await AsyncStorage.getItem(WEB_KEY);
    const f = new File(Paths.document, NAME);
    return f.exists ? await f.text() : null;
  } catch {
    return null;
  }
}

export async function writeIndexCache(text: string): Promise<void> {
  try {
    if (Platform.OS === 'web') {
      await AsyncStorage.setItem(WEB_KEY, text);
      return;
    }
    // Written beside the target and renamed over it: a kill mid-write never leaves a half index to parse.
    const tmp = new File(Paths.document, NAME + '.tmp');
    if (tmp.exists) tmp.delete();
    tmp.create();
    await tmp.write(text);
    await tmp.move(new File(Paths.document, NAME), { overwrite: true });
  } catch (e) {
    console.warn('book index cache not written', e);
  }
}
