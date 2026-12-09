/**
 * The reader (§6.1, §9.4, §10): chapter text with user typography, chrome
 * hidden while reading and revealed by tapping non-text space, passage /
 * sentence / word highlighting over the shared offset map, auto-scroll that
 * follows the narration, tap-to-play, and progress restore + persistence
 * (local immediately, server debounced §6.4). While narration runs, it owns
 * progress writes and the highlight.
 */

import { useCallback, useEffect, useMemo, useRef, useState, type MouseEvent as ReactMouseEvent } from 'react';
import { Link, useParams } from 'react-router-dom';
import { highlightModeOf } from '@readerfriend/shared';
import { db, type ChapterContentRow, type StoredChunk } from '../db/dexie';
import { api } from '../api/client';
import { useSettingsStore } from '../state/settings';
import { getPlaybackClock, useNarration, type StartAt } from '../state/narration';
import { getAlignedWordTimings } from '../audio/wordTimings';
import { PlayerBar } from '../audio/PlayerBar';
import { loadChapter, useReaderData } from '../reader/useReaderData';
import {
  chunkIndexForOffset,
  mapOffsets,
  offsetAtEvent,
  keepRangeInView,
  offsetAtViewportTop,
  scrollToOffset,
  textOf,
  type TextSegment,
} from '../reader/offsets';
import {
  clearSentenceHighlight,
  clearWordHighlight,
  highlightChunk,
  highlightSentence,
  highlightWord,
  supportsHighlightApi,
} from '../reader/highlight';
import { liveHighlightAt, sentenceStartForOffset } from '../reader/sentences';
import { dropResourceCache, resolveChapterImages } from '../reader/resources';
import { TocDrawer } from '../reader/TocDrawer';
import { AppearanceDrawer } from '../reader/AppearanceDrawer';

/** Auto-scroll leaves the page alone this long after the reader scrolls it. */
const USER_SCROLL_PAUSE_MS = 4000;
/** Covers a smooth auto-scroll, so its scroll events are not taken for the reader's. */
const AUTO_SCROLL_SETTLE_MS = 1200;
/** How often auto-scroll checks the narrated sentence is still in view. */
const FOLLOW_CHECK_MS = 250;

interface Active {
  /** Offset into the chapter's normalized plain text. */
  offset: number;
  chunkIdx: number | null;
}

export function ReaderScreen() {
  const { bookId } = useParams();
  const [retryKey, setRetryKey] = useState(0);
  const readerState = useReaderData(bookId, retryKey);
  const data = readerState.status === 'ready' ? readerState.data : null;
  const settings = useSettingsStore((s) => s.settings);
  // Narrow subscriptions: the store ticks positionMs 4×/s, and subscribing to
  // all of it re-rendered the whole reader on every tick. The live highlight
  // reads the position itself (getPlaybackClock) instead.
  const narrationActive = useNarration((s) => s.active);
  const narrationBookId = useNarration((s) => s.bookId);
  const narrationChapterIdx = useNarration((s) => s.chapterIdx);
  const narrationChunkIdx = useNarration((s) => s.chunkIdx);
  const narrationPlaying = useNarration((s) => s.playing);

  const [chapterIdx, setChapterIdx] = useState<number | null>(null);
  const [chapter, setChapter] = useState<{
    content: ChapterContentRow;
    chunks: StoredChunk[];
  } | null>(null);
  const [chromeVisible, setChromeVisible] = useState(true);
  const [tocOpen, setTocOpen] = useState(false);
  const [appearanceOpen, setAppearanceOpen] = useState(false);
  /** Reading position, used for progress persistence. */
  const [active, setActive] = useState<Active | null>(null);
  /** The narrated chunk when audio is off (tap/restore); the player drives it when on. */
  const [narratedChunk, setNarratedChunk] = useState<number | null>(null);

  const contentRef = useRef<HTMLDivElement>(null);
  const segmentsRef = useRef<TextSegment[]>([]);
  /** Bumped once offsets are mapped for the current chapter. */
  const [mappedAt, setMappedAt] = useState(0);
  /** One-shot progress restore (first chapter opened only). */
  const pendingRestoreRef = useRef<{ chapterIdx: number; charOffset: number; chunkIdx: number | null } | null>(
    null,
  );
  /**
   * One-shot audiobook resume position from saved progress. The ms belongs
   * to one specific chunk, so it only applies when narration starts at that
   * chunk of that chapter — applying it to whatever started first (a tapped
   * paragraph, another chapter) began playback far from the intended spot.
   */
  const audioRestoreRef = useRef<{ chapterIdx: number; chunkIdx: number; ms: number } | null>(null);
  /** Time of the user's last manual scroll (auto-follow pauses briefly). */
  const lastUserScrollRef = useRef(0);
  /** Until when scroll events come from our own smooth auto-scroll. */
  const autoScrollUntilRef = useRef(0);

  const narratingHere = narrationActive && narrationBookId === bookId && narrationChapterIdx === chapterIdx;
  const shownChunk = narratingHere ? narrationChunkIdx : narratedChunk;

  const chapterMeta = useMemo(
    () => data?.chapters.find((c) => c.idx === chapterIdx) ?? null,
    [data, chapterIdx],
  );

  // dangerouslySetInnerHTML must be identity-stable across re-renders: React
  // 19 diffs props with `===` and re-sets innerHTML whenever the prop object
  // is new — a fresh literal here would re-parse the chapter on every render
  // (narration ticks, chrome toggles) and replace all text nodes, killing the
  // offset map and any active highlights.
  const chapterHtml = useMemo(
    () => (chapter ? { __html: chapter.content.html } : null),
    [chapter],
  );

  // Pick the initial chapter from saved progress once book data arrives.
  const bookKey = data?.book.id;
  useEffect(() => {
    if (!data) return;
    const idx = data.initialProgress?.chapterIdx ?? data.chapters[0]?.idx ?? 0;
    setChapter(null);
    setChapterIdx(idx);
    pendingRestoreRef.current = data.initialProgress
      ? {
          chapterIdx: data.initialProgress.chapterIdx,
          charOffset: data.initialProgress.charOffset,
          chunkIdx: data.initialProgress.chunkIdx,
        }
      : null;
    const saved = data.initialProgress;
    audioRestoreRef.current =
      saved && saved.chunkIdx !== null && saved.audioPositionMs !== null
        ? { chapterIdx: saved.chapterIdx, chunkIdx: saved.chunkIdx, ms: saved.audioPositionMs }
        : null;
    setActive(null);
    setNarratedChunk(null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [bookKey]);

  // Load chapter content + chunks when the chapter changes.
  useEffect(() => {
    if (!bookId || chapterIdx === null) return;
    let alive = true;
    if (import.meta.env.DEV) console.info(`[reader] load start idx=${chapterIdx}`);
    void loadChapter(bookId, chapterIdx).then((row) => {
      if (!alive) return;
      if (import.meta.env.DEV) {
        const h1 = row.content ? (row.content.html.match(/<h1[^>]*>([^<]*)<\/h1>/) ?? [])[1] : null;
        console.info(
          `[reader] load done idx=${chapterIdx} htmlLen=${row.content?.html.length} h1=${h1} chunks=${row.chunks.length}`,
        );
      }
      setChapter(row.content ? { content: row.content, chunks: row.chunks } : null);
    });
    return () => {
      alive = false;
    };
  }, [bookId, chapterIdx]);

  // Map offsets once the chapter HTML is in the DOM (§9.4 step 1).
  const sourceKey = data?.book.sourceKey;
  useEffect(() => {
    const root = contentRef.current;
    if (!root || !chapter || !bookId || !sourceKey) return;
    segmentsRef.current = mapOffsets(root);
    if (import.meta.env.DEV) {
      // Console-debugging hook: lets a probe compare the live map against the
      // current DOM (node identity) when taps or highlights misbehave.
      const w = window as unknown as { __rfSegments?: TextSegment[]; __rfRoot?: Element };
      w.__rfSegments = segmentsRef.current;
      w.__rfRoot = root;
    }

    // §9.4 guard: rendered text must equal the stored plainText, or
    // highlighting drifts progressively through the chapter.
    if (import.meta.env.DEV) {
      const rendered = textOf(root);
      const stored = chapter.content.plainText;
      const drift = rendered !== stored;
      console.info(
        `[reader] mapped chapter ${chapter.content.idx}: segments=${segmentsRef.current.length} rendered=${rendered.length} stored=${stored.length} drift=${drift}`,
      );
      if (drift) {
        // First divergence point — the single most useful fact for pinning
        // down a parser disagreement between import and render.
        let i = 0;
        while (i < rendered.length && i < stored.length && rendered[i] === stored[i]) i++;
        console.warn('[reader] rendered text differs from stored plainText — chunk mapping will drift', {
          bookId,
          chapterIdx: chapter.content.idx,
          firstDivergenceAt: i,
          renderedAround: JSON.stringify(rendered.slice(Math.max(0, i - 40), i + 40)),
          storedAround: JSON.stringify(stored.slice(Math.max(0, i - 40), i + 40)),
        });
      }
    }

    const href = chapterMeta?.href ?? null;
    void resolveChapterImages(bookId, sourceKey, href, root);
    setMappedAt((n) => n + 1);
  }, [chapter, bookId, sourceKey, chapterMeta]);

  // Restore reading position once, right after the first chapter maps.
  useEffect(() => {
    if (!mappedAt || !chapter) return;
    const restore = pendingRestoreRef.current;
    pendingRestoreRef.current = null;
    const root = contentRef.current;
    if (restore && restore.chapterIdx === chapter.content.idx && root) {
      scrollToOffset(segmentsRef.current, restore.charOffset);
      setActive({
        offset: restore.charOffset,
        chunkIdx: restore.chunkIdx ?? chunkIndexForOffset(chapter.chunks, restore.charOffset),
      });
      setNarratedChunk(restore.chunkIdx);
    } else {
      window.scrollTo({ top: 0 });
      setActive({ offset: 0, chunkIdx: chapter.chunks[0]?.chunkIdx ?? null });
      setNarratedChunk(null);
    }
  }, [mappedAt, chapter]);

  // Track reading position while scrolling (debounced; the highlight does not
  // follow free scrolling — it follows narration / taps).
  useEffect(() => {
    if (!chapter) return;
    let timer: number | undefined;
    const onScroll = () => {
      if (Date.now() >= autoScrollUntilRef.current) lastUserScrollRef.current = Date.now();
      window.clearTimeout(timer);
      timer = window.setTimeout(() => {
        const segments = segmentsRef.current;
        if (segments.length === 0) return;
        const offset = offsetAtViewportTop(segments, 80);
        if (offset === null) return;
        setActive({ offset, chunkIdx: chunkIndexForOffset(chapter.chunks, offset) });
      }, 150);
    };
    window.addEventListener('scroll', onScroll, { passive: true });
    return () => {
      window.removeEventListener('scroll', onScroll);
      window.clearTimeout(timer);
    };
  }, [chapter]);

  // One highlight at a time (§9.4): while narrating, the setting picks the
  // passage, the sentence or the word — or none (null) when highlighting is
  // off. Layering the passage tint under the sentence/word read as two
  // competing highlights. Word mode needs the Highlight API (see
  // reader/highlight.ts).
  const requestedMode = highlightModeOf(settings);
  const highlightMode = requestedMode === 'word' && !supportsHighlightApi() ? 'sentence' : requestedMode;

  // Paint the passage: the narrated chunk in passage mode, or — when not
  // narrating — where narration left off.
  useEffect(() => {
    const root = contentRef.current;
    if (!root || !chapter) return;
    if (shownChunk === null || highlightMode === null) return;
    if (narratingHere && highlightMode !== 'chunk') return;
    const chunk = chapter.chunks.find((c) => c.chunkIdx === shownChunk);
    if (!chunk) return;
    return highlightChunk(root, segmentsRef.current, chunk.charStart, chunk.charEnd);
  }, [shownChunk, chapter, mappedAt, narratingHere, highlightMode]);

  const autoScroll = settings.autoScroll;

  // Live sentence/word highlight and auto-scroll (§9.4). Runs per animation
  // frame against the audio element's own clock (words last ~300ms; the
  // store's 250ms tick would skip some), and repaints only when the
  // highlighted range changes. Word timings, once a chunk has them, also
  // place the sentence exactly; word mode shows the sentence only while its
  // chunk's timings are pending. Auto-scroll follows the spoken sentence in
  // every mode, highlighted or not, and never within a few seconds of the
  // reader's own scrolling — we never fight the reader.
  useEffect(() => {
    const root = contentRef.current;
    if (!root || !chapter || !bookId || chapterIdx === null) return;
    const paint = highlightMode === 'sentence' || highlightMode === 'word';
    if (!narratingHere || (!paint && !autoScroll)) {
      clearSentenceHighlight(root);
      clearWordHighlight();
      return;
    }
    const byIdx = new Map(chapter.chunks.map((c) => [c.chunkIdx, c]));
    let sentenceKey = '';
    let wordKey = '';
    let raf = 0;
    let nextFollowCheck = 0;
    const tick = () => {
      raf = requestAnimationFrame(tick);
      const clock = getPlaybackClock();
      const chunk = clock ? byIdx.get(clock.chunkIdx) : undefined;
      if (!clock || !chunk) return;
      const timings = getAlignedWordTimings(bookId, chapterIdx, chunk.chunkIdx);
      const target = liveHighlightAt(chunk, clock.positionMs, clock.durationMs, timings?.words ?? null);
      const segments = segmentsRef.current;

      const now = Date.now();
      if (autoScroll && target.sentence && now >= nextFollowCheck) {
        nextFollowCheck = now + FOLLOW_CHECK_MS;
        if (
          now - lastUserScrollRef.current >= USER_SCROLL_PAUSE_MS &&
          now >= autoScrollUntilRef.current &&
          keepRangeInView(segments, target.sentence.start, target.sentence.end)
        ) {
          autoScrollUntilRef.current = now + AUTO_SCROLL_SETTLE_MS;
        }
      }
      if (!paint) return;

      const showWord = highlightMode === 'word' && timings !== null;
      const sentence = showWord ? null : target.sentence;
      const word = showWord ? target.word : null;

      const nextSentence = sentence ? `${sentence.start}:${sentence.end}` : '';
      if (nextSentence !== sentenceKey) {
        sentenceKey = nextSentence;
        if (sentence) {
          highlightSentence(root, segments, sentence.start, sentence.end);
        } else {
          clearSentenceHighlight(root);
        }
      }
      const nextWord = word ? `${word.start}:${word.end}` : '';
      if (nextWord !== wordKey) {
        wordKey = nextWord;
        if (word) {
          highlightWord(segments, word.start, word.end);
        } else {
          clearWordHighlight();
        }
      }
    };
    tick();
    return () => {
      cancelAnimationFrame(raf);
      clearSentenceHighlight(root);
      clearWordHighlight();
    };
  }, [highlightMode, autoScroll, narratingHere, chapter, chapterIdx, bookId, mappedAt]);

  // Stop narration when leaving the chapter or the book (predictable: one
  // chapter narrates at a time).
  useEffect(() => {
    const id = bookId;
    return () => {
      const n = useNarration.getState();
      if (n.active && n.bookId === id) n.stop();
    };
  }, [bookId]);

  // Persist progress locally (immediately, debounced) and to the server
  // (debounced ~5s, §6.4 — last-write-wins, no conflict UI). While narrating
  // this chapter, the narration store owns progress writes.
  useEffect(() => {
    if (!bookId || !chapter || !active || narratingHere) return;
    const t = window.setTimeout(() => {
      void db.progress.put({
        bookId,
        chapterIdx: chapter.content.idx,
        charOffset: active.offset,
        chunkIdx: active.chunkIdx,
        audioPositionMs: null,
        updatedAt: Date.now(),
      });
    }, 400);
    return () => window.clearTimeout(t);
  }, [bookId, chapter, active, narratingHere]);

  useEffect(() => {
    if (!bookId || !chapter || !active || narratingHere || data?.book.pendingSync) return;
    const t = window.setTimeout(() => {
      void api
        .putProgress(bookId, {
          chapterIdx: chapter.content.idx,
          charOffset: active.offset,
          chunkIdx: active.chunkIdx,
          audioPositionMs: null,
        })
        .catch(() => {
          // Offline; the library sync reconciles progress later (§6.4).
        });
    }, 5000);
    return () => window.clearTimeout(t);
  }, [bookId, chapter, active, narratingHere, data?.book.pendingSync]);

  // Release this book's object URLs when leaving the book.
  useEffect(() => {
    const id = bookId;
    return () => {
      if (id) dropBookResources(id);
    };
  }, [bookId]);

  const goToChapter = useCallback((idx: number) => {
    useNarration.getState().stop(); // one chapter narrates at a time
    audioRestoreRef.current = null; // the saved position belongs to the chapter we left
    setTocOpen(false);
    setChapter(null);
    setActive(null);
    setNarratedChunk(null);
    setChapterIdx(idx);
  }, []);

  const startNarration = useCallback(
    (startChunkIdx: number | null, explicitStart?: StartAt) => {
      if (!bookId || !chapter || chapterIdx === null) return;
      const chunk = startChunkIdx ?? active?.chunkIdx ?? chapter.chunks[0]?.chunkIdx ?? 0;
      // The saved resume position applies only to the chunk it was saved
      // for, and only once — after that the user has moved on.
      const restore = audioRestoreRef.current;
      audioRestoreRef.current = null;
      const startAt =
        explicitStart ??
        (restore && restore.chapterIdx === chapterIdx && restore.chunkIdx === chunk ? restore.ms : undefined);
      void useNarration
        .getState()
        .start(
          bookId,
          chapterIdx,
          chapterMeta?.title ?? `Chapter ${chapterIdx + 1}`,
          chapter.chunks,
          chunk,
          startAt,
        );
    },
    [bookId, chapter, chapterIdx, active, chapterMeta],
  );

  const onAudiobook = useCallback(() => {
    const n = useNarration.getState();
    if (n.active) {
      if (n.bookId === bookId && n.chapterIdx === chapterIdx) {
        n.toggle();
        return;
      }
      n.stop();
    }
    startNarration(narratedChunk);
  }, [bookId, chapterIdx, narratedChunk, startNarration]);

  // Tap-to-play (§9.4): tapping mapped text starts (or seeks) audio at the
  // chunk containing it. A miss — margins, inter-paragraph whitespace —
  // toggles chrome (§6.1).
  const onTap = useCallback(
    (ev: ReactMouseEvent<HTMLDivElement>) => {
      const target = ev.target as Element | null;
      if (target?.closest('a')) return; // let links work
      const offset = offsetAtEvent(ev.nativeEvent, segmentsRef.current);
      if (offset === null || !chapter) {
        setChromeVisible((v) => !v);
        return;
      }
      const idx = chunkIndexForOffset(chapter.chunks, offset);
      const n = useNarration.getState();
      if (import.meta.env.DEV) {
        console.info(
          '[reader] tap: offset=%s chunk=%s narrating=%s',
          offset,
          idx,
          n.active && n.bookId === bookId && n.chapterIdx === chapterIdx,
        );
      }
      setActive({ offset, chunkIdx: idx });
      setNarratedChunk(idx);
      if (idx === null) return;
      // Tap-to-play (§9.4): word mode starts at the tapped word, the other
      // modes at the start of its sentence. Narration resolves the position
      // against the tapped chunk itself — its word timings, else its real
      // duration once known — never a duration guessed from another chunk.
      const chunk = chapter.chunks.find((c) => c.chunkIdx === idx);
      const from = highlightMode === 'word' ? offset : chunk ? sentenceStartForOffset(chunk, offset) : null;
      if (n.active && n.bookId === bookId && n.chapterIdx === chapterIdx) {
        if (from !== null) n.seekToChunkOffset(idx, from);
        else n.seekToChunk(idx);
      } else {
        startNarration(idx, from !== null ? { offset: from } : undefined);
      }
    },
    [chapter, bookId, chapterIdx, startNarration, highlightMode],
  );

  if (!data) {
    return (
      <div className="mx-auto min-h-dvh max-w-3xl px-5 pt-10">
        <BackLink />
        {readerState.status === 'hydrating' ? (
          <p className="mt-6 text-sm text-muted">
            Downloading “{readerState.book.title}” from your library…
          </p>
        ) : readerState.status === 'error' ? (
          <>
            <p className="mt-6 text-sm text-fg">This book could not be opened: {readerState.message}</p>
            <button
              type="button"
              onClick={() => setRetryKey((n) => n + 1)}
              className="mt-3 h-11 rounded-md border border-black/15 px-4 text-sm text-fg hover:bg-black/5 dark:border-white/20 dark:hover:bg-white/5"
            >
              Try again
            </button>
          </>
        ) : readerState.status === 'loading' ? (
          <p className="mt-6 text-sm text-muted">Loading…</p>
        ) : (
          <p className="mt-6 text-sm text-muted">Book not found on this device.</p>
        )}
      </div>
    );
  }

  const chapters = data.chapters;
  const canPrev = chapterIdx !== null && chapters.some((c) => c.idx === chapterIdx - 1);
  const canNext = chapterIdx !== null && chapters.some((c) => c.idx === chapterIdx + 1);

  return (
    <div className="min-h-dvh">
      {/* Top chrome (§6.1) */}
      <header
        className={
          'fixed inset-x-0 top-0 z-30 border-b border-black/10 bg-surface/95 pt-[env(safe-area-inset-top)] backdrop-blur transition-transform duration-150 dark:border-white/10 ' +
          (chromeVisible ? 'translate-y-0' : '-translate-y-full')
        }
      >
        <div className="mx-auto flex h-14 max-w-4xl items-center gap-1 px-2">
          <Link
            to="/"
            className="flex h-11 min-w-11 items-center justify-center rounded px-2 text-sm text-accent"
            aria-label="Back to library"
          >
            ←
          </Link>
          <h1 className="min-w-0 flex-1 truncate text-sm text-fg">
            {chapterMeta?.title ?? (chapterIdx !== null ? `Chapter ${chapterIdx + 1}` : data.book.title)}
          </h1>
          <Link
            to="/settings"
            className="flex h-11 w-11 items-center justify-center rounded text-muted hover:text-fg"
            aria-label="Settings"
            title="Settings"
          >
            <svg width="18" height="18" viewBox="0 0 24 24" fill="none" aria-hidden="true">
              <path
                d="M4 7h9M17.5 7H20M4 12h3M11.5 12H20M4 17h9M17.5 17H20"
                stroke="currentColor"
                strokeWidth="1.6"
                strokeLinecap="round"
              />
              <circle cx="15" cy="7" r="2.1" stroke="currentColor" strokeWidth="1.6" />
              <circle cx="9" cy="12" r="2.1" stroke="currentColor" strokeWidth="1.6" />
              <circle cx="15" cy="17" r="2.1" stroke="currentColor" strokeWidth="1.6" />
            </svg>
          </Link>
          <button
            type="button"
            onClick={() => setAppearanceOpen(true)}
            className="flex h-11 w-11 items-center justify-center rounded text-muted hover:text-fg"
            aria-label="Reading appearance"
          >
            Aa
          </button>
          <button
            type="button"
            onClick={() => setTocOpen(true)}
            className="flex h-11 w-11 items-center justify-center rounded text-muted hover:text-fg"
            aria-label="Table of contents"
          >
            ☰
          </button>
        </div>
      </header>

      {/* Chapter text */}
      <main
        className="mx-auto w-full"
        style={{
          fontFamily: settings.fontFamily === 'serif' ? 'var(--font-serif)' : undefined,
          fontSize: `${settings.fontSize}px`,
          lineHeight: settings.lineHeight,
          paddingInline: `max(1rem, ${settings.marginWidth}px)`,
        }}
      >
        {chapter && chapterHtml ? (
          <div
            ref={contentRef}
            className="rf-chapter"
            style={{ maxWidth: 'min(70ch, 100%)' }}
            dangerouslySetInnerHTML={chapterHtml}
            onClick={onTap}
          />
        ) : (
          <p className="py-20 text-center text-sm text-muted">Loading chapter…</p>
        )}
      </main>

      {/* Bottom chrome */}
      <footer
        className={
          'fixed inset-x-0 bottom-0 z-30 border-t border-black/10 bg-surface/95 pb-[env(safe-area-inset-bottom)] backdrop-blur transition-transform duration-150 dark:border-white/10 ' +
          (chromeVisible ? 'translate-y-0' : 'translate-y-full')
        }
      >
        <div className="mx-auto flex h-16 max-w-4xl items-center gap-2 px-4">
          <button
            type="button"
            onClick={() => goToChapter(chapterIdx! - 1)}
            disabled={!canPrev}
            className="flex h-11 min-w-11 items-center justify-center rounded px-2 text-sm text-fg disabled:opacity-30"
            aria-label="Previous chapter"
          >
            ← Chap
          </button>
          <p className="flex-1 text-center text-xs text-muted tabular-nums">
            {chapterIdx !== null ? `${chapterIdx + 1} / ${chapters.length}` : ''}
          </p>
          <button
            type="button"
            onClick={onAudiobook}
            disabled={!chapter || chapter.chunks.length === 0}
            className="flex h-11 items-center rounded-full bg-accent px-4 text-sm font-medium text-white disabled:opacity-50"
            title={narratingHere && narrationPlaying ? 'Pause narration' : 'Start narration'}
          >
            {narratingHere && narrationPlaying ? '⏸ Audiobook' : '▶ Audiobook'}
          </button>
          <button
            type="button"
            onClick={() => goToChapter(chapterIdx! + 1)}
            disabled={!canNext}
            className="flex h-11 min-w-11 items-center justify-center rounded px-2 text-sm text-fg disabled:opacity-30"
            aria-label="Next chapter"
          >
            Chap →
          </button>
        </div>
      </footer>

      <TocDrawer
        open={tocOpen}
        chapters={chapters}
        currentIdx={chapterIdx ?? 0}
        onSelect={goToChapter}
        onClose={() => setTocOpen(false)}
      />

      <AppearanceDrawer open={appearanceOpen} onClose={() => setAppearanceOpen(false)} />

      <PlayerBar />
    </div>
  );
}

/** Release this book's cached EPUB resource URLs (session-scoped). */
function dropBookResources(bookId: string): void {
  dropResourceCache(bookId);
}

export function BackLink() {
  return (
    <Link to="/" className="inline-flex h-11 items-center text-sm text-accent underline underline-offset-4">
      ← Library
    </Link>
  );
}
