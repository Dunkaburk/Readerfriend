/**
 * Where the narrated chunk's word timings stand (§9.4), for the player's
 * "Syncing words…" note. Re-renders whenever the timings store changes.
 */

import { useSyncExternalStore } from 'react';
import { getWordTimingsStatus, subscribeWordTimings, type WordTimingsStatus } from './wordTimings';

export function useWordTimingsStatus(
  bookId: string | null,
  chapterIdx: number | null,
  chunkIdx: number | null,
): WordTimingsStatus {
  return useSyncExternalStore(subscribeWordTimings, () =>
    bookId === null || chapterIdx === null || chunkIdx === null
      ? 'ready'
      : getWordTimingsStatus(bookId, chapterIdx, chunkIdx),
  );
}
