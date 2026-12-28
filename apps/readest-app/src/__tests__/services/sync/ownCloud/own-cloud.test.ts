// @vitest-environment jsdom
import { beforeEach, describe, expect, test, vi } from 'vitest';
import { HlcGenerator, removeReplica, setField } from '@/libs/crdt';
import type { FileSyncProvider } from '@/services/sync/file/provider';
import type { OwnCloudBackend, OwnCloudEnv } from '@/services/sync/ownCloud/deviceTable';
import { createOwnCloudReplicaClient } from '@/services/sync/ownCloud/replicaClient';
import { createOwnCloudStatsClient, createStatsTable } from '@/services/sync/ownCloud/stats';
import { createOwnCloudVocabulary } from '@/services/sync/ownCloud/vocabulary';
import type { VocabularyRow } from '@/services/vocabulary/wire';
import type { ReplicaRow } from '@/types/replica';

// Old enough that a listed time identifies a file's content.
const LONG_AGO = Date.now() - 3_600_000;

const createCloud = () => {
  const files = new Map<string, { body: string; at: number }>();
  let clock = LONG_AGO;
  let isDown = false;
  const guard = () => {
    if (isDown) throw new Error('offline');
  };
  const provider = {
    rootPath: '/',
    list: vi.fn(async (dir: string) => {
      guard();
      return [...files].flatMap(([path, { body, at }]) =>
        path.startsWith(`${dir}/`)
          ? [
              {
                name: path.slice(dir.length + 1),
                path,
                isDirectory: false,
                size: body.length,
                lastModified: new Date(at).toISOString(),
              },
            ]
          : [],
      );
    }),
    readText: vi.fn(async (path: string) => {
      guard();
      return files.get(path)?.body ?? null;
    }),
    writeText: vi.fn(async (path: string, body: string) => {
      guard();
      files.set(path, { body, at: (clock += 1000) });
    }),
    ensureDir: vi.fn(async () => guard()),
  };
  return {
    files,
    provider,
    setDown: (down: boolean) => {
      isDown = down;
    },
  };
};
type Cloud = ReturnType<typeof createCloud>;

const createDevice = (deviceId: string, clouds: Cloud[], roles: Partial<OwnCloudBackend> = {}) => {
  const local = new Map<string, string>();
  const env: OwnCloudEnv = {
    deviceId,
    storage: {
      createDir: async () => {},
      readDirectory: async (dir) =>
        [...local.keys()]
          .filter((path) => path.startsWith(`${dir}/`))
          .map((path) => ({ path: path.slice(dir.length + 1), size: 0 })),
      readFile: async (path) => {
        const body = local.get(path);
        if (body === undefined) throw new Error('missing');
        return body;
      },
      writeFile: async (path, _base, body) => {
        local.set(path, body as string);
      },
    },
    backends: clouds.map(({ provider }, i) => ({
      id: `cloud-${i}`,
      provider: provider as unknown as FileSyncProvider,
      canPull: true,
      canPush: true,
      ...roles,
    })),
  };
  return async () => env;
};

const settle = () => new Promise((resolve) => setTimeout(resolve, 20));

let cloud: Cloud;
beforeEach(() => {
  localStorage.clear();
  cloud = createCloud();
});

describe('records in the own cloud', () => {
  const clocks = { a: new HlcGenerator('a'), b: new HlcGenerator('b') };
  const row = (device: 'a' | 'b', fields: Record<string, unknown>, kind = 'settings') => {
    let fields_jsonb = {};
    let t = clocks[device].next();
    for (const [key, value] of Object.entries(fields)) {
      t = clocks[device].next();
      fields_jsonb = setField(fields_jsonb, key, value, t, device);
    }
    return {
      user_id: 'own-cloud',
      kind,
      replica_id: 'singleton',
      fields_jsonb,
      manifest_jsonb: null,
      deleted_at_ts: null,
      reincarnation: null,
      updated_at_ts: t,
      schema_version: 1,
    } as ReplicaRow;
  };
  const values = (rows: ReplicaRow[]) =>
    rows.map(({ fields_jsonb }) =>
      Object.fromEntries(Object.entries(fields_jsonb).map(([key, { v }]) => [key, v])),
    );

  test('two devices changing different settings at once both keep their change', async () => {
    const a = createOwnCloudReplicaClient(createDevice('a', [cloud]));
    const b = createOwnCloudReplicaClient(createDevice('b', [cloud]));
    await Promise.all([a.push([row('a', { theme: 'dark' })]), b.push([row('b', { font: 20 })])]);
    await settle();

    expect(values(await a.pull('settings', null))).toEqual([{ theme: 'dark', font: 20 }]);
    expect(values(await b.pull('settings', null))).toEqual([{ theme: 'dark', font: 20 }]);
    expect([...cloud.files.keys()].sort()).toEqual([
      '/Readest/devices/replicas/a.all.json',
      '/Readest/devices/replicas/b.all.json',
    ]);
  });

  test('a later pull brings only what is new, also when it was changed long ago', async () => {
    const a = createOwnCloudReplicaClient(createDevice('a', [cloud]));
    const b = createOwnCloudReplicaClient(createDevice('b', [cloud]));
    const changedOffline = row('b', { font: 20 });
    await a.push([row('a', { theme: 'dark' })]);
    const [latest] = await a.pull('settings', null);
    expect(await a.pull('settings', latest!.updated_at_ts)).toEqual([]);

    await b.push([changedOffline]);
    await settle();
    expect(values(await a.pull('settings', latest!.updated_at_ts))).toEqual([
      { theme: 'dark', font: 20 },
    ]);
  });

  test('a change made while the cloud is out of reach goes with the next sync', async () => {
    const a = createOwnCloudReplicaClient(createDevice('a', [cloud]));
    const b = createOwnCloudReplicaClient(createDevice('b', [cloud]));
    cloud.setDown(true);
    await a.push([row('a', { theme: 'dark' })]);
    await settle();
    await expect(b.pull('settings', null)).rejects.toThrow('offline');

    cloud.setDown(false);
    await a.pull('settings', null);
    await settle();
    expect(values(await b.pull('settings', null))).toEqual([{ theme: 'dark' }]);
  });

  test('a cloud added later gets everything, and one that fails does not stop the other', async () => {
    const second = createCloud();
    second.setDown(true);
    const a = createOwnCloudReplicaClient(createDevice('a', [second, cloud]));
    await a.push([row('a', { theme: 'dark' })]);
    await settle();
    expect(cloud.files.size).toBe(1);

    second.setDown(false);
    await a.pull('settings', null);
    await settle();
    expect(second.files.size).toBe(1);
  });

  test('a deleted record is deleted on the other device', async () => {
    const a = createOwnCloudReplicaClient(createDevice('a', [cloud]));
    const b = createOwnCloudReplicaClient(createDevice('b', [cloud]));
    const catalog = row('a', { name: 'Catalog' }, 'opds_catalog');
    await a.push([catalog]);
    await settle();
    clocks.b.observe(catalog.updated_at_ts);
    await b.push([removeReplica({ ...catalog, fields_jsonb: {} }, clocks.b.next())]);
    await settle();
    expect((await a.pull('opds_catalog', null))[0]!.deleted_at_ts).toBeTruthy();
  });

  test('an unchanged file is neither uploaded nor read again', async () => {
    const a = createOwnCloudReplicaClient(createDevice('a', [cloud]));
    const b = createOwnCloudReplicaClient(createDevice('b', [cloud]));
    await a.push([row('a', { theme: 'dark' })]);
    await settle();
    await b.pull('settings', null);
    await b.pull('settings', null);
    await a.pull('settings', null);
    await settle();
    expect(cloud.provider.writeText).toHaveBeenCalledTimes(1);
    expect(cloud.provider.readText).toHaveBeenCalledTimes(1);
  });

  test('a backend set to only receive gets nothing from this device', async () => {
    const a = createOwnCloudReplicaClient(createDevice('a', [cloud], { canPush: false }));
    await a.push([row('a', { theme: 'dark' })]);
    await settle();
    expect(cloud.files.size).toBe(0);
  });
});

describe('statistics in the own cloud', () => {
  const page = (start_time: number, duration = 30) => ({
    book_hash: 'h',
    page: 1,
    start_time,
    duration,
    total_pages: 10,
  });
  const book = { book_hash: 'h', title: 'Book', authors: 'Author' };
  const JANUARY = Date.UTC(2026, 0, 15) / 1000;
  const MARCH = Date.UTC(2026, 2, 15) / 1000;
  const client = (device: string) =>
    createOwnCloudStatsClient(createStatsTable(createDevice(device, [cloud])));

  test('reading on one device is counted on the other, once', async () => {
    await client('a').pushChanges({ statBooks: [book], statPages: [page(JANUARY), page(MARCH)] });
    await settle();
    expect([...cloud.files.keys()].sort()).toEqual([
      '/Readest/devices/stats/a.2026-01.json',
      '/Readest/devices/stats/a.2026-03.json',
      '/Readest/devices/stats/a.books.json',
    ]);

    const b = client('b');
    const first = await b.pullChanges(0, 'stats');
    expect(first.statPages!.map(({ start_time }) => start_time)).toEqual([JANUARY, MARCH]);
    expect(first.statBooks).toEqual([expect.objectContaining(book)]);
    const saved = first.statPages![0]!.updated_at_ms!;
    expect((await b.pullChanges(saved, 'stats')).statPages).toEqual([]);
    // Nor after the app was restarted.
    expect((await client('b').pullChanges(saved, 'stats')).statPages).toEqual([]);
  });

  test('what could not be saved comes again', async () => {
    await client('a').pushChanges({ statBooks: [book], statPages: [page(MARCH)] });
    await settle();
    expect((await client('b').pullChanges(5, 'stats')).statPages).toHaveLength(1);
    expect((await client('b').pullChanges(5, 'stats')).statPages).toHaveLength(1);
  });

  test('statistics deleted on one device stay deleted', async () => {
    await client('a').pushChanges({ statBooks: [book], statPages: [page(JANUARY), page(MARCH)] });
    await client('b').pushChanges({
      statBooks: [{ ...book, deleted_at: new Date((MARCH - 5) * 1000).toISOString() }],
    });
    await settle();
    const pulled = await client('c').pullChanges(0, 'stats');
    expect(pulled.statPages!.map(({ start_time }) => start_time)).toEqual([MARCH]);
    expect(pulled.statBooks![0]!.deleted_at_ms).toBe((MARCH - 5) * 1000);
  });
});

describe('vocabulary in the own cloud', () => {
  const word = (key: string, patch: Partial<VocabularyRow> = {}): VocabularyRow => ({
    id: `en:${key}`,
    lang: 'en',
    word_key: key,
    word: key,
    state: 'learning',
    hint: null,
    occurrences: [],
    created_at: 1,
    modified_at: 1,
    deleted_at: null,
    ...patch,
  });
  const cursor = { getCursor: () => null, setCursor: () => {} };

  test('a word saved on one device comes to the other, with its latest state', async () => {
    const a = createOwnCloudVocabulary(createDevice('a', [cloud]));
    const b = createOwnCloudVocabulary(createDevice('b', [cloud]));
    await a(cursor).push([word('cat'), word('dog')]);
    await a(cursor).push([word('dog', { state: 'mastered', modified_at: 5 })]);
    await settle();
    const deps = b(cursor);
    const rows = await deps.pull(null, 1000);
    expect(rows.map(({ id, state }) => [id, state])).toEqual([
      ['en:cat', 'learning'],
      ['en:dog', 'mastered'],
    ]);
    expect(await deps.pull({ ts: rows[1]!.updated_at!, id: 'en:dog' }, 1000)).toEqual([]);
  });
});
