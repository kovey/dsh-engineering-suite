/**
 * Reading `kb.db`: one handle per query.
 *
 * A query gets an {@link IndexReader}: it asks for one token's postings, one
 * chunk's text, one token's document frequency. Nothing loads the whole index,
 * and {@link ReaderObservations} counts what was actually touched, so "this
 * query did not read the index" is a number a test can assert instead of a claim.
 *
 * The one scan a query may still make is `chunksContainingLiteral`: the exact-id
 * bonus (`AC-003`) must find the literal even where the tokeniser would split it
 * into `ac` + `003`, and an exact substring search is the only honest way to find
 * "this text contains that id". It is one SQL statement over the `chunks` table,
 * it materialises only the ids it finds, and it runs only for queries that carry
 * an id.
 *
 * @module dsh-knowledge-base/sqlite-reader
 */

import fs from 'node:fs'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { readText } from 'dsh-eng-core'
import {
    CHUNKS_FILE,
    DB_FILE,
    KB_DB_VERSION,
    KB_INDEX_VERSION,
    MANIFEST_FILE,
    POSTINGS_FILE,
    type IndexReader,
    type KbChunk,
    type KbManifest,
    type KbProblem,
    type LoadedIndex,
    type ReaderObservations,
} from './artifact.js'
import type { KbKind } from './config.js'

/** The `meta` rows a reader needs whole (they are per-chunk facts BM25 needs). */
interface ReaderMeta {
    chunkCount: number
    totalTokens: number
    averageLength: number
    titleTokens: Record<string, string[]>
    symbolTokens: Record<string, string[]>
    lengths: Record<string, number>
    chunksDigest: string
}

/** One reading handle over a `kb.db`. */
class SqliteReader implements IndexReader {
    readonly observations: ReaderObservations = { postingsRows: 0, frequencyRows: 0, chunkRows: 0 }
    readonly titleTokens: Record<string, string[]>
    readonly symbolTokens: Record<string, string[]>
    readonly lengths: Record<string, number>
    readonly stats: { chunkCount: number; totalTokens: number; averageLength: number }
    private counts?: Map<KbKind, number>
    private closed = false

    constructor(
        private readonly database: DatabaseSync,
        meta: ReaderMeta,
    ) {
        this.titleTokens = meta.titleTokens
        this.symbolTokens = meta.symbolTokens
        this.lengths = meta.lengths
        this.stats = { chunkCount: meta.chunkCount, totalTokens: meta.totalTokens, averageLength: meta.averageLength }
    }

    postingsOf(token: string): ReadonlyMap<string, number> {
        const rows = this.database.prepare('SELECT chunk_id, tf FROM postings WHERE token = ?').all(token) as { chunk_id: string; tf: number }[]
        this.observations.postingsRows += rows.length
        return new Map(rows.map((row) => [row.chunk_id, row.tf]))
    }

    documentFrequency(token: string): number {
        const row = this.database.prepare('SELECT COUNT(*) AS total FROM postings WHERE token = ?').get(token) as { total: number }
        this.observations.frequencyRows += row.total
        return row.total
    }

    chunksContainingLiteral(literal: string): string[] {
        const rows = this.database
            .prepare('SELECT id FROM chunks WHERE instr(lower(text), ?) > 0 OR instr(lower(title), ?) > 0')
            .all(literal, literal) as { id: string }[]
        return rows.map((row) => row.id)
    }

    chunkOf(chunkId: string): KbChunk | undefined {
        const row = this.database
            .prepare('SELECT id, doc_id, kind, path, title, from_line, to_line, text FROM chunks WHERE id = ?')
            .get(chunkId) as Record<string, string | number> | undefined
        this.observations.chunkRows += 1
        if (row === undefined) return undefined
        const symbols = this.database.prepare('SELECT value FROM meta WHERE key = ?').get(`symbol:${chunkId}`) as { value: string } | undefined
        return {
            id: String(row['id']),
            docId: String(row['doc_id']),
            kind: String(row['kind']) as KbKind,
            path: String(row['path']),
            title: String(row['title']),
            from: Number(row['from_line']),
            to: Number(row['to_line']),
            text: String(row['text']),
            ...(symbols === undefined ? {} : { symbols: JSON.parse(symbols.value) as KbChunk['symbols'] }),
        }
    }

    kindCounts(): ReadonlyMap<KbKind, number> {
        if (this.counts !== undefined) return this.counts
        const rows = this.database.prepare('SELECT kind, COUNT(*) AS total FROM chunks GROUP BY kind').all() as { kind: string; total: number }[]
        this.counts = new Map(rows.map((row) => [row.kind as KbKind, row.total]))
        return this.counts
    }

    close(): void {
        if (this.closed) return
        this.closed = true
        this.database.close()
    }
}

/** Read one `meta` value (undefined when absent). */
function metaValue(database: DatabaseSync, key: string): string | undefined {
    const row = database.prepare('SELECT value FROM meta WHERE key = ?').get(key) as { value: string } | undefined
    return row?.value
}

/** Parse the meta the reader needs whole; throws when a required row is missing. */
function readReaderMeta(database: DatabaseSync): ReaderMeta {
    const required = (key: string): string => {
        const value = metaValue(database, key)
        if (value === undefined) throw new Error(`kb.db 缺少 meta.${key}`)
        return value
    }
    const parse = <T>(key: string): T => JSON.parse(required(key)) as T
    return {
        chunkCount: Number(required('chunkCount')),
        totalTokens: Number(required('totalTokens')),
        averageLength: Number(required('averageLength')),
        chunksDigest: required('chunksDigest'),
        titleTokens: parse<Record<string, string[]>>('titleTokens'),
        symbolTokens: parse<Record<string, string[]>>('symbolTokens'),
        lengths: parse<Record<string, number>>('lengths'),
    }
}

/** Whether a parsed value looks like a manifest. */
function isManifest(value: unknown): value is KbManifest {
    if (typeof value !== 'object' || value === null) return false
    const record = value as Record<string, unknown>
    return typeof record['version'] === 'number' && typeof record['builtAt'] === 'string' && Array.isArray(record['sources'])
}

/** Parse `manifest.json`, pushing one problem per reason it cannot be used. */
function readManifest(dir: string, problems: KbProblem[]): KbManifest | undefined {
    const text = readText(path.join(dir, MANIFEST_FILE))
    if (text === undefined) {
        problems.push({ message: `缺少 ${MANIFEST_FILE}`, fatal: true })
        return undefined
    }
    try {
        const parsed: unknown = JSON.parse(text)
        if (!isManifest(parsed)) {
            problems.push({ message: `${MANIFEST_FILE} 结构不可识别（缺少 version/builtAt/sources）`, fatal: true })
            return undefined
        }
        if (parsed.version !== KB_INDEX_VERSION) {
            problems.push({ message: `${MANIFEST_FILE} 的版本是 ${parsed.version}，本插件是 ${KB_INDEX_VERSION}：请重建索引`, fatal: true })
        }
        return parsed
    } catch {
        problems.push({ message: `${MANIFEST_FILE} 不是合法 JSON`, fatal: true })
        return undefined
    }
}

/** What opening the database concluded. */
type OpenResult = { reader: IndexReader; format: 'current' } | { problem: KbProblem; format: 'old' | 'corrupt' }

/** The problem for a database whose storage version this build does not speak. */
function oldVersionProblem(version: number): KbProblem {
    return { message: `索引为旧格式，需重建：kb.db 的 meta.version=${version}，本插件是 ${KB_DB_VERSION}`, fatal: true }
}

/** The problem for a database that cannot be read at all. */
function corruptProblem(error: unknown): KbProblem {
    const reason = error instanceof Error ? error.message : String(error)
    return { message: `kb.db 无法读取（索引损坏）：${reason}。下一步：kb_index 重建（不会当成空索引静默作答）。`, fatal: true }
}

/** Release a handle that may not have opened. */
function closeQuietly(database: DatabaseSync | undefined): void {
    try {
        database?.close()
    } catch {
        // The open itself may have failed; nothing to release then.
    }
}

/** Open a `kb.db` and build the reader, or report why it cannot be read. */
function openReader(dir: string): OpenResult {
    const file = path.join(dir, DB_FILE)
    let database: DatabaseSync | undefined
    try {
        database = new DatabaseSync(file, { readOnly: true })
        const version = Number(metaValue(database, 'version'))
        if (!Number.isFinite(version)) throw new Error('kb.db 缺少 meta.version')
        if (version === KB_DB_VERSION) return { reader: new SqliteReader(database, readReaderMeta(database)), format: 'current' }
        database.close()
        return { format: 'old', problem: oldVersionProblem(version) }
    } catch (error) {
        closeQuietly(database)
        return { format: 'corrupt', problem: corruptProblem(error) }
    }
}

/** The problems that mean "this artifact is from before the SQLite store". */
function oldFormatProblems(reason: string): KbProblem[] {
    return [
        {
            message: `索引为旧格式，需重建：${reason}（旧格式只有 ${CHUNKS_FILE} / ${POSTINGS_FILE}；本版本以 ${DB_FILE} 为准）。下一步：kb_search 会自动重建一次，或直接 kb_index。`,
            fatal: true,
        },
    ]
}

/** Total size of every file the artifact may consist of. */
function artifactBytes(dir: string): number {
    let total = 0
    for (const name of [MANIFEST_FILE, CHUNKS_FILE, DB_FILE, POSTINGS_FILE]) {
        try {
            total += fs.statSync(path.join(dir, name)).size
        } catch {
            // absent: nothing to add
        }
    }
    return total
}

/**
 * Open one index directory: the manifest, the reading handle and every problem.
 *
 * Three states are named instead of guessed: a readable `kb.db` (`current`), a
 * pre-SQLite artifact or a database this build does not speak (`old` — rebuild
 * it), and a `kb.db` that cannot be read (`corrupt` — rebuilt on request, never
 * answered from). A directory with nothing in it is `missing`.
 * @param dir - absolute index directory.
 */
export function openIndex(dir: string): LoadedIndex {
    const problems: KbProblem[] = []
    const manifest = readManifest(dir, problems)
    const hasDb = fs.existsSync(path.join(dir, DB_FILE))
    const hasLegacy = [CHUNKS_FILE, POSTINGS_FILE].some((name) => fs.existsSync(path.join(dir, name)))
    let format: LoadedIndex['format'] = 'missing'
    let reader: IndexReader | undefined
    if (hasDb) {
        const opened = openReader(dir)
        format = opened.format
        if (opened.format === 'current') reader = opened.reader
        else problems.push(opened.problem)
    } else if (manifest !== undefined || hasLegacy) {
        format = 'old'
        problems.push(...oldFormatProblems(manifest === undefined ? `没有 ${MANIFEST_FILE} 也没有 ${DB_FILE}` : `缺少 ${DB_FILE}`))
    }
    const loaded: LoadedIndex = {
        dir,
        ...(manifest === undefined ? {} : { manifest }),
        ...(reader === undefined ? {} : { reader }),
        droppedChunks: 0,
        problems,
        totalBytes: artifactBytes(dir),
        format,
    }
    if (reader !== undefined) loaded.kindCounts = reader.kindCounts()
    return loaded
}
