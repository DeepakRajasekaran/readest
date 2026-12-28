import { buildBasePath, SYNC_CRYPTO_SALT_FILE } from './layout';
import type { FileSyncProvider } from './provider';

export interface StandaloneSaltEnvelope {
  schemaVersion: 1;
  kdf: 'pbkdf2-600k-sha256';
  /** Base64-encoded 32-byte random salt stored directly on the user's BYO-cloud. */
  saltBase64: string;
  createdAt: number;
}

const bytesToBase64 = (bytes: Uint8Array): string => {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 1) binary += String.fromCharCode(bytes[i]!);
  return btoa(binary);
};

/**
 * Standalone E2EE salt store backed by `Readest/crypto-salt.json` on any
 * {@link FileSyncProvider}, removing the Supabase `/api/sync/replica-keys`
 * dependency so passphrase-based encryption works with zero Readest servers.
 */
export const getOrCreateFileSyncSalt = async (
  provider: FileSyncProvider,
): Promise<StandaloneSaltEnvelope> => {
  const path = `${buildBasePath(provider.rootPath)}/${SYNC_CRYPTO_SALT_FILE}`;
  const raw = await provider.readText(path);
  if (raw) {
    try {
      const parsed = JSON.parse(raw) as StandaloneSaltEnvelope;
      if (
        parsed?.schemaVersion === 1 &&
        typeof parsed.saltBase64 === 'string' &&
        parsed.saltBase64.length >= 16
      ) {
        return parsed;
      }
    } catch {
      // Malformed file — refuse to silently overwrite? Only overwrite on empty/invalid.
    }
  }
  const salt = new Uint8Array(32);
  crypto.getRandomValues(salt);
  const envelope: StandaloneSaltEnvelope = {
    schemaVersion: 1,
    kdf: 'pbkdf2-600k-sha256',
    saltBase64: bytesToBase64(salt),
    createdAt: Date.now(),
  };
  await provider.writeText(path, JSON.stringify(envelope, null, 2));
  return envelope;
};
