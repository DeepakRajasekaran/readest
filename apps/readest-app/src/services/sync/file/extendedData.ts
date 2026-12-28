import type { AlignmentFile } from '@/services/audiobook/sidecars/types';
import type { AudiobookChapter, AudiobookChapterMapping, PairedAudiobook } from '@/types/book';
import {
  buildBasePath,
  SYNC_BOOK_ALIGNMENTS_DIR,
  SYNC_BOOK_AUDIOBOOK_META_FILE,
  SYNC_BOOKS_DIR,
  SYNC_BOOKSHELVES_FILE,
  SYNC_SETTINGS_FILE,
  SYNC_STATS_DIR,
  SYNC_VOCABULARY_FILE,
} from './layout';
import type { FileSyncProvider } from './provider';

/**
 * Extended zero-server BYO-cloud sync helpers. All files are additive to the
 * frozen `Readest/` layout so older clients safely ignore them.
 */

export interface SyncedRecordBase {
  id: string;
  updatedAt: number;
  deletedAt?: number;
}

export interface RemoteSettingsEnvelope {
  schemaVersion: 1;
  updatedAt: number;
  deviceId: string;
  settings: Record<string, unknown>;
}

export interface RemoteListEnvelope<T extends SyncedRecordBase> {
  schemaVersion: 1;
  updatedAt: number;
  items: T[];
}

export interface PortableAudiobookMeta {
  schemaVersion: 1;
  title?: string;
  narrator?: string;
  layoutKind?: PairedAudiobook['layoutKind'];
  files: {
    id: string;
    name: string;
    relativePath?: string;
    duration: number;
    discNumber?: number;
    trackNumber?: number;
  }[];
  chapters: AudiobookChapter[];
  mappings: AudiobookChapterMapping[];
  updatedAt: number;
}

/**
 * LWW union merge for timestamped record arrays (bookshelves, vocabulary, etc.).
 */
export const mergeLWWRecords = <T extends SyncedRecordBase>(local: T[], remote: T[]): T[] => {
  const byId = new Map<string, T>();
  for (const item of [...local, ...remote]) {
    const existing = byId.get(item.id);
    if (!existing) {
      byId.set(item.id, item);
      continue;
    }
    const existingClock = Math.max(existing.updatedAt ?? 0, existing.deletedAt ?? 0);
    const nextClock = Math.max(item.updatedAt ?? 0, item.deletedAt ?? 0);
    if (nextClock >= existingClock) {
      byId.set(item.id, item);
    }
  }
  return [...byId.values()].sort((a, b) => a.id.localeCompare(b.id));
};

export const exportPortableAudiobookMeta = (
  association: PairedAudiobook,
): PortableAudiobookMeta => ({
  schemaVersion: 1,
  ...(association.title ? { title: association.title } : {}),
  ...(association.narrator ? { narrator: association.narrator } : {}),
  ...(association.layoutKind ? { layoutKind: association.layoutKind } : {}),
  // Never leak device-local absolute paths into cloud metadata.
  files: association.files.map((f) => ({
    id: f.id,
    name: f.name,
    ...(f.relativePath ? { relativePath: f.relativePath } : {}),
    duration: f.duration,
    ...(f.discNumber ? { discNumber: f.discNumber } : {}),
    ...(f.trackNumber ? { trackNumber: f.trackNumber } : {}),
  })),
  chapters: association.chapters,
  mappings: association.mappings,
  updatedAt: association.createdAt || Date.now(),
});

const readJson = async <T>(provider: FileSyncProvider, path: string): Promise<T | null> => {
  const raw = await provider.readText(path);
  if (!raw) return null;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
};

export const syncSettingsSnapshot = async (
  provider: FileSyncProvider,
  localSettings: Record<string, unknown>,
  localUpdatedAt: number,
  deviceId: string,
): Promise<{ applied: boolean; settings: Record<string, unknown>; updatedAt: number }> => {
  const path = `${buildBasePath(provider.rootPath)}/${SYNC_SETTINGS_FILE}`;
  const remote = await readJson<RemoteSettingsEnvelope>(provider, path);
  if (remote && remote.schemaVersion === 1 && remote.updatedAt > localUpdatedAt) {
    return { applied: true, settings: remote.settings, updatedAt: remote.updatedAt };
  }
  const envelope: RemoteSettingsEnvelope = {
    schemaVersion: 1,
    updatedAt: localUpdatedAt || Date.now(),
    deviceId,
    settings: localSettings,
  };
  await provider.writeText(path, JSON.stringify(envelope, null, 2));
  return { applied: false, settings: localSettings, updatedAt: envelope.updatedAt };
};

const syncListFile = async <T extends SyncedRecordBase>(
  provider: FileSyncProvider,
  filename: string,
  localItems: T[],
): Promise<{ merged: T[]; pushed: boolean }> => {
  const path = `${buildBasePath(provider.rootPath)}/${filename}`;
  const remote = await readJson<RemoteListEnvelope<T>>(provider, path);
  const remoteItems =
    remote?.schemaVersion === 1 && Array.isArray(remote.items) ? remote.items : [];
  const merged = mergeLWWRecords(localItems, remoteItems);
  const remoteJson = JSON.stringify(remoteItems);
  const mergedJson = JSON.stringify(merged);
  const pushed = remoteJson !== mergedJson;
  if (pushed) {
    const envelope: RemoteListEnvelope<T> = {
      schemaVersion: 1,
      updatedAt: Date.now(),
      items: merged,
    };
    await provider.writeText(path, JSON.stringify(envelope));
  }
  return { merged, pushed };
};

export const syncBookshelves = <T extends SyncedRecordBase>(
  provider: FileSyncProvider,
  localItems: T[],
) => syncListFile(provider, SYNC_BOOKSHELVES_FILE, localItems);

export const syncVocabulary = <T extends SyncedRecordBase>(
  provider: FileSyncProvider,
  localItems: T[],
) => syncListFile(provider, SYNC_VOCABULARY_FILE, localItems);

/**
 * Per-device stats files (`Readest/stats/<deviceId>.json`) eliminate write
 * conflicts completely when multiple devices record reading sessions offline.
 */
export const syncDeviceStats = async <T extends SyncedRecordBase>(
  provider: FileSyncProvider,
  deviceId: string,
  localDeviceRecords: T[],
): Promise<T[]> => {
  const dir = `${buildBasePath(provider.rootPath)}/${SYNC_STATS_DIR}`;
  await provider.ensureDir([dir]);
  const ownPath = `${dir}/${encodeURIComponent(deviceId)}.json`;
  const envelope: RemoteListEnvelope<T> = {
    schemaVersion: 1,
    updatedAt: Date.now(),
    items: localDeviceRecords,
  };
  await provider.writeText(ownPath, JSON.stringify(envelope));

  const entries = await provider.list(dir);
  let merged = [...localDeviceRecords];
  for (const entry of entries) {
    if (entry.isDirectory || !entry.name.endsWith('.json')) continue;
    const peer = await readJson<RemoteListEnvelope<T>>(provider, entry.path);
    if (peer?.schemaVersion === 1 && Array.isArray(peer.items)) {
      merged = mergeLWWRecords(merged, peer.items);
    }
  }
  return merged;
};

export const pushPortableAudiobookMeta = async (
  provider: FileSyncProvider,
  bookHash: string,
  association: PairedAudiobook,
): Promise<void> => {
  const path = `${buildBasePath(provider.rootPath)}/${SYNC_BOOKS_DIR}/${bookHash}/${SYNC_BOOK_AUDIOBOOK_META_FILE}`;
  await provider.writeText(path, JSON.stringify(exportPortableAudiobookMeta(association), null, 2));
};

export const pullPortableAudiobookMeta = (
  provider: FileSyncProvider,
  bookHash: string,
): Promise<PortableAudiobookMeta | null> => {
  const path = `${buildBasePath(provider.rootPath)}/${SYNC_BOOKS_DIR}/${bookHash}/${SYNC_BOOK_AUDIOBOOK_META_FILE}`;
  return readJson<PortableAudiobookMeta>(provider, path);
};

export const pushBookAlignment = async (
  provider: FileSyncProvider,
  bookHash: string,
  filename: string,
  alignment: AlignmentFile,
): Promise<void> => {
  const dir = `${buildBasePath(provider.rootPath)}/${SYNC_BOOKS_DIR}/${bookHash}/${SYNC_BOOK_ALIGNMENTS_DIR}`;
  await provider.ensureDir([dir]);
  await provider.writeText(`${dir}/${filename}`, JSON.stringify(alignment));
};

export const pullBookAlignments = async (
  provider: FileSyncProvider,
  bookHash: string,
): Promise<Map<string, AlignmentFile>> => {
  const dir = `${buildBasePath(provider.rootPath)}/${SYNC_BOOKS_DIR}/${bookHash}/${SYNC_BOOK_ALIGNMENTS_DIR}`;
  const entries = await provider.list(dir);
  const out = new Map<string, AlignmentFile>();
  for (const entry of entries) {
    if (entry.isDirectory || !entry.name.endsWith('.json')) continue;
    const parsed = await readJson<AlignmentFile>(provider, entry.path);
    if (parsed?.schemaVersion === 1 && Array.isArray(parsed.segments)) {
      out.set(parsed.sectionKey, parsed);
    }
  }
  return out;
};
