/**
 * The settings store always carries every setting: a copy saved on this
 * device before a setting existed gets that setting's default on load.
 */

import { describe, expect, it } from 'vitest';
import { DEFAULT_SETTINGS } from '@readerfriend/shared';
import { useSettingsStore } from '../src/state/settings';

describe('settings store', () => {
  it('fills settings a saved copy predates from the defaults, keeping the saved ones', async () => {
    const { autoScroll: _notSavedYet, ...savedBefore } = DEFAULT_SETTINGS;
    localStorage.setItem(
      'readerfriend.settings',
      JSON.stringify({ state: { settings: { ...savedBefore, sentenceHighlight: false }, token: 't' }, version: 1 }),
    );
    await useSettingsStore.persist.rehydrate();
    expect(useSettingsStore.getState().settings).toMatchObject({ sentenceHighlight: false, autoScroll: true });
    expect(useSettingsStore.getState().token).toBe('t');
  });
});
