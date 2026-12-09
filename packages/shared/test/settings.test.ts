import { describe, expect, it } from 'vitest';
import { DEFAULT_SETTINGS, highlightModeOf } from '../src/types';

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
