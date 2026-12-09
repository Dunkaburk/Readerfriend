import { describe, expect, it } from 'vitest';
import { DEFAULT_SETTINGS, highlightModeOf } from '../src/types';

describe('highlightModeOf', () => {
  it('reads the mode written by the settings control', () => {
    expect(highlightModeOf({ highlightMode: 'word', sentenceHighlight: true })).toBe('word');
    expect(highlightModeOf({ highlightMode: 'sentence', sentenceHighlight: true })).toBe('sentence');
    expect(highlightModeOf({ highlightMode: 'chunk', sentenceHighlight: false })).toBe('chunk');
  });

  it('defaults to sentence highlighting', () => {
    expect(highlightModeOf(DEFAULT_SETTINGS)).toBe('sentence');
    expect(highlightModeOf({})).toBe('sentence');
  });

  it('honours settings from builds that predate highlightMode', () => {
    expect(highlightModeOf({ sentenceHighlight: false })).toBe('chunk');
    expect(highlightModeOf({ sentenceHighlight: true })).toBe('sentence');
    // The server fills a missing highlightMode from the defaults: a legacy
    // "off" must still win.
    expect(highlightModeOf({ ...DEFAULT_SETTINGS, sentenceHighlight: false })).toBe('chunk');
    // An older build switched highlighting back on after 'chunk' was chosen.
    expect(highlightModeOf({ highlightMode: 'chunk', sentenceHighlight: true })).toBe('sentence');
  });
});
