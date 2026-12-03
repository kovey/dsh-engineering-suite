/**
 * Reading the WHOLE index back, for the legacy compatibility surface only.
 *
 * `scripts/kb.mjs` lives outside this package's change boundary and calls
 * `loadIndex(dir)` then `searchIndex({ chunks, postings, … })`. Rather than break
 * that human/CI entry point (or reach across the boundary to rewrite it), the
 * package keeps `loadIndex` as a deprecated adapter whose `chunks` / `postings`
 * getters materialise the old shape FROM THE DATABASE on demand.
 *
 * Nothing on the plugin's own path uses this: a `kb_search` never calls it, which
 * is the whole point of the change the reader exists for. Its cost is the cost the
 * old `postings.json` parse had — the difference is that only this adapter pays it.
 *
 * @module dsh-knowledge-base/sqlite-bulk
 */

import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { DB_FILE, KB_INDEX_VERSION, type KbChunk, type KbPostings } from './artifact.js'
import { BM25_B, BM25_K1 } from './search.js'
import type { KbKind } from './config.js'

/** The `meta` values the materialised postings shape needs. */
interface BulkMeta {
    chunkCount: number
    totalTokens: number
    averageLength: number
    chunksDigest: string
    titleTokens: Record<string, string[]>
    symbolTokens: Record<string, string[]>
    lengths: Record<string, number>
}

/**
 * Open a database for a full read.
 * @param dir - absolute index directory.
 */
function openForBulk(dir: string): DatabaseSync {
    return new DatabaseSync(path.join(dir, DB_FILE), { readOnly: true })
}

/** Read one `meta` value, throwing when a required row is missing. */
function metaValue(database: DatabaseSync, key: string): string {
    const row = database.prepare('SELECT value FROM meta WHERE key = ?').get(key) as { value: string } | undefined
    if (row === undefined) throw new Error(`kb.db 缺少 meta.${key}`)
    return row.value
}

/** One chunk row, with the symbols the side-car `meta` rows declared. */
function chunkFromRow(row: Record<string, string | number>, symbols: Map<string, KbChunk['symbols']>): KbChunk {
    const id = String(row['id'])
    const declared = symbols.get(id)
    return {
        id,
        docId: String(row['doc_id']),
        kind: String(row['kind']) as KbKind,
        path: String(row['path']),
        title: String(row['title']),
        from: Number(row['from_line']),
        to: Number(row['to_line']),
        text: String(row['text']),
        ...(declared === undefined ? {} : { symbols: declared }),
    }
}

/**
 * Read every chunk row, in artifact order.
 * @param dir - absolute index directory.
 */
export function readAllChunks(dir: string): KbChunk[] {
    const database = openForBulk(dir)
    try {
        const symbols = new Map<string, KbChunk['symbols']>()
        const symbolRows = database.prepare("SELECT key, value FROM meta WHERE key LIKE 'symbol:%'").all() as { key: string; value: string }[]
        for (const row of symbolRows) symbols.set(row.key.slice('symbol:'.length), JSON.parse(row.value) as KbChunk['symbols'])
        const rows = database
            .prepare('SELECT id, doc_id, kind, path, title, from_line, to_line, text FROM chunks ORDER BY rowid')
            .all() as Record<string, string | number>[]
        return rows.map((row) => chunkFromRow(row, symbols))
    } finally {
        database.close()
    }
}

/**
 * Read the whole inverted index back into the pre-SQLite shape.
 * @param dir - absolute index directory.
 */
export function readAllPostings(dir: string): KbPostings {
    const database = openForBulk(dir)
    try {
        const parse = <T>(key: string): T => JSON.parse(metaValue(database, key)) as T
        const meta: BulkMeta = {
            chunkCount: Number(metaValue(database, 'chunkCount')),
            totalTokens: Number(metaValue(database, 'totalTokens')),
            averageLength: Number(metaValue(database, 'averageLength')),
            chunksDigest: metaValue(database, 'chunksDigest'),
            titleTokens: parse<Record<string, string[]>>('titleTokens'),
            symbolTokens: parse<Record<string, string[]>>('symbolTokens'),
            lengths: parse<Record<string, number>>('lengths'),
        }
        const postings: Record<string, Record<string, number>> = Object.create(null) as Record<string, Record<string, number>>
        const documentFrequency: Record<string, number> = Object.create(null) as Record<string, number>
        const rows = database.prepare('SELECT token, chunk_id, tf FROM postings').all() as { token: string; chunk_id: string; tf: number }[]
        for (const row of rows) {
            const bucket = postings[row.token] ?? (Object.create(null) as Record<string, number>)
            bucket[row.chunk_id] = row.tf
            postings[row.token] = bucket
            documentFrequency[row.token] = (documentFrequency[row.token] ?? 0) + 1
        }
        return {
            version: KB_INDEX_VERSION,
            k1: BM25_K1,
            b: BM25_B,
            chunksDigest: meta.chunksDigest,
            chunkCount: meta.chunkCount,
            totalTokens: meta.totalTokens,
            averageLength: meta.averageLength,
            lengths: meta.lengths,
            documentFrequency,
            postings,
            titleTokens: meta.titleTokens,
            symbolTokens: meta.symbolTokens,
        }
    } finally {
        database.close()
    }
}
