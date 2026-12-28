import type { AudiobookAlignmentSource, AudiobookAlignmentSpan } from '@/types/book';

export interface TimedWord {
  text: string;
  start: number;
  end: number;
}

export interface TimedSegment {
  text: string;
  start: number;
  end: number;
  words?: TimedWord[];
}

/** A sentence of the book and the part of the recording it is read in. */
export interface AlignedSectionSegment {
  text: string;
  audioHref: string;
  clipBegin: number;
  clipEnd: number;
}

export interface AlignmentFile {
  schemaVersion: 1;
  sectionKey: string;
  bookHash: string;
  source: AudiobookAlignmentSource;
  /** Share of the section's words that were heard. */
  matchedRatio: number;
  spans: AudiobookAlignmentSpan[];
  segments: AlignedSectionSegment[];
  updatedAt: number;
}
