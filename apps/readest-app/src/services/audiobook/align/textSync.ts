import type { BookDoc } from '@/libs/document';
import { getPairedSectionAudioSpan, getSectionKey } from '@/services/tts/pairedAudiobook';
import type {
  AudiobookAlignmentRef,
  AudiobookAlignmentSource,
  AudiobookAlignmentSpan,
  AudiobookFile,
  PairedAudiobook,
} from '@/types/book';
import type { AppService } from '@/types/system';
import type { AlignmentFile } from '../sidecars/types';
import { alignBook, type BookTextSection, PhraseIndex, type TranscribedTrack } from './bookAligner';
import {
  addWords,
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
// Nobody reads more slowly.
const MAX_SECONDS_PER_WORD = 1;
// As much of a window can be between two sections.
const MAX_UNTIMED_SEC = 20;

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

/** Lets the page draw and answer. Unlike a timer, this isn't slowed down while the screen is off. */
const pause = async (signal: AbortSignal): Promise<void> => {
  const { port1, port2 } = new MessageChannel();
  await new Promise((resolve) => {
    port1.onmessage = resolve;
    port2.postMessage(null);
  });
  port1.close();
  signal.throwIfAborted();
};

const loadBookText = async (book: BookDoc, signal: AbortSignal) => {
  const sections: BookTextSection[] = [];
  const phrases = new PhraseIndex();
  for (const [index, section] of book.sections.entries()) {
    try {
      const { text } = extractSectionTextMap(await section.createDocument());
      sections.push({ key: getSectionKey(book, index), text });
      phrases.add(text);
    } catch (error) {
      console.warn('[audiobook] section without text', section.id, error);
    }
    await pause(signal);
  }
  return { sections, phrases };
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
  const { files } = audiobook;
  /** Where each section that is done is read. */
  const synced = new Map<string, AudiobookAlignmentSpan[]>();

  const save = async (alignments: AlignmentFile[]) => {
    const refs: AudiobookAlignmentRef[] = [];
    for (const alignment of alignments) {
      refs.push(await saveSectionAlignment(appService, bookHash, alignment));
      synced.set(alignment.sectionKey, alignment.spans);
    }
    signal.throwIfAborted();
    await onSynced(refs);
  };

  if (input.tracks?.length) {
    const { sections } = await loadBookText(book, signal);
    const alignments = alignBook(sections, input.tracks, { bookHash, source: 'subtitle' });
    if (alignments.length) await save(alignments);
    return { sections: synced.size, isWhole: false };
  }

  for (const { sectionKey, spans } of Object.values(audiobook.alignments ?? {})) {
    if (spans.every(({ audioHref }) => files.some(({ path }) => path === audioHref))) {
      synced.set(sectionKey, spans);
    }
  }
  const tracks: TranscribedTrack[] = [];
  for (const file of files) tracks.push(await loadTranscript(appService, bookHash, file));
  const windows = listWindows(files);
  let total = 0;
  const offsets = files.map(({ duration }) => (total += duration) - duration);

  /** What is said in a window and for some time before and after it, in the files next to it too. */
  const listen = ({ file, begin, end }: AudioWindow, around: number): TranscribedTrack[] => {
    const offset = offsets[files.indexOf(file)]!;
    return tracks.map((track, i) => {
      const from = offset - offsets[i]! + begin - around;
      const to = offset - offsets[i]! + end + around;
      const isNear = from < track.duration && to > 0;
      const words = isNear ? track.words.filter(({ start }) => start >= from && start < to) : [];
      return { ...track, words };
    });
  };

  let text: ReturnType<typeof loadBookText> | null = null;
  /** The sections that aren't done, by their number, with the window each was heard in last. */
  const open = new Map<number, AudioWindow>();
  const timeOf = ({ file, begin }: AudioWindow) => offsets[files.indexOf(file)]! + begin;

  /** Times the sections heard in a window. Those that are done can start in what was just heard. */
  const align = async (window: AudioWindow, isNew: boolean) => {
    const { sections, phrases } = await (text ??= loadBookText(book, signal));
    for (const i of phrases.find(listen(window, WINDOW_SEC).flatMap(({ words }) => words))) {
      if (isNew || !synced.has(sections[i]!.key)) open.set(i, window);
    }
    for (const [i, heardIn] of open) {
      const reach = WINDOW_SEC + phrases.wordCounts[i]! * MAX_SECONDS_PER_WORD;
      if (Math.abs(timeOf(window) - timeOf(heardIn)) > reach) continue;
      const { key } = sections[i]!;
      const [alignment] = alignBook([sections[i]!], listen(heardIn, reach), {
        bookHash,
        source: transcriber?.source ?? 'whisper-local',
        timed: [...synced].flatMap(([other, spans]) => (other === key ? [] : spans)),
      });
      if (!alignment) continue;
      open.delete(i);
      if (JSON.stringify(alignment.spans) !== JSON.stringify(synced.get(key))) {
        await save([alignment]);
      }
    }
  };

  const report = () =>
    onProgress?.({
      done: tracks.reduce(
        (sum, { covered }) => sum + covered.reduce((time, [from, to]) => time + to - from, 0),
        0,
      ),
      total,
    });
  const first = findFirstWindow(windows, input);
  const isHeard = (window: AudioWindow) => isCovered(tracks[files.indexOf(window.file)]!, window);
  const isTimed = ({ file, begin, end }: AudioWindow) => {
    let untimed = end - begin;
    for (const span of [...synced.values()].flat()) {
      if (span.audioHref !== file.path) continue;
      untimed -= Math.max(0, Math.min(end, span.end) - Math.max(begin, span.begin));
    }
    return untimed <= MAX_UNTIMED_SEC;
  };

  report();
  for (const window of [...windows.slice(first), ...windows.slice(0, first)]) {
    if (!isHeard(window) || isTimed(window)) continue;
    await align(window, false);
    await pause(signal);
  }
  const isWhole = () => tracks.every(isWholeTranscript);
  const known = synced.size;
  /** Only chapters after the one being read were found: it starts before the place guessed. */
  const isMissed = () => {
    const found = [...synced.keys()].slice(known);
    const isAfter = (key: string) =>
      book.sections.findIndex((_, i) => getSectionKey(book, i) === key) > input.sectionIndex!;
    return found.length > 0 && found.every(isAfter);
  };
  /** From the section being read to the end, then what comes before it. */
  const nextWindow = (): AudioWindow | undefined => {
    const isWaiting = (window: AudioWindow) =>
      !isWholeTranscript(tracks[files.indexOf(window.file)]!) && !isHeard(window);
    const before = windows.slice(0, first).filter(isWaiting);
    return (isMissed() && before.at(-1)) || windows.slice(first).find(isWaiting) || before[0];
  };
  for (let window = transcriber && nextWindow(); window; window = nextWindow()) {
    const index = files.indexOf(window.file);
    signal.throwIfAborted();
    const words = await transcriber!.transcribe(window.file, window.begin, window.end, signal);
    tracks[index] = addWords(tracks[index]!, window, words);
    await saveTranscript(appService, bookHash, window.file, tracks[index], window);
    report();
    await align(window, true);
  }
  return { sections: synced.size, isWhole: isWhole() };
};
