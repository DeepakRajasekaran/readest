// @vitest-environment node
import { describe, expect, test } from 'vitest';
import {
  exportPortableAudiobookMeta,
  mergeLWWRecords,
  pullBookAlignments,
  pushBookAlignment,
  syncBookshelves,
  syncDeviceStats,
  syncSettingsSnapshot,
  syncVocabulary,
} from '@/services/sync/file/extendedData';
import { getOrCreateFileSyncSalt } from '@/services/sync/file/saltStore';
import type { FileSyncProvider } from '@/services/sync/file/provider';

const createMemoryProvider = (): FileSyncProvider => {
  const texts = new Map<string, string>();
  const bins = new Map<string, ArrayBuffer>();
  return {
    rootPath: '/',
    async readText(path) {
      return texts.get(path) ?? null;
    },
    async readBinary(path) {
      return bins.get(path) ?? null;
    },
    async head(path) {
      const value = texts.get(path);
      return value !== undefined ? { size: value.length } : null;
    },
    async list(path) {
      const prefix = path.endsWith('/') ? path : `${path}/`;
      const out = [];
      for (const [k, v] of texts.entries()) {
        if (!k.startsWith(prefix)) continue;
        const rest = k.slice(prefix.length);
        if (rest.includes('/')) continue;
        out.push({ name: rest, path: k, isDirectory: false, size: v.length });
      }
      return out;
    },
    async writeText(path, body) {
      texts.set(path, body);
    },
    async writeBinary(path, body) {
      bins.set(path, body);
    },
    async ensureDir() {},
    async deleteDir(path) {
      for (const k of [...texts.keys()]) {
        if (k === path || k.startsWith(`${path}/`)) texts.delete(k);
      }
    },
  };
};

describe('BYO-cloud extended data sync', () => {
  test('merges LWW records by updatedAt/deletedAt clock', () => {
    const merged = mergeLWWRecords(
      [
        { id: 'a', updatedAt: 10, label: 'old' } as never,
        { id: 'b', updatedAt: 20, label: 'local' } as never,
      ],
      [
        { id: 'a', updatedAt: 30, label: 'new' } as never,
        { id: 'c', updatedAt: 15, label: 'remote' } as never,
      ],
    );
    expect(merged).toEqual([
      { id: 'a', updatedAt: 30, label: 'new' },
      { id: 'b', updatedAt: 20, label: 'local' },
      { id: 'c', updatedAt: 15, label: 'remote' },
    ]);
  });

  test('syncs settings, bookshelves, vocabulary, and conflict-free per-device stats', async () => {
    const provider = createMemoryProvider();

    const first = await syncSettingsSnapshot(provider, { theme: 'sepia' }, 100, 'dev-a');
    expect(first.applied).toBe(false);
    const second = await syncSettingsSnapshot(provider, { theme: 'light' }, 50, 'dev-b');
    expect(second.applied).toBe(true);
    expect(second.settings).toEqual({ theme: 'sepia' });

    await syncBookshelves(provider, [{ id: 's1', updatedAt: 10 }]);
    const shelves = await syncBookshelves(provider, [{ id: 's2', updatedAt: 12 }]);
    expect(shelves.merged.map((s) => s.id)).toEqual(['s1', 's2']);

    await syncVocabulary(provider, [{ id: 'w1', updatedAt: 10 }]);
    const vocab = await syncVocabulary(provider, [{ id: 'w2', updatedAt: 20 }]);
    expect(vocab.merged.map((v) => v.id)).toEqual(['w1', 'w2']);

    await syncDeviceStats(provider, 'dev-a', [{ id: 'r1', updatedAt: 1 }]);
    const allStats = await syncDeviceStats(provider, 'dev-b', [{ id: 'r2', updatedAt: 2 }]);
    expect(allStats.map((r) => r.id)).toEqual(['r1', 'r2']);
  });

  test('exports portable audiobook metadata without absolute paths and syncs alignments', async () => {
    const provider = createMemoryProvider();
    const meta = exportPortableAudiobookMeta({
      version: 1,
      title: 'Sample',
      storageMode: 'linked',
      rootFolder: '/home/user/Audiobooks/Sample',
      layoutKind: 'flat-multi',
      files: [
        {
          id: 'f1',
          name: '01.mp3',
          path: '/home/user/Audiobooks/Sample/01.mp3',
          relativePath: '01.mp3',
          duration: 120,
          linked: true,
        },
      ],
      chapters: [{ id: 'f1:0', fileId: 'f1', label: 'Ch 1', start: 0, end: 120 }],
      mappings: [{ ebookChapterId: 'c1', audioChapterId: 'f1:0' }],
      createdAt: 1000,
    });
    expect(JSON.stringify(meta)).not.toContain('/home/user');

    await pushBookAlignment(provider, 'hash1', 'ch1.json', {
      schemaVersion: 1,
      sectionKey: 'ch1.xhtml',
      bookHash: 'hash1',
      source: 'whisper-local',
      matchedRatio: 0.96,
      spans: [],
      segments: [],
      updatedAt: 123,
    });
    const pulled = await pullBookAlignments(provider, 'hash1');
    expect(pulled.get('ch1.xhtml')?.source).toBe('whisper-local');
  });

  test('creates and reuses standalone BYO-cloud crypto salt', async () => {
    const provider = createMemoryProvider();
    const created = await getOrCreateFileSyncSalt(provider);
    const reused = await getOrCreateFileSyncSalt(provider);
    expect(reused.saltBase64).toBe(created.saltBase64);
    expect(reused.kdf).toBe('pbkdf2-600k-sha256');
  });
});
