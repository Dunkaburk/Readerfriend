-- Word timings for read-along highlighting (SPEC §9.4, word level).
--
-- JSON (ChunkWordTimings): raw word timestamps recognized from the chunk's
-- generated audio by Workers AI speech-to-text. NULL until requested, and
-- reset to NULL whenever the chunk's audio is (re)written. Deliberately not
-- part of the chunk list response (~8 KB per chunk); served by the timings
-- endpoint instead.
ALTER TABLE chunks ADD COLUMN word_timings TEXT;
