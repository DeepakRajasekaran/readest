import type { BookDoc } from '@/libs/document';
import { getPairedSectionAudioSpan, getSectionKey } from '@/services/tts/pairedAudiobook';
import type {
  AudiobookAlignmentRef,
  AudiobookAlignmentSource,
  AudiobookFile,
  PairedAudiobook,
} from '@/types/book';
import type { AppService } from '@/types/system';
import { alignBook, type BookTextSection, type TranscribedTrack } from './bookAligner';
import {
  isWholeTranscript,
  loadTranscript,
  saveSectionAlignment,
  saveTranscript,
} from './alignmentStore';
import { extractSectionTextMap } from './tokenAligner';
import type { Transcriber } from './transcribe';

// Short enough that the first chapter is soon there, long enough that starting
// the transcriber and the words cut at the edges don't matter.
const WINDOW_SEC = 180;

export interface TextSyncProgress {
  /** Seconds of the recording transcribed, and how many there are. */
  done: number;
  total: number;
}

export interface TextSyncInput {
  appService: AppService;
  bookHash: string;
  book: BookDoc;
  audiobook: PairedAudiobook;
  /** Transcripts that are already there, as from subtitle files. */
  tracks?: TranscribedTrack[];
  transcriber?: { transcribe: Transcriber; source: AudiobookAlignmentSource };
  /** The section being read, whose audio is transcribed first. */
  sectionIndex?: number;
  signal: AbortSignal;
  onProgress?: (progress: TextSyncProgress) => void;
  /** Sections that can now be highlighted. */
  onSynced: (refs: AudiobookAlignmentRef[]) => Promise<void>;
}

interface AudioWindow {
  file: AudiobookFile;
  begin: number;
  end: number;
}

const loadBookText = async (book: BookDoc): Promise<BookTextSection[]> => {
  const sections: BookTextSection[] = [];
  for (const [index, section] of book.sections.entries()) {
    try {
      const { text } = extractSectionTextMap(await section.createDocument());
      sections.push({ key: getSectionKey(book, index), text });
    } catch (error) {
      console.warn('[audiobook] section without text', section.id, error);
    }
  }
  return sections;
};

const listWindows = (files: AudiobookFile[]): AudioWindow[] =>
  files.flatMap((file) =>
    Array.from({ length: Math.ceil(file.duration / WINDOW_SEC) }, (_, i) => ({
      file,
      begin: i * WINDOW_SEC,
      end: Math.min(file.duration, (i + 1) * WINDOW_SEC),
    })),
  );

/** The one to begin with: where the section being read starts. */
const findFirstWindow = (
  windows: AudioWindow[],
  { book, audiobook, sectionIndex }: TextSyncInput,
): number => {
  const span =
    sectionIndex === undefined ? null : getPairedSectionAudioSpan(book, audiobook, sectionIndex);
  if (!span) return 0;
  const at = windows.findIndex(
    ({ file, end }) => file.id === span.audioFile.id && end > span.clipBegin,
  );
  // Where a chapter starts within a file can be a guess: begin a little early.
  return Math.max(0, windows[at - 1]?.file.id === span.audioFile.id ? at - 1 : at);
};

const isCovered = ({ covered }: TranscribedTrack, { begin, end }: AudioWindow): boolean =>
  covered.some(([from, to]) => from <= begin && to >= end);

const addWindow = (
  track: TranscribedTrack,
  { begin, end }: AudioWindow,
  words: TranscribedTrack['words'],
): TranscribedTrack => {
  const covered: TranscribedTrack['covered'] = [];
  for (const [from, to] of [...track.covered, [begin, end] as [number, number]].sort(
    (a, b) => a[0] - b[0],
  )) {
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

/**
 * Finds where in the recording each sentence of the book is read, so that it is
 * highlighted as it plays. Sections are handed over as soon as they are done.
 * What is transcribed is kept, so that a sync that was stopped goes on where it
 * was, and is used also when nothing can be transcribed here.
 */
export const syncAudiobookText = async (
  input: TextSyncInput,
): Promise<{ sections: number; isWhole: boolean }> => {
  const { appService, bookHash, book, audiobook, transcriber, signal, onProgress, onSynced } =
    input;
  let sections: BookTextSection[] | null = null;
  const synced = new Set<string>();

  const align = async (tracks: TranscribedTrack[], source: AudiobookAlignmentSource) => {
    sections ??= await loadBookText(book);
    const waiting = sections.filter(({ key }) => !synced.has(key));
    const refs: AudiobookAlignmentRef[] = [];
    for (const alignment of alignBook(waiting, tracks, { bookHash, source })) {
      refs.push(await saveSectionAlignment(appService, bookHash, alignment));
      synced.add(alignment.sectionKey);
    }
    signal.throwIfAborted();
    if (refs.length) await onSynced(refs);
  };

  if (input.tracks?.length) {
    await align(input.tracks, 'subtitle');
    return { sections: synced.size, isWhole: false };
  }

  const tracks: TranscribedTrack[] = [];
  for (const file of audiobook.files) {
    tracks.push(await loadTranscript(appService, bookHash, file));
  }
  const windows = listWindows(audiobook.files);
  const total = audiobook.files.reduce((sum, { duration }) => sum + duration, 0);
  const report = () =>
    onProgress?.({
      done: tracks.reduce(
        (sum, { covered }) => sum + covered.reduce((time, [from, to]) => time + to - from, 0),
        0,
      ),
      total,
    });

  report();
  if (tracks.some(({ words }) => words.length)) {
    await align(tracks, transcriber?.source ?? 'whisper-local');
  }
  const isWhole = () => tracks.every(isWholeTranscript);
  const first = findFirstWindow(windows, input);
  const known = synced.size;
  /** Only chapters after the one being read were found: it starts before the place guessed. */
  const isMissed = () => {
    const found = [...synced].slice(known);
    const isAfter = (key: string) =>
      book.sections.findIndex((_, i) => getSectionKey(book, i) === key) > input.sectionIndex!;
    return found.length > 0 && found.every(isAfter);
  };
  /** From the section being read to the end, then what comes before it. */
  const nextWindow = (): AudioWindow | undefined => {
    const isWaiting = (window: AudioWindow) => {
      const track = tracks[audiobook.files.indexOf(window.file)]!;
      return !isWholeTranscript(track) && !isCovered(track, window);
    };
    const before = windows.slice(0, first).filter(isWaiting);
    return (isMissed() && before.at(-1)) || windows.slice(first).find(isWaiting) || before[0];
  };
  for (let window = transcriber && nextWindow(); window; window = nextWindow()) {
    const index = audiobook.files.indexOf(window.file);
    signal.throwIfAborted();
    const words = await transcriber!.transcribe(window.file, window.begin, window.end, signal);
    tracks[index] = addWindow(tracks[index]!, window, words);
    await saveTranscript(appService, bookHash, window.file, tracks[index]);
    report();
    // The start of a chapter can be in a file that was heard after the rest of it.
    if (isWhole()) synced.clear();
    await align(tracks, transcriber!.source);
  }
  return { sections: synced.size, isWhole: isWhole() };
};
