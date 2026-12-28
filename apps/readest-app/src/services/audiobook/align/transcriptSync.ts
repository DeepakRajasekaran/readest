import { pullBookData, pushBookData, type BookDataKind } from '@/services/sync/bookData/engine';
import { SYNC_BOOK_TRANSCRIPTS_DIR } from '@/services/sync/file/layout';
import type { AudiobookFile } from '@/types/book';
import type { AppService } from '@/types/system';
import {
  isWholeTranscript,
  loadTranscript,
  saveTranscript,
  transcriptName,
} from './alignmentStore';

// Transcribing takes long, and a phone can't do it at all. So what one device
// heard syncs with Book Data to the others, once a file is heard to its end.
const createKind = (
  appService: AppService,
  bookHash: string,
  files: AudiobookFile[],
): BookDataKind => {
  const byName = new Map(files.map((file) => [transcriptName(file), file]));
  const isWhole = async (name: string) => {
    const file = byName.get(name);
    return !!file && isWholeTranscript(await loadTranscript(appService, bookHash, file));
  };
  return {
    id: SYNC_BOOK_TRANSCRIPTS_DIR,
    listLocal: async () => {
      const names = [...byName.keys()];
      const whole = await Promise.all(names.map(isWhole));
      return names.filter((_, i) => whole[i]);
    },
    filesOf: (name) => [name],
    contentTypeOf: () => 'application/json',
    readLocal: async (name) => {
      const { words, covered } = await loadTranscript(appService, bookHash, byName.get(name)!);
      return new TextEncoder().encode(JSON.stringify({ words, covered })).buffer as ArrayBuffer;
    },
    unitOf: (name) => (byName.has(name) ? name : null),
    hasLocal: isWhole,
    importUnit: async (name, read) => {
      const file = byName.get(name)!;
      const body = await read(name);
      if (!body) return false;
      const { words, covered } = JSON.parse(new TextDecoder().decode(body));
      if (!Array.isArray(words) || !Array.isArray(covered)) return false;
      const track = { audioHref: file.path, duration: file.duration, words, covered };
      await saveTranscript(appService, bookHash, file, track);
      return true;
    },
  };
};

const run = async (
  sync: typeof pullBookData | typeof pushBookData,
  appService: AppService,
  bookHash: string,
  files: AudiobookFile[],
): Promise<number> => {
  try {
    // Loaded on use: the providers stay out of the reader's module graph.
    const { getBookDataDestinations } = await import('@/services/sync/bookData/destinationsFor');
    const destinations = await getBookDataDestinations(appService, bookHash);
    if (destinations.length)
      return await sync(createKind(appService, bookHash, files), bookHash, destinations);
  } catch (error) {
    console.warn('[audiobook] transcript sync failed', error);
  }
  return 0;
};

/** Fetches what other devices heard of the recording. How many files came; never throws. */
export const pullTranscripts = (appService: AppService, bookHash: string, files: AudiobookFile[]) =>
  run(pullBookData, appService, bookHash, files);

/** Shares what this device heard of it. Never throws. */
export const pushTranscripts = (appService: AppService, bookHash: string, files: AudiobookFile[]) =>
  run(pushBookData, appService, bookHash, files);
