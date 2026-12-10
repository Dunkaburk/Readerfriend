/**
 * Speed reading (RSVP, §9.5): one word in focus at a time in the middle of
 * the stage, larger, with its pivot letter in the accent colour fixed at the
 * centre so the eye never moves sideways. Around it the chapter is laid out
 * in ordinary lines in the reader's font and size: the line being read is
 * split by the focus — its spoken words appear one by one on the row just
 * above, its coming words vanish one by one from the row just below — and
 * when the line is done (the row below empty, the row above full) the text
 * scrolls up a row. Words keep their places on the line throughout.
 *
 * While paused the whole layout can be scrolled (drag or wheel) to look back
 * or ahead; the focus word stays put. Tapping a word makes it the focus —
 * still paused if it was — and pressing play glides back to the focus.
 *
 * It follows the audio by word timings only. While it is on screen,
 * narration holds a chunk until its timings are in (`requireWordTimings`);
 * when a chunk has none the stage says so instead of guessing.
 */

import { useEffect, useLayoutEffect, useMemo, useRef, useState, type PointerEvent, type WheelEvent } from 'react';
import { useLiveQuery } from 'dexie-react-hooks';
import { db } from '../db/dexie';
import { getNarrationChunks, getPlaybackClock, useNarration } from '../state/narration';
import { useSettingsStore } from '../state/settings';
import {
  chapterWords,
  focusAt,
  lineWindow,
  wrapParagraph,
  type PlacedWord,
  type RsvpFocus,
  type RsvpWord,
} from '../reader/rsvp';
import { getAlignedWordTimings, wordTimingsBlocked } from './wordTimings';
import { useWordTimingsStatus } from './useWordTimingsStatus';
import { useHeldFor } from './useHeldFor';

/** The focus word's size relative to the reader's font size. */
const FOCUS_SCALE = 1.6;
/** How long the text takes to scroll up a row. */
const SCROLL_MS = 160;
/** Longest fade of a word leaving or joining a line; shorter for short words at speed. */
const FADE_MS = 120;
/** Timings already on the device load in tens of ms; don't flash a note for that. */
const NOTE_DELAY_MS = 600;
/** Rough glyph width as a share of the font size, for fitting a long focus word. */
const CHAR_EM = 0.62;
/** Side padding kept clear of the text, px. */
const SIDE_PAD = 16;
/** Widest line, in ems — about the reader's measure. */
const MAX_LINE_EM = 34;
/** A press that moves further than this (px) is a scroll, not a tap. */
const DRAG_SLOP = 6;
/** How long the view takes to glide back to the focus word. */
const RECENTRE_MS = 220;

interface Row {
  key: string;
  /** Rows from the focus band: −1 just above it, +1 just below. */
  row: number;
  words: PlacedWord[];
  shows(idx: number): boolean;
}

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
  // Chunk texts are slices of the chapter text; the lines need all of it.
  const chapterText = useLiveQuery(
    async () =>
      bookId && chapterIdx !== null ? ((await db.chapterContent.get([bookId, chapterIdx]))?.plainText ?? null) : null,
    [bookId, chapterIdx],
  );
  const cw = useMemo(() => (chapterText ? chapterWords(chapterText) : null), [chapterText]);

  const stageRef = useRef<HTMLDivElement>(null);
  const [size, setSize] = useState({ width: 0, height: 0 });
  const [focus, setFocus] = useState<RsvpFocus | null>(null);
  const fontsVersion = useFontsVersion();
  /** How far the paused view is scrolled from the focus, px (+ = looking ahead). */
  const [scroll, setScroll] = useState({ y: 0, glide: false });
  const scrollRef = useRef(scroll);
  scrollRef.current = scroll;
  /** How far the view may scroll before running out of chapter. */
  const boundsRef = useRef({ min: -Infinity, max: Infinity });
  const dragRef = useRef<{ id: number; startY: number; startScroll: number; moved: boolean } | null>(null);
  const suppressTapUntil = useRef(0);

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
    if (!chunks || !cw || !bookId || chapterIdx === null) return;
    const byIdx = new Map(chunks.map((c) => [c.chunkIdx, c]));
    let raf = 0;
    let last = '';
    const tick = () => {
      raf = requestAnimationFrame(tick);
      const clock = getPlaybackClock();
      const chunk = clock ? byIdx.get(clock.chunkIdx) : undefined;
      if (!clock || !chunk) return;
      const timings = getAlignedWordTimings(bookId, chapterIdx, clock.chunkIdx);
      const next = focusAt(cw, chunk, clock.positionMs, timings?.words ?? null);
      const key = next ? `${next.word}:${next.synced}` : '';
      if (key !== last) {
        last = key;
        setFocus(next);
      }
    };
    tick();
    return () => cancelAnimationFrame(raf);
  }, [chunks, cw, bookId, chapterIdx]);

  useScreenWakeLock(playing);

  // A new focus word (a tap, a seek, playback moving on) re-centres the view;
  // pressing play glides back to it.
  const focusWordIdx = focus?.word ?? null;
  useEffect(() => {
    setScroll((s) => (s.y === 0 ? s : { y: 0, glide: false }));
  }, [focusWordIdx]);
  useEffect(() => {
    if (playing) setScroll((s) => (s.y === 0 ? s : { y: 0, glide: true }));
  }, [playing]);

  // Line layout: measured in the stage's resolved font, cached per paragraph
  // until the font, size, width or chapter changes.
  const lineWidth = Math.max(0, Math.min(size.width - 2 * SIDE_PAD, fontSize * MAX_LINE_EM));
  const linesOf = useMemo(() => {
    const el = stageRef.current;
    if (!cw || !el || lineWidth <= 0) return null;
    const measure = textMeasurer(fontSize, getComputedStyle(el).fontFamily);
    const cache = new Map<number, PlacedWord[][]>();
    return (para: number): PlacedWord[][] => {
      let lines = cache.get(para);
      if (!lines) {
        lines = wrapParagraph(cw, para, measure, lineWidth);
        cache.set(para, lines);
      }
      return lines;
    };
    // fontFamily and fontsVersion: the stage's computed font follows them.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [cw, lineWidth, fontSize, fontFamily, fontsVersion]);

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
  // Scrolled away from the focus: lay out as many more lines on that side.
  const scrolledRows = Math.ceil(Math.abs(scroll.y) / rowH) + 1;
  const back = perSide - 1 + (scroll.y < 0 ? scrolledRows : 0);
  const ahead = perSide - 1 + (scroll.y > 0 ? scrolledRows : 0);
  const lines = focus && cw && linesOf ? lineWindow(cw, focus.word, linesOf, back, ahead) : [];
  // Fewer lines than asked for on a side means the chapter ends there: the
  // view may scroll until its first/last row reaches the centre, no further.
  let minRel = 0;
  let maxRel = 0;
  for (const l of lines) {
    minRel = Math.min(minRel, l.rel);
    maxRel = Math.max(maxRel, l.rel);
  }
  boundsRef.current = {
    min: minRel > -back ? Math.min(0, rowOffset(minRel - 1, rowH, gap)) : -Infinity,
    max: maxRel < ahead ? Math.max(0, rowOffset(maxRel + 1, rowH, gap)) : Infinity,
  };
  // A fast scroll can run past the chapter's end before the layout knows
  // where it is; pull it back before the empty view is ever painted.
  useLayoutEffect(() => {
    const { min, max } = boundsRef.current;
    if (scroll.y < min || scroll.y > max) {
      setScroll({ y: Math.max(min, Math.min(max, scroll.y)), glide: false });
    }
  });
  const fadeMs = Math.round(Math.min(FADE_MS, focus?.wordMs ? focus.wordMs / rate / 2 : FADE_MS));
  const unsynced = focus !== null && !focus.synced;
  const focusWord = focus && cw ? cw.words[focus.word] : undefined;
  const columnLeft = (size.width - lineWidth) / 2;

  // Each line has a "spoken" layer above the focus and a "coming" layer
  // below it. Lines behind show only the spoken layer, lines ahead only the
  // coming one; the focus line shows both, split at the focus word. Stable
  // keys let a finished line's spoken layer slide up, and the next line's
  // coming layer slide up into the row below the focus.
  const rows: Row[] = [];
  if (focus) {
    for (const line of lines) {
      if (line.rel <= 0) {
        rows.push({
          key: `s:${line.key}`,
          row: line.rel - 1,
          words: line.words,
          shows: line.rel < 0 ? () => true : (idx) => idx < focus.word,
        });
      }
      if (line.rel >= 0) {
        rows.push({
          key: `c:${line.key}`,
          row: line.rel + 1,
          words: line.words,
          shows: line.rel > 0 ? () => true : (idx) => idx > focus.word,
        });
      }
    }
  }

  const seekTo = (word: RsvpWord): void => {
    if (Date.now() < suppressTapUntil.current) return; // the end of a scroll, not a tap
    const chunk = chunks?.find((c) => c.charStart <= word.start && word.start < c.charEnd);
    // Paused stays paused: the tapped word just becomes the focus.
    if (chunk) useNarration.getState().seekToChunkOffset(chunk.chunkIdx, word.start, { autoplay: playing });
  };

  // Scrolling while paused: wheel, or a drag that starts anywhere on the stage.
  const clampScroll = (y: number): number => Math.max(boundsRef.current.min, Math.min(boundsRef.current.max, y));
  const onWheel = (ev: WheelEvent<HTMLDivElement>): void => {
    if (playing || !focus) return;
    const unit = ev.deltaMode === 1 ? rowH : ev.deltaMode === 2 ? size.height : 1;
    const dy = ev.deltaY * unit;
    setScroll((s) => ({ y: clampScroll(s.y + dy), glide: false }));
  };
  const onPointerDown = (ev: PointerEvent<HTMLDivElement>): void => {
    if (playing || !focus || (ev.pointerType === 'mouse' && ev.button !== 0)) return;
    dragRef.current = { id: ev.pointerId, startY: ev.clientY, startScroll: scrollRef.current.y, moved: false };
  };
  const onPointerMove = (ev: PointerEvent<HTMLDivElement>): void => {
    const d = dragRef.current;
    if (!d || d.id !== ev.pointerId) return;
    const dy = ev.clientY - d.startY;
    if (!d.moved) {
      if (Math.abs(dy) < DRAG_SLOP) return;
      d.moved = true;
      // Captured only once it is a scroll, so a plain tap still reaches its word.
      ev.currentTarget.setPointerCapture(ev.pointerId);
    }
    setScroll({ y: clampScroll(d.startScroll - dy), glide: false });
  };
  const onPointerEnd = (ev: PointerEvent<HTMLDivElement>): void => {
    const d = dragRef.current;
    if (!d || d.id !== ev.pointerId) return;
    if (d.moved) suppressTapUntil.current = Date.now() + 100;
    dragRef.current = null;
  };
  const scrolledAway = !playing && Math.abs(scroll.y) > rowH / 2;
  const visible = (row: number): boolean => Math.abs(rowOffset(row, rowH, gap) - scroll.y) <= size.height / 2 + rowH;

  return (
    <div
      ref={stageRef}
      onWheel={onWheel}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={onPointerEnd}
      onPointerCancel={onPointerEnd}
      className={
        // No text selection: a drag scrolls, and a tap picks a word.
        'relative h-full w-full select-none overflow-hidden ' + (playing ? '' : 'cursor-grab active:cursor-grabbing')
      }
      style={{
        // Paused, a touch drag scrolls the stage rather than the page.
        touchAction: playing ? 'auto' : 'none',
        fontFamily: fontFamily === 'serif' ? 'var(--font-serif)' : undefined,
        fontSize: `${fontSize}px`,
        lineHeight: `${rowH}px`,
        maskImage: 'linear-gradient(transparent, black 18%, black 82%, transparent)',
        WebkitMaskImage: 'linear-gradient(transparent, black 18%, black 82%, transparent)',
      }}
    >
      {/* Everything that scrolls together while paused: band, lines, focus word. */}
      <div
        className="absolute inset-0 transition-transform ease-out motion-reduce:transition-none"
        style={{
          transform: `translateY(${-scroll.y}px)`,
          transitionDuration: scroll.glide ? `${RECENTRE_MS}ms` : '0ms',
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
          {cw &&
            rows.filter((r) => visible(r.row)).map((r) => (
              <div
                key={r.key}
                className="pointer-events-none absolute top-1/2 whitespace-nowrap text-muted transition-[transform,opacity] ease-out motion-reduce:transition-none"
                style={{
                  left: columnLeft,
                  width: lineWidth,
                  height: rowH,
                  marginTop: -rowH / 2,
                  transform: `translateY(${rowOffset(r.row, rowH, gap)}px)`,
                  opacity: rowOpacity(rowOffset(r.row, rowH, gap) - scroll.y, rowH, gap),
                  transitionDuration: `${SCROLL_MS}ms`,
                }}
              >
                {r.words.map((pw) => {
                  const word = cw.words[pw.idx]!;
                  const shown = r.shows(pw.idx);
                  return (
                    <span
                      key={pw.idx}
                      onClick={shown ? () => seekTo(word) : undefined}
                      className={
                        'absolute top-0 transition-opacity motion-reduce:transition-none ' +
                        (shown ? 'pointer-events-auto cursor-pointer' : '')
                      }
                      style={{ left: pw.x, opacity: shown ? 1 : 0, transitionDuration: `${fadeMs}ms` }}
                    >
                      {word.text}
                    </span>
                  );
                })}
              </div>
            ))}

          {focusWord && (
            <FocusWord word={focusWord} scale={fitScale(focusWord, FOCUS_SCALE, size.width, fontSize)} rowH={rowH} />
          )}
        </div>
      </div>

      {scrolledAway && (
        <button
          type="button"
          onClick={() => setScroll({ y: 0, glide: true })}
          className="absolute left-1/2 top-3 h-9 -translate-x-1/2 rounded-full bg-surface/95 px-4 text-xs text-accent shadow"
        >
          Back to the current word
        </button>
      )}

      {!focusWord && (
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

/** The focus word, centred on its pivot letter. */
function FocusWord({ word, scale, rowH }: { word: RsvpWord; scale: number; rowH: number }) {
  const { text, pivot } = word;
  return (
    <div
      className="pointer-events-none absolute inset-x-0 top-1/2 grid select-none grid-cols-[minmax(0,1fr)_auto_minmax(0,1fr)] whitespace-nowrap font-semibold text-fg"
      style={{ height: rowH, marginTop: -rowH / 2, transform: `scale(${scale})` }}
    >
      {/* Before the pivot: right-aligned, overflowing leftwards if ever too long. */}
      <span className="flex min-w-0 justify-end">
        <span className="shrink-0">{text.slice(0, pivot)}</span>
      </span>
      <span className="text-accent">{text.slice(pivot, pivot + 1)}</span>
      <span className="flex min-w-0">
        <span className="shrink-0">{text.slice(pivot + 1)}</span>
      </span>
    </div>
  );
}

/**
 * Vertical offset of a row from the stage centre, px (+ is down): spoken
 * text above the focus band, coming text below it.
 */
function rowOffset(row: number, rowH: number, gap: number): number {
  if (row === 0) return 0;
  return row * rowH + (row < 0 ? -gap : gap);
}

/**
 * Rows fade with their distance from the middle of the stage — from the
 * focus band normally, and wherever the paused view is scrolled to.
 */
function rowOpacity(screenOffset: number, rowH: number, gap: number): number {
  const rows = Math.max(1, (Math.abs(screenOffset) - gap) / rowH);
  return Math.max(0.15, 0.8 - 0.12 * (rows - 1));
}

/**
 * The focus word's scale, shrunk below `max` when it would not fit beside
 * the centred pivot letter (long words, narrow screens, large fonts).
 */
function fitScale(word: RsvpWord, max: number, stageWidth: number, fontSize: number): number {
  if (stageWidth <= 0) return max;
  const { text, pivot } = word;
  const half = stageWidth / 2 - SIDE_PAD;
  const chars = Math.max(pivot, text.length - pivot - 1) + 0.5;
  const fit = half / (chars * CHAR_EM * fontSize);
  return Math.max(0.4, Math.min(max, fit));
}

/** Width of a string in the stage font, via a canvas (an estimate where there is none). */
function textMeasurer(fontSize: number, fontFamily: string): (text: string) => number {
  const ctx = document.createElement('canvas').getContext('2d');
  if (!ctx) return (text) => text.length * CHAR_EM * fontSize;
  ctx.font = `${fontSize}px ${fontFamily}`;
  return (text) => ctx.measureText(text).width;
}

/** Bumped whenever web fonts finish loading, so lines are re-measured in the real font. */
function useFontsVersion(): number {
  const [version, setVersion] = useState(0);
  useEffect(() => {
    const fonts = typeof document !== 'undefined' ? document.fonts : undefined;
    if (!fonts) return;
    let alive = true;
    const bump = (): void => {
      if (alive) setVersion((v) => v + 1);
    };
    void fonts.ready.then(bump);
    fonts.addEventListener('loadingdone', bump);
    return () => {
      alive = false;
      fonts.removeEventListener('loadingdone', bump);
    };
  }, []);
  return version;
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
