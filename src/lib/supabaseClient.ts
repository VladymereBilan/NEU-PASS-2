import "react-native-url-polyfill/auto";
import "react-native-get-random-values";
import AsyncStorage from "@react-native-async-storage/async-storage";
import * as SecureStore from "expo-secure-store";
import * as aesjs from "aes-js";
import { Platform } from "react-native";
import { createClient } from "@supabase/supabase-js";

const supabaseUrl = process.env.EXPO_PUBLIC_SUPABASE_URL;
const supabaseAnonKey = process.env.EXPO_PUBLIC_SUPABASE_ANON_KEY;

if (!supabaseUrl || !supabaseAnonKey) {
  throw new Error(
    "Missing EXPO_PUBLIC_SUPABASE_URL or EXPO_PUBLIC_SUPABASE_ANON_KEY. Add them to .env.local and restart the dev server."
  );
}

// expo-secure-store alone caps values at ~2KB, too small for a full Supabase
// session (access + refresh token). Per Supabase's own Expo guide: encrypt
// the session with a random AES key, keep only that key in SecureStore
// (device Keychain/Keystore), and store the ciphertext in AsyncStorage.
class LargeSecureStore {
  private async encrypt(key: string, value: string): Promise<string> {
    const encryptionKey = crypto.getRandomValues(new Uint8Array(256 / 8));
    const cipher = new aesjs.ModeOfOperation.ctr(encryptionKey, new aesjs.Counter(1));
    const encryptedBytes = cipher.encrypt(aesjs.utils.utf8.toBytes(value));

    await SecureStore.setItemAsync(key, aesjs.utils.hex.fromBytes(encryptionKey));

    return aesjs.utils.hex.fromBytes(encryptedBytes);
  }

  private async decrypt(key: string, value: string): Promise<string | null> {
    const encryptionKeyHex = await SecureStore.getItemAsync(key);
    if (!encryptionKeyHex) return null;

    const cipher = new aesjs.ModeOfOperation.ctr(
      aesjs.utils.hex.toBytes(encryptionKeyHex),
      new aesjs.Counter(1)
    );
    const decryptedBytes = cipher.decrypt(aesjs.utils.hex.toBytes(value));

    return aesjs.utils.utf8.fromBytes(decryptedBytes);
  }

  // This adapter must never reject. supabase-js awaits `storage.getItem()`
  // inside `_useSession` *outside* the try/catch that `_emitInitialSession`
  // and `getSession()` rely on, so a throw here means INITIAL_SESSION is
  // never emitted and `getSession()` rejects — AuthContext's `sessionResolved`
  // then stays false and the guard app sits on its loading spinner forever,
  // recoverable only by clearing app data. Returning null instead just reads
  // as "no saved session", which correctly lands the guard on the login
  // screen. `aes-js` throws on malformed hex (a corrupted keystore entry or
  // a non-hex AsyncStorage value), which is exactly how that happens.
  async getItem(key: string): Promise<string | null> {
    try {
      const encrypted = await AsyncStorage.getItem(key);
      if (!encrypted) return null;
      return await this.decrypt(key, encrypted);
    } catch {
      return null;
    }
  }

  // Best-effort on both halves independently: if clearing the ciphertext
  // threw, the AES key must still be deleted (and vice versa), or sign-out
  // leaves half a session behind. Also never rejects, so a guard can always
  // sign out of a shared gate phone.
  async removeItem(key: string): Promise<void> {
    try {
      await AsyncStorage.removeItem(key);
    } catch {
      // ignored — the AES key below is what makes the ciphertext unreadable
    }
    try {
      await SecureStore.deleteItemAsync(key);
    } catch {
      // ignored
    }
  }

  // Deliberately *not* guarded, unlike getItem/removeItem above: a write that
  // silently swallowed its failure would report a successful login and then
  // drop the guard back to the login screen on the next app start with no
  // explanation. Surfacing it at sign-in time is the diagnosable behavior.
  async setItem(key: string, value: string): Promise<void> {
    const encrypted = await this.encrypt(key, value);
    await AsyncStorage.setItem(key, encrypted);
  }
}

// expo-secure-store isn't available on web (Expo's guidance: fall back to
// AsyncStorage there); guards only ever use the compiled native app, so this
// only matters for `npm run web` during development.
const authStorage = Platform.OS === "web" ? AsyncStorage : new LargeSecureStore();

export const supabase = createClient(supabaseUrl, supabaseAnonKey, {
  auth: {
    storage: authStorage,
    autoRefreshToken: true,
    persistSession: true,
    detectSessionInUrl: false
  }
});
