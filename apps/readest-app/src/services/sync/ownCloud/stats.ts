import { SyncClient, type StatBookRecord, type StatPageRecord } from '@/libs/sync';
import { DeviceTable, type OwnCloudEnv } from './deviceTable';
import { isOwnCloudActive } from './owner';

export type StatsClient = Pick<SyncClient, 'pushChanges' | 'pullChanges'>;

type StatRow = StatBookRecord | StatPageRecord;
const isPage = (row: StatRow): row is StatPageRecord => 'start_time' in row;

const BOOKS_PART = 'books';
const VERSIONS_KEY = 'readest_own_cloud_stats_versions_v1';

const loadVersions = (): Map<string, string> => {
  try {
    return new Map(JSON.parse(localStorage.getItem(VERSIONS_KEY) ?? '[]'));
  } catch {
    return new Map();
  }
};

/** Kept a file per month, so that a day's reading doesn't upload years of it. */
export const createStatsTable = (getEnv?: () => Promise<OwnCloudEnv>) =>
  new DeviceTable<StatRow>(
    {
      name: 'stats',
      keyOf: (row) =>
        isPage(row) ? `${row.book_hash}/${row.page}/${row.start_time}` : row.book_hash,
      merge: (a, b) => {
        if (isPage(a) && isPage(b)) {
          return { ...a, ...b, duration: Math.max(a.duration, b.duration) };
        }
        const deleted = [(a as StatBookRecord).deleted_at, (b as StatBookRecord).deleted_at];
        return {
          ...a,
          ...b,
          deleted_at: deleted
            .filter((at) => !!at)
            .sort()
            .at(-1),
        } as StatRow;
      },
      partOf: (row) =>
        isPage(row) ? new Date(row.start_time * 1000).toISOString().slice(0, 7) : BOOKS_PART,
    },
    getEnv,
  );

/** Reading statistics in the user's own cloud, for one pull or push of them. */
export const createOwnCloudStatsClient = (table: DeviceTable<StatRow>): StatsClient => {
  let versions: Map<string, string> | null = null;
  // Read, but not yet known to be saved here.
  let unconfirmed: { at: number; versions: [string, string][] } | null = null;

  return {
    pushChanges: async ({ statBooks = [], statPages = [] }) => {
      await table.push([...statBooks, ...statPages]);
      return { books: null, notes: null, configs: null };
    },

    pullChanges: async (since) => {
      // With nothing here yet, everything is new.
      versions = since === 0 ? new Map() : (versions ?? loadVersions());
      // The next page is asked for once this one is saved.
      if (unconfirmed && since >= unconfirmed.at) {
        for (const [path, version] of unconfirmed.versions) versions.set(path, version);
        localStorage.setItem(VERSIONS_KEY, JSON.stringify([...versions]));
      }
      const files = await table.readOthers(versions);
      // Books are read each time: the deletions among them apply to every month.
      const books = table.mergeRows(
        files.filter(({ part }) => part === BOOKS_PART).flatMap(({ rows }) => rows),
        await table.readOwn(BOOKS_PART),
      ) as StatBookRecord[];
      const deletedAt = new Map(
        books.flatMap((b) => (b.deleted_at ? [[b.book_hash, Date.parse(b.deleted_at)]] : [])),
      );
      const months = files.filter(({ part }) => part !== BOOKS_PART);
      const pages = (table.mergeRows(...months.map(({ rows }) => rows)) as StatPageRecord[]).filter(
        ({ book_hash, start_time }) =>
          start_time >= Math.ceil((deletedAt.get(book_hash) ?? 0) / 1000),
      );
      const at = Math.max(Date.now(), since + 1);
      // A file that may still change unseen is read again next time, not now.
      const isRepeat = !!unconfirmed && months.every(({ version }) => !version);
      unconfirmed = {
        at,
        versions: months.flatMap(({ path, version }) => (version ? [[path, version]] : [])),
      };
      return {
        books: null,
        notes: null,
        configs: null,
        statBooks: isRepeat
          ? []
          : books.map((b) => ({ ...b, deleted_at_ms: deletedAt.get(b.book_hash) })),
        statPages: isRepeat ? [] : pages.map((page) => ({ ...page, updated_at_ms: at })),
      };
    },
  };
};

const statsTable = createStatsTable();

/** Where statistics sync: Readest Cloud when signed in, else the user's own cloud, if any. */
export const getStatsClient = (signedIn: boolean): StatsClient | null => {
  if (signedIn) return new SyncClient();
  return isOwnCloudActive() ? createOwnCloudStatsClient(statsTable) : null;
};
