/**
 * Interpolated sentence windows (§9.4 enhancement) and the live
 * sentence/word highlight target (word timings when available).
 */

import { describe, expect, it } from 'vitest';
import { alignWords, type RecognizedWord } from '@readerfriend/shared';
import {
  liveHighlightAt,
  sentenceStartForOffset,
  sentenceWindowAt,
} from '../src/reader/sentences';

const TEXT = 'First sentence here. Second one is a bit longer! Short end.';
// chunk occupies [100, 100 + len) of the chapter plain text
const CHUNK = { charStart: 100, charEnd: 100 + TEXT.length, text: TEXT };

/** Sentence text for a window; Intl.Segmenter includes trailing whitespace. */
function sentenceOf(w: { start: number; end: number }): string {
  return TEXT.slice(w.start - 100, w.end - 100).trimEnd();
}

describe('sentenceWindowAt', () => {
  it('returns the first sentence at position 0', () => {
    const w = sentenceWindowAt(CHUNK, 0, 60_000)!;
    expect(w.start).toBe(100);
    expect(sentenceOf(w)).toBe('First sentence here.');
  });

  it('returns the last sentence at the end of the chunk', () => {
    const w = sentenceWindowAt(CHUNK, 60_000, 60_000)!;
    expect(sentenceOf(w)).toBe('Short end.');
  });

  it('walks forward through the sentences as position advances', () => {
    const len = CHUNK.charEnd - CHUNK.charStart;
    const w1 = sentenceWindowAt(CHUNK, 0, 60_000)!;
    const w2 = sentenceWindowAt(CHUNK, Math.floor(60_000 * 0.5), 60_000)!;
    const w3 = sentenceWindowAt(CHUNK, 60_000, 60_000)!;
    expect(w2.start).toBeGreaterThan(w1.start);
    expect(w3.start).toBeGreaterThan(w2.start);
    // Windows sit inside the chunk's plain-text range.
    for (const w of [w1, w2, w3]) {
      expect(w.start).toBeGreaterThanOrEqual(CHUNK.charStart);
      expect(w.end).toBeLessThanOrEqual(CHUNK.charEnd);
    }
    expect(len).toBeGreaterThan(0);
  });

  it('clamps positions outside [0, duration]', () => {
    const early = sentenceWindowAt(CHUNK, -5_000, 60_000)!;
    const late = sentenceWindowAt(CHUNK, 999_999, 60_000)!;
    expect(sentenceOf(early)).toBe('First sentence here.');
    expect(sentenceOf(late)).toBe('Short end.');
  });

  it('handles an unknown duration by pointing at the first sentence', () => {
    const w = sentenceWindowAt(CHUNK, 12_345, 0)!;
    expect(sentenceOf(w)).toBe('First sentence here.');
  });
});

describe('sentenceStartForOffset', () => {
  it('returns the sentence containing the tapped offset', () => {
    // Offset inside "Second one is a bit longer!" (starts at index 21).
    expect(sentenceStartForOffset(CHUNK, 100 + 25)).toBe(100 + 21);
  });

  it('snaps a mid-word tap to that sentence\'s start', () => {
    expect(sentenceStartForOffset(CHUNK, 100 + 22)).toBe(100 + 21);
  });

  it('resolves offsets past the last sentence to the last sentence start', () => {
    expect(sentenceStartForOffset(CHUNK, 100 + TEXT.length + 50)).toBe(100 + 49);
  });

  it('resolves the chunk start to the first sentence', () => {
    expect(sentenceStartForOffset(CHUNK, 100)).toBe(100);
  });
});

describe('liveHighlightAt', () => {
  // One recognized word per text word, 400ms apart, after 300ms of silence.
  const rec: RecognizedWord[] = TEXT.split(' ').map((word, i) => ({
    word,
    startMs: 300 + i * 400,
    endMs: 300 + i * 400 + 350,
  }));
  const words = alignWords(TEXT, rec)!.words;

  /** Text of an absolute range, for readable assertions. */
  const textOf = (r: { start: number; end: number } | null) =>
    r ? TEXT.slice(r.start - 100, r.end - 100).trimEnd() : null;

  it('follows word timings: the spoken word and its sentence', () => {
    // "Second" is word index 3 → starts at 300 + 3*400 = 1500ms.
    const at = liveHighlightAt(CHUNK, 1_600, 60_000, words);
    expect(textOf(at.word)).toBe('Second');
    expect(textOf(at.sentence)).toBe('Second one is a bit longer!');
  });

  it('holds the last word through the pause after it', () => {
    // "here" (index 2) spans 1100–1450ms; at 1480ms nothing new has started.
    const at = liveHighlightAt(CHUNK, 1_480, 60_000, words);
    expect(textOf(at.word)).toBe('here');
    expect(textOf(at.sentence)).toBe('First sentence here.');
  });

  it('shows the first sentence and no word during leading silence', () => {
    const at = liveHighlightAt(CHUNK, 100, 60_000, words);
    expect(at.word).toBeNull();
    expect(textOf(at.sentence)).toBe('First sentence here.');
  });

  it('ignores the linear estimate when timings exist', () => {
    // Linear interpolation over a 60s duration would still be in sentence 1
    // at 4.5s; the timings say the last sentence ("Short", index 9 → 3900ms).
    const at = liveHighlightAt(CHUNK, 4_500, 60_000, words);
    expect(textOf(at.sentence)).toBe('Short end.');
  });

  it('falls back to the interpolated sentence and no word without timings', () => {
    const at = liveHighlightAt(CHUNK, 60_000, 60_000, null);
    expect(at.word).toBeNull();
    expect(textOf(at.sentence)).toBe('Short end.');
  });
});
