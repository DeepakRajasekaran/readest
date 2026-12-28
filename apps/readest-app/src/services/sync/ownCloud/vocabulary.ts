import { mergeEntries } from '@/services/vocabulary/entry';
import type { VocabularySyncDeps } from '@/services/vocabulary/vocabularySync';
import {
  entryToRow,
  rowToEntry,
  validateRow,
  type VocabularyRow,
} from '@/services/vocabulary/wire';
import { OWN_CLOUD_USER_ID } from '@/types/replica';
import { DeviceTable, type OwnCloudEnv } from './deviceTable';

/** Saved words in the user's own cloud. */
export const createOwnCloudVocabulary = (getEnv?: () => Promise<OwnCloudEnv>) => {
  const table = new DeviceTable<VocabularyRow>(
    {
      name: 'vocabulary',
      keyOf: ({ id }) => id,
      merge: (a, b) => ({
        ...entryToRow(mergeEntries(rowToEntry(a), rowToEntry(b))),
        updated_at: b.updated_at,
      }),
    },
    getEnv,
  );
  const versions = new Map<string, string>();

  /** For one round of sync. */
  return (cursor: Pick<VocabularySyncDeps, 'getCursor' | 'setCursor'>): VocabularySyncDeps => {
    let isRead = false;
    return {
      ...cursor,
      userId: OWN_CLOUD_USER_ID,
      pull: async (since) => {
        // All that is new comes at once: there is no next page.
        if (isRead) return [];
        isRead = true;
        if (!since) versions.clear();
        const files = await table.readOthers(versions);
        for (const { path, version } of files) versions.set(path, version);
        const rows = files.flatMap((file) => file.rows).filter((row) => !validateRow(row));
        const updated_at = new Date().toISOString();
        return table.mergeRows(rows).map((row) => ({ ...row, updated_at }));
      },
      push: async (rows) => {
        await table.push(rows);
        return { rows: [], rejected: [] };
      },
    };
  };
};
