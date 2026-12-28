import type { AudiobookChapter, AudiobookLayoutKind, AudiobookSidecarKind } from '@/types/book';
import { getBaseFilename, getFileExtension, getFilename } from '@/utils/path';

export const AUDIO_EXTENSIONS = new Set([
  'mp3',
  'm4a',
  'm4b',
  'm4p',
  'aac',
  'mp4',
  'ogg',
  'oga',
  'opus',
  'flac',
  'wav',
  'webm',
  'mka',
  'wma',
]);

export const SIDECAR_EXTENSIONS = new Set([
  'smil',
  'srt',
  'vtt',
  'lrc',
  'json',
  'cue',
  'opf',
  'm3u',
  'm3u8',
  'txt',
  'csv',
]);

export const ALL_AUDIOBOOK_SCAN_EXTENSIONS = [
  ...AUDIO_EXTENSIONS,
  ...SIDECAR_EXTENSIONS,
  'jpg',
  'jpeg',
  'png',
  'webp',
];

const COVER_EXTENSIONS = new Set(['jpg', 'jpeg', 'png', 'webp']);

const NOISE_SEGMENTS = new Set(['__macosx', '.ds_store', 'thumbs.db', 'desktop.ini', '.git']);

const FRONT_MATTER_RE =
  /\b(opening\s*credits?|front\s*matter|title\s*page|copyright|dedication|epigraph|foreword|preface|prologue|introduction|intro|acknowledg(?:e)?ments?|table\s+of\s+contents)\b/i;

const BACK_MATTER_RE =
  /\b(epilogue|afterword|outro|end\s*credits?|closing\s*credits?|closing|appendix|glossary|bibliography|notes|index|about\s+the\s+author|bonus|interview|sample|preview|excerpt|teaser)\b/i;

const CONTAINER_NUMBER_RE =
  /\b(?:disc|disk|cd|part|pt\.?|vol(?:ume)?|book|bk\.?|section|sec\.?|side)\s*([ivxlcdm]+|\d+|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|twenty)\b/i;

const CHAPTER_RANGE_RE = /\b(?:ch(?:apter)?s?\.?|ep(?:isode)?s?\.?)\s*\d+\s*[-–—to]+\s*\d+/i;

const WORD_NUMBERS: Record<string, number> = {
  zero: 0,
  one: 1,
  two: 2,
  three: 3,
  four: 4,
  five: 5,
  six: 6,
  seven: 7,
  eight: 8,
  nine: 9,
  ten: 10,
  eleven: 11,
  twelve: 12,
  thirteen: 13,
  fourteen: 14,
  fifteen: 15,
  sixteen: 16,
  seventeen: 17,
  eighteen: 18,
  nineteen: 19,
  twenty: 20,
  thirty: 30,
  forty: 40,
  fifty: 50,
};

const ROMAN_VALUES: Record<string, number> = {
  i: 1,
  v: 5,
  x: 10,
  l: 50,
  c: 100,
  d: 500,
  m: 1000,
};

export const parseFlexibleNumber = (raw: string): number | null => {
  const token = raw.trim().toLowerCase();
  if (!token) return null;
  if (/^\d+$/.test(token)) return Number.parseInt(token, 10);
  // "Twenty-One" is two of them.
  const [word, ones] = token.split(/[\s-]/);
  if (word! in WORD_NUMBERS) return WORD_NUMBERS[word!]! + (WORD_NUMBERS[ones ?? ''] ?? 0);
  if (/^[ivxlcdm]+$/.test(token)) {
    let total = 0;
    let prev = 0;
    for (let i = token.length - 1; i >= 0; i -= 1) {
      const value = ROMAN_VALUES[token[i]!]!;
      total += value < prev ? -value : value;
      prev = Math.max(prev, value);
    }
    return total > 0 && total <= 500 ? total : null;
  }
  return null;
};

export interface ScannedAudioEntry {
  path: string;
  /** Path relative to the selected root folder, using `/` separators. */
  relativePath: string;
  name?: string;
  size?: number;
  file?: File;
}

export interface DiscoveredAudioTrack extends ScannedAudioEntry {
  name: string;
  extension: string;
  containerPath: string;
  containerNumber: number | null;
  /** The name of its folder, where chapters have a folder each. A disc says nothing about them. */
  chapterFolder?: string;
  matterRole: 'front' | 'body' | 'back';
  isDuplicate: boolean;
  duplicateOf?: string;
  discNumber?: number;
  trackNumber?: number;
  hasEmbeddedChapters?: boolean;
  duration?: number;
}

export interface DiscoveredSidecar extends ScannedAudioEntry {
  name: string;
  extension: string;
  kind: AudiobookSidecarKind;
  matchedAudioPath?: string;
}

export interface AudiobookAnalysis {
  layoutKind: AudiobookLayoutKind;
  orderingSource: 'playlist' | 'tags' | 'natural' | 'single';
  audioTracks: DiscoveredAudioTrack[];
  duplicates: DiscoveredAudioTrack[];
  sidecars: DiscoveredSidecar[];
  playlists: DiscoveredSidecar[];
  coverImages: ScannedAudioEntry[];
  ignored: ScannedAudioEntry[];
  hasNestedFolders: boolean;
  hasMixedFormats: boolean;
  hasCreditsOrBonus: boolean;
  warnings: string[];
}

const naturalCollator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });

const normalizeRelPath = (rel: string): string => rel.replace(/\\/g, '/').replace(/^\/+/, '');

const isNoiseEntry = (entry: ScannedAudioEntry): boolean => {
  const rel = normalizeRelPath(entry.relativePath || entry.name || entry.path);
  const parts = rel.split('/').filter(Boolean);
  if (parts.some((part) => NOISE_SEGMENTS.has(part.toLowerCase()))) return true;
  const filename = parts.at(-1) ?? '';
  if (!filename || filename.startsWith('.')) return true;
  if (entry.size === 0) return true;
  return false;
};

export const classifySidecarKind = (name: string, ext: string): AudiobookSidecarKind | null => {
  const lower = name.toLowerCase();
  if (ext === 'smil') return 'smil';
  if (ext === 'srt') return 'srt';
  if (ext === 'vtt') return 'vtt';
  if (ext === 'lrc') return 'lrc';
  if (ext === 'cue') return 'cue';
  if (ext === 'm3u' || ext === 'm3u8' || ext === 'opf') return 'playlist';
  if (ext === 'json') {
    if (lower.includes('aeneas') || lower.includes('syncmap')) return 'aeneas-json';
    if (lower === 'metadata.json' || lower === 'package.json') return null;
    return 'transcript-json';
  }
  if (ext === 'txt' || ext === 'csv') {
    if (/chapter|timestamp|tracklist|ffmetadata|toc/.test(lower)) return 'chapters-txt';
    return null;
  }
  return null;
};

const parseContainerInfo = (
  relPath: string,
): { containerPath: string; containerNumber: number | null } => {
  const parts = normalizeRelPath(relPath).split('/').filter(Boolean);
  if (parts.length <= 1) return { containerPath: '', containerNumber: null };
  const dirParts = parts.slice(0, -1);
  const containerPath = dirParts.join('/');
  // Prefer the innermost folder carrying an explicit disc/part/volume number.
  for (let i = dirParts.length - 1; i >= 0; i -= 1) {
    const match = CONTAINER_NUMBER_RE.exec(dirParts[i]!);
    if (match) {
      return { containerPath, containerNumber: parseFlexibleNumber(match[1]!) };
    }
  }
  return { containerPath, containerNumber: null };
};

const classifyMatterRole = (name: string): 'front' | 'body' | 'back' => {
  const stem = getBaseFilename(name);
  // Explicit numbered chapters override words inside titles like "Ch 05 - Introduction".
  if (/^(?:ch(?:apter)?\s*)?\d+\b/i.test(stem) && !/^00\b/.test(stem)) {
    if (BACK_MATTER_RE.test(stem) && !/\bchapter\b/i.test(stem)) return 'back';
    return 'body';
  }
  if (FRONT_MATTER_RE.test(stem)) return 'front';
  if (BACK_MATTER_RE.test(stem)) return 'back';
  return 'body';
};

const stemKey = (name: string): string =>
  getBaseFilename(name)
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();

const matchSidecarToTrack = (
  sidecar: DiscoveredSidecar,
  tracks: DiscoveredAudioTrack[],
): string | undefined => {
  if (!tracks.length) return undefined;
  const sidecarStem = stemKey(sidecar.name);
  const sidecarDir = normalizeRelPath(sidecar.relativePath).split('/').slice(0, -1).join('/');

  // Exact stem match in same directory first, then anywhere.
  const exactSameDir = tracks.find(
    (t) => t.containerPath === sidecarDir && stemKey(t.name) === sidecarStem,
  );
  if (exactSameDir) return exactSameDir.path;

  const exactAny = tracks.find((t) => stemKey(t.name) === sidecarStem);
  if (exactAny) return exactAny.path;

  // Single audio track: pair any alignment/chapter sidecar directly.
  if (tracks.length === 1) return tracks[0]!.path;

  // Prefix/substring match in same directory.
  const prefixMatch = tracks.find((t) => {
    const tStem = stemKey(t.name);
    return (
      t.containerPath === sidecarDir &&
      tStem.length >= 3 &&
      (sidecarStem.startsWith(tStem) || tStem.startsWith(sidecarStem))
    );
  });
  return prefixMatch?.path;
};

/**
 * Parses an `.m3u` / `.m3u8` playlist into ordered relative/basename entries.
 */
export const parseM3uPlaylist = (content: string): string[] =>
  content
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith('#'))
    .map((line) => normalizeRelPath(line));

/**
 * Parses a simple chapter timestamp text file:
 * - `00:00:00 Chapter 1` / `01:23:45.500 - Title`
 * - Audacity label track: `12.500\t45.000\tChapter 1`
 * - FFMETADATA `[CHAPTER]` blocks with `TIMEBASE`, `START`, `END`, `title`
 */
export const parseChaptersText = (
  content: string,
  fileId: string,
  totalDuration: number,
): AudiobookChapter[] => {
  if (/\[CHAPTER\]/i.test(content)) {
    const blocks = content.split(/\[CHAPTER\]/i).slice(1);
    const parsed: { start: number; end?: number; title: string }[] = [];
    for (const block of blocks) {
      const timebaseRaw = /^TIMEBASE\s*=\s*(\d+)\/(\d+)/im.exec(block);
      const scale = timebaseRaw ? Number(timebaseRaw[1]) / Number(timebaseRaw[2]) : 0.001;
      const startRaw = /^START\s*=\s*(\d+)/im.exec(block);
      const endRaw = /^END\s*=\s*(\d+)/im.exec(block);
      const titleRaw = /^title\s*=\s*(.+)$/im.exec(block);
      if (!startRaw) continue;
      parsed.push({
        start: Number(startRaw[1]) * scale,
        ...(endRaw ? { end: Number(endRaw[1]) * scale } : {}),
        title: titleRaw?.[1]?.trim() || `Chapter ${parsed.length + 1}`,
      });
    }
    return buildChaptersFromStarts(fileId, totalDuration, parsed);
  }

  const rows: { start: number; end?: number; title: string }[] = [];
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const audacity = /^(\d+(?:\.\d+)?)\t(\d+(?:\.\d+)?)\t(.+)$/.exec(line);
    if (audacity) {
      rows.push({
        start: Number(audacity[1]),
        end: Number(audacity[2]),
        title: audacity[3]!.trim(),
      });
      continue;
    }
    const stamp = /^(\d{1,2}:\d{2}(?::\d{2})?(?:[.,]\d{1,3})?)\s*(?:[-–—|:]\s*)?(.*)$/.exec(line);
    if (!stamp) continue;
    const start = parseTimeStamp(stamp[1]!);
    if (start === null) continue;
    rows.push({
      start,
      title: stamp[2]!.trim() || `Chapter ${rows.length + 1}`,
    });
  }
  return buildChaptersFromStarts(fileId, totalDuration, rows);
};

/**
 * Parses a `.cue` sheet into chapters mapped onto the referenced file's timeline.
 */
export const parseCueSheet = (
  content: string,
  fileId: string,
  totalDuration: number,
): AudiobookChapter[] => {
  const rows: { start: number; title: string }[] = [];
  const trackBlocks = content.split(/^\s*TRACK\s+\d+/im).slice(1);
  for (const block of trackBlocks) {
    const titleMatch = /^\s*TITLE\s+"?([^"\r\n]+)"?/im.exec(block);
    const indexMatch = /^\s*INDEX\s+01\s+(\d+):(\d{2}):(\d{2})/im.exec(block);
    if (!indexMatch) continue;
    // CUE frames are 75 frames per second.
    const start = Number(indexMatch[1]) * 60 + Number(indexMatch[2]) + Number(indexMatch[3]) / 75;
    rows.push({
      start,
      title: titleMatch?.[1]?.trim() || `Track ${rows.length + 1}`,
    });
  }
  return buildChaptersFromStarts(fileId, totalDuration, rows);
};

const parseTimeStamp = (raw: string): number | null => {
  const normalized = raw.replace(',', '.');
  const parts = normalized.split(':').map(Number);
  if (parts.some((n) => !Number.isFinite(n))) return null;
  if (parts.length === 2) return parts[0]! * 60 + parts[1]!;
  if (parts.length === 3) return parts[0]! * 3600 + parts[1]! * 60 + parts[2]!;
  return null;
};

const buildChaptersFromStarts = (
  fileId: string,
  totalDuration: number,
  rows: { start: number; end?: number; title: string }[],
): AudiobookChapter[] => {
  const sorted = [...rows].sort((a, b) => a.start - b.start);
  const chapters: AudiobookChapter[] = [];
  for (let i = 0; i < sorted.length; i += 1) {
    const row = sorted[i]!;
    const rawEnd = row.end ?? sorted[i + 1]?.start ?? totalDuration;
    const end = totalDuration > 0 ? Math.min(rawEnd, totalDuration) : rawEnd;
    if (end <= row.start) continue;
    chapters.push({
      id: `${fileId}:${i}`,
      fileId,
      label: row.title,
      start: row.start,
      end,
    });
  }
  return chapters;
};

const hasUsableTrackTags = (tracks: DiscoveredAudioTrack[]): boolean => {
  if (tracks.length < 2) return false;
  const tagged = tracks.filter((t) => typeof t.trackNumber === 'number' && t.trackNumber > 0);
  if (tagged.length / tracks.length < 0.8) return false;
  const keys = new Set(tagged.map((t) => `${t.discNumber ?? 1}:${t.trackNumber}`));
  return keys.size === tagged.length;
};

/** "Chapter Nine" and "Chapter IX" are sorted as "Chapter 9". */
const sortKey = (name: string): string =>
  name.replace(/\b(chapter|part)[\s._-]+([a-z]+(?:-[a-z]+)?)/gi, (match, word, number) => {
    const num = parseFlexibleNumber(number);
    return num === null ? match : `${word} ${num}`;
  });

const compareByContainerAndNatural = (a: DiscoveredAudioTrack, b: DiscoveredAudioTrack): number => {
  if (a.containerPath !== b.containerPath) {
    if (
      a.containerNumber !== null &&
      b.containerNumber !== null &&
      a.containerNumber !== b.containerNumber
    ) {
      return a.containerNumber - b.containerNumber;
    }
    return naturalCollator.compare(sortKey(a.containerPath), sortKey(b.containerPath));
  }
  const roleRank = { front: 0, body: 1, back: 2 };
  // Keep explicit numbered files together even if their title mentions "intro" or "epilogue".
  const aStartsWithNum = /^\d+/.test(a.name);
  const bStartsWithNum = /^\d+/.test(b.name);
  if (!aStartsWithNum && !bStartsWithNum && a.matterRole !== b.matterRole) {
    return roleRank[a.matterRole] - roleRank[b.matterRole];
  }
  return naturalCollator.compare(sortKey(a.name), sortKey(b.name));
};

export interface AnalyzeOptions {
  /** Optional explicit track ordering read from a `.m3u`/`.m3u8`/`.opf` playlist. */
  playlistOrder?: string[];
  /** Optional enriched tag metadata keyed by `entry.path`. */
  trackMetadata?: Record<
    string,
    { discNumber?: number; trackNumber?: number; hasEmbeddedChapters?: boolean; duration?: number }
  >;
}

/**
 * Analyzes an arbitrary selection of files (single file, flat multi-file, or
 * deeply nested folder) into a classified, ordered, deduplicated audiobook plan.
 */
export const analyzeAudiobookEntries = (
  entries: ScannedAudioEntry[],
  options: AnalyzeOptions = {},
): AudiobookAnalysis => {
  const ignored: ScannedAudioEntry[] = [];
  const coverImages: ScannedAudioEntry[] = [];
  const sidecars: DiscoveredSidecar[] = [];
  const playlists: DiscoveredSidecar[] = [];
  const rawAudio: DiscoveredAudioTrack[] = [];

  for (const entry of entries) {
    if (isNoiseEntry(entry)) {
      ignored.push(entry);
      continue;
    }
    const name = entry.name || getFilename(entry.path);
    const ext = getFileExtension(name);
    const rel = normalizeRelPath(entry.relativePath || name);

    if (AUDIO_EXTENSIONS.has(ext)) {
      const { containerPath, containerNumber } = parseContainerInfo(rel);
      const extra = options.trackMetadata?.[entry.path];
      rawAudio.push({
        ...entry,
        name,
        relativePath: rel,
        extension: ext,
        containerPath,
        containerNumber,
        matterRole: classifyMatterRole(name),
        isDuplicate: false,
        ...extra,
      });
      continue;
    }

    if (COVER_EXTENSIONS.has(ext)) {
      coverImages.push({ ...entry, name, relativePath: rel });
      continue;
    }

    const sidecarKind = classifySidecarKind(name, ext);
    if (sidecarKind) {
      const sc: DiscoveredSidecar = {
        ...entry,
        name,
        relativePath: rel,
        extension: ext,
        kind: sidecarKind,
      };
      if (sidecarKind === 'playlist') playlists.push(sc);
      else sidecars.push(sc);
      continue;
    }

    ignored.push(entry);
  }

  const flagCopies = (copies: DiscoveredAudioTrack[], [original]: DiscoveredAudioTrack[]) => {
    for (const track of copies) {
      Object.assign(track, { isDuplicate: true, duplicateOf: original!.path });
    }
  };
  // A folder is a copy if another one has all of its files, unless their numbers differ: tracks
  // cut to one length have the same name and size in the folder of every chapter or disc.
  const numbersOf = ([track]: DiscoveredAudioTrack[]) =>
    [track!.containerNumber, sortKey(track!.containerPath).match(/\d+/g)].join('');
  const folders = [...Map.groupBy(rawAudio, ({ containerPath }) => containerPath).values()];
  folders.sort((a, b) => b.length - a.length);
  for (const [i, folder] of folders.entries()) {
    const original = folders
      .slice(0, i)
      .find(
        (other) =>
          new Set([numbersOf(folder), numbersOf(other), '']).size < 3 &&
          folder.every(
            ({ name, size }) => size && other.some((t) => t.name === name && t.size === size),
          ),
      );
    if (original) flagCopies(folder, original);
  }
  // So is an M4B beside its MP3s, which is as long: keep the one that is cut into chapters.
  const lengthOf = (tracks: DiscoveredAudioTrack[]) =>
    tracks.reduce((sum, { duration = 0 }) => sum + duration, 0);
  const cutsOf = (tracks: DiscoveredAudioTrack[]) =>
    tracks.some(({ hasEmbeddedChapters }) => hasEmbeddedChapters) ? 1e6 : tracks.length;
  const formatsOf = Map.groupBy(
    rawAudio.filter(({ isDuplicate }) => !isDuplicate),
    ({ extension }) => extension,
  );
  const [recording = [], ...others] = [...formatsOf.values()].sort((a, b) => cutsOf(b) - cutsOf(a));
  for (const other of others) {
    if (Math.abs(lengthOf(other) / lengthOf(recording) - 1) < 0.01) flagCopies(other, recording);
  }
  const uniqueTracks = rawAudio.filter(({ isDuplicate }) => !isDuplicate);
  const duplicates = rawAudio.filter(({ isDuplicate }) => isDuplicate);

  // Order tracks: playlist > consistent disc/track tags > smart container + natural order.
  let orderingSource: AudiobookAnalysis['orderingSource'] = 'natural';
  if (uniqueTracks.length <= 1) {
    orderingSource = 'single';
  } else if (options.playlistOrder?.length) {
    const indexByRef = new Map<string, number>();
    options.playlistOrder.forEach((ref, idx) => {
      indexByRef.set(ref.toLowerCase(), idx);
      indexByRef.set(getFilename(ref).toLowerCase(), idx);
    });
    const matched = uniqueTracks.filter(
      (t) => indexByRef.has(t.relativePath.toLowerCase()) || indexByRef.has(t.name.toLowerCase()),
    );
    if (matched.length / uniqueTracks.length >= 0.8) {
      orderingSource = 'playlist';
      uniqueTracks.sort((a, b) => {
        const ia =
          indexByRef.get(a.relativePath.toLowerCase()) ??
          indexByRef.get(a.name.toLowerCase()) ??
          Number.MAX_SAFE_INTEGER;
        const ib =
          indexByRef.get(b.relativePath.toLowerCase()) ??
          indexByRef.get(b.name.toLowerCase()) ??
          Number.MAX_SAFE_INTEGER;
        return ia !== ib ? ia - ib : compareByContainerAndNatural(a, b);
      });
    } else {
      uniqueTracks.sort(compareByContainerAndNatural);
    }
  } else if (hasUsableTrackTags(uniqueTracks)) {
    orderingSource = 'tags';
    uniqueTracks.sort((a, b) => {
      const da = a.discNumber ?? 1;
      const db = b.discNumber ?? 1;
      if (da !== db) return da - db;
      return (a.trackNumber ?? 0) - (b.trackNumber ?? 0);
    });
  } else {
    uniqueTracks.sort(compareByContainerAndNatural);
  }

  // Match sidecars to tracks.
  for (const sidecar of sidecars) {
    sidecar.matchedAudioPath = matchSidecarToTrack(sidecar, uniqueTracks);
  }

  const containers = new Set(uniqueTracks.map((t) => t.containerPath).filter(Boolean));
  if (containers.size > 1) {
    for (const track of uniqueTracks) {
      if (track.containerNumber === null) track.chapterFolder = getFilename(track.containerPath);
    }
  }
  const formats = new Set(uniqueTracks.map((t) => t.extension));
  const hasNestedFolders =
    containers.size > 1 || (containers.size === 1 && uniqueTracks.some((t) => !t.containerPath));
  const hasMixedFormats = formats.size > 1;
  const hasCreditsOrBonus = uniqueTracks.some((t) => t.matterRole !== 'body');
  const hasRangeFile = uniqueTracks.some((t) => CHAPTER_RANGE_RE.test(t.name));
  const hasAlignmentSidecar = sidecars.some((s) =>
    ['smil', 'srt', 'vtt', 'lrc', 'transcript-json', 'aeneas-json'].includes(s.kind),
  );

  let layoutKind: AudiobookLayoutKind;
  if (hasAlignmentSidecar) {
    layoutKind = 'sidecar-bundle';
  } else if (uniqueTracks.length === 1) {
    const only = uniqueTracks[0]!;
    const hasSidecarChapters = sidecars.some((s) => s.kind === 'cue' || s.kind === 'chapters-txt');
    layoutKind =
      only.hasEmbeddedChapters || hasSidecarChapters ? 'single-chaptered' : 'single-unchaptered';
  } else if (hasRangeFile) {
    layoutKind = 'mixed-multi';
  } else if (hasNestedFolders) {
    layoutKind = 'hierarchical-multi';
  } else {
    layoutKind = 'flat-multi';
  }

  const warnings: string[] = [];
  if (duplicates.length > 0) {
    warnings.push(`${duplicates.length} duplicate audio file(s) detected and skipped.`);
  }
  if (hasMixedFormats) {
    warnings.push(`Mixed audio formats found (${[...formats].sort().join(', ')}).`);
  }
  if (uniqueTracks.length === 0) {
    warnings.push('No supported audio files found in the selection.');
  }

  return {
    layoutKind,
    orderingSource,
    audioTracks: uniqueTracks,
    duplicates,
    sidecars,
    playlists,
    coverImages,
    ignored,
    hasNestedFolders,
    hasMixedFormats,
    hasCreditsOrBonus,
    warnings,
  };
};
