import {
  getAudiobookAlignmentsDirectory,
  getAudiobookTranscriptsDirectory,
} from '@/services/audiobook/storage';
import type { TranscribedTrack } from '@/services/audiobook/align/bookAligner';
import type { AlignmentFile } from '@/services/audiobook/sidecars/types';
import type { AudiobookAlignmentRef, AudiobookFile } from '@/types/book';
import type { AppService } from '@/types/system';
import { makeSafeFilename } from '@/utils/misc';

type FileWriter = Pick<AppService, 'createDir' | 'writeFile'>;
type FileReader = Pick<AppService, 'readFile'>;

const getAlignmentFilePath = (bookHash: string, sectionKey: string): string =>
  `${getAudiobookAlignmentsDirectory(bookHash)}/${makeSafeFilename(sectionKey)}.json`;

export const saveSectionAlignment = async (
  appService: FileWriter,
  bookHash: string,
  alignment: AlignmentFile,
): Promise<AudiobookAlignmentRef> => {
  await appService.createDir(getAudiobookAlignmentsDirectory(bookHash), 'Books', true);
  const path = getAlignmentFilePath(bookHash, alignment.sectionKey);
  await appService.writeFile(path, 'Books', JSON.stringify(alignment));
  return {
    sectionKey: alignment.sectionKey,
    path,
    source: alignment.source,
    confidence: alignment.matchedRatio,
    updatedAt: alignment.updatedAt,
    spans: alignment.spans,
    ...(alignment.estimate ? { estimate: alignment.estimate } : {}),
  };
};

export const loadSectionAlignment = async (
  appService: FileReader,
  ref: AudiobookAlignmentRef,
): Promise<AlignmentFile | null> => {
  try {
    const raw = await appService.readFile(ref.path, 'Books', 'text');
    const parsed = JSON.parse(raw as string) as AlignmentFile;
    if (parsed?.schemaVersion !== 1 || !Array.isArray(parsed.segments)) return null;
    return parsed;
  } catch {
    return null;
  }
};

// Named after the recording, not the pairing: pairing it again finds it here.
// With its folder, as every chapter's or disc's can hold an "01.mp3" cut to one length.
export const transcriptName = ({ name, relativePath, duration }: AudiobookFile): string =>
  `${makeSafeFilename(`${relativePath || name}-${Math.round(duration)}`)}.json`;

// What was heard of a longer file is saved by the hour: all of it takes too long to save each time.
const PART_SEC = 3600;

/** The files a transcript is in, with the time each is for. The first can be there for all of it. */
const listTranscriptFiles = (bookHash: string, file: AudiobookFile) => {
  const path = `${getAudiobookTranscriptsDirectory(bookHash)}/${transcriptName(file)}`;
  const hours = file.duration > PART_SEC ? Math.ceil(file.duration / PART_SEC) : 0;
  return [
    { path, begin: 0, end: Infinity },
    ...Array.from({ length: hours }, (_, i) => ({
      path: path.replace(/json$/, `${i}.json`),
      begin: i * PART_SEC,
      end: (i + 1) * PART_SEC,
    })),
  ];
};

/** Whether the file was heard from start to end, but for a rounded last second. */
export const isWholeTranscript = ({ covered, duration }: TranscribedTrack): boolean =>
  covered.some(([from, to]) => from <= 0 && to >= duration - 1);

/** Puts what was heard from `begin` to `end` in place of what was known of it. */
export const addWords = (
  track: TranscribedTrack,
  { begin, end }: { begin: number; end: number },
  words: TranscribedTrack['words'],
  heard: TranscribedTrack['covered'] = [[begin, end]],
): TranscribedTrack => {
  const covered: TranscribedTrack['covered'] = [];
  for (const [from, to] of [...track.covered, ...heard].sort((a, b) => a[0] - b[0])) {
    const last = covered.at(-1);
    if (last && from <= last[1]) last[1] = Math.max(last[1], to);
    else covered.push([from, to]);
  }
  return {
    ...track,
    words: [
      ...track.words.filter(({ start }) => start < begin),
      ...words.filter(({ start }) => start >= begin && start < end),
      ...track.words.filter(({ start }) => start >= end),
    ],
    covered,
  };
};

/** What is transcribed of a file so far, so that an interrupted sync goes on. */
export const loadTranscript = async (
  appService: FileReader,
  bookHash: string,
  file: AudiobookFile,
): Promise<TranscribedTrack> => {
  let track: TranscribedTrack = {
    audioHref: file.path,
    duration: file.duration,
    words: [],
    covered: [],
  };
  for (const { path, ...time } of listTranscriptFiles(bookHash, file)) {
    try {
      const raw = await appService.readFile(path, 'Books', 'text');
      const { words, covered } = JSON.parse(raw as string) as TranscribedTrack;
      if (Array.isArray(words) && Array.isArray(covered)) {
        track = addWords(track, time, words, covered);
      }
    } catch {
      // Not transcribed yet.
    }
  }
  return track;
};

/** Saves a transcript, or only the part of it that changed. */
export const saveTranscript = async (
  appService: FileWriter,
  bookHash: string,
  file: AudiobookFile,
  { words, covered }: TranscribedTrack,
  changed = { begin: 0, end: Infinity },
): Promise<void> => {
  await appService.createDir(getAudiobookTranscriptsDirectory(bookHash), 'Books', true);
  const [whole, ...hours] = listTranscriptFiles(bookHash, file);
  for (const { path, begin, end } of hours.length ? hours : [whole!]) {
    if (begin >= changed.end || end <= changed.begin) continue;
    const part = {
      words: words.filter(({ start }) => start >= begin && start < end),
      covered: covered
        .map(([from, to]) => [Math.max(from, begin), Math.min(to, end)] as const)
        .filter(([from, to]) => from < to),
    };
    await appService.writeFile(path, 'Books', JSON.stringify(part), { atomic: true });
  }
};
