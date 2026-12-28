import { describe, expect, test } from 'vitest';
import {
  parseLrcToSegments,
  parseSrtToSegments,
  parseTranscriptJsonToSegments,
  parseVttToSegments,
} from '@/services/audiobook/sidecars/parseSidecars';

describe('audiobook sidecar parsers', () => {
  test('parses SRT cues and strips formatting tags', () => {
    const segments = parseSrtToSegments(
      `1\n00:00:01,000 --> 00:00:04,500\n<i>It was</i> a dark night.\n\n2\n00:00:05,000 --> 00:00:08,000\nThe wind howled.\n`,
    );
    expect(segments).toEqual([
      { text: 'It was a dark night.', start: 1, end: 4.5 },
      { text: 'The wind howled.', start: 5, end: 8 },
    ]);
  });

  test('parses WebVTT with inline word timestamps', () => {
    const segments = parseVttToSegments(
      `WEBVTT\n\nNOTE header\n\n00:00:01.000 --> 00:00:03.000\nHello <00:00:01.500>world <00:00:02.200>again\n`,
    );
    expect(segments).toHaveLength(1);
    expect(segments[0]?.words?.map((w) => w.text)).toEqual(['Hello', 'world', 'again']);
    expect(segments[0]?.words?.[1]?.start).toBe(1.5);
  });

  test('parses LRC, OpenAI verbose Whisper JSON, whisper.cpp JSON, and Aeneas JSON', () => {
    const lrc = parseLrcToSegments('[00:02.50]First line\n[00:06.00]Second line\n');
    expect(lrc[0]).toMatchObject({ text: 'First line', start: 2.5, end: 6 });

    const openai = parseTranscriptJsonToSegments(
      JSON.stringify({
        segments: [
          {
            start: 0,
            end: 2,
            text: 'Dr. Watson arrived.',
            words: [
              { word: 'Doctor', start: 0, end: 0.6 },
              { word: 'Watson', start: 0.6, end: 1.2 },
              { word: 'arrived.', start: 1.2, end: 2.0 },
            ],
          },
        ],
      }),
    );
    expect(openai[0]?.words).toHaveLength(3);

    const wcpp = parseTranscriptJsonToSegments(
      JSON.stringify({
        transcription: [{ offsets: { from: 1500, to: 4200 }, text: ' Hello there ' }],
      }),
    );
    expect(wcpp).toEqual([{ text: 'Hello there', start: 1.5, end: 4.2 }]);

    const aeneas = parseTranscriptJsonToSegments(
      JSON.stringify({
        fragments: [{ begin: '0.500', end: '3.250', lines: ['Line one.'] }],
      }),
    );
    expect(aeneas).toEqual([{ text: 'Line one.', start: 0.5, end: 3.25 }]);
  });
});
