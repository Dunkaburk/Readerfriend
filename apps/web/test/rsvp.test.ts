/**
 * Speed reading (§9.5) helpers: display words with their punctuation and
 * paragraphs, the pivot letter, the focus word at a playback position, line
 * wrapping, and the window of lines around the focus.
 */
import { describe, expect, it } from 'vitest';
import type { WordTiming } from '@readerfriend/shared';
import {
  chapterWords,
  focusAt,
  lineWindow,
  pivotOffset,
  rsvpWords,
  wrapParagraph,
  type ChapterWords,
} from '../src/reader/rsvp';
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

  it('keeps the space inside a spaced dash and marks words written without one', () => {
    expect(texts('the horizon — a rust-coloured sail')).toEqual(['the', 'horizon —', 'a', 'rust-', 'coloured', 'sail']);
    expect(rsvpWords('a rust-coloured sail').map((w) => w.spaceBefore)).toEqual([false, true, false, true]);
  });

  it('starts a new paragraph after a line break', () => {
    expect(rsvpWords('One two.\n\nThree four.\nFive').map((w) => w.para)).toEqual([0, 0, 1, 1, 2]);
    expect(chapterWords('One two.\n\nThree four.\nFive').paraFirst).toEqual([0, 2, 4]);
  });
});

describe('pivotOffset', () => {
  it('follows the classic fixation table', () => {
    expect([1, 2, 5, 6, 9, 10, 13, 14, 30].map(pivotOffset)).toEqual([0, 1, 1, 2, 2, 3, 3, 4, 4]);
  });
});

const C0 = 'Alpha bravo charlie.';
const C1 = 'Delta echo foxtrot.';
const CHAPTER = `${C0}\n\n${C1}`;
const chunk0 = { charStart: 0, charEnd: C0.length };
const chunk1 = { charStart: C0.length + 2, charEnd: CHAPTER.length };

/** Timings (chunk-relative) for each space-separated word of `text`, `gap` ms apart, from `from`. */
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
  const cw = chapterWords(CHAPTER);

  it('focuses the word being spoken, held through the pause after it', () => {
    const t = timingsOf(C0);
    expect(focusAt(cw, chunk0, 0, t)).toEqual({ word: 0, synced: true, wordMs: 400 });
    expect(focusAt(cw, chunk0, 790, t)).toMatchObject({ word: 1, synced: true });
    // The last word lasts as long as it is spoken.
    expect(focusAt(cw, chunk0, 900, t)).toMatchObject({ word: 2, wordMs: 300 });
  });

  it('maps a later chunk’s timings to chapter words', () => {
    expect(focusAt(cw, chunk1, 450, timingsOf(C1))).toMatchObject({ word: 4, synced: true });
  });

  it('keeps the word before in focus until a chunk’s first word is spoken', () => {
    const t = timingsOf(C1, 250);
    expect(focusAt(cw, chunk1, 100, t)).toMatchObject({ word: 2, synced: true });
    expect(focusAt(cw, chunk1, 250, t)).toMatchObject({ word: 3 });
  });

  it("waits on the chunk's first word, unsynced, without timings — never an estimate", () => {
    expect(focusAt(cw, chunk1, 5_000, null)).toEqual({ word: 3, synced: false, wordMs: null });
  });
});

/** Every character 10 px wide, spaces included. */
const measure = (s: string) => s.length * 10;

describe('wrapParagraph', () => {
  it('fills lines greedily, placing each word after the previous one and a space', () => {
    const cw = chapterWords('aa bbb cc dddd e');
    expect(wrapParagraph(cw, 0, measure, 100)).toEqual([
      [
        { idx: 0, x: 0 },
        { idx: 1, x: 30 },
        { idx: 2, x: 70 },
      ],
      [
        { idx: 3, x: 0 },
        { idx: 4, x: 50 },
      ],
    ]);
  });

  it('sets words written without a space side by side, breaking only after a hyphen', () => {
    const cw = chapterWords('ab rust-coloured cd');
    // "ab"=20, "rust-"=50 glued to "coloured"=80.
    expect(wrapParagraph(cw, 0, measure, 200)[0]).toEqual([
      { idx: 0, x: 0 },
      { idx: 1, x: 30 },
      { idx: 2, x: 80 },
      { idx: 3, x: 170 },
    ]);
    expect(wrapParagraph(cw, 0, measure, 100).map((l) => l.map((w) => w.idx))).toEqual([[0, 1], [2], [3]]);
    // "it's"-style glue with no hyphen never breaks.
    const glued = chapterWords('aa bb/cc');
    expect(wrapParagraph(glued, 0, measure, 50).map((l) => l.map((w) => w.idx))).toEqual([[0], [1, 2]]);
  });

  it('gives a word wider than the line a line of its own', () => {
    const cw = chapterWords('a extraordinarily b');
    expect(wrapParagraph(cw, 0, measure, 60).map((l) => l.map((w) => w.idx))).toEqual([[0], [1], [2]]);
  });
});

describe('lineWindow', () => {
  // Three words per 80 px line: "w0 w1 w2" = 80.
  const cw: ChapterWords = chapterWords('w0 w1 w2 w3 w4\n\nw5 w6 w7 w8 w9 x0 x1');
  const linesOf = (p: number) => wrapParagraph(cw, p, measure, 80);

  it('finds the focus line and the lines around it, across paragraphs', () => {
    const lines = lineWindow(cw, 4, linesOf, 2, 2);
    expect(lines.map((l) => [l.rel, l.key, l.words.map((w) => w.idx)])).toEqual([
      [0, '0:1', [3, 4]],
      [-1, '0:0', [0, 1, 2]],
      [1, '1:0', [5, 6, 7]],
      [2, '1:1', [8, 9, 10]],
    ]);
  });

  it('stops at the ends of the chapter', () => {
    expect(lineWindow(cw, 0, linesOf, 3, 0).map((l) => l.rel)).toEqual([0]);
    expect(lineWindow(cw, 11, linesOf, 0, 3).map((l) => l.rel)).toEqual([0]);
  });

  it('keeps line keys stable as the focus moves along a line', () => {
    const keys = (f: number) => lineWindow(cw, f, linesOf, 1, 1).map((l) => l.key);
    expect(keys(5)).toEqual(keys(7));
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
