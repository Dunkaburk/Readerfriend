import { describe, expect, it } from 'vitest';
import {
  alignWords,
  msForOffset,
  normalizeWord,
  segmentWords,
  wordIndexAt,
  type RecognizedWord,
  type WordTiming,
} from '../src/alignment';

/** Recognized words with Whisper-style leading spaces/punctuation, 300ms each. */
function recognized(text: string, stepMs = 300, offsetMs = 0): RecognizedWord[] {
  return text.split(' ').map((word, i) => ({
    word: ` ${word}`,
    startMs: offsetMs + i * stepMs,
    endMs: offsetMs + i * stepMs + stepMs - 40,
  }));
}

function wordsOf(text: string, timings: WordTiming[]): string[] {
  return timings.map((w) => text.slice(w.start, w.end));
}

describe('normalizeWord / segmentWords', () => {
  it('folds case, diacritics, and punctuation', () => {
    expect(normalizeWord('Café,')).toBe('cafe');
    expect(normalizeWord('“Don’t!”')).toBe('dont');
    expect(normalizeWord('1,000')).toBe('1000');
  });

  it('returns word tokens with offsets, skipping punctuation and spaces', () => {
    const text = '“Well,” she said — twice.';
    const tokens = segmentWords(text);
    expect(tokens.map((t) => text.slice(t.start, t.end))).toEqual(['Well', 'she', 'said', 'twice']);
    expect(tokens.map((t) => t.norm)).toEqual(['well', 'she', 'said', 'twice']);
  });
});

describe('alignWords', () => {
  it('times every word from an exact transcript', () => {
    const text = 'The quick brown fox jumps over the lazy dog.';
    const result = alignWords(text, recognized('The quick brown fox jumps over the lazy dog.'))!;
    expect(result).not.toBeNull();
    expect(wordsOf(text, result.words)).toEqual(['The', 'quick', 'brown', 'fox', 'jumps', 'over', 'the', 'lazy', 'dog']);
    expect(result.words.map((w) => w.startMs)).toEqual([0, 300, 600, 900, 1200, 1500, 1800, 2100, 2400]);
    expect(result.words.every((w) => w.timed)).toBe(true);
    expect(result.matchRatio).toBe(1);
  });

  it('keeps timing from a misheard word in the same slot', () => {
    const text = 'Hermione walked to Hogwarts today.';
    const result = alignWords(text, recognized('Her mighty walked to hog warts today.'))!;
    const byWord = Object.fromEntries(result.words.map((w) => [text.slice(w.start, w.end), w]));
    // "walked" still lines up with its recognized twin at index 2.
    expect(byWord['walked']!.startMs).toBe(600);
    expect(byWord['today']!.startMs).toBe(1800);
    // "Hermione" spans the recognizer's "Her mighty".
    expect(byWord['Hermione']!.startMs).toBe(0);
    expect(byWord['Hermione']!.endMs).toBe(560);
    // Likewise "Hogwarts" spans "hog warts".
    expect(byWord['Hogwarts']!.startMs).toBe(1200);
    expect(byWord['Hogwarts']!.endMs).toBe(1760);
    // Prefix near-matches ("her"/"hermione") still count toward quality.
    expect(result.matchRatio).toBe(1);
  });

  it('interpolates words the recognizer dropped between their neighbours', () => {
    const text = 'One two three four five.';
    const rec: RecognizedWord[] = [
      { word: 'One', startMs: 0, endMs: 200 },
      { word: 'two', startMs: 300, endMs: 500 },
      // "three" and "four" missing.
      { word: 'five', startMs: 1500, endMs: 1700 },
    ];
    const result = alignWords(text, rec)!;
    const [, two, three, four, five] = result.words;
    expect(three!.timed).toBe(false);
    expect(four!.timed).toBe(false);
    expect(three!.startMs).toBe(two!.endMs);
    expect(four!.startMs).toBeGreaterThan(three!.startMs);
    expect(four!.endMs).toBeLessThanOrEqual(five!.startMs);
  });

  it('ignores extra recognized words that are not in the text', () => {
    const text = 'Plain words only here.';
    const rec = recognized('Uh plain words um only here.');
    const result = alignWords(text, rec)!;
    expect(wordsOf(text, result.words)).toEqual(['Plain', 'words', 'only', 'here']);
    expect(result.words.map((w) => w.startMs)).toEqual([300, 600, 1200, 1500]);
  });

  it('splits a hyphenated recognized word across the text tokens', () => {
    const text = 'A well known fact.';
    const rec: RecognizedWord[] = [
      { word: ' A', startMs: 0, endMs: 100 },
      { word: ' well-known', startMs: 100, endMs: 900 },
      { word: ' fact.', startMs: 900, endMs: 1300 },
    ];
    const result = alignWords(text, rec)!;
    const [, well, known, fact] = result.words;
    expect(well!.startMs).toBe(100);
    // Shared by length: "well" gets 4/9 of the 800ms.
    expect(known!.startMs).toBe(456);
    expect(fact!.startMs).toBe(900);
    expect(result.matchRatio).toBe(1);
  });

  it('keeps start times monotonic when the recognizer steps backwards', () => {
    const text = 'Alpha beta gamma.';
    const rec: RecognizedWord[] = [
      { word: 'Alpha', startMs: 0, endMs: 400 },
      { word: 'beta', startMs: 500, endMs: 800 },
      { word: 'gamma', startMs: 450, endMs: 900 },
    ];
    const starts = alignWords(text, rec)!.words.map((w) => w.startMs);
    expect(starts).toEqual([0, 500, 500]);
  });

  it('bounds trailing interpolation by the audio duration', () => {
    const text = 'Start of the sentence and a long dropped ending here.';
    const rec = recognized('Start of the', 300);
    const result = alignWords(text, rec, { durationMs: 1500 })!;
    const last = result.words[result.words.length - 1]!;
    expect(last.timed).toBe(false);
    expect(last.endMs).toBeLessThanOrEqual(1500);
  });

  it('returns null when nothing can be anchored', () => {
    expect(alignWords('Some text.', [])).toBeNull();
    expect(alignWords('', recognized('Some text.'))).toBeNull();
  });

  it('aligns a chunk-sized text quickly', () => {
    const sentence = 'It was the best of times, it was the worst of times, it was the age of wisdom. ';
    const text = sentence.repeat(25); // ~2,000 chars, ~450 words
    const rec = recognized(text.trim(), 250);
    const t0 = performance.now();
    const result = alignWords(text, rec)!;
    const elapsed = performance.now() - t0;
    expect(result.words.length).toBe(rec.length);
    expect(result.matchRatio).toBe(1);
    expect(elapsed).toBeLessThan(250);
  });
});

describe('wordIndexAt / msForOffset', () => {
  const text = 'One two three.';
  const words = alignWords(text, recognized('One two three.', 500, 200))!.words;

  it('finds the word being spoken, holding it through the following pause', () => {
    expect(wordIndexAt(words, 0)).toBe(-1); // leading silence
    expect(wordIndexAt(words, 200)).toBe(0);
    expect(wordIndexAt(words, 690)).toBe(0); // after "One" ended, before "two"
    expect(wordIndexAt(words, 700)).toBe(1);
    expect(wordIndexAt(words, 99_999)).toBe(2);
  });

  it('maps a text offset to where it is spoken', () => {
    expect(msForOffset(words, 0)).toBe(200);
    expect(msForOffset(words, text.indexOf('two'))).toBe(700);
    expect(msForOffset(words, text.indexOf('two') + 1)).toBe(700); // mid-word
    expect(msForOffset(words, text.indexOf(' three'))).toBe(1200); // the space before
    expect(msForOffset(words, text.length)).toBe(1200);
  });
});
