/**
 * Speed reading (RSVP, §9.5): the narrated words as a vertical stream, one
 * in focus at a time in the middle of the stage. Upcoming words wait above
 * the focus and spoken ones move on below it, so the column falls one row per
 * word. The focus word is larger, with its pivot letter in the accent colour
 * fixed at the centre so the eye never moves sideways; the other words use
 * the reader's font and size.
 *
 * It follows the audio by word timings only. While it is on screen,
 * narration holds a chunk until its timings are in (`requireWordTimings`);
 * when a chunk has none the stage says so instead of guessing.
 */

import { useEffect, useRef, useState } from 'react';
import { getNarrationChunks, getPlaybackClock, useNarration } from '../state/narration';
import { useSettingsStore } from '../state/settings';
import { focusAt, wordWindow, type RsvpFocus, type RsvpRow } from '../reader/rsvp';
import { getAlignedWordTimings, wordTimingsBlocked } from './wordTimings';
import { useWordTimingsStatus } from './useWordTimingsStatus';
import { useHeldFor } from './useHeldFor';

/** The focus word's size relative to the reader's font size. */
const FOCUS_SCALE = 1.6;
/** Longest slide from one word to the next; shorter for short words at speed. */
const SLIDE_MS = 110;
/** Timings already on the device load in tens of ms; don't flash a note for that. */
const NOTE_DELAY_MS = 600;
/** Rough glyph width as a share of the font size, for fitting long words. */
const CHAR_EM = 0.62;
/** Side padding kept clear of the words, px. */
const SIDE_PAD = 16;

export function RsvpStage() {
  const fontSize = useSettingsStore((s) => s.settings.fontSize);
  const lineHeight = useSettingsStore((s) => s.settings.lineHeight);
  const fontFamily = useSettingsStore((s) => s.settings.fontFamily);
  const bookId = useNarration((s) => s.bookId);
  const chapterIdx = useNarration((s) => s.chapterIdx);
  const chunkIdx = useNarration((s) => s.chunkIdx);
  const playing = useNarration((s) => s.playing);
  const syncing = useNarration((s) => s.syncing);
  const waiting = useNarration((s) => s.waiting);
  const rate = useNarration((s) => s.rate);
  const status = useWordTimingsStatus(bookId, chapterIdx, chunkIdx);
  // Stable for the session; a new session re-renders via bookId/chapterIdx.
  const chunks = getNarrationChunks();

  const stageRef = useRef<HTMLDivElement>(null);
  const [size, setSize] = useState({ width: 0, height: 0 });
  const [focus, setFocus] = useState<RsvpFocus | null>(null);

  // On screen = narration needs word timings and holds until they arrive.
  useEffect(() => {
    useNarration.getState().setRequireWordTimings(true);
    return () => useNarration.getState().setRequireWordTimings(false);
  }, []);

  useEffect(() => {
    const el = stageRef.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver((entries) => {
      const r = entries[0]?.contentRect;
      if (r) setSize({ width: r.width, height: r.height });
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  // Follow the audio element's own clock every frame (words at 3× last
  // ~100 ms); re-render only when the focus word changes.
  useEffect(() => {
    if (!chunks || !bookId || chapterIdx === null) return;
    let raf = 0;
    let last = '';
    const tick = () => {
      raf = requestAnimationFrame(tick);
      const clock = getPlaybackClock();
      if (!clock) return;
      const timings = getAlignedWordTimings(bookId, chapterIdx, clock.chunkIdx);
      const next = focusAt(chunks, clock.chunkIdx, clock.positionMs, timings?.words ?? null);
      const key = next ? `${next.pos}:${next.word}:${next.synced}` : '';
      if (key !== last) {
        last = key;
        setFocus(next);
      }
    };
    tick();
    return () => cancelAnimationFrame(raf);
  }, [chunks, bookId, chapterIdx]);

  useScreenWakeLock(playing);

  const note = useHeldFor(
    syncing
      ? 'Syncing words…'
      : waiting || !focus || focus.synced
        ? null
        : status === 'pending'
          ? 'Syncing words…'
          : unavailableNote(),
    NOTE_DELAY_MS,
  );

  const rowH = fontSize * lineHeight;
  /** Extra room above and below the focus row for its larger word. */
  const gap = ((FOCUS_SCALE - 1) * rowH) / 2 + rowH * 0.15;
  /** The focus band: the larger word plus a sliver, clear of its neighbours. */
  const bandH = rowH * (FOCUS_SCALE + 0.15);
  const perSide = size.height > 0 ? Math.max(1, Math.ceil((size.height / 2 - gap) / rowH) + 1) : 6;
  const rows = focus && chunks ? wordWindow(chunks, focus, perSide, perSide) : [];
  const slideMs = Math.round(Math.min(SLIDE_MS, focus?.wordMs ? focus.wordMs / rate / 2 : SLIDE_MS));
  const unsynced = focus !== null && !focus.synced;

  const seekTo = (row: RsvpRow): void => {
    useNarration.getState().seekToChunkOffset(row.chunk.chunkIdx, row.chunk.charStart + row.word.start);
  };

  return (
    <div
      ref={stageRef}
      className="relative h-full w-full overflow-hidden"
      style={{
        fontFamily: fontFamily === 'serif' ? 'var(--font-serif)' : undefined,
        fontSize: `${fontSize}px`,
        lineHeight: `${rowH}px`,
        maskImage: 'linear-gradient(transparent, black 18%, black 82%, transparent)',
        WebkitMaskImage: 'linear-gradient(transparent, black 18%, black 82%, transparent)',
      }}
    >
      {/* Focus band with pivot ticks */}
      <div
        className="pointer-events-none absolute inset-x-0 top-1/2 rounded-md bg-accent/[0.06]"
        style={{ height: bandH, marginTop: -bandH / 2 }}
        aria-hidden
      >
        <div className="absolute left-1/2 top-0 h-1.5 w-px -translate-x-1/2 bg-accent/60" />
        <div className="absolute bottom-0 left-1/2 h-1.5 w-px -translate-x-1/2 bg-accent/60" />
      </div>

      <div
        className={'absolute inset-0 transition-opacity duration-300 ' + (unsynced ? 'opacity-40' : 'opacity-100')}
        aria-hidden
      >
        {rows.map((row) => (
          <WordRow
            key={row.key}
            row={row}
            y={rowOffset(row.rel, rowH, gap)}
            scale={fitScale(row, row.rel === 0 ? FOCUS_SCALE : 1, size.width, fontSize)}
            slideMs={slideMs}
            rowH={rowH}
            onTap={seekTo}
          />
        ))}
      </div>

      {rows.length === 0 && (
        <p className="absolute inset-x-0 top-1/2 -translate-y-1/2 text-center text-sm text-muted">
          {waiting ? 'Generating audio…' : 'Waiting for narration…'}
        </p>
      )}

      {note && (
        <div className="absolute inset-x-0 bottom-3 flex flex-col items-center gap-1 px-4" role="status">
          <p className="flex items-center gap-2 rounded-full bg-surface/95 px-3 py-1.5 text-xs text-muted shadow">
            {note === 'Syncing words…' && (
              <span
                className="inline-block h-3 w-3 animate-spin rounded-full border-2 border-accent border-t-transparent"
                aria-hidden
              />
            )}
            {note}
          </p>
          {syncing && (
            <button
              type="button"
              onClick={() => useNarration.getState().play()}
              className="h-9 rounded-full px-3 text-xs text-accent underline underline-offset-4"
            >
              Play anyway, without words
            </button>
          )}
        </div>
      )}
    </div>
  );
}

function WordRow({
  row,
  y,
  scale,
  slideMs,
  rowH,
  onTap,
}: {
  row: RsvpRow;
  y: number;
  scale: number;
  slideMs: number;
  rowH: number;
  onTap(row: RsvpRow): void;
}) {
  const { text, pivot } = row.word;
  const isFocus = row.rel === 0;
  const distance = Math.abs(row.rel);
  const opacity = isFocus ? 1 : Math.max(0.15, 0.7 - 0.09 * (distance - 1));
  // Only the word itself takes taps, not the empty width of its row.
  const tap = { onClick: () => onTap(row), className: 'pointer-events-auto cursor-pointer' };
  return (
    <div
      className={
        'pointer-events-none absolute inset-x-0 top-1/2 grid select-none grid-cols-[minmax(0,1fr)_auto_minmax(0,1fr)] whitespace-nowrap ' +
        'transition-[transform,opacity] ease-out motion-reduce:transition-none ' +
        (isFocus ? 'font-semibold text-fg' : 'text-muted')
      }
      style={{
        height: rowH,
        marginTop: -rowH / 2,
        transform: `translateY(${y}px) scale(${scale})`,
        opacity,
        transitionDuration: `${slideMs}ms`,
      }}
    >
      {/* Before the pivot: right-aligned, overflowing leftwards if ever too long. */}
      <span className="flex min-w-0 justify-end">
        <span onClick={tap.onClick} className={'shrink-0 ' + tap.className}>
          {text.slice(0, pivot)}
        </span>
      </span>
      <span onClick={tap.onClick} className={tap.className + (isFocus ? ' text-accent' : '')}>
        {text.slice(pivot, pivot + 1)}
      </span>
      <span className="flex min-w-0">
        <span onClick={tap.onClick} className={'shrink-0 ' + tap.className}>
          {text.slice(pivot + 1)}
        </span>
      </span>
    </div>
  );
}

/**
 * Vertical offset of a row from the stage centre, px (+ is down): upcoming
 * words stack above the focus, spoken ones below it.
 */
function rowOffset(rel: number, rowH: number, gap: number): number {
  if (rel === 0) return 0;
  return rel > 0 ? -(rel * rowH + gap) : -rel * rowH + gap;
}

/**
 * The row's scale, shrunk below `max` when the word would not fit beside the
 * centred pivot letter (long words, narrow screens, large fonts).
 */
function fitScale(row: RsvpRow, max: number, stageWidth: number, fontSize: number): number {
  if (stageWidth <= 0) return max;
  const { text, pivot } = row.word;
  const half = stageWidth / 2 - SIDE_PAD;
  const chars = Math.max(pivot, text.length - pivot - 1) + 0.5;
  const fit = half / (chars * CHAR_EM * fontSize);
  return Math.max(0.4, Math.min(max, fit));
}

/** What the stage says when the playhead chunk has no word timings. */
function unavailableNote(): string {
  const blocked = wordTimingsBlocked();
  if (blocked?.reason === 'quota') {
    const at = new Date(blocked.until).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    return `Today's word-sync allowance is used up — speed reading resumes at ${at}.`;
  }
  if (blocked?.reason === 'disabled') return 'Word sync is not set up on the server.';
  return 'No word timing for this chunk — words resume at the next one.';
}

/** Keep the screen on while speed reading plays — nobody touches it meanwhile. */
function useScreenWakeLock(active: boolean): void {
  useEffect(() => {
    if (!active || typeof navigator === 'undefined' || !('wakeLock' in navigator)) return;
    let alive = true;
    let lock: WakeLockSentinel | null = null;
    const acquire = (): void => {
      navigator.wakeLock
        .request('screen')
        .then((l) => {
          if (!alive) {
            void l.release();
            return;
          }
          void lock?.release();
          lock = l;
        })
        .catch(() => undefined); // denied, or the page is hidden
    };
    // The browser drops the lock whenever the page is hidden.
    const onVisible = (): void => {
      if (document.visibilityState === 'visible') acquire();
    };
    acquire();
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      alive = false;
      document.removeEventListener('visibilitychange', onVisible);
      void lock?.release();
    };
  }, [active]);
}
