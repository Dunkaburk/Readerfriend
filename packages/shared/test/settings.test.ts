import { describe, expect, it } from 'vitest';
import { DEFAULT_SETTINGS, highlightModeOf, snapSpeed, SPEED_MAX, SPEED_MIN } from '../src/types';

describe('snapSpeed', () => {
  it('keeps speeds already on a step', () => {
    for (const s of [0.75, 1, 1.25, 2, 2.75, 3]) expect(snapSpeed(s)).toBe(s);
  });

  it('snaps to the nearest 0.25 step', () => {
    expect(snapSpeed(1.1)).toBe(1);
    expect(snapSpeed(1.13)).toBe(1.25);
    expect(snapSpeed(2.6)).toBe(2.5);
  });

  it('clamps to 0.75×–3×', () => {
    expect(snapSpeed(0.5)).toBe(SPEED_MIN);
    expect(snapSpeed(4)).toBe(SPEED_MAX);
  });

  it('falls back to 1× for unusable values', () => {
    expect(snapSpeed(Number.NaN)).toBe(1);
    expect(snapSpeed(undefined)).toBe(1);
    expect(snapSpeed('2')).toBe(1);
  });
});

describe('highlightModeOf', () => {
  it('reads the chosen mode while highlighting is on', () => {
    expect(highlightModeOf({ sentenceHighlight: true, highlightMode: 'word' })).toBe('word');
    expect(highlightModeOf({ sentenceHighlight: true, highlightMode: 'sentence' })).toBe('sentence');
    expect(highlightModeOf({ sentenceHighlight: true, highlightMode: 'chunk' })).toBe('chunk');
  });

  it('is null while highlighting is off, whatever the mode', () => {
    expect(highlightModeOf({ sentenceHighlight: false, highlightMode: 'word' })).toBeNull();
    expect(highlightModeOf({ ...DEFAULT_SETTINGS, sentenceHighlight: false })).toBeNull();
  });

  it('defaults to sentence highlighting', () => {
    expect(highlightModeOf(DEFAULT_SETTINGS)).toBe('sentence');
    // Settings saved before highlight modes existed carry only the on/off flag.
    expect(highlightModeOf({ sentenceHighlight: true })).toBe('sentence');
    expect(highlightModeOf({})).toBe('sentence');
  });
});
