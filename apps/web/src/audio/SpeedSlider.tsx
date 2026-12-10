/**
 * Playback speed slider (§9.3): 0.75× to 3×, snapping to 0.25 steps. Used by
 * the player (popover in the bar, inline when expanded) and Settings.
 */

import { SPEED_MAX, SPEED_MIN, SPEED_STEP } from '@readerfriend/shared';

/** "1×", "1.25×", "2.5×". */
export function formatSpeed(rate: number): string {
  return `${Number(rate.toFixed(2))}×`;
}

const TICKS = [1, 2, 3];

export function SpeedSlider({
  id,
  value,
  onChange,
  className,
}: {
  id: string;
  value: number;
  onChange(rate: number): void;
  className?: string;
}) {
  return (
    <>
      <input
        id={id}
        type="range"
        min={SPEED_MIN}
        max={SPEED_MAX}
        step={SPEED_STEP}
        value={value}
        list={`${id}-ticks`}
        onChange={(ev) => onChange(Number(ev.target.value))}
        aria-valuetext={formatSpeed(value)}
        className={'w-full accent-[var(--accent)] ' + (className ?? '')}
      />
      <datalist id={`${id}-ticks`}>
        {TICKS.map((t) => (
          <option key={t} value={t} />
        ))}
      </datalist>
    </>
  );
}
