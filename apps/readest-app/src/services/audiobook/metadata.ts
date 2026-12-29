import type { IAudioMetadata, IChapter } from 'music-metadata';

import type { AudiobookChapter } from '@/types/book';
import { getBaseFilename } from '@/utils/path';

type ChapterSource = Pick<IChapter, 'title' | 'start' | 'end' | 'timeScale'>;

export interface ParsedAudiobookFile {
  id: string;
  name: string;
  duration: number;
  title?: string;
  narrator?: string;
  trackNumber?: number;
  discNumber?: number;
  codec?: string;
  hasEmbeddedChapters?: boolean;
  chapters: AudiobookChapter[];
}

const chapterTime = (value: number | undefined, timeScale: number | undefined): number | null => {
  if (value === undefined || !Number.isFinite(value)) return null;
  return timeScale && timeScale > 0 ? value / timeScale : value;
};

export const buildAudiobookChapters = (
  fileId: string,
  fileName: string,
  duration: number,
  sourceChapters: ChapterSource[],
  fallbackLabel?: string,
  chapterFolder?: string,
): AudiobookChapter[] => {
  const starts = sourceChapters.map((chapter) => chapterTime(chapter.start, chapter.timeScale));
  const chapters = sourceChapters.flatMap((chapter, index) => {
    const start = starts[index] ?? null;
    const explicitEnd = chapterTime(chapter.end, chapter.timeScale);
    const rawEnd = explicitEnd ?? starts[index + 1] ?? duration;
    if (start === null || rawEnd === null) return [];
    // Clamping to the audio keeps a misread timescale from seeking past the
    // end, and leaves a chapter starting at or after it with no room, so the
    // check below drops it.
    const end = Math.min(rawEnd, duration);
    if (end <= start) return [];

    return [
      {
        id: `${fileId}:${index}`,
        fileId,
        label: chapter.title.trim() || `Chapter ${index + 1}`,
        start,
        end,
      },
    ];
  });

  if (chapters.length) return chapters;
  const label = fallbackLabel?.trim() || getBaseFilename(fileName);
  return [
    {
      id: `${fileId}:0`,
      fileId,
      label: chapterFolder ? `${chapterFolder} - ${label}` : label,
      start: 0,
      end: duration,
    },
  ];
};

const MP3_SAMPLE_BYTES = 16 * 1024;

const readMetadata = async (file: File): Promise<IAudioMetadata> => {
  // Keep the parser's sizeable codec graph out of the reader's initial chunk;
  // it is only needed after the user opens the pairing wizard and picks audio.
  const { parseBlob } = await import('music-metadata');
  const read = (audio: Blob, duration: boolean) =>
    parseBlob(audio, { duration, includeChapters: true, skipCovers: true });

  if (/\.mp3$/i.test(file.name)) {
    // Many don't say how long they are. Counting the frames of one takes a phone
    // seconds; at a constant bitrate the size tells as much. The first frames are
    // alike in the silence before the voice too, so look at some in the middle.
    const metadata = await read(file, false);
    const middle = Math.floor(file.size / 2);
    const sample = await file.slice(middle, middle + MP3_SAMPLE_BYTES).arrayBuffer();
    const { format } = await read(new Blob([sample], { type: 'audio/mpeg' }), false);
    const { codecProfile, bitrate } = metadata.format;
    if (codecProfile === 'CBR' && format.codecProfile === 'CBR' && format.bitrate === bitrate) {
      return metadata;
    }
  }
  return read(file, true);
};

export const parseAudiobookFile = async (
  file: File,
  fileId: string,
  chapterFolder?: string,
): Promise<ParsedAudiobookFile> => {
  const metadata = await readMetadata(file);
  const duration = metadata.format.duration ?? 0;
  if (!Number.isFinite(duration) || duration <= 0) {
    throw new Error(`Could not determine the duration of ${file.name}`);
  }

  const chapters = buildAudiobookChapters(
    fileId,
    file.name,
    duration,
    metadata.format.chapters ?? [],
    metadata.common.title,
    chapterFolder,
  );

  const title = metadata.common.album?.trim() || metadata.common.work?.trim() || undefined;
  const narrator =
    metadata.common.albumArtist?.trim() || metadata.common.artist?.trim() || undefined;
  const trackNumber =
    typeof metadata.common.trackNumber === 'number' && metadata.common.trackNumber > 0
      ? metadata.common.trackNumber
      : undefined;
  const discNumber =
    typeof metadata.common.discNumber === 'number' && metadata.common.discNumber > 0
      ? metadata.common.discNumber
      : undefined;
  const codec = metadata.format.codec?.trim() || undefined;
  const hasEmbeddedChapters = (metadata.format.chapters?.length ?? 0) > 0;
  return {
    id: fileId,
    name: file.name,
    duration,
    ...(title ? { title } : {}),
    ...(narrator ? { narrator } : {}),
    ...(trackNumber ? { trackNumber } : {}),
    ...(discNumber ? { discNumber } : {}),
    ...(codec ? { codec } : {}),
    ...(hasEmbeddedChapters ? { hasEmbeddedChapters } : {}),
    chapters,
  };
};
