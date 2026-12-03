/**
 * An in-memory {@link IndexReader} over the pre-SQLite shape (chunks + postings).
 *
 * Two callers use it, both deliberately:
 *
 *  - the legacy `SearchInput.chunks`/`postings` input, kept for callers outside
 *    this package's change boundary (`scripts/kb.mjs`, which is a human/CI entry
 *    point) and for tests that rank over hand-built chunks without touching a
 *    disk;
 *  - the ranking-parity check, which needs the OLD data path and the NEW one to
 *    feed the SAME ranking code — comparing them is what shows the storage move
 *    did not reorder a single hit.
 *
 * It is not a query path: the plugin opens a `kb.db` and uses its reader.
 *
 * @module dsh-knowledge-base/memory-reader
 */

import type { IndexReader, KbChunk, KbPostings, ReaderObservations } from './artifact.js'
import type { KbKind } from './config.js'

/** Own-property lookup: a JSON-parsed map inherits `Object.prototype`. */
function own<T>(record: Record<string, T> | undefined, key: string): T | undefined {
    if (record === undefined) return undefined
    return Object.hasOwn(record, key) ? record[key] : undefined
}

/**
 * Build a reader over an in-memory chunk list and inverted index.
 * @param chunks - the chunk rows (artifact order).
 * @param postings - the inverted index; `undefined` is refused with the fix.
 * @returns a reader with the same contract as the SQLite one.
 */
export function memoryReaderOf(chunks: readonly KbChunk[], postings: KbPostings | undefined): IndexReader {
    if (postings === undefined) {
        throw new Error(
            '检索需要一个索引读取句柄（IndexReader）或旧格式的 chunks + postings。' +
                '下一步：用 openIndex(dir) 打开 kb.db，或先 kb_index 构建索引。',
        )
    }
    const byId = new Map(chunks.map((chunk) => [chunk.id, chunk]))
    const observations: ReaderObservations = { postingsRows: 0, frequencyRows: 0, chunkRows: 0 }
    const counts = new Map<KbKind, number>()
    for (const chunk of chunks) counts.set(chunk.kind, (counts.get(chunk.kind) ?? 0) + 1)
    return {
        stats: { chunkCount: postings.chunkCount, totalTokens: postings.totalTokens, averageLength: postings.averageLength },
        observations,
        titleTokens: postings.titleTokens,
        symbolTokens: postings.symbolTokens,
        lengths: postings.lengths,
        postingsOf(token: string): ReadonlyMap<string, number> {
            const bucket = own(postings.postings, token) ?? {}
            const rows = Object.entries(bucket)
            observations.postingsRows += rows.length
            return new Map(rows)
        },
        documentFrequency(token: string): number {
            const frequency = own(postings.documentFrequency, token) ?? 0
            observations.frequencyRows += frequency
            return frequency
        },
        chunksContainingLiteral(literal: string): string[] {
            return chunks
                .filter((chunk) => `${chunk.title}\n${chunk.text}`.toLowerCase().includes(literal))
                .map((chunk) => chunk.id)
        },
        chunkOf(chunkId: string): KbChunk | undefined {
            observations.chunkRows += 1
            return byId.get(chunkId)
        },
        kindCounts(): ReadonlyMap<KbKind, number> {
            return counts
        },
        close(): void {
            // Nothing to release: the data is the caller's own arrays.
        },
    }
}
