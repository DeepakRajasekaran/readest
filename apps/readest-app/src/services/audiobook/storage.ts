import type { ParsedAudiobookFile } from './metadata';
import type {
  AudiobookChapter,
  AudiobookChapterMapping,
  AudiobookFile,
  AudiobookLayoutKind,
  AudiobookSidecar,
  PairedAudiobook,
} from '@/types/book';
import type { AppService } from '@/types/system';
import { makeSafeFilename } from '@/utils/misc';

export type AudiobookStorage = Pick<
  AppService,
  'createDir' | 'copyFile' | 'writeFile' | 'deleteFile' | 'deleteDir'
>;

export interface AudiobookImportFile {
  file: File;
  sourcePath?: string;
  relativePath?: string;
  metadata: ParsedAudiobookFile;
}

export interface AudiobookPersistOptions {
  storageMode?: 'copied' | 'linked';
  rootFolder?: string;
  layoutKind?: AudiobookLayoutKind;
  sidecars?: AudiobookSidecar[];
}

export const getAudiobookDirectory = (bookHash: string): string => `${bookHash}/audiobook`;

export const isAudiobookFilePath = (bookHash: string, path: string): boolean => {
  const prefix = `${getAudiobookDirectory(bookHash)}/`;
  const filename = path.startsWith(prefix) ? path.slice(prefix.length) : '';
  return (
    filename.length > 0 &&
    filename !== '.' &&
    filename !== '..' &&
    !filename.includes('/') &&
    !filename.includes('\\')
  );
};

export const getAudiobookAlignmentsDirectory = (bookHash: string): string =>
  `${getAudiobookDirectory(bookHash)}/alignments`;

export const getAudiobookTranscriptsDirectory = (bookHash: string): string =>
  `${getAudiobookDirectory(bookHash)}/transcripts`;

const deleteAudiobookFiles = async (
  storage: AudiobookStorage,
  bookHash: string,
  files: AudiobookFile[],
): Promise<void> => {
  for (const file of files) {
    // Never delete in-place user files outside the app's Books directory.
    if (file.linked) continue;
    if (isAudiobookFilePath(bookHash, file.path)) {
      await storage.deleteFile(file.path, 'Books');
    }
  }
};

export const importPairedAudiobook = async (
  storage: AudiobookStorage,
  bookHash: string,
  mappings: AudiobookChapterMapping[],
  importFiles: AudiobookImportFile[],
  previous?: PairedAudiobook,
  options: AudiobookPersistOptions = {},
): Promise<PairedAudiobook> => {
  const linkInPlace =
    options.storageMode === 'linked' && importFiles.every((item) => Boolean(item.sourcePath));
  const createdAt = Math.max(Date.now(), (previous?.createdAt ?? 0) + 1);
  const files: AudiobookFile[] = [];
  const createdPaths: string[] = [];

  if (linkInPlace) {
    for (const { sourcePath, relativePath, metadata } of importFiles) {
      files.push({
        id: metadata.id,
        name: metadata.name,
        path: sourcePath!,
        duration: metadata.duration,
        linked: true,
        ...(relativePath ? { relativePath } : {}),
        ...(metadata.discNumber ? { discNumber: metadata.discNumber } : {}),
        ...(metadata.trackNumber ? { trackNumber: metadata.trackNumber } : {}),
        ...(metadata.codec ? { codec: metadata.codec } : {}),
      });
    }
  } else {
    const directory = getAudiobookDirectory(bookHash);
    await storage.createDir(directory, 'Books', true);
    try {
      for (const { file, sourcePath, relativePath, metadata } of importFiles) {
        const filename = `${createdAt}-${metadata.id}-${makeSafeFilename(metadata.name)}`;
        const path = `${directory}/${filename}`;
        createdPaths.push(path);
        if (sourcePath) {
          await storage.copyFile(sourcePath, 'None', path, 'Books');
        } else {
          await storage.writeFile(path, 'Books', file);
        }
        files.push({
          id: metadata.id,
          name: metadata.name,
          path,
          duration: metadata.duration,
          ...(relativePath ? { relativePath } : {}),
          ...(metadata.discNumber ? { discNumber: metadata.discNumber } : {}),
          ...(metadata.trackNumber ? { trackNumber: metadata.trackNumber } : {}),
          ...(metadata.codec ? { codec: metadata.codec } : {}),
        });
      }
    } catch (error) {
      await Promise.allSettled(createdPaths.map((path) => storage.deleteFile(path, 'Books')));
      throw error;
    }
  }

  const title = importFiles.find(({ metadata }) => metadata.title)?.metadata.title;
  const narrator = importFiles.find(({ metadata }) => metadata.narrator)?.metadata.narrator;
  return {
    version: 1,
    ...(title ? { title } : {}),
    ...(narrator ? { narrator } : {}),
    storageMode: linkInPlace ? 'linked' : 'copied',
    ...(options.rootFolder ? { rootFolder: options.rootFolder } : {}),
    ...(options.layoutKind ? { layoutKind: options.layoutKind } : {}),
    ...(options.sidecars?.length ? { sidecars: options.sidecars } : {}),
    files,
    chapters: importFiles.flatMap(({ metadata }) => metadata.chapters),
    mappings,
    createdAt,
  };
};

export const replacePairedAudiobook = async (
  storage: AudiobookStorage,
  bookHash: string,
  mappings: AudiobookChapterMapping[],
  importFiles: AudiobookImportFile[],
  previous: PairedAudiobook | undefined,
  persist: (association: PairedAudiobook) => Promise<void>,
  options: AudiobookPersistOptions = {},
): Promise<PairedAudiobook> => {
  const association = await importPairedAudiobook(
    storage,
    bookHash,
    mappings,
    importFiles,
    previous,
    options,
  );
  try {
    await persist(association);
  } catch (error) {
    await Promise.allSettled(
      association.files
        .filter((file) => !file.linked)
        .map((file) => storage.deleteFile(file.path, 'Books')),
    );
    throw error;
  }

  const nextPaths = new Set(association.files.map((file) => file.path));
  const obsolete = (previous?.files ?? []).filter((file) => !nextPaths.has(file.path));
  try {
    await deleteAudiobookFiles(storage, bookHash, obsolete);
  } catch (error) {
    console.warn('Failed to remove replaced audiobook files:', error);
  }
  return association;
};

const fileNameOrder = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });

/**
 * Files in file-name order, the order a first import sorts them in, and the
 * chapters regrouped to follow it. Adding files keeps a pairing identical to
 * one imported from all of them at once, whose files also play in this order
 * as one recording (see overlayRecording).
 */
export const orderAudiobookFiles = <F extends { id: string; name: string }>(
  files: F[],
  chapters: AudiobookChapter[],
): { files: F[]; chapters: AudiobookChapter[] } => {
  const ordered = [...files].sort((a, b) => fileNameOrder.compare(a.name, b.name));
  return {
    files: ordered,
    chapters: ordered.flatMap(({ id }) => chapters.filter((chapter) => chapter.fileId === id)),
  };
};

/**
 * Copies new files into a local pairing and keeps everything it had: its
 * files, chapters and the given mappings. Failing to save removes only the
 * files this call copied, so the previous pairing stays as it was.
 */
export const addPairedAudiobookFiles = async (
  storage: AudiobookStorage,
  bookHash: string,
  previous: PairedAudiobook,
  mappings: AudiobookChapterMapping[],
  importFiles: AudiobookImportFile[],
  persist: (association: PairedAudiobook) => Promise<void>,
): Promise<PairedAudiobook> => {
  const added = await importPairedAudiobook(storage, bookHash, mappings, importFiles, previous);
  const association: PairedAudiobook = {
    ...previous,
    ...orderAudiobookFiles(
      [...previous.files, ...added.files],
      [...previous.chapters, ...added.chapters],
    ),
    mappings,
    ...(previous.textSynced === undefined ? {} : { textSynced: false }),
    createdAt: added.createdAt,
  };
  try {
    await persist(association);
  } catch (error) {
    await Promise.allSettled(added.files.map((file) => storage.deleteFile(file.path, 'Books')));
    throw error;
  }
  return association;
};

/**
 * Saves a pairing that streams from a server: nothing to copy, so only the
 * association is persisted, after which whatever local audio the previous
 * pairing kept under this book is deleted.
 */
export const persistStreamedPairedAudiobook = async (
  storage: AudiobookStorage,
  bookHash: string,
  association: PairedAudiobook,
  previous: PairedAudiobook | undefined,
  persist: (association: PairedAudiobook) => Promise<void>,
): Promise<PairedAudiobook> => {
  await persist(association);
  try {
    await deleteAudiobookFiles(storage, bookHash, previous?.files ?? []);
  } catch (error) {
    console.warn('Failed to remove replaced audiobook files:', error);
  }
  return association;
};

export const removePairedAudiobook = async (
  storage: AudiobookStorage,
  bookHash: string,
  association: PairedAudiobook,
  persist: (association: undefined) => Promise<void>,
): Promise<void> => {
  await persist(undefined);
  // Streamed pairings never created the directory.
  if (association.source) return;
  const removal = storage.deleteDir(getAudiobookDirectory(bookHash), 'Books', true);
  // Linked recordings stay where they are. The directory then holds only what
  // syncing the text made, and is not there without it.
  await (association.storageMode === 'linked' ? removal.catch(() => {}) : removal);
};
