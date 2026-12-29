import type { BookDoc } from '@/libs/document';
import {
  findPairedAudiobookSection,
  getSectionKey,
  narratedSectionSpans,
} from '@/services/tts/pairedAudiobook';
import type {
  AudiobookAlignmentRef,
  AudiobookAlignmentSource,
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

// Enough to tell which sentences are read. The speech model takes as long for less.
const CELL_SEC = 30;
// What is said this long before and after shows which section something belongs to.
const NEAR_SEC = 180;
// Nobody reads more slowly.
const MAX_SECONDS_PER_WORD = 1;
// As much of a stretch can be between two sections.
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
  sectionIndex?: () => number | undefined;
  /** Where the recording plays, which goes before that. */
  voiceAt?: () => { audioHref: string; seconds: number } | null;
  signal: AbortSignal;
  onProgress?: (progress: TextSyncProgress) => void;
  /** Sections that can now be highlighted. */
  onSynced: (refs: AudiobookAlignmentRef[]) => Promise<void>;
}

interface AudioWindow {
  /** The number of the file. */
  file: number;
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
  const sections: (BookTextSection & { index: number })[] = [];
  const phrases = new PhraseIndex();
  for (const [index, section] of book.sections.entries()) {
    try {
      const { text } = extractSectionTextMap(await section.createDocument());
      sections.push({ index, key: getSectionKey(book, index), text });
      phrases.add(text);
    } catch (error) {
      console.warn('[audiobook] section without text', section.id, error);
    }
    await pause(signal);
  }
  return { sections, phrases };
};

const cutWindows = (
  file: number,
  [begin, end]: [begin: number, end: number],
  length: number,
): AudioWindow[] =>
  Array.from({ length: Math.ceil((end - begin) / length) }, (_, i) => ({
    file,
    begin: begin + i * length,
    end: Math.min(end, begin + (i + 1) * length),
  }));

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
  /** Where each section is read, as far as that is known. */
  const known = new Map<string, AudiobookAlignmentRef>();
  const isDone = (key: string) => !!known.get(key) && !known.get(key)!.estimate;
  const listDone = () => [...known.values()].filter(({ estimate }) => !estimate);

  const save = async (alignments: AlignmentFile[]) => {
    const refs: AudiobookAlignmentRef[] = [];
    for (const alignment of alignments) {
      const ref = await saveSectionAlignment(appService, bookHash, alignment);
      refs.push(ref);
      known.set(ref.sectionKey, ref);
    }
    signal.throwIfAborted();
    await onSynced(refs);
  };

  if (input.tracks?.length) {
    const { sections } = await loadBookText(book, signal);
    const alignments = alignBook(sections, input.tracks, { bookHash, source: 'subtitle' });
    if (alignments.length) await save(alignments);
    return { sections: listDone().length, isWhole: false };
  }

  for (const ref of Object.values(audiobook.alignments ?? {})) {
    if (ref.spans.every(({ audioHref }) => files.some(({ path }) => path === audioHref))) {
      known.set(ref.sectionKey, ref);
    }
  }
  const tracks: TranscribedTrack[] = [];
  for (const file of files) tracks.push(await loadTranscript(appService, bookHash, file));
  let total = 0;
  const offsets = files.map(({ duration }) => (total += duration) - duration);
  const timeOf = ({ file, begin }: AudioWindow) => offsets[file]! + begin;

  /** What is said in a window and for some time before and after it, in the files next to it too. */
  const listen = ({ file, begin, end }: AudioWindow, around: number): TranscribedTrack[] =>
    tracks.map((track, i) => {
      const from = offsets[file]! - offsets[i]! + begin - around;
      const to = offsets[file]! - offsets[i]! + end + around;
      const isNear = from < track.duration && to > 0;
      const words = isNear ? track.words.filter(({ start }) => start >= from && start < to) : [];
      return { ...track, words };
    });

  let text: ReturnType<typeof loadBookText> | null = null;
  /** The sections that aren't done, by their number, with the window each was heard in last. */
  const open = new Map<number, AudioWindow>();

  /** The section on screen, and those found since it was turned to. */
  let reading: number | undefined;
  const found = new Set<number>();

  /** Times the sections heard in a window. Those that are done can start in what was just heard. */
  const align = async (window: AudioWindow, isNew: boolean) => {
    const { sections, phrases } = await (text ??= loadBookText(book, signal));
    for (const i of phrases.find(listen(window, NEAR_SEC).flatMap(({ words }) => words))) {
      if (isNew || !isDone(sections[i]!.key)) open.set(i, window);
    }
    for (const [i, heardIn] of open) {
      const reach = NEAR_SEC + phrases.wordCounts[i]! * MAX_SECONDS_PER_WORD;
      if (Math.abs(timeOf(window) - timeOf(heardIn)) > reach) continue;
      const { index, key } = sections[i]!;
      const others = listDone().filter(({ sectionKey }) => sectionKey !== key);
      const alignments = Object.fromEntries(others.map((ref) => [ref.sectionKey, ref]));
      const [alignment] = alignBook([sections[i]!], listen(heardIn, reach), {
        bookHash,
        source: transcriber?.source ?? 'whisper-local',
        timed: others.flatMap(({ spans }) => spans),
        isPartial: true,
        expected: narratedSectionSpans(book, { ...audiobook, alignments }, index),
      });
      if (!alignment) continue;
      found.add(index);
      if (!alignment.estimate) open.delete(i);
      else if (isDone(key)) continue;
      const before = known.get(key);
      if (
        JSON.stringify([alignment.spans, alignment.estimate]) !==
        JSON.stringify([before?.spans, before?.estimate])
      ) {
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
  const isHeard = (window: AudioWindow) => isCovered(tracks[window.file]!, window);
  const isTimed = ({ file, begin, end }: AudioWindow) => {
    let untimed = end - begin;
    for (const span of listDone().flatMap(({ spans }) => spans)) {
      if (span.audioHref !== files[file]!.path) continue;
      untimed -= Math.max(0, Math.min(end, span.end) - Math.max(begin, span.begin));
    }
    return untimed <= MAX_UNTIMED_SEC;
  };

  report();
  for (const [file, { covered }] of tracks.entries()) {
    for (const window of covered.flatMap((part) => cutWindows(file, part, NEAR_SEC))) {
      if (isTimed(window)) continue;
      await align(window, false);
      await pause(signal);
    }
  }

  const cells = files.flatMap(({ duration }, i) => cutWindows(i, [0, duration], CELL_SEC));
  /** Where the reader is, in seconds from the start of the recording. */
  const findReader = (): number | undefined => {
    const voice = input.voiceAt?.();
    const file = files.findIndex(({ path }) => path === voice?.audioHref);
    if (voice && file >= 0) return offsets[file]! + voice.seconds;

    const index = input.sectionIndex?.();
    if (index !== reading) found.clear();
    reading = index;
    if (index === undefined) return undefined;
    const pairing = { ...audiobook, alignments: Object.fromEntries(known) };
    const startOf = (section: number) => {
      const spans = narratedSectionSpans(book, pairing, section);
      const starts = spans.map(
        ({ audioHref, begin }) =>
          offsets[files.findIndex(({ path }) => path === audioHref)]! + begin,
      );
      return starts.length ? Math.min(...starts) : undefined;
    };
    const next = Math.min(...found);
    if (next === Infinity || next <= index) {
      return startOf(findPairedAudiobookSection(book, pairing, index, 1));
    }
    // Only later ones are read where it was guessed: go back from there.
    let at = cells.findLastIndex((cell) => timeOf(cell) <= startOf(next)!);
    while (at > 0 && isHeard(cells[at - 1]!)) at -= 1;
    return timeOf(cells[Math.max(0, at - 2)]!);
  };
  /** From where the reader is to the end, then what comes before it. */
  const nextWindow = (): AudioWindow | undefined => {
    const place = findReader();
    const isWaiting = (cell?: AudioWindow) =>
      !!cell && !isWholeTranscript(tracks[cell.file]!) && !isHeard(cell);
    const isAhead = (cell: AudioWindow) => timeOf(cell) + cell.end - cell.begin > (place ?? 0);
    let at = cells.findIndex((cell) => isAhead(cell) && isWaiting(cell));
    if (at < 0) at = cells.findIndex(isWaiting);
    const [cell, after] = [cells[at], cells[at + 1]];
    if (!cell) return undefined;
    // Two at a time take less than one by one, unless the reader is there already.
    const isUrgent = Math.abs(timeOf(cell) - (place ?? Infinity)) < CELL_SEC;
    return !isUrgent && after?.file === cell.file && isWaiting(after)
      ? { ...cell, end: after.end }
      : cell;
  };
  for (let window = transcriber && nextWindow(); window; window = nextWindow()) {
    const { file, begin, end } = window;
    signal.throwIfAborted();
    // The text of a long book takes a while to load too.
    (text ??= loadBookText(book, signal)).catch(() => undefined);
    const words = await transcriber!.transcribe(files[file]!, begin, end, signal);
    tracks[file] = addWords(tracks[file]!, window, words);
    await saveTranscript(appService, bookHash, files[file]!, tracks[file], window);
    report();
    await align(window, true);
  }
  return { sections: listDone().length, isWhole: tracks.every(isWholeTranscript) };
};
