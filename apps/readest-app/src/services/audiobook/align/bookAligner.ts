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
  /** Give a section also when only a part of it was heard, with the rest of it guessed. */
  isPartial?: boolean;
  /** The audio the section is expected in, to guess where it begins and ends. */
  expected?: AudiobookAlignmentSpan[];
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

/** Words heard one after another in which a section is read. */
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
// Fewer words can be anywhere.
const MIN_PARTIAL_WORDS = 15;
// Words are not further apart while somebody reads.
const MAX_PAUSE_SEC = 5;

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

// What was heard is gone through again each time more is.
const normsByWord = new WeakMap<TimedWord, string[]>();
/** One transcribed word can hold several ("twenty-one"). */
const normsOf = (word: TimedWord): string[] => {
  let norms = normsByWord.get(word);
  if (!norms) {
    norms = tokenizeTextWithOffsets(word.text).map(({ norm }) => norm);
    normsByWord.set(word, norms);
  }
  return norms;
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
    for (const key of phraseKeys(words.flatMap(normsOf))) {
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
    words.flatMap((word) => {
      const { start, end } = word;
      const norms = normsOf(word);
      const step = (end - start) / norms.length;
      return norms.map((norm, i) => ({
        norm,
        track,
        start: start + step * i,
        end: start + step * (i + 1),
      }));
    }),
  );

const isCovered = ({ covered }: TranscribedTrack, begin: number, end: number): boolean =>
  covered.some(([from, to]) => from <= begin + 1 && to >= end - 1);

/** When each file starts, in seconds from the start of the recording. */
const startsOf = (tracks: TranscribedTrack[]): number[] => {
  let total = 0;
  return tracks.map(({ duration }) => (total += duration) - duration);
};

/** How many words were heard where somebody reads, and how long that took. */
interface Speech {
  words: number;
  seconds: number;
}

/** The number each word would have if nothing before it were missing from the transcript. */
const numberWords = (
  words: TranscriptWord[],
  tracks: TranscribedTrack[],
): { numbers: number[]; speech: Speech } => {
  const starts = startsOf(tracks);
  const times = words.map(({ track, start }) => starts[track]! + start);
  const gaps = times.slice(1).map((time, i) => time - times[i]!);
  const spoken = gaps.filter((gap) => gap <= MAX_PAUSE_SEC);
  const speech = { words: spoken.length, seconds: spoken.reduce((sum, gap) => sum + gap, 0) };
  const pace = speech.seconds / speech.words || SECONDS_PER_WORD;
  const unheard = (from: number, to: number) =>
    tracks.reduce((sum, { covered, duration }, i) => {
      const [begin, end] = [Math.max(from - starts[i]!, 0), Math.min(to - starts[i]!, duration)];
      const heard = covered.map(([a, b]) => Math.max(0, Math.min(b, end) - Math.max(a, begin)));
      return sum + Math.max(0, end - begin - heard.reduce((all, part) => all + part, 0));
    }, 0);
  let missing = 0;
  const numbers = words.map((_, i) => {
    if (i && gaps[i - 1]! > MAX_PAUSE_SEC) missing += unheard(times[i - 1]!, times[i]!) / pace;
    return i + missing;
  });
  return { numbers, speech };
};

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

/** So many words of the book can be so many heard ones, or the other way around. */
const withSlack = (words: number): number => Math.ceil(words * 1.3) + 5;

const median = (values: number[]): number =>
  [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)]!;

/** How many words are heard right before or right after one, up to so many. */
const countNextTo = (numbers: number[], at: number, step: 1 | -1, most: number): number => {
  let count = 0;
  while (count < most) {
    const next = numbers[at + step * (count + 1)];
    if (next === undefined || Math.abs(next - numbers[at]!) > count + 1.5) break;
    count += 1;
  }
  return count;
};

/**
 * Where in the transcript a section is read, found by its text alone: neither
 * the order of the files nor the chapter mapping has to be right. In several
 * parts, if there is something between them that wasn't heard.
 */
const locate = (
  section: IndexedSection,
  transcript: Map<string, number>,
  numbers: number[],
): Region[] => {
  const { norms } = section;
  const hits: PhraseHit[] = [];
  for (let i = 0; i + GRAM <= norms.length; i += 1) {
    const at = transcript.get(gramAt(norms, i));
    if (at !== undefined && at >= 0) hits.push({ token: i, at });
  }
  if (hits.length < minHits(norms.length)) return [];
  // A phrase quoted elsewhere in the book lands far from the others.
  const center = median(hits.map(({ token, at }) => numbers[at]! - token));
  const slack = Math.max(50, norms.length * 0.3);
  const near = hits.filter(({ token, at }) => Math.abs(numbers[at]! - token - center) <= slack);
  // One that is repeated nearby is out of order.
  const parts: PhraseHit[][] = [];
  for (const [token, at] of longestForwardChain(near.map((hit) => [hit.token, hit.at]))) {
    const last = parts.at(-1)?.at(-1);
    if (last && numbers[at]! - numbers[last.at]! - (at - last.at) < 1)
      parts.at(-1)!.push({ token, at });
    else parts.push([{ token, at }]);
  }
  return parts.map((part) => {
    const [first, last] = [part[0]!, part.at(-1)!];
    // The rest of the section before its first hit and after its last one.
    const before = withSlack(Math.min(first.token, MAX_EDGE_WORDS));
    const after = withSlack(Math.min(norms.length - last.token, MAX_EDGE_WORDS));
    return {
      first,
      last,
      from: first.at - countNextTo(numbers, first.at, -1, before),
      to: last.at + countNextTo(numbers, last.at, 1, after - 1) + 1,
    };
  });
};

interface SectionSegment extends AlignedSectionSegment {
  track: number;
  /** Where its text is in the section's. */
  startOffset: number;
  endOffset: number;
}

interface AlignedSection {
  section: IndexedSection;
  segments: SectionSegment[];
  matchedRatio: number;
  isPartial?: boolean;
}

const alignSection = (
  section: IndexedSection,
  words: TranscriptWord[],
  numbers: number[],
  parts: Region[],
  isPartial: boolean,
): AlignedSection | null => {
  const { tokens, norms } = section;
  const [{ first, from: heardFrom }, { last, to: heardTo }] = [parts[0]!, parts.at(-1)!];
  /** The heard word each word of the section is, or -1. */
  const mapping = new Int32Array(tokens.length).fill(-1);
  const align = (start: number, end: number, from: number, to: number) => {
    const heard = words.slice(from, to).map(({ norm }) => norm);
    for (const [i, at] of alignTokens(norms.slice(start, end), heard).entries()) {
      if (at >= 0) mapping[start + i] = from + at;
    }
  };
  if (!isPartial) align(0, norms.length, heardFrom, heardTo);
  let next = 0;
  for (const [i, part] of (isPartial ? parts : []).entries()) {
    // Only as much of the text as can be read in these words.
    const start = Math.max(next, part.first.token - withSlack(part.first.at - part.from));
    const end = part.last.token + withSlack(part.to - part.last.at);
    next = Math.min(end, parts[i + 1]?.first.token ?? norms.length);
    align(start, next, part.from, part.to);
  }

  const segments: SectionSegment[] = [];
  /** The words of these sentences that were heard, by their number in the section. */
  let matched: number[] = [];
  let readTo = 0;
  for (const [from, to] of sentenceBoundaries(section.text, tokens)) {
    const tokensHeard: number[] = [];
    for (let i = from; i <= to; i += 1) if (mapping[i]! >= 0) tokensHeard.push(i);
    const spoken = tokensHeard.map((i) => words[mapping[i]!]!);
    if (spoken.length < Math.max(1, (to - from + 1) * MIN_SENTENCE_RATIO)) continue;
    if (from - readTo > MAX_EDGE_GAP) {
      if (from > last.token) break;
      if (readTo <= first.token) {
        segments.length = 0;
        matched = [];
      }
    }
    readTo = to;
    matched.push(...tokensHeard);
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
      startOffset,
      endOffset,
      clipBegin: own[0]!.start,
      clipEnd: own.at(-1)!.end,
    });
  }
  if (!segments.length) return null;

  const matchedRatio = mapping.filter((at) => at >= 0).length / tokens.length;
  if (!isPartial)
    return matchedRatio >= MIN_MATCHED_RATIO ? { section, segments, matchedRatio } : null;

  // Around a part that is read, the section starts or ends, or nobody listened.
  // Where one is only quoted, something else is said.
  const [opening, closing] = [matched[0]!, matched.at(-1)!];
  const [since, until] = [mapping[opening]!, mapping[closing]!];
  const others =
    countNextTo(numbers, since, -1, Math.min(opening, MAX_EDGE_WORDS)) +
    countNextTo(numbers, until, 1, Math.min(tokens.length - 1 - closing, MAX_EDGE_WORDS));
  const isRead =
    matched.length >= Math.max(MIN_PARTIAL_WORDS, (until - since + 1 + others) * MIN_MATCHED_RATIO);
  return isRead ? { section, segments, matchedRatio, isPartial } : null;
};

/**
 * Gives the sentences read where nobody listened yet a time too, by the length
 * of their text: between the ones heard, and from there to where the section is
 * expected to begin and end. So it plays through before all of it is heard.
 */
const guessRest = (
  { section: { text, tokens }, segments }: AlignedSection,
  tracks: TranscribedTrack[],
  speech: Speech,
  expected: AudiobookAlignmentSpan[] = [],
): SectionSegment[] => {
  /** The edge of a part that was heard cuts off the sentence there. */
  const isCut = ({ track, clipBegin, clipEnd }: SectionSegment) =>
    tracks[track]!.covered.some(
      ([from, to]) =>
        (from > 0 && Math.abs(clipBegin - from) < 1) ||
        (to < tracks[track]!.duration && Math.abs(to - clipEnd) < 1),
    );
  const heard = segments.filter((segment) => !isCut(segment));
  if (!heard.length) return [];
  const starts = startsOf(tracks);
  const trackOf = (href?: string) => tracks.findIndex(({ audioHref }) => audioHref === href);
  const timeOf = (track: number, seconds: number) => (starts[track] ?? NaN) + seconds;
  const [first, last] = [heard[0]!, heard.at(-1)!];
  const begin = timeOf(first.track, first.clipBegin);
  const end = timeOf(last.track, last.clipEnd);
  const [opening, closing] = [expected[0], expected.at(-1)];
  const expectedBegin = timeOf(trackOf(opening?.audioHref), opening?.begin ?? 0);
  const expectedEnd = timeOf(trackOf(closing?.audioHref), closing?.end ?? 0);
  // A few sentences, with the pauses around a heading, don't tell how fast a chapter
  // is read. The time there is for it does, if what was heard can be a part of that.
  const expectedPace = (expectedEnd - expectedBegin) / tokens.length;
  const isLikely =
    Math.abs(speech.words * expectedPace - speech.seconds) < MAX_LEAD_SEC + speech.seconds / 3;
  const secondsPerWord = isLikely ? expectedPace : speech.seconds / speech.words;
  const pace = (secondsPerWord * tokens.length) / text.length;
  /** How long it takes to read this far on, of all there is on that side. */
  const timeFor = (length: number, all: number, time: number) => {
    const missing = all * pace - time;
    const isThere = Math.abs(missing) < 2 * MAX_LEAD_SEC && missing < (all * pace) / 3;
    if (!isThere) return length * pace;
    // It starts and ends with its audio, so that nothing is skipped. What is left
    // over are credits: more time on their side, and less on the other one.
    return length === all ? time : length * Math.min(pace, time / all);
  };
  const total = starts.at(-1)! + tracks.at(-1)!.duration;
  let next = 0;
  const timeAt = (offset: number) => {
    const [left, right] = [first.startOffset - offset, offset - last.endOffset];
    if (left >= 0)
      return Math.max(0, begin - timeFor(left, first.startOffset, begin - expectedBegin));
    if (right >= 0) {
      return Math.min(total, end + timeFor(right, text.length - last.endOffset, expectedEnd - end));
    }
    while (heard[next]!.startOffset < offset) next += 1;
    const [a, b] = [heard[next - 1]!, heard[next]!];
    const since = timeOf(a.track, a.clipEnd);
    const share = (offset - a.endOffset) / (b.startOffset - a.endOffset);
    return since + (timeOf(b.track, b.clipBegin) - since) * share;
  };

  const known = new Map(segments.map((segment) => [segment.startOffset, segment]));
  return sentenceBoundaries(text, tokens).flatMap(([from, to]) => {
    const startOffset = tokens[from]!.startOffset;
    const endOffset = sentenceEnd(text, tokens[to]!.endOffset);
    const segment = known.get(startOffset);
    if (segment && !isCut(segment)) return [segment];
    const [clipBegin, clipEnd] = [timeAt(startOffset), timeAt(endOffset)];
    // The file it is mostly in.
    const track = starts.findLastIndex((start) => start <= (clipBegin + clipEnd) / 2);
    const { audioHref, duration } = tracks[track]!;
    const clip = {
      clipBegin: Math.max(0, clipBegin - starts[track]!),
      clipEnd: Math.min(duration, clipEnd - starts[track]!),
    };
    // Somebody listened there, and it wasn't said.
    if (!segment && isCovered(tracks[track]!, clip.clipBegin, clip.clipEnd)) return [];
    return [
      {
        text: text.slice(startOffset, endOffset).replace(/\s+/g, ' ').trim(),
        audioHref,
        track,
        startOffset,
        endOffset,
        ...clip,
        isGuess: true as const,
      },
    ];
  });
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
  const byTrack = new Map<number, SectionSegment[]>();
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
  parts: Region[],
  tokenCount: number,
  words: TranscriptWord[],
  tracks: TranscribedTrack[],
): boolean => {
  const [{ first }, { last }] = [parts[0]!, parts.at(-1)!];
  const [opening, closing] = [words[first.at]!, words[last.at]!];
  const missingStart = tokenCount * MAX_MISSING_START * SECONDS_PER_WORD;
  const offsets = startsOf(tracks);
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
 * audio it is read in is there from start to end, or with what is known of it if
 * `isPartial` asks for that.
 */
export const alignBook = (
  sections: BookTextSection[],
  tracks: TranscribedTrack[],
  options: AlignBookOptions,
): AlignmentFile[] => {
  const words = flattenTracks(tracks);
  const transcript = indexTranscript(words);
  const { numbers, speech } = numberWords(words, tracks);

  const aligned: AlignedSection[] = [];
  for (const input of sections) {
    const section = indexSection(input);
    if (!section.tokens.length) continue;
    const parts = locate(section, transcript, numbers);
    if (!parts.length) continue;
    const isPartial = !isHeard(parts, section.tokens.length, words, tracks);
    if (isPartial && !options.isPartial) continue;
    const result = alignSection(section, words, numbers, parts, isPartial);
    if (!result) continue;
    if (isPartial) result.segments = guessRest(result, tracks, speech, options.expected);
    if (result.segments.length) aligned.push(result);
  }

  closeGaps(aligned, tracks, options.timed ?? []);

  return aligned.map(({ section, segments, matchedRatio, isPartial }) => {
    const timed = segments.map(({ track, startOffset: _, endOffset: __, ...segment }) => ({
      ...segment,
      audioHref: tracks[track]!.audioHref,
    }));
    return {
      schemaVersion: 1,
      sectionKey: section.key,
      bookHash: options.bookHash,
      source: options.source,
      matchedRatio,
      spans: spansOf(timed.filter(({ isGuess }) => !isGuess)),
      ...(isPartial ? { estimate: spansOf(timed) } : {}),
      segments: timed,
      updatedAt: Date.now(),
    };
  });
};
