/**
 * The index artifact's contract: the files it consists of and the shapes an
 * answer is read from.
 *
 * This module is deliberately dependency-light (types plus four file names and
 * two version numbers) and has no imports outside `types`/`config`/`sources`
 * (which are themselves leaves), so every other module can name the artifact
 * without creating a dependency cycle. The reading side of the contract is
 * {@link IndexReader}: a QUERY receives one of these and asks it for exactly the
 * data BM25 needs, which is what lets the SQLite store (and the in-memory
 * compatibility reader) feed the same ranking code.
 *
 * The storage layout, and why it is not an FTS5 table:
 *
 *  - `chunks.jsonl` is still written, as the human-readable copy (a reviewer can
 *    diff it, `grep` it, and read a citation out of it). It is NOT what a query
 *    reads — `kb.db` is.
 *  - `kb.db` is one `node:sqlite` (`DatabaseSync`) database: `chunks` (one row
 *    per indexed chunk), `postings` (token → chunk → term frequency) and `meta`
 *    (the few values a query reads whole). `postings.json` — the 56 MB JSON that
 *    made every query a full parse — is no longer written.
 *  - **No FTS5.** Our tokeniser already produces the exact terms a query uses
 *    (CJK bigrams, lowercased identifier runs, literal ids), so an exact
 *    `WHERE token = ?` lookup is both sufficient and stable; FTS5 would
 *    re-tokenise, and its own ranking would replace this package's BM25
 *    (k1=1.2, b=0.75, field-weighted tf) with a different formula. Keeping the
 *    tables plain keeps the scoring semantics byte-for-byte what they were.
 *
 * @module dsh-knowledge-base/artifact
 */

import type { KbKind } from './config.js'
import type { KbFingerprint } from './fingerprint.js'
import type { KbSkipped, KbSymbol } from './sources.js'

/** The manifest: what the index is, what it covered, and what it knows it missed. */
export const MANIFEST_FILE = 'manifest.json'
/** Human-readable copy of the chunk list (still written; not the read path). */
export const CHUNKS_FILE = 'chunks.jsonl'
/** Legacy inverted index, written by pre-SQLite versions only. */
export const POSTINGS_FILE = 'postings.json'
/** The single SQLite database every read goes through. */
export const DB_FILE = 'kb.db'
/** Manifest format version; a mismatch is reported, never silently tolerated. */
export const KB_INDEX_VERSION = 1
/**
 * Storage format version recorded in `meta.version`; any other value means
 * rebuild.
 *
 * 2: `postings` is a `WITHOUT ROWID` table whose `PRIMARY KEY(token, chunk_id)`
 *    is the token lookup, and the redundant `INDEX postings(token)` is gone.
 *    A database built by version 1 still answers queries, but it is the 175 MiB
 *    layout this version replaces, so it is reported as old format and rebuilt
 *    once — the same mechanism AC-004 already defines for a version mismatch.
 */
export const KB_DB_VERSION = 2

/** One indexed chunk (one row of the `chunks` table and of `chunks.jsonl`). */
export interface KbChunk {
    /** `<docId>:<from>-<to>` — content-addressed, timestamp-free. */
    id: string
    /** `<kind>:<path>`, plus `#<discriminator>` for derived documents. */
    docId: string
    kind: KbKind
    /** Workspace-relative citation path. */
    path: string
    title: string
    /** First line of `text` (1-based; for derived documents, of the summary). */
    from: number
    /** Last line of `text` (inclusive). */
    to: number
    text: string
    /** Symbols declared inside `[from, to]`, when the extractors reported any. */
    symbols?: KbSymbol[]
}

/** One source row of the manifest. */
export interface KbManifestSource {
    id: string
    kind: KbKind
    documents: number
    chunks: number
    /** Files (or ledger rows) this source could not fully cover, with reasons. */
    skipped: KbSkipped[]
}

/** The manifest: what the index is, what it covered, and what it knows it missed. */
export interface KbManifest {
    version: number
    builtAt: string
    /**
     * The workspace state the index was built at, plus the rule that produced it
     * (`algorithm`/`excludes`, optional only so manifests written before this
     * declaration still load). A reader that does not have this package's code
     * recomputes with exactly these exclusions instead of guessing.
     */
    fingerprint: KbFingerprint
    sources: KbManifestSource[]
    totals: {
        documents: number
        chunks: number
        skipped: number
    }
    /**
     * Set when the index itself knows it is incomplete (a truncated walk, a
     * partial `only` build, a source that could not read its own artifact).
     * "Search found nothing" and "search never looked" must not look the same.
     */
    staleness?: { reason: string }
}

/**
 * The inverted index plus the statistics BM25 needs, as one build computed them.
 *
 * The build still produces this structure in memory (it is what gets written to
 * `kb.db`); a QUERY no longer receives it whole — see {@link IndexReader}. It
 * survives as the input of the writer and of the in-memory compatibility reader.
 */
export interface KbPostings {
    version: number
    k1: number
    b: number
    /** SHA-256 of the `chunks.jsonl` this postings set was built from. */
    chunksDigest: string
    chunkCount: number
    totalTokens: number
    averageLength: number
    /** Token count per chunk (BM25's document length). */
    lengths: Record<string, number>
    /** Number of chunks a token occurs in (BM25's document frequency). */
    documentFrequency: Record<string, number>
    /** token → chunk id → term frequency in the body. */
    postings: Record<string, Record<string, number>>
    /** chunk id → title tokens (duplicates = term frequency). */
    titleTokens: Record<string, string[]>
    /** chunk id → symbol-name tokens (duplicates = term frequency). */
    symbolTokens: Record<string, string[]>
}

/** One thing that went wrong while loading an index. */
export interface KbProblem {
    message: string
    /** `true` when the index cannot be answered from as it is. */
    fatal: boolean
}

/** What one query cost, counted so "did not read the whole index" is checkable. */
export interface ReaderObservations {
    /** Postings rows materialised (`SELECT chunk_id, tf … WHERE token = ?`). */
    postingsRows: number
    /** Postings rows counted for a document frequency (`SELECT COUNT(*) …`). */
    frequencyRows: number
    /** Chunk rows materialised (a citation snippet needs the text; a score does not). */
    chunkRows: number
}

/**
 * The reading side of the artifact: everything one query needs, one question at
 * a time.
 *
 * A reader exists to make the COST of a query proportional to the terms that
 * matched, not to the size of the index: `postingsOf` touches the rows of one
 * token, `chunkOf` loads one chunk's text, and `lengths`/`titleTokens` are the
 * small maps a query reads whole (they are per-chunk facts BM25 needs for any
 * candidate).
 */
export interface IndexReader {
    readonly stats: { chunkCount: number; totalTokens: number; averageLength: number }
    /** What this reader has been asked for so far (see {@link ReaderObservations}). */
    readonly observations: ReaderObservations
    /** chunk id → title tokens (duplicates = term frequency). */
    readonly titleTokens: Record<string, string[]>
    /** chunk id → symbol-name tokens (duplicates = term frequency). */
    readonly symbolTokens: Record<string, string[]>
    /** chunk id → body token count (BM25's document length). */
    readonly lengths: Record<string, number>
    /** Body postings of one token (chunk id → tf); an unknown token is empty. */
    postingsOf(token: string): ReadonlyMap<string, number>
    /** Number of chunks the token occurs in (BM25's document frequency). */
    documentFrequency(token: string): number
    /**
     * Chunks whose title or body CONTAIN the literal (a superset: the caller
     * applies the boundary rule). Used for the exact-id bonus, which must find
     * `AC-003` even where the tokeniser would split it into `ac` + `003`.
     */
    chunksContainingLiteral(literal: string): string[]
    /** One chunk row, on demand (text and declared symbols included). */
    chunkOf(chunkId: string): KbChunk | undefined
    /** How many chunks of each kind the artifact really holds. */
    kindCounts(): ReadonlyMap<KbKind, number>
    /** Release the underlying handle. */
    close(): void
}

/** The artifact as found on disk, plus what could not be read. */
export interface LoadedIndex {
    dir: string
    manifest?: KbManifest
    /** The reading handle; absent whenever {@link LoadedIndex.format} is not `current`. */
    reader?: IndexReader
    /** Chunk rows that could not be read (0 for a single-file store; kept for the reports). */
    droppedChunks: number
    /** What could not be read, and whether answering around it is possible. */
    problems: KbProblem[]
    /** Total size of the artifact files (0 when nothing exists). */
    totalBytes: number
    /**
     * What the storage looked like: `current` (a readable `kb.db`), `old` (a
     * pre-SQLite artifact, or a database whose `meta.version` this build does not
     * speak — rebuild it), `corrupt` (a `kb.db` that cannot be read) or `missing`
     * (no index at all).
     */
    format: 'current' | 'old' | 'corrupt' | 'missing'
    /** Chunk count per kind, read from the store (absent when it cannot be read). */
    kindCounts?: ReadonlyMap<KbKind, number>
}
