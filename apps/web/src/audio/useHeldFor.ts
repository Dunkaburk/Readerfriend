/**
 * Delay a status message so it doesn't flash up for something that settles
 * in an instant (timings already on the device load in tens of ms).
 */

import { useEffect, useState } from 'react';

/** `value` once it has been non-null for `ms` (null right away). */
export function useHeldFor(value: string | null, ms: number): string | null {
  const [held, setHeld] = useState(false);
  const on = value !== null;
  useEffect(() => {
    setHeld(false);
    if (!on) return;
    const t = setTimeout(() => setHeld(true), ms);
    return () => clearTimeout(t);
  }, [on, ms]);
  return on && held ? value : null;
}
