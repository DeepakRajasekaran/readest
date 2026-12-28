import type { TranscribedTrack } from '@/services/audiobook/align/bookAligner';
import type { BookDoc } from '@/libs/document';
import type { AudiobookFile, AudiobookSidecar } from '@/types/book';
import { getFilename } from '@/utils/path';
import {
  flattenSegmentsToWords,
  parseExternalSmilPars,
  parseLrcToSegments,
  parseSrtToSegments,
  parseTranscriptJsonToSegments,
  parseVttToSegments,
} from './parseSidecars';
import type { TimedSegment } from './types';

type TextSidecar = Pick<AudiobookSidecar, 'kind' | 'name' | 'targetFileId'> & { text: string };

const parseSegments = ({ kind, text }: TextSidecar): TimedSegment[] => {
  switch (kind) {
    case 'srt':
      return parseSrtToSegments(text);
    case 'vtt':
      return parseVttToSegments(text);
    case 'lrc':
      return parseLrcToSegments(text);
    case 'transcript-json':
    case 'aeneas-json':
      return parseTranscriptJsonToSegments(text);
    default:
      return [];
  }
};

export const TEXT_SIDECAR_KINDS: ReadonlySet<AudiobookSidecar['kind']> = new Set([
  'srt',
  'vtt',
  'lrc',
  'transcript-json',
  'aeneas-json',
  'smil',
]);

const wholeFile = (file: AudiobookFile, segments: TimedSegment[]): TranscribedTrack => ({
  audioHref: file.path,
  duration: file.duration,
  words: flattenSegmentsToWords(segments.sort((a, b) => a.start - b.start)),
  covered: [[0, file.duration]],
});

// SMIL names the elements it times, so their text stands in for a transcript.
const smilTracks = async (
  smils: TextSidecar[],
  files: AudiobookFile[],
  book: Pick<BookDoc, 'sections'>,
): Promise<TranscribedTrack[]> => {
  const segmentsByFile = new Map<AudiobookFile, TimedSegment[]>();
  const docs = new Map<string, Document | undefined>();
  for (const smil of smils) {
    for (const par of parseExternalSmilPars(smil.text, smil.name)) {
      const page = getFilename(par.textHref);
      if (!docs.has(page)) {
        const section = book.sections.find(({ id, href }) => getFilename(href || id) === page);
        docs.set(page, await section?.createDocument());
      }
      const text = docs.get(page)?.getElementById(par.textId)?.textContent?.trim();
      const audioName = getFilename(par.audioHref);
      const file =
        files.length === 1 ? files[0] : files.find(({ name }) => getFilename(name) === audioName);
      if (!text || !file) continue;
      const segments = segmentsByFile.get(file) ?? [];
      segments.push({ text, start: par.clipBegin, end: par.clipEnd });
      segmentsByFile.set(file, segments);
    }
  }
  return [...segmentsByFile].map(([file, segments]) => wholeFile(file, segments));
};

/** The transcripts that subtitle and sync files give for the files they are for. */
export const tracksFromSidecars = async (
  sidecars: TextSidecar[],
  files: AudiobookFile[],
  book: Pick<BookDoc, 'sections'>,
): Promise<TranscribedTrack[]> => {
  const smils = sidecars.filter(({ kind }) => kind === 'smil');
  const parsed = sidecars
    .map((sidecar) => ({ sidecar, segments: parseSegments(sidecar) }))
    .filter(({ segments }) => segments.length > 0);

  // One subtitle file for a recording in several: its times run on over them.
  if (parsed.length === 1 && files.length > 1 && !parsed[0]!.sidecar.targetFileId) {
    const { segments } = parsed[0]!;
    let offset = 0;
    return files.map((file) => {
      const [begin, end] = [offset, offset + file.duration];
      offset = end;
      return wholeFile(
        file,
        segments
          .filter(({ start }) => start >= begin && start < end)
          .map((segment) => shiftSegment(segment, -begin)),
      );
    });
  }

  const tracks = new Map<string, TranscribedTrack>();
  for (const [i, { sidecar, segments }] of parsed.entries()) {
    const file =
      files.length === 1
        ? files[0]
        : (files.find(({ id }) => id === sidecar.targetFileId) ??
          // Named differently, but one for each file: take them in order.
          (parsed.length === files.length ? files[i] : undefined));
    if (file && !tracks.has(file.id)) tracks.set(file.id, wholeFile(file, segments));
  }
  return tracks.size > 0 ? [...tracks.values()] : smilTracks(smils, files, book);
};

export const shiftSegment = (segment: TimedSegment, by: number): TimedSegment => ({
  ...segment,
  start: segment.start + by,
  end: segment.end + by,
  ...(segment.words
    ? {
        words: segment.words.map((word) => ({
          ...word,
          start: word.start + by,
          end: word.end + by,
        })),
      }
    : {}),
});
