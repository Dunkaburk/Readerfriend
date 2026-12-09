/**
 * "Highlight while listening": chunk / sentence / word (§9.4). Shared by the
 * reader's appearance drawer and the settings screen.
 *
 * Writes the legacy `sentenceHighlight` flag alongside `highlightMode`, so a
 * device still running an older build reads a sensible value from synced
 * settings.
 */

import { highlightModeOf, type HighlightMode } from '@readerfriend/shared';
import { useSettingsStore } from '../state/settings';
import { supportsHighlightApi } from '../reader/highlight';

const OPTIONS: Array<{ mode: HighlightMode; label: string }> = [
  { mode: 'chunk', label: 'Passage' },
  { mode: 'sentence', label: 'Sentence' },
  { mode: 'word', label: 'Word' },
];

export function HighlightModeControl({ className = '' }: { className?: string }) {
  const settings = useSettingsStore((s) => s.settings);
  const update = useSettingsStore((s) => s.update);
  const current = highlightModeOf(settings);
  const wordSupported = supportsHighlightApi();

  return (
    <fieldset className={className}>
      <legend className="text-sm text-fg">Highlight while listening</legend>
      <div
        role="radiogroup"
        className="mt-2 inline-flex rounded-full border border-black/15 p-0.5 dark:border-white/20"
      >
        {OPTIONS.map(({ mode, label }) => {
          const disabled = mode === 'word' && !wordSupported;
          const selected = current === mode;
          return (
            <button
              key={mode}
              type="button"
              role="radio"
              aria-checked={selected}
              disabled={disabled}
              onClick={() => update({ highlightMode: mode, sentenceHighlight: mode !== 'chunk' })}
              className={
                'h-9 min-w-20 rounded-full px-3 text-sm disabled:opacity-40 ' +
                (selected ? 'bg-accent text-white' : 'text-fg hover:bg-black/5 dark:hover:bg-white/5')
              }
            >
              {label}
            </button>
          );
        })}
      </div>
      {current === 'word' ? (
        <p className="mt-2 text-xs text-muted">
          Words are timed from the narration audio. Until a passage’s timing arrives, its sentence is highlighted instead.
        </p>
      ) : null}
      {!wordSupported ? (
        <p className="mt-2 text-xs text-muted">Word highlighting isn’t supported by this browser.</p>
      ) : null}
    </fieldset>
  );
}
