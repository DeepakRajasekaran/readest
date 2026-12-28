import type { AudiobookAlignmentSource, AudiobookAlignmentSpan } from '@/types/book';
import type { AlignedSectionSegment, AlignmentFile, TimedWord } from '../sidecars/types';
import {
  alignTokens,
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

interface Region {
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
// How much of a section may be missing at either end while its audio is still
// being transcribed before it is taken to be cut off there.
const EDGE_RATIO = 0.05;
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
  covered.some(([from, to]) => from <= begin + 0.5 && to >= end - 0.5);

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
  const hits: { at: number; offset: number }[] = [];
  for (let i = 0; i + GRAM <= norms.length; i += 1) {
    const at = transcript.get(gramAt(norms, i));
    if (at !== undefined && at >= 0) hits.push({ at, offset: at - i });
  }
  if (hits.length < Math.min(3, Math.max(1, norms.length / 20))) return null;
  // A phrase quoted elsewhere in the book lands far from the others.
  const center = median(hits.map(({ offset }) => offset));
  const slack = Math.max(50, norms.length * 0.3);
  const near = hits.filter(({ offset }) => Math.abs(offset - center) <= slack);
  if (!near.length) return null;
  const first = near.reduce((a, b) => (a.at <= b.at ? a : b));
  const last = near.reduce((a, b) => (a.at >= b.at ? a : b));
  // The rest of the section before its first hit and after its last one.
  const before = first.at - first.offset;
  const after = norms.length - (last.at - last.offset);
  return {
    from: Math.max(0, first.at - Math.ceil(before * 1.3) - 5),
    to: Math.min(wordCount, last.at + Math.ceil(after * 1.3) + 5),
  };
};

interface AlignedSection {
  section: IndexedSection;
  segments: (AlignedSectionSegment & { track: number })[];
  matchedRatio: number;
  first: TranscriptWord;
  last: TranscriptWord;
  /** Whether text before the first / after the last match may still be coming. */
  openStart: boolean;
  openEnd: boolean;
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

  const matched: number[] = [];
  for (let i = 0; i < mapping.length; i += 1) if (mapping[i]! >= 0) matched.push(i);
  const matchedRatio = matched.length / tokens.length;
  const firstToken = matched[0];
  const lastToken = matched.at(-1);
  if (firstToken === undefined || lastToken === undefined) return null;

  const segments: AlignedSection['segments'] = [];
  for (const [from, to] of sentenceBoundaries(section.text, tokens)) {
    const spoken: TranscriptWord[] = [];
    for (let i = from; i <= to; i += 1) {
      if (mapping[i]! >= 0) spoken.push(heard[mapping[i]!]!);
    }
    if (spoken.length < Math.max(1, (to - from + 1) * MIN_SENTENCE_RATIO)) continue;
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

  const edge = Math.max(8, tokens.length * EDGE_RATIO);
  return {
    section,
    segments,
    matchedRatio,
    first: heard[mapping[firstToken]!]!,
    last: heard[mapping[lastToken]!]!,
    openStart: firstToken > edge,
    openEnd: tokens.length - 1 - lastToken > edge,
  };
};

/**
 * Make the clips of the whole recording meet, so it plays on through pauses
 * between sentences instead of seeking over them, and give a section the
 * spoken heading in front of it.
 */
const closeGaps = (sections: AlignedSection[], tracks: TranscribedTrack[]): void => {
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
    let end = 0;
    for (const [i, segment] of segments.entries()) {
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

/** Whether all the audio from a section's first word to its last is transcribed. */
const isHeard = ({ first, last }: AlignedSection, tracks: TranscribedTrack[]): boolean =>
  tracks
    .slice(first.track, last.track + 1)
    .every((track, i) =>
      isCovered(
        track,
        i === 0 ? first.start : 0,
        first.track + i === last.track ? last.end : track.duration,
      ),
    );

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
  const complete = tracks.every((track) => isCovered(track, 0, track.duration));

  const aligned: AlignedSection[] = [];
  for (const input of sections) {
    const section = indexSection(input);
    if (!section.tokens.length) continue;
    const region = locate(section, transcript, words.length);
    const result = region && alignSection(section, words, region);
    if (!result) continue;
    if (!complete && (result.openStart || result.openEnd || !isHeard(result, tracks))) continue;
    if (result.matchedRatio < MIN_MATCHED_RATIO) continue;
    aligned.push(result);
  }

  closeGaps(aligned, tracks);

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
