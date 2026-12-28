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

const getTranscriptPath = (bookHash: string, file: AudiobookFile): string =>
  `${getAudiobookTranscriptsDirectory(bookHash)}/${transcriptName(file)}`;

/** Whether the file was heard from start to end, but for a rounded last second. */
export const isWholeTranscript = ({ covered, duration }: TranscribedTrack): boolean =>
  covered.some(([from, to]) => from <= 0 && to >= duration - 1);

/** What is transcribed of a file so far, so that an interrupted sync goes on. */
export const loadTranscript = async (
  appService: FileReader,
  bookHash: string,
  file: AudiobookFile,
): Promise<TranscribedTrack> => {
  const track: TranscribedTrack = {
    audioHref: file.path,
    duration: file.duration,
    words: [],
    covered: [],
  };
  try {
    const raw = await appService.readFile(getTranscriptPath(bookHash, file), 'Books', 'text');
    const saved = JSON.parse(raw as string) as Pick<TranscribedTrack, 'words' | 'covered'>;
    if (Array.isArray(saved.words) && Array.isArray(saved.covered)) {
      return { ...track, words: saved.words, covered: saved.covered };
    }
  } catch {
    // Not transcribed yet.
  }
  return track;
};

export const saveTranscript = async (
  appService: FileWriter,
  bookHash: string,
  file: AudiobookFile,
  { words, covered }: TranscribedTrack,
): Promise<void> => {
  await appService.createDir(getAudiobookTranscriptsDirectory(bookHash), 'Books', true);
  await appService.writeFile(
    getTranscriptPath(bookHash, file),
    'Books',
    JSON.stringify({ words, covered }),
  );
};
