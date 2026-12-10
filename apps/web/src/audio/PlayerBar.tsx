/**
 * The player bar (§6.1 Player, §9.3): slides up from the bottom while audio
 * is active — play/pause, skip back/forward by chunk, 15-second seek, speed
 * control, chunk position — and expands to a full-screen player with cover
 * art. Shows generation progress and a spinner while the playhead chunk is
 * being generated (§9.3), plus the daily-quota warning (§9.2). In word
 * highlight mode it says when the chunk's word timings are still syncing
 * (the reader shows the sentence until they arrive) or unavailable (§9.4).
 * The expanded player can swap the cover for speed reading (§9.5).
 */

import { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { useLiveQuery } from 'dexie-react-hooks';
import { highlightModeOf } from '@readerfriend/shared';
import { blobStore } from '../adapters/blobStore.dexie';
import { db } from '../db/dexie';
import { supportsHighlightApi } from '../reader/highlight';
import { useNarration } from '../state/narration';
import { useSettingsStore } from '../state/settings';
import { useGenerationStatus } from './useGenerationStatus';
import { useWordTimingsStatus } from './useWordTimingsStatus';
import { useHeldFor } from './useHeldFor';
import { RsvpStage } from './RsvpStage';
import { formatSpeed, SpeedSlider } from './SpeedSlider';
import {
  generationQueue,
  DAILY_QUOTA,
  QUOTA_WARNING_AT,
  RATE_INTERVAL_MS,
} from './generationQueue';

/** Timings already on the device load in tens of milliseconds; don't flash the note for that. */
const NOTE_DELAY_MS = 600;

type PlayerView = 'cover' | 'rsvp';
const VIEW_KEY = 'readerfriend.playerView';

/** The expanded player's view, remembered on this device (not synced). */
function usePlayerView(): [PlayerView, (v: PlayerView) => void] {
  const [view, setView] = useState<PlayerView>(() => {
    try {
      return localStorage.getItem(VIEW_KEY) === 'rsvp' ? 'rsvp' : 'cover';
    } catch {
      return 'cover';
    }
  });
  const choose = (v: PlayerView): void => {
    setView(v);
    try {
      localStorage.setItem(VIEW_KEY, v);
    } catch {
      // Private mode or storage full: the choice just isn't remembered.
    }
  };
  return [view, choose];
}

export function PlayerBar() {
  const narration = useNarration();
  const gen = useGenerationStatus();
  const wordMode = useSettingsStore((s) => highlightModeOf(s.settings) === 'word') && supportsHighlightApi();
  const timings = useWordTimingsStatus(narration.bookId, narration.chapterIdx, narration.chunkIdx);
  // Only while audio plays: not while the chunk is generating, nor in the
  // instant between pressing play and the generating state.
  const wordsNote = useHeldFor(
    !wordMode || !narration.playing || timings === 'ready'
      ? null
      : timings === 'pending'
        ? 'Syncing words…'
        : 'No word timing for this chunk',
    NOTE_DELAY_MS,
  );
  const [expanded, setExpanded] = useState(false);
  const [view, setView] = usePlayerView();
  const speedReading = expanded && view === 'rsvp';
  const [meta, setMeta] = useState<{ title: string; author: string | null; coverKey: string | null } | null>(null);

  const bookId = narration.bookId;
  /** Chunks of the narrated chapter that have audio (local mirror of the server). */
  const readyCount = useLiveQuery(async () => {
    if (!bookId || narration.chapterIdx === null) return 0;
    return db.chunks
      .where('[bookId+chapterIdx]')
      .equals([bookId, narration.chapterIdx])
      .filter((c) => !!c.audioKey)
      .count();
  }, [bookId, narration.chapterIdx]);
  /** Chapter chunks still missing audio — the "generate whole chapter" set. */
  const chapterPending = useLiveQuery(async () => {
    if (!bookId || narration.chapterIdx === null) return [] as number[];
    const rows = await db.chunks
      .where('[bookId+chapterIdx]')
      .equals([bookId, narration.chapterIdx])
      .toArray();
    return rows.filter((c) => !c.audioKey).map((c) => c.chunkIdx);
  }, [bookId, narration.chapterIdx]);
  /** Book-wide missing-audio count — the "generate whole book" size. */
  const bookPending = useLiveQuery(async () => {
    if (!bookId) return 0;
    return db.chunks.where('bookId').equals(bookId).filter((c) => !c.audioKey).count();
  }, [bookId]);

  useEffect(() => {
    if (!bookId) {
      setMeta(null);
      return;
    }
    let alive = true;
    void db.books.get(bookId).then((b) => {
      if (alive && b) setMeta({ title: b.title, author: b.author, coverKey: b.coverKey });
    });
    return () => {
      alive = false;
    };
  }, [bookId]);

  if (!narration.active) return null;

  const chapterTitle = narration.chapterTitle ?? 'Narration';
  const chunkNum = (narration.chunkIdx ?? 0) + 1;
  // Speed reading shows its own sync status on the stage.
  const note = speedReading ? null : wordsNote;
  const position = `Chunk ${chunkNum} / ${narration.totalChunks}${note ? ` · ${note}` : ''}`;

  const controls = (
    <PlayerControls narration={narration} big={expanded} />
  );

  if (expanded) {
    const generation = (
      <GenerationLine
        waiting={narration.waiting}
        gen={gen}
        bookId={bookId}
        ready={readyCount ?? null}
        total={narration.totalChunks}
        chapterTitle={narration.chapterTitle}
        centered
      />
    );
    const speed = <SpeedRow rate={narration.rate} onChange={(r) => narration.setRate(r)} />;
    return (
      <div className="fixed inset-0 z-40 flex flex-col bg-surface" role="dialog" aria-label="Now playing">
        <div className="flex items-center justify-between gap-2 px-4 pt-[max(1rem,env(safe-area-inset-top))]">
          <p className="min-w-0 flex-1 truncate text-xs uppercase tracking-wide text-muted">{meta?.title ?? ''}</p>
          <button
            type="button"
            onClick={() => setView(view === 'rsvp' ? 'cover' : 'rsvp')}
            aria-pressed={view === 'rsvp'}
            className={
              'inline-flex h-11 shrink-0 items-center rounded-full border px-4 text-xs font-medium ' +
              (view === 'rsvp'
                ? 'border-accent bg-accent text-white'
                : 'border-black/15 text-muted hover:bg-black/5 hover:text-fg dark:border-white/20 dark:hover:bg-white/5')
            }
            title={view === 'rsvp' ? 'Show the cover' : 'Speed read along with the narration'}
          >
            {view === 'rsvp' ? 'Cover' : 'Speed read'}
          </button>
          <button
            type="button"
            onClick={() => setExpanded(false)}
            className="inline-flex h-11 shrink-0 items-center gap-1.5 rounded-full border border-black/15 px-4 text-xs font-medium text-muted hover:bg-black/5 hover:text-fg dark:border-white/20 dark:hover:bg-white/5"
            aria-label="Minimise player — back to reading"
            title="Back to reading"
          >
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" aria-hidden="true" className="shrink-0">
              <path
                d="M6 10l6 6 6-6"
                stroke="currentColor"
                strokeWidth="1.8"
                strokeLinecap="round"
                strokeLinejoin="round"
              />
            </svg>
            Back to reading
          </button>
        </div>
        {view === 'rsvp' ? (
          // Speed reading: the stage takes all the height the controls leave.
          <div className="flex min-h-0 flex-1 flex-col items-center gap-3 px-4 pt-4 pb-[max(1rem,env(safe-area-inset-bottom))]">
            <div className="min-h-40 w-full max-w-2xl flex-1">
              <RsvpStage />
            </div>
            <div className="w-full max-w-md text-center">
              <p className="truncate text-sm text-fg">{chapterTitle}</p>
              <p className="text-xs text-muted tabular-nums">{position}</p>
            </div>
            {generation}
            {controls}
            {speed}
            <QuotaLine gen={gen} />
          </div>
        ) : (
          /* Scrollable center column: auto centering degrades to scrollable
              top-alignment when the stack outgrows the viewport, so the cover
              never gets squashed and nothing clips out of reach. */
          <div className="min-h-0 flex-1 overflow-y-auto">
            <div className="flex min-h-full flex-col items-center justify-center gap-5 px-8 pt-6 pb-[max(1.5rem,env(safe-area-inset-bottom))]">
              <div className="aspect-[2/3] w-36 shrink-0 overflow-hidden rounded-lg shadow-lg sm:w-48">
                <CoverArt coverKey={meta?.coverKey ?? null} title={meta?.title ?? ''} />
              </div>
              <div className="w-full max-w-md text-center">
                <p className="truncate text-lg text-fg">{chapterTitle}</p>
                <p className="mt-1 text-sm text-muted">{meta?.author ?? ''}</p>
              </div>
              <p className="text-sm text-muted tabular-nums">{position}</p>
              {generation}
              {controls}
              {speed}
              <QuotaLine gen={gen} />
              <BulkGeneration
                bookId={bookId}
                chapterIdx={narration.chapterIdx}
                chapterPending={chapterPending ?? []}
                bookPending={bookPending ?? 0}
                gen={gen}
              />
            </div>
          </div>
        )}
      </div>
    );
  }

  // Determinate strip when a bulk run is generating this book's audio.
  const stripPct =
    gen.bulk && gen.bulk.bookId === bookId && gen.bulk.total > 0
      ? Math.min(100, Math.round((gen.bulk.done / gen.bulk.total) * 100))
      : null;

  return (
    <div
      className={
        'fixed inset-x-0 bottom-0 z-40 border-t border-black/10 bg-surface/95 pb-[env(safe-area-inset-bottom)] backdrop-blur transition-transform duration-150 dark:border-white/10 ' +
        'translate-y-0'
      }
    >
      {(stripPct !== null || gen.pending > 0) && (
        <div className="absolute inset-x-0 top-0 h-0.5 overflow-hidden bg-black/5 dark:bg-white/10" aria-hidden>
          <div
            className={
              'h-full bg-accent transition-[width] duration-500 ' +
              (stripPct === null ? 'w-1/3 animate-pulse' : '')
            }
            style={stripPct !== null ? { width: `${stripPct}%` } : undefined}
          />
        </div>
      )}
      <GenerationLine
        waiting={narration.waiting}
        gen={gen}
        bookId={bookId}
        ready={readyCount ?? null}
        total={narration.totalChunks}
        chapterTitle={narration.chapterTitle}
      />
      {narration.error && (
        <p className="px-4 text-xs text-red-600 dark:text-red-400" role="alert">
          {narration.error}
        </p>
      )}
      <div className="mx-auto flex h-16 max-w-4xl items-center gap-1 px-3">
        <button
          type="button"
          onClick={() => setExpanded(true)}
          className="flex h-11 min-w-11 items-center justify-center rounded text-muted hover:text-fg"
          aria-label="Expand player"
        >
          ⌃
        </button>
        <div className="min-w-0 flex-1">
          <p className="truncate text-sm text-fg">{chapterTitle}</p>
          <p className="truncate text-xs text-muted tabular-nums">{position}</p>
        </div>
        {controls}
        <button
          type="button"
          onClick={() => narration.stop()}
          className="flex h-11 w-11 items-center justify-center rounded text-muted hover:text-fg"
          aria-label="Stop narration"
        >
          ✕
        </button>
      </div>
    </div>
  );
}

function PlayerControls({ narration, big }: { narration: ReturnType<typeof useNarration.getState>; big: boolean }) {
  const size = big ? 'h-14 w-14 text-xl' : 'h-11 w-11 text-base';
  return (
    <div className="flex items-center gap-1">
      <button
        type="button"
        onClick={() => narration.prevChunk()}
        className={'flex items-center justify-center rounded text-fg disabled:opacity-30 ' + size}
        aria-label="Previous chunk"
      >
        ⏮
      </button>
      <button
        type="button"
        onClick={() => narration.skip(-15)}
        className={'flex items-center justify-center rounded text-fg ' + (big ? 'h-12 w-12' : 'h-11 w-11')}
        aria-label="Back 15 seconds"
      >
        ↺15
      </button>
      <button
        type="button"
        onClick={() => narration.toggle()}
        className={
          'flex items-center justify-center rounded-full bg-accent text-white ' +
          (big ? 'mx-2 h-16 w-16 text-2xl' : 'mx-1 h-12 w-12 text-lg')
        }
        aria-label={narration.playing ? 'Pause' : 'Play'}
      >
        {narration.playing ? '⏸' : '▶'}
      </button>
      <button
        type="button"
        onClick={() => narration.skip(15)}
        className={'flex items-center justify-center rounded text-fg ' + (big ? 'h-12 w-12' : 'h-11 w-11')}
        aria-label="Forward 15 seconds"
      >
        15↻
      </button>
      <button
        type="button"
        onClick={() => narration.nextChunk()}
        className={'flex items-center justify-center rounded text-fg disabled:opacity-30 ' + size}
        aria-label="Next chunk"
      >
        ⏭
      </button>
      {!big && <SpeedButton narration={narration} />}
    </div>
  );
}

/** The bar's speed control: shows the speed, opens a slider (§9.3). */
function SpeedButton({ narration }: { narration: ReturnType<typeof useNarration.getState> }) {
  const [open, setOpen] = useState(false);
  return (
    <div className="relative ml-1">
      <button
        type="button"
        onClick={() => setOpen((o) => !o)}
        aria-expanded={open}
        className="flex h-11 min-w-11 items-center justify-center rounded px-1 text-xs text-muted tabular-nums hover:text-fg"
        aria-label={`Playback speed ${formatSpeed(narration.rate)}, tap to change`}
      >
        {formatSpeed(narration.rate)}
      </button>
      {open && (
        <>
          {/* Portaled: the bar's backdrop blur makes it the containing block
              for fixed children, so an inset-0 catcher inside it would only
              cover the bar. Below the bar (z-40), above the reader. */}
          {createPortal(
            <button
              type="button"
              aria-label="Close speed control"
              onClick={() => setOpen(false)}
              className="fixed inset-0 z-30 h-full w-full cursor-default"
            />,
            document.body,
          )}
          <div className="absolute bottom-full right-0 z-50 mb-2 w-64 rounded-lg border border-black/10 bg-surface p-3 shadow-lg dark:border-white/15">
            <SpeedRow rate={narration.rate} onChange={(r) => narration.setRate(r)} compact />
          </div>
        </>
      )}
    </div>
  );
}

/** Label + slider for the playback speed. */
function SpeedRow({ rate, onChange, compact }: { rate: number; onChange(rate: number): void; compact?: boolean }) {
  const id = compact ? 'player-speed-popover' : 'player-speed';
  return (
    <div className={compact ? 'w-full' : 'w-full max-w-md px-4'}>
      <label htmlFor={id} className="flex items-baseline justify-between text-xs text-muted">
        <span>Speed</span>
        <span className="tabular-nums text-fg">{formatSpeed(rate)}</span>
      </label>
      <SpeedSlider id={id} value={rate} onChange={onChange} className="mt-1" />
    </div>
  );
}

function GenerationLine({
  waiting,
  gen,
  bookId,
  ready,
  total,
  chapterTitle,
  centered,
}: {
  waiting: boolean;
  gen: ReturnType<typeof useGenerationStatus>;
  bookId: string | null;
  ready: number | null;
  total: number;
  /** The narrated chapter's display title ("Chapter 2") — spine idx + 1 is
   *  not the number the reader sees when a book has front matter. */
  chapterTitle: string | null;
  centered?: boolean;
}) {
  const genChapter = gen.current?.chapterIdx ?? null;
  // Display title of whichever chapter the queue is working on — spine
  // idx + 1 is not the number the reader sees when a book has front matter.
  const genChapterTitle = useLiveQuery(
    async () =>
      bookId && genChapter !== null
        ? ((await db.chapters.get([bookId, genChapter]))?.title ?? null)
        : null,
    [bookId, genChapter],
  );
  if (waiting) {
    return (
      <div className={'flex items-center gap-2 px-4 py-1.5 text-xs text-muted ' + (centered ? 'justify-center' : '')}>
        <span className="inline-block h-3.5 w-3.5 animate-spin rounded-full border-2 border-accent border-t-transparent" aria-hidden />
        {ready !== null ? `Generating ${chapterTitle ?? 'audio'} — ${ready} of ${total} chunks.` : 'Generating this chunk…'}
      </div>
    );
  }
  // A bulk run for this book gets a real progress bar, not just a count.
  const bulk = gen.bulk && gen.bulk.bookId === bookId ? gen.bulk : null;
  if (bulk && bulk.total > 0) {
    const pct = Math.min(100, Math.round((bulk.done / bulk.total) * 100));
    return (
      <div className="w-full px-4 py-1.5">
        <div className="mx-auto w-full max-w-md">
          <div className="h-1.5 overflow-hidden rounded-full bg-black/10 dark:bg-white/15">
            <div
              className="h-full rounded-full bg-accent transition-[width] duration-500"
              style={{ width: `${pct}%` }}
            />
          </div>
          <p className={'mt-1 text-xs text-muted tabular-nums ' + (centered ? 'text-center' : '')}>
            Generating audio — {bulk.done} of {bulk.total} chunks ({gen.pending} to go).
          </p>
        </div>
      </div>
    );
  }
  if (gen.current || gen.pending > 0) {
    // Background jobs usually target chapters other than the playhead's, so
    // report the queue's own chapter and a live remaining count — the
    // playhead's "N of M ready" would sit frozen and look stuck.
    const n = gen.pending;
    return (
      <p className={'px-4 py-1.5 text-xs text-muted ' + (centered ? 'text-center' : '')}>
        {genChapter !== null
          ? `Generating ${genChapterTitle ?? `chapter ${genChapter + 1}`} — ${n} chunk${n === 1 ? '' : 's'} remaining.`
          : `Finishing up — ${n} chunk${n === 1 ? '' : 's'} remaining.`}
      </p>
    );
  }
  if (centered) return <div className="py-1.5" aria-hidden />;
  return null;
}

function QuotaLine({ gen }: { gen: ReturnType<typeof useGenerationStatus> }) {
  if (!gen.quotaWarning) return null;
  return (
    <p className="px-4 pb-3 text-center text-xs text-amber-600 dark:text-amber-400" role="status">
      Approaching the daily free generation limit ({gen.requestsToday}/{DAILY_QUOTA} requests today — warning at{' '}
      {QUOTA_WARNING_AT}).
    </p>
  );
}

/**
 * Bulk generation (§9.2): "generate whole chapter" and "generate whole book"
 * for users preparing an offline trip, with the time warning the spec asks
 * for. ~17 chunks/minute → ~3.5s per chunk, a few in parallel.
 */
function BulkGeneration({
  bookId,
  chapterIdx,
  chapterPending,
  bookPending,
  gen,
}: {
  bookId: string | null;
  chapterIdx: number | null;
  chapterPending: number[];
  bookPending: number;
  gen: ReturnType<typeof useGenerationStatus>;
}) {
  if (!bookId || chapterIdx === null) return null;
  const busyHere = gen.current?.bookId === bookId;
  const working = busyHere || gen.pending > 0;
  const minutes = (chunks: number): number => Math.max(1, Math.ceil((chunks * RATE_INTERVAL_MS) / 60_000));

  const generateChapter = (): void => {
    generationQueue.enqueueBulk(bookId, [{ chapterIdx, chunkIdxs: chapterPending }]);
  };

  const generateBook = async (): Promise<void> => {
    const rows = await db.chunks.where('bookId').equals(bookId).toArray();
    const byChapter = new Map<number, number[]>();
    for (const r of rows) {
      if (r.audioKey) continue;
      const list = byChapter.get(r.chapterIdx);
      if (list) list.push(r.chunkIdx);
      else byChapter.set(r.chapterIdx, [r.chunkIdx]);
    }
    generationQueue.enqueueBulk(
      bookId,
      [...byChapter.entries()].map(([ch, idxs]) => ({ chapterIdx: ch, chunkIdxs: idxs })),
    );
  };

  // Bulk jobs are prefetch-priority: cancelling keeps any user-priority
  // (playhead) jobs alive so ongoing playback is unaffected.
  const stop = (): void => {
    generationQueue.cancelBulk(bookId);
  };

  if (chapterPending.length === 0 && bookPending === 0 && !working) return null;

  return (
    <div className="w-full max-w-md px-4 pb-6 text-center">
      <p className="text-xs uppercase tracking-wide text-muted">Prepare for offline</p>
      <div className="mt-2 flex flex-wrap items-center justify-center gap-2">
        {chapterPending.length > 0 && (
          <button
            type="button"
            onClick={generateChapter}
            className="h-11 rounded-md border border-black/15 px-4 text-xs text-fg hover:bg-black/5 dark:border-white/20 dark:hover:bg-white/5"
          >
            Generate whole chapter — {chapterPending.length} chunks (~{minutes(chapterPending.length)} min)
          </button>
        )}
        {bookPending > chapterPending.length && (
          <button
            type="button"
            onClick={() => void generateBook()}
            className="h-11 rounded-md border border-black/15 px-4 text-xs text-fg hover:bg-black/5 dark:border-white/20 dark:hover:bg-white/5"
          >
            Generate whole book — {bookPending} chunks (~{minutes(bookPending)} min)
          </button>
        )}
        {working && (
          <button
            type="button"
            onClick={stop}
            className="h-11 rounded-md border border-black/15 px-4 text-xs text-fg hover:bg-black/5 dark:border-white/20 dark:hover:bg-white/5"
          >
            Stop generating this book
          </button>
        )}
      </div>
      {(chapterPending.length > 0 || bookPending > 0) && (
        <p className="mt-2 text-xs text-muted">
          Generation runs in the background — a new chunk every ~3.5 seconds, a few in parallel — so
          keep the app open until it finishes. Progress shows on the player here and on a card on
          other screens.{' '}
          {bookPending > 0 ? `${bookPending} chunk${bookPending === 1 ? '' : 's'} in this book lack audio.` : ''}
        </p>
      )}
    </div>
  );
}

function CoverArt({ coverKey, title }: { coverKey: string | null; title: string }) {
  const [url, setUrl] = useState<string | null>(null);
  useEffect(() => {
    if (!coverKey) return;
    let alive = true;
    void blobStore.get(coverKey).then((blob) => {
      if (blob && alive) setUrl(URL.createObjectURL(blob));
    });
    return () => {
      alive = false;
    };
  }, [coverKey]);
  if (url) return <img src={url} alt="" className="h-full w-full object-cover" />;
  const initials = title
    .split(/\s+/)
    .filter((w) => /[a-z0-9]/i.test(w))
    .slice(0, 2)
    .map((w) => w[0]!.toUpperCase())
    .join('');
  return (
    <div className="flex h-full w-full items-center justify-center bg-accent/15">
      <span className="font-serif text-3xl text-accent">{initials}</span>
    </div>
  );
}
