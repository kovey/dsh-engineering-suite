/**
 * Writing `kb.db`: one `node:sqlite` database, built in a transaction and
 * renamed into place.
 *
 * The three files of the artifact and what each is for:
 *
 *  - `manifest.json` — what the index IS (fingerprint, sources, totals). Written
 *    last, so a crash leaves the previous manifest rather than an index that
 *    describes a state nobody built.
 *  - `chunks.jsonl` — the human-readable copy of the chunk list. A reviewer can
 *    diff it and `grep` it; a QUERY does not read it (it reads `kb.db`), which is
 *    why the copy can be large without costing a query anything.
 *  - `kb.db` — the read path: `chunks`, `postings`, `meta`. Built to
 *    `kb.db.tmp` in one transaction (so no half-built database is ever visible)
 *    and renamed over `kb.db` (`rename` is atomic on one filesystem), so a crash
 *    at any point leaves either the previous database or the new one.
 *
 * Why `postings` is `WITHOUT ROWID` with `PRIMARY KEY(token, chunk_id)`: the
 * lookup is always by token, so the table can BE the index. The first layout
 * (`PRIMARY KEY(token, chunk_id)` on a rowid table) stored every posting twice —
 * once in the rows, once in the automatic unique index — and then a third time
 * in the redundant `INDEX postings(token)`: 175 MiB for the same 5,593-chunk
 * corpus the old 72 MiB JSON artifact covered. A WITHOUT ROWID table stores the
 * (token, chunk_id) key in one B-tree with `tf` in the leaf, so one copy instead
 * of three and the lookup order (token first) is the key order: `WHERE token = ?`
 * is still a range scan, `ORDER BY` on the key needs no sort, and `tf` comes
 * along without a rowid indirection.
 *
 * Why the schema is plain tables rather than an FTS5 index: the tokeniser
 * already produces the exact terms a query uses (CJK bigrams, lowercased
 * identifier runs, literal ids), so `WHERE token = ?` is both sufficient and
 * stable; FTS5 would re-tokenise and would replace this package's BM25 with a
 * different ranking formula. See `artifact.ts` for the full argument.
 *
 * `postings.json` is deliberately NOT written any more: it was 56 MB of JSON
 * that every query parsed whole. The digest stored in `meta.postingsDigest`
 * keeps the old `kb_index` fact ("the chunk list did not move, the inverted
 * index did — the tokeniser/scoring configuration changed") without keeping the
 * file.
 *
 * @module dsh-knowledge-base/sqlite-store
 */

import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { ensureDir } from 'dsh-eng-core'
import { DB_FILE, KB_DB_VERSION, type KbChunk, type KbPostings } from './artifact.js'

/** The values a build needs back out of an existing database (change detection). */
export interface StoredIndexMeta {
    version: number
    chunkCount: number
    chunksDigest: string
    postingsDigest: string
}

/** Inputs of {@link writeIndexDb}. */
export interface WriteIndexInput {
    /** Absolute index directory. */
    dir: string
    chunks: readonly KbChunk[]
    postings: KbPostings
    /** SHA-256 of the `chunks.jsonl` text this build wrote. */
    chunksDigest: string
    /** {@link digestPostings} of this build's postings. */
    postingsDigest: string
}

/**
 * The schema, in creation order.
 *
 * `postings` has NO second index: `PRIMARY KEY(token, chunk_id)` on a
 * `WITHOUT ROWID` table IS the token lookup (see the module comment). Creating
 * `INDEX postings(token)` again would double the largest table for no query —
 * every read is `WHERE token = ?`, which the primary key already serves.
 */
const SCHEMA: readonly string[] = [
    'CREATE TABLE chunks (id TEXT PRIMARY KEY, doc_id TEXT, kind TEXT, path TEXT, title TEXT, from_line INT, to_line INT, text TEXT, length INT)',
    'CREATE TABLE postings (token TEXT NOT NULL, chunk_id TEXT NOT NULL, tf INTEGER NOT NULL, PRIMARY KEY(token, chunk_id)) WITHOUT ROWID',
    'CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT)',
]

/** Make a failed build clean up its temporary database. */
function removeTemporary(file: string): void {
    for (const stale of [file, `${file}-journal`, `${file}-wal`, `${file}-shm`]) {
        try {
            fs.rmSync(stale, { force: true })
        } catch {
            // A leftover temporary database is not worth failing a build over.
        }
    }
}

/**
 * A deterministic digest of everything the postings contribute to an answer.
 *
 * This is what keeps `kb_index`'s `postings` change kind truthful without the
 * 56 MB file: the chunk list can be byte-identical while the inverted index is
 * not (the tokeniser or the scoring constants changed), and that difference must
 * still be reported instead of "unchanged". The maps are written in the sorted
 * order `buildPostings` produced them, so the digest is stable across builds.
 * @param postings - the in-memory inverted index.
 * @returns sha256 over the postings structure.
 */
export function digestPostings(postings: KbPostings): string {
    const hash = createHash('sha256')
    const parts: string[] = []
    let size = 0
    const push = (text: string): void => {
        parts.push(text)
        size += text.length
        if (size < 1 << 16) return
        hash.update(parts.join(''))
        parts.length = 0
        size = 0
    }
    push(`v=${postings.version};k1=${postings.k1};b=${postings.b};n=${postings.chunkCount};t=${postings.totalTokens};a=${postings.averageLength}\n`)
    for (const [chunkId, length] of Object.entries(postings.lengths)) push(`l:${chunkId}=${length}\n`)
    for (const [token, frequency] of Object.entries(postings.documentFrequency)) push(`d:${token}=${frequency}\n`)
    for (const [token, bucket] of Object.entries(postings.postings)) {
        push(`p:${token}`)
        for (const [chunkId, tf] of Object.entries(bucket)) push(`:${chunkId}=${tf}`)
        push('\n')
    }
    for (const [chunkId, list] of Object.entries(postings.titleTokens)) push(`ti:${chunkId}=${list.join(',')}\n`)
    for (const [chunkId, list] of Object.entries(postings.symbolTokens)) push(`s:${chunkId}=${list.join(',')}\n`)
    hash.update(parts.join(''))
    return hash.digest('hex')
}

/** The meta rows every build writes (the per-chunk symbol rows are written too). */
function metaRows(input: WriteIndexInput): [string, string][] {
    const { postings } = input
    return [
        ['version', String(KB_DB_VERSION)],
        ['chunkCount', String(postings.chunkCount)],
        ['totalTokens', String(postings.totalTokens)],
        ['averageLength', String(postings.averageLength)],
        ['chunksDigest', input.chunksDigest],
        ['postingsDigest', input.postingsDigest],
        ['lengths', JSON.stringify(postings.lengths)],
        ['titleTokens', JSON.stringify(postings.titleTokens)],
        ['symbolTokens', JSON.stringify(postings.symbolTokens)],
    ]
}

/** Insert every row inside one transaction (the caller owns the handle). */
function insertRows(database: DatabaseSync, input: WriteIndexInput): void {
    const insertChunk = database.prepare('INSERT INTO chunks VALUES (?,?,?,?,?,?,?,?,?)')
    const insertPosting = database.prepare('INSERT INTO postings VALUES (?,?,?)')
    const insertMeta = database.prepare('INSERT INTO meta VALUES (?,?)')
    database.exec('BEGIN')
    try {
        for (const chunk of input.chunks) {
            insertChunk.run(
                chunk.id,
                chunk.docId,
                chunk.kind,
                chunk.path,
                chunk.title,
                chunk.from,
                chunk.to,
                chunk.text,
                input.postings.lengths[chunk.id] ?? 0,
            )
        }
        for (const [token, bucket] of Object.entries(input.postings.postings)) {
            for (const [chunkId, tf] of Object.entries(bucket)) insertPosting.run(token, chunkId, tf)
        }
        for (const [key, value] of metaRows(input)) insertMeta.run(key, value)
        for (const chunk of input.chunks) {
            if (chunk.symbols === undefined || chunk.symbols.length === 0) continue
            insertMeta.run(`symbol:${chunk.id}`, JSON.stringify(chunk.symbols))
        }
        database.exec('COMMIT')
    } catch (error) {
        try {
            database.exec('ROLLBACK')
        } catch {
            // The handle is closed by the caller either way; the temp file is removed.
        }
        throw error
    }
}

/**
 * Write the whole index database atomically.
 * @param input - directory, chunk list, postings and the two digests.
 * @returns the file written and its size.
 */
export function writeIndexDb(input: WriteIndexInput): { file: string; bytes: number } {
    const file = path.join(input.dir, DB_FILE)
    const temporary = `${file}.tmp`
    ensureDir(input.dir)
    removeTemporary(temporary)
    const database = new DatabaseSync(temporary)
    let failure: unknown
    try {
        // The temporary database is renamed into place only after it is closed
        // and complete, so its journal is pure overhead; durability comes from
        // the rename, not from a rollback journal nobody can see.
        database.exec('PRAGMA journal_mode = OFF')
        database.exec('PRAGMA synchronous = OFF')
        for (const statement of SCHEMA) database.exec(statement)
        insertRows(database, input)
    } catch (error) {
        failure = error
    } finally {
        database.close()
    }
    if (failure !== undefined) {
        removeTemporary(temporary)
        throw failure
    }
    fs.renameSync(temporary, file)
    return { file, bytes: fs.statSync(file).size }
}

/**
 * Read the change-detection facts out of an existing database, or `undefined`
 * when there is none / it cannot be read (in which case the caller rebuilds
 * rather than guessing that nothing moved).
 * @param dir - absolute index directory.
 */
export function readDbMeta(dir: string): StoredIndexMeta | undefined {
    const file = path.join(dir, DB_FILE)
    if (!fs.existsSync(file)) return undefined
    let database: DatabaseSync | undefined
    try {
        database = new DatabaseSync(file, { readOnly: true })
        const rows = database.prepare('SELECT key, value FROM meta WHERE key IN (?, ?, ?, ?)').all('version', 'chunkCount', 'chunksDigest', 'postingsDigest') as {
            key: string
            value: string
        }[]
        const value = (key: string): string | undefined => rows.find((row) => row.key === key)?.value
        const version = Number(value('version'))
        if (!Number.isFinite(version)) return undefined
        return {
            version,
            chunkCount: Number(value('chunkCount') ?? 0),
            chunksDigest: value('chunksDigest') ?? '',
            postingsDigest: value('postingsDigest') ?? '',
        }
    } catch {
        return undefined
    } finally {
        try {
            database?.close()
        } catch {
            // Nothing to release when the open itself failed.
        }
    }
}
