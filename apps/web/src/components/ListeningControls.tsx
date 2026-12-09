/**
 * Read-along settings (§9.4): "Highlight while listening" with its
 * passage / sentence / word choice, and "Auto-scroll to follow the
 * narration". Shared by the reader's appearance drawer and the settings
 * screen.
 */

import type { HighlightMode } from '@readerfriend/shared';
import { useSettingsStore } from '../state/settings';
import { supportsHighlightApi } from '../reader/highlight';

const OPTIONS: Array<{ mode: HighlightMode; label: string }> = [
  { mode: 'chunk', label: 'Passage' },
  { mode: 'sentence', label: 'Sentence' },
  { mode: 'word', label: 'Word' },
];

const CHECKBOX_ROW = 'flex min-h-11 items-center gap-3 text-sm text-fg';
const CHECKBOX = 'h-4 w-4 accent-[var(--accent)]';

export function ListeningControls({ className = '' }: { className?: string }) {
  const settings = useSettingsStore((s) => s.settings);
  const update = useSettingsStore((s) => s.update);
  const highlightOn = settings.sentenceHighlight;
  const wordSupported = supportsHighlightApi();

  return (
    <div className={className}>
      <label className={CHECKBOX_ROW}>
        <input
          type="checkbox"
          checked={highlightOn}
          onChange={(ev) => update({ sentenceHighlight: ev.target.checked })}
          className={CHECKBOX}
        />
        Highlight while listening
      </label>
      {highlightOn ? (
        <div className="mb-2 ml-7">
          <div
            role="radiogroup"
            aria-label="What to highlight"
            className="inline-flex rounded-full border border-black/15 p-0.5 dark:border-white/20"
          >
            {OPTIONS.map(({ mode, label }) => {
              const disabled = mode === 'word' && !wordSupported;
              const selected = settings.highlightMode === mode;
              return (
                <button
                  key={mode}
                  type="button"
                  role="radio"
                  aria-checked={selected}
                  disabled={disabled}
                  onClick={() => update({ highlightMode: mode })}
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
          {settings.highlightMode === 'word' ? (
            <p className="mt-2 text-xs text-muted">
              Words are timed from the narration audio. Until a passage’s timing arrives, its sentence is highlighted
              instead.
            </p>
          ) : null}
          {!wordSupported ? (
            <p className="mt-2 text-xs text-muted">Word highlighting isn’t supported by this browser.</p>
          ) : null}
        </div>
      ) : null}
      <label className={CHECKBOX_ROW}>
        <input
          type="checkbox"
          checked={settings.autoScroll}
          onChange={(ev) => update({ autoScroll: ev.target.checked })}
          className={CHECKBOX}
        />
        Auto-scroll to follow the narration
      </label>
    </div>
  );
}
