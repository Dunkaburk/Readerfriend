/**
 * Speed reading (§9.5) helpers: display words with their punctuation, the
 * pivot letter, the focus word at a playback position, and the window of
 * words around it across chunk boundaries.
 */
import { describe, expect, it } from 'vitest';
import type { WordTiming } from '@readerfriend/shared';
import { focusAt, pivotOffset, rsvpWords, step, wordWindow, type RsvpChunk } from '../src/reader/rsvp';
import { aheadChunks } from '../src/state/narration';

const texts = (s: string) => rsvpWords(s).map((w) => w.text);

describe('rsvpWords', () => {
  it('keeps trailing punctuation on the word before and opening quotes on the word after', () => {
    expect(texts('He said, “Hello there.” Then left.')).toEqual(['He', 'said,', '“Hello', 'there.”', 'Then', 'left.']);
  });

  it('gives a gap without whitespace to the word before it', () => {
    expect(texts('a well-known fact—truly')).toEqual(['a', 'well-', 'known', 'fact—', 'truly']);
  });

  it('keeps leading punctuation at the start of the text and trims trailing whitespace', () => {
    expect(texts('“Go!” she cried.\n\n')).toEqual(['“Go!”', 'she', 'cried.']);
  });

  it('records the word offsets without the punctuation', () => {
    const [, second] = rsvpWords('He said, ok');
    expect(second).toMatchObject({ text: 'said,', start: 3, end: 7 });
  });

  it('places the pivot inside the word, after any leading punctuation', () => {
    const [hello] = rsvpWords('“Hello');
    expect(hello!.text[hello!.pivot]).toBe('e');
  });
});

describe('pivotOffset', () => {
  it('follows the classic fixation table', () => {
    expect([1, 2, 5, 6, 9, 10, 13, 14, 30].map(pivotOffset)).toEqual([0, 1, 1, 2, 2, 3, 3, 4, 4]);
  });
});

const C0 = 'Alpha bravo charlie.';
const C1 = 'Delta echo foxtrot.';
const chunks: RsvpChunk[] = [
  { chunkIdx: 0, charStart: 0, text: C0 },
  { chunkIdx: 1, charStart: C0.length, text: C1 },
];

/** Timings for each space-separated word of `text`, `gap` ms apart, from `from`. */
function timingsOf(text: string, from = 0, gap = 400): WordTiming[] {
  let offset = 0;
  return text.split(' ').map((w, i) => {
    const start = text.indexOf(w, offset);
    offset = start + w.length;
    const word = w.replace(/[.,]$/, '');
    return { start, end: start + word.length, startMs: from + i * gap, endMs: from + i * gap + 300, timed: true };
  });
}

describe('focusAt', () => {
  it('focuses the word being spoken, held through the pause after it', () => {
    const t = timingsOf(C0);
    expect(focusAt(chunks, 0, 0, t)).toEqual({ pos: 0, word: 0, synced: true, wordMs: 400 });
    expect(focusAt(chunks, 0, 790, t)).toMatchObject({ pos: 0, word: 1, synced: true });
    // The last word lasts as long as it is spoken.
    expect(focusAt(chunks, 0, 900, t)).toMatchObject({ word: 2, wordMs: 300 });
  });

  it("keeps the previous chunk's last word in focus before a chunk's first word", () => {
    const t = timingsOf(C1, 250);
    expect(focusAt(chunks, 1, 100, t)).toMatchObject({ pos: 0, word: 2, synced: true });
    expect(focusAt(chunks, 1, 250, t)).toMatchObject({ pos: 1, word: 0 });
  });

  it("waits on the chunk's first word, unsynced, without timings — never an estimate", () => {
    expect(focusAt(chunks, 1, 5_000, null)).toEqual({ pos: 1, word: 0, synced: false, wordMs: null });
  });

  it('is null for a chunk outside the list', () => {
    expect(focusAt(chunks, 7, 0, null)).toBeNull();
  });
});

describe('wordWindow', () => {
  it('stacks upcoming words ahead and spoken ones behind, across chunk boundaries', () => {
    const rows = wordWindow(chunks, { pos: 0, word: 2 }, 2, 2);
    expect(rows.map((r) => [r.rel, r.key, r.word.text])).toEqual([
      [0, '0:2', 'charlie.'],
      [1, '1:0', 'Delta'],
      [2, '1:1', 'echo'],
      [-1, '0:1', 'bravo'],
      [-2, '0:0', 'Alpha'],
    ]);
  });

  it('stops at the ends of the chapter', () => {
    const rows = wordWindow(chunks, { pos: 0, word: 0 }, 3, 1);
    expect(rows.map((r) => r.rel)).toEqual([0, 1]);
  });

  it('skips chunks without words', () => {
    const withEmpty: RsvpChunk[] = [chunks[0]!, { chunkIdx: 1, charStart: 20, text: ' … ' }, { ...chunks[1]!, chunkIdx: 2 }];
    expect(step(withEmpty, { pos: 0, word: 2 }, 1)).toEqual({ pos: 2, word: 0 });
    expect(step(withEmpty, { pos: 2, word: 0 }, -1)).toEqual({ pos: 0, word: 2 });
  });
});

describe('aheadChunks', () => {
  it('keeps 5 chunks ahead up to 1×, growing with the speed to a ceiling of 12', () => {
    expect(aheadChunks(0.75)).toBe(5);
    expect(aheadChunks(1)).toBe(5);
    expect(aheadChunks(1.5)).toBe(8);
    expect(aheadChunks(2)).toBe(10);
    expect(aheadChunks(3)).toBe(12);
  });
});
