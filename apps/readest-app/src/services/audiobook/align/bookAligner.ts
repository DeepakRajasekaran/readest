import type { AudiobookAlignmentSource, AudiobookAlignmentSpan } from '@/types/book';
import type { AlignedSectionSegment, AlignmentFile, TimedWord } from '../sidecars/types';
import {
  alignTokens,
  longestForwardChain,
  sentenceBoundaries,
  sentenceEnd,
  tokenizeTextWithOffsets,
  type IndexedToken,
} from './tokenAligner';

/** Transcribed words of one audio file, in seconds from the start of that file. */
export interface TranscribedTrack {
  audioHref: string;
  duration: number;
  words: TimedWord[];
  /** The parts of the file transcribed so far, in order. */
  covered: [begin: number, end: number][];
}

export interface BookTextSection {
  key: string;
  text: string;
}

export interface AlignBookOptions {
  bookHash: string;
  source: AudiobookAlignmentSource;
  /** Where other sections are read, if that is known already. */
  timed?: AudiobookAlignmentSpan[];
}

interface TranscriptWord {
  norm: string;
  track: number;
  start: number;
  end: number;
}

interface IndexedSection {
  key: string;
  text: string;
  tokens: IndexedToken[];
  norms: string[];
}

/** A phrase of a section found in the transcript: the number of its first word in either. */
interface PhraseHit {
  token: number;
  at: number;
}

interface Region {
  first: PhraseHit;
  last: PhraseHit;
  /** The words between them, and those around them that can be the section's too. */
  from: number;
  to: number;
}

// Long enough that a match is hardly ever a coincidence, short enough to
// survive a transcription that gets one word in six wrong.
const GRAM = 5;
// Below this the audio is another text (or another language).
const MIN_MATCHED_RATIO = 0.4;
// A sentence the narrator skipped still gets times interpolated between its
// neighbours. It counts as read only when this much of it was heard.
const MIN_SENTENCE_RATIO = 0.3;
// Notes and other pages nobody reads get matched to the chapter next to them, by
// the common words in them. So before the first phrase found and after the last, a
// section is only looked for in so many words, and ends where this many are unheard.
const MAX_EDGE_WORDS = 100;
const MAX_EDGE_GAP = 25;
// A slow narrator's pace.
const SECONDS_PER_WORD = 0.5;
// How much time for a section's text may be missing at the edge of a file while
// the next one isn't transcribed. The one before can be hours from its turn.
const MAX_MISSING_SEC = 5;
const MAX_MISSING_START = 0.05;
// Silence and spoken headings next to a section that belong to it. Anything
// longer (credits, a chapter the ebook lacks) is left out.
const MAX_LEAD_SEC = 20;

const gramAt = (norms: string[], index: number): string => {
  let key = norms[index]!;
  for (let k = 1; k < GRAM; k += 1) key += ` ${norms[index + k]!}`;
  return key;
};

const indexSection = ({ key, text }: BookTextSection): IndexedSection => {
  const tokens = tokenizeTextWithOffsets(text);
  return { key, text, tokens, norms: tokens.map(({ norm }) => norm) };
};

/** How many phrases of a section, of so many words, it takes to look for it where they are heard. */
const minHits = (wordCount: number): number => Math.min(3, Math.max(1, wordCount / 20));

// A phrase and the number of a section it is in are one number, which sorts by the phrase.
const MAX_SECTIONS = 2 ** 20;
// One that more sections have says nothing about where in the book it is.
const MAX_PHRASE_SECTIONS = 3;
// Of a section with more words, one phrase in four is enough to know it by.
const MAX_WORDS_WITH_ALL = 500;

const phraseKeys = (norms: string[]): number[] => {
  const hashes = norms.map((norm) => {
    let hash = 0;
    for (let at = 0; at < norm.length; at += 1) hash = Math.imul(hash, 31) + norm.charCodeAt(at);
    return hash;
  });
  return Array.from({ length: Math.max(0, norms.length - GRAM + 1) }, (_, i) => {
    let key = 0;
    for (let k = 0; k < GRAM; k += 1) key = Math.imul(key ^ hashes[i + k]!, 0x01000193);
    return (key >>> 0) * MAX_SECTIONS;
  });
};

/**
 * Tells which sections some heard words can be in, without going through the
 * text of the book again: a long one has a million words.
 */
export class PhraseIndex {
  #keys: number[][] = [];
  #sorted: Float64Array | null = null;
  readonly wordCounts: number[] = [];

  add(text: string): void {
    const norms = tokenizeTextWithOffsets(text).map(({ norm }) => norm);
    const keys = phraseKeys(norms);
    // Chosen by the phrase, not by its place: the same ones in every section that has them.
    const known =
      norms.length > MAX_WORDS_WITH_ALL
        ? keys.filter((key) => (key / MAX_SECTIONS) % 4 === 0)
        : keys;
    this.#keys.push(known.map((key) => key + this.wordCounts.length));
    this.wordCounts.push(norms.length);
  }

  /** The numbers of the sections, in the order they were added. */
  find(words: TimedWord[]): number[] {
    this.#sorted ??= Float64Array.from(this.#keys.splice(0).flat()).sort();
    const sorted = this.#sorted;
    const hits = this.wordCounts.map(() => 0);
    const norms = words.flatMap(({ text }) =>
      tokenizeTextWithOffsets(text).map(({ norm }) => norm),
    );
    for (const key of phraseKeys(norms)) {
      let low = 0;
      let high = sorted.length;
      while (low < high) {
        const middle = (low + high) >> 1;
        if (sorted[middle]! < key) low = middle + 1;
        else high = middle;
      }
      const sections = new Set<number>();
      for (; sorted[low]! < key + MAX_SECTIONS; low += 1) sections.add(sorted[low]! - key);
      if (sections.size <= MAX_PHRASE_SECTIONS) for (const section of sections) hits[section]! += 1;
    }
    return [...hits.keys()].filter((i) => hits[i]! >= minHits(this.wordCounts[i]!));
  }
}

const flattenTracks = (tracks: TranscribedTrack[]): TranscriptWord[] =>
  tracks.flatMap(({ words }, track) =>
    words.flatMap(({ text, start, end }) => {
      // One transcribed word can hold several ("twenty-one").
      const parts = tokenizeTextWithOffsets(text);
      const step = (end - start) / parts.length;
      return parts.map(({ norm }, i) => ({
        norm,
        track,
        start: start + step * i,
        end: start + step * (i + 1),
      }));
    }),
  );

const isCovered = ({ covered }: TranscribedTrack, begin: number, end: number): boolean =>
  covered.some(([from, to]) => from <= begin + 1 && to >= end - 1);

/** Where each phrase that is said exactly once is said. */
const indexTranscript = (words: TranscriptWord[]): Map<string, number> => {
  const norms = words.map(({ norm }) => norm);
  const index = new Map<string, number>();
  for (let i = 0; i + GRAM <= norms.length; i += 1) {
    const key = gramAt(norms, i);
    index.set(key, index.has(key) ? -1 : i);
  }
  return index;
};

const median = (values: number[]): number =>
  [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)]!;

/**
 * The stretch of the transcript a section is read in, found by its text alone:
 * neither the order of the files nor the chapter mapping has to be right.
 */
const locate = (
  section: IndexedSection,
  transcript: Map<string, number>,
  wordCount: number,
): Region | null => {
  const { norms } = section;
  const hits: PhraseHit[] = [];
  for (let i = 0; i + GRAM <= norms.length; i += 1) {
    const at = transcript.get(gramAt(norms, i));
    if (at !== undefined && at >= 0) hits.push({ token: i, at });
  }
  if (hits.length < minHits(norms.length)) return null;
  // A phrase quoted elsewhere in the book lands far from the others.
  const center = median(hits.map(({ token, at }) => at - token));
  const slack = Math.max(50, norms.length * 0.3);
  const near = hits.filter(({ token, at }) => Math.abs(at - token - center) <= slack);
  // One that is repeated nearby is out of order.
  const chain = longestForwardChain(near.map(({ token, at }) => [token, at]));
  if (!chain.length) return null;
  const [first, last] = [chain[0]!, chain.at(-1)!].map(([token, at]) => ({ token, at })) as [
    PhraseHit,
    PhraseHit,
  ];
  // The rest of the section before its first hit and after its last one.
  const before = Math.min(first.token, MAX_EDGE_WORDS);
  const after = Math.min(norms.length - last.token, MAX_EDGE_WORDS);
  return {
    first,
    last,
    from: Math.max(0, first.at - Math.ceil(before * 1.3) - 5),
    to: Math.min(wordCount, last.at + Math.ceil(after * 1.3) + 5),
  };
};

interface AlignedSection {
  section: IndexedSection;
  segments: (AlignedSectionSegment & { track: number })[];
  matchedRatio: number;
}

const alignSection = (
  section: IndexedSection,
  words: TranscriptWord[],
  region: Region,
): AlignedSection | null => {
  const heard = words.slice(region.from, region.to);
  const { tokens, norms } = section;
  const mapping = alignTokens(
    norms,
    heard.map(({ norm }) => norm),
  );

  const segments: AlignedSection['segments'] = [];
  let heardTo = 0;
  for (const [from, to] of sentenceBoundaries(section.text, tokens)) {
    const spoken: TranscriptWord[] = [];
    for (let i = from; i <= to; i += 1) {
      if (mapping[i]! >= 0) spoken.push(heard[mapping[i]!]!);
    }
    if (spoken.length < Math.max(1, (to - from + 1) * MIN_SENTENCE_RATIO)) continue;
    if (from - heardTo > MAX_EDGE_GAP) {
      if (from > region.last.token) break;
      if (heardTo <= region.first.token) segments.length = 0;
    }
    heardTo = to;
    // A sentence can run over the end of a file; it plays in the one it is
    // mostly in.
    const track = median(spoken.map((word) => word.track));
    const own = spoken.filter((word) => word.track === track);
    const startOffset = tokens[from]!.startOffset;
    const endOffset = sentenceEnd(section.text, tokens[to]!.endOffset);
    segments.push({
      text: section.text.slice(startOffset, endOffset).replace(/\s+/g, ' ').trim(),
      audioHref: '',
      track,
      clipBegin: own[0]!.start,
      clipEnd: own.at(-1)!.end,
    });
  }
  if (!segments.length) return null;

  return {
    section,
    segments,
    matchedRatio: mapping.filter((at) => at >= 0).length / tokens.length,
  };
};

/**
 * Make the clips of the whole recording meet, so it plays on through pauses
 * between sentences instead of seeking over them, and give a section the
 * spoken heading in front of it.
 */
const closeGaps = (
  sections: AlignedSection[],
  tracks: TranscribedTrack[],
  timed: AudiobookAlignmentSpan[],
): void => {
  const byTrack = new Map<number, AlignedSection['segments']>();
  const opensSection = new Set<AlignedSectionSegment>();
  for (const { segments } of sections) {
    let previous = -1;
    for (const segment of segments) {
      if (segment.track !== previous) opensSection.add(segment);
      previous = segment.track;
      const list = byTrack.get(segment.track);
      if (list) list.push(segment);
      else byTrack.set(segment.track, [segment]);
    }
  }
  for (const [track, segments] of byTrack) {
    segments.sort((a, b) => a.clipBegin - b.clipBegin);
    const others = timed.filter(({ audioHref }) => audioHref === tracks[track]!.audioHref);
    let end = 0;
    for (const [i, segment] of segments.entries()) {
      for (const other of others) {
        if (other.begin < segment.clipBegin) end = Math.max(end, other.end);
      }
      const lead = segment.clipBegin - end;
      const previous = segments[i - 1];
      if (previous && !opensSection.has(segment)) {
        // Within a section the pause goes to the sentence before it.
        previous.clipEnd = segment.clipBegin;
      } else if (lead > 0) {
        segment.clipBegin = lead <= MAX_LEAD_SEC ? end : segment.clipBegin - 0.25;
      }
      segment.clipBegin = Math.max(segment.clipBegin, 0);
      segment.clipEnd = Math.max(segment.clipEnd, segment.clipBegin + 0.05);
      end = segment.clipEnd;
    }
    const last = segments.at(-1)!;
    const rest = tracks[track]!.duration - last.clipEnd;
    if (rest > 0 && rest <= MAX_LEAD_SEC) last.clipEnd += rest;
  }
};

/**
 * Whether all the audio a section can be read in is transcribed: from the first
 * phrase found to the last, and as far around them as the rest of its text takes.
 */
const isHeard = (
  { first, last }: Region,
  tokenCount: number,
  words: TranscriptWord[],
  tracks: TranscribedTrack[],
): boolean => {
  const [opening, closing] = [words[first.at]!, words[last.at]!];
  const missingStart = tokenCount * MAX_MISSING_START * SECONDS_PER_WORD;
  let offset = 0;
  const offsets = tracks.map(({ duration }) => (offset += duration) - duration);
  const begin = offsets[opening.track]! + opening.start - first.token * SECONDS_PER_WORD;
  const end =
    offsets[closing.track]! + closing.start + (tokenCount - last.token) * SECONDS_PER_WORD;
  return tracks.every((track, i) => {
    const from = Math.max(0, begin - offsets[i]!);
    const to = Math.min(track.duration, end - offsets[i]!);
    const missing = i < opening.track ? Math.max(MAX_MISSING_SEC, missingStart) : MAX_MISSING_SEC;
    return to - from <= missing || isCovered(track, from, to);
  });
};

const spansOf = (segments: AlignedSectionSegment[]): AudiobookAlignmentSpan[] => {
  const spans: AudiobookAlignmentSpan[] = [];
  for (const { audioHref, clipBegin, clipEnd } of segments) {
    const last = spans.at(-1);
    if (last?.audioHref === audioHref) {
      last.begin = Math.min(last.begin, clipBegin);
      last.end = Math.max(last.end, clipEnd);
    } else {
      spans.push({ audioHref, begin: clipBegin, end: clipEnd });
    }
  }
  return spans;
};

/**
 * Times every section of a book against the transcript of its whole recording.
 *
 * Works from the text alone, so one file for the book, one per chapter, several
 * per chapter and files in any order all come out the same. Can be called again
 * as more of the recording is transcribed: a section is only returned once the
 * audio it is read in is there from start to end.
 */
export const alignBook = (
  sections: BookTextSection[],
  tracks: TranscribedTrack[],
  options: AlignBookOptions,
): AlignmentFile[] => {
  const words = flattenTracks(tracks);
  const transcript = indexTranscript(words);

  const aligned: AlignedSection[] = [];
  for (const input of sections) {
    const section = indexSection(input);
    if (!section.tokens.length) continue;
    const region = locate(section, transcript, words.length);
    if (!region || !isHeard(region, section.tokens.length, words, tracks)) continue;
    const result = alignSection(section, words, region);
    if (result && result.matchedRatio >= MIN_MATCHED_RATIO) aligned.push(result);
  }

  closeGaps(aligned, tracks, options.timed ?? []);

  return aligned.map(({ section, segments, matchedRatio }) => {
    const timed = segments.map(({ track, ...segment }) => ({
      ...segment,
      audioHref: tracks[track]!.audioHref,
    }));
    return {
      schemaVersion: 1,
      sectionKey: section.key,
      bookHash: options.bookHash,
      source: options.source,
      matchedRatio,
      spans: spansOf(timed),
      segments: timed,
      updatedAt: Date.now(),
    };
  });
};
