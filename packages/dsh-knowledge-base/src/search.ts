/**
 * Deterministic retrieval: BM25 scoring, candidate discovery, filters, reasons.
 *
 * Nothing here touches the filesystem, a clock or a model. The index is an
 * {@link IndexReader} — an argument that answers one question at a time — and the
 * answer is a pure function of what it returns, so two runs over the same index
 * and query produce the same hits in the same order, which is what makes an
 * answer auditable after the fact.
 *
 * The choices, and their trade-offs:
 *  - **Cost follows the query, not the index.** The old ranking walked every
 *    chunk; this one first collects the chunks that can possibly match — the
 *    postings of each query token, the chunks whose title/symbol tokens contain
 *    it, and the chunks that literally contain a queried id — and then scores
 *    only those. The scoring arithmetic itself is UNCHANGED (see below): a
 *    smaller candidate set is the only difference, and the parity test pins the
 *    top-10 order against the old full walk.
 *  - **Scoring: BM25** with `k1 = 1.2`, `b = 0.75`, IDF = `ln(1 + (N - df +
 *    0.5)/(df + 0.5))`, and field boosts folded into the term frequency
 *    (BM25F-style: `tf = 3·tf_title + 2·tf_symbols + 1·tf_body` by default)
 *    before the usual saturation: one length normalisation, one saturation.
 *  - **Exact-id bonus.** `AC-003`, `R-7`, `ADR-0002`, `TC-001`, `GATE-…`,
 *    `RCP-…` and mission ids are how this suite addresses things. Such a token
 *    is looked up as a literal (case-insensitive, boundary-checked) and a chunk
 *    that contains it gets a fixed bonus, so the chunk that *defines* `AC-003`
 *    outranks the many chunks that merely contain `ac` and `003` separately. A
 *    chunk whose line says something about the id (prose after it, rather than a
 *    bare enumeration of ids) gets the bonus twice — otherwise the shortest
 *    list row would win on length normalisation and "what is AC-002?" would
 *    return the ledger line that lists it instead of the criterion itself.
 *  - **Filters run before ranking, corpus statistics stay global** (`N`,
 *    `avgLength`), so the same query scores the same under every filter and a
 *    filter only decides what is returned.
 *
 * The output of a hit is not just a number: `reasons` names the field each
 * query token hit, because "why did this come back" is the question an audit
 * asks and a score alone cannot answer it.
 *
 * @module dsh-knowledge-base/search
 */

import { LEGACY_TRAIL_DIR } from 'dsh-eng-core'
import type { IndexReader, KbChunk, KbPostings } from './artifact.js'
import { memoryReaderOf } from './memory-reader.js'
import { containsId, definesId, idLikeTokens, tokenize, type TokenizerOptions } from './tokenize.js'
import type { KbFieldBoosts } from './config.js'
import type { SelfHealInfo } from './freshness.js'

export { containsId, definesId, idLikeTokens, tokenCounts, tokenize, type TokenizerOptions } from './tokenize.js'

/** BM25 term-frequency saturation. */
export const BM25_K1 = 1.2
/** BM25 length-normalisation strength. */
export const BM25_B = 0.75
/** Fixed bonus for a chunk that literally contains an id-like query token. */
export const EXACT_ID_BONUS = 8
/** Longest line kept in an extracted snippet. */
export const SNIPPET_MAX_CHARS = 400
/** Lines kept around the first matching line of a snippet. */
export const SNIPPET_LINES = 3

/** Which fields a query token hit. */
export interface MatchField {
    field: 'title' | 'symbols' | 'body'
    tokens: string[]
}

/** One ranked hit. */
export interface SearchHit {
    chunk: KbChunk
    score: number
    /** Per-field token hits, in the order title → symbols → body. */
    reasons: MatchField[]
    /** Id-like query tokens found literally in this chunk. */
    exactIds: string[]
    /** Bounded excerpt around the first matching line. */
    snippet: string
}

/** What one search observed (for the report). */
export interface SearchOutcome {
    query: string
    tokens: string[]
    idTokens: string[]
    hits: SearchHit[]
    /** Chunks that passed the filters and were scored. */
    scored: number
    /** Chunks that matched at least one query token or id. */
    candidates: number
    totalChunks: number
    limit: number
    limitClamped: boolean
    filters: {
        kinds?: string[]
        pathPrefix?: string
        missionId?: string
    }
    /** Set by the OPERATION that ran the query (never by `searchIndex`): the self-heal it attempted. */
    selfHeal?: SelfHealInfo
}

/** Inputs of {@link searchIndex}. */
export interface SearchInput {
    /** The index to rank against: every fact BM25 needs, asked for on demand. */
    reader?: IndexReader
    /** @deprecated in-memory chunk list; only the legacy input path (and tests) uses it. */
    chunks?: readonly KbChunk[]
    /** @deprecated in-memory inverted index; only the legacy input path (and tests) uses it. */
    postings?: KbPostings
    query: string
    limit: number
    maxLimit: number
    boosts: KbFieldBoosts
    tokenizer: TokenizerOptions
    kinds?: readonly string[]
    pathPrefix?: string
    missionId?: string
    /** Workspace-relative trail root for the mission-scoped path checks. */
    trailDir?: string
}

/** Whether a chunk belongs to one mission (spec file, mission dir, or text). */
export function chunkBelongsToMission(chunk: KbChunk, missionId: string, trailDir: string = LEGACY_TRAIL_DIR): boolean {
    // `trailDir` is the workspace-relative layout root ('' when the root IS the
    // workspace). Following it is what makes the mission filter work in a
    // migrated repository, where the specification lives under
    // `.dsh/engineering-suite/specs/` — a literal legacy prefix silently dropped
    // every hit the filter was asked for.
    const under = (rest: string): string => (trailDir === '' || trailDir === '.' ? rest : `${trailDir}/${rest}`)
    if (chunk.path === under(`specs/${missionId}.md`)) return true
    if (chunk.path.startsWith(under(`missions/${missionId}/`))) return true
    if (chunk.docId.includes(missionId)) return true
    return containsId(chunk.text, missionId)
}

/** What the exact-id pass found for one chunk. */
interface ExactEntry {
    ids: string[]
    /** `EXACT_ID_BONUS` per literal hit, doubled for the chunk that defines it. */
    bonus: number
}

/** One scored chunk, before its row is materialised for a snippet. */
interface ScoredEntry {
    chunkId: string
    score: number
    reasons: MatchField[]
    exactIds: string[]
}

/** Everything the scoring loop needs (one object keeps the loop within 5 params). */
interface RankContext {
    reader: IndexReader
    tokens: readonly string[]
    body: ReadonlyMap<string, ReadonlyMap<string, number>>
    frequency: ReadonlyMap<string, number>
    exact: ReadonlyMap<string, ExactEntry>
    boosts: KbFieldBoosts
}

/** Binary (locale-independent) string compare, for deterministic ordering. */
function compareText(left: string, right: string): number {
    if (left < right) return -1
    if (left > right) return 1
    return 0
}

/** Own-property lookup (a JSON-parsed map inherits `Object.prototype`). */
function own<T>(record: Record<string, T> | undefined, key: string): T | undefined {
    if (record === undefined) return undefined
    return Object.hasOwn(record, key) ? record[key] : undefined
}

/** Occurrences of `token` in a token list (the term frequency). */
function countOf(list: readonly string[], token: string): number {
    let count = 0
    for (const entry of list) if (entry === token) count += 1
    return count
}

/** The query's tokens, de-duplicated, in reading order. */
function uniqueTokens(tokens: readonly string[]): string[] {
    const seen = new Set<string>()
    const out: string[] = []
    for (const token of tokens) {
        if (seen.has(token)) continue
        seen.add(token)
        out.push(token)
    }
    return out
}

/** A chunk row, read once per query (the candidate passes share it). */
function chunkOfCached(reader: IndexReader, cache: Map<string, KbChunk>, chunkId: string): KbChunk | undefined {
    const cached = cache.get(chunkId)
    if (cached !== undefined) return cached
    const chunk = reader.chunkOf(chunkId)
    if (chunk !== undefined) cache.set(chunkId, chunk)
    return chunk
}

/**
 * The chunks a query token can match by TITLE or SYMBOL.
 *
 * Body hits come from the postings; title/symbol hits do not, and dropping them
 * would change the ranking (a keyword that only appears in a heading still
 * scores). The maps are per-chunk facts a query reads whole; the scan is over
 * their entries, not over the chunk text.
 */
function chunksWithToken(record: Record<string, string[]>, token: string): string[] {
    const out: string[] = []
    for (const [chunkId, list] of Object.entries(record)) if (list.includes(token)) out.push(chunkId)
    return out
}

/**
 * The exact-id bonus, computed once per chunk that literally contains a queried id.
 *
 * Mirrors the old full-walk rule exactly: the literal is searched in
 * title + symbol names + body (boundary-checked), and a chunk whose LINE says
 * something about the id gets the bonus a second time.
 */
function exactEntriesOf(reader: IndexReader, idTokens: readonly string[], cache: Map<string, KbChunk>): Map<string, ExactEntry> {
    const entries = new Map<string, ExactEntry>()
    for (const id of idTokens) {
        for (const chunkId of reader.chunksContainingLiteral(id)) {
            const chunk = chunkOfCached(reader, cache, chunkId)
            if (chunk === undefined) continue
            const haystack = `${chunk.title}\n${(chunk.symbols ?? []).map((symbol) => symbol.name).join('\n')}\n${chunk.text}`
            if (!containsId(haystack, id)) continue
            const entry = entries.get(chunkId) ?? { ids: [], bonus: 0 }
            entry.ids.push(id)
            if (chunk.text.split('\n').some((line) => definesId(line, id))) entry.bonus += EXACT_ID_BONUS
            entries.set(chunkId, entry)
        }
    }
    for (const entry of entries.values()) entry.bonus += EXACT_ID_BONUS * entry.ids.length
    return entries
}

/** Every chunk id that can plausibly match: body, title, symbols, or a literal id. */
function candidateIdsOf(
    reader: IndexReader,
    tokens: readonly string[],
    body: ReadonlyMap<string, ReadonlyMap<string, number>>,
    exact: ReadonlyMap<string, ExactEntry>,
): string[] {
    const ids = new Set<string>()
    for (const bucket of body.values()) for (const chunkId of bucket.keys()) ids.add(chunkId)
    for (const token of tokens) {
        for (const chunkId of chunksWithToken(reader.titleTokens, token)) ids.add(chunkId)
        for (const chunkId of chunksWithToken(reader.symbolTokens, token)) ids.add(chunkId)
    }
    for (const chunkId of exact.keys()) ids.add(chunkId)
    return [...ids]
}

/** The filter closure, or `undefined` when the query has no filter at all. */
function filterOf(input: SearchInput): ((chunk: KbChunk) => boolean) | undefined {
    const kinds = input.kinds ?? []
    const pathPrefix = input.pathPrefix ?? ''
    const missionId = input.missionId ?? ''
    if (kinds.length === 0 && pathPrefix === '' && missionId === '') return undefined
    return (chunk) => {
        if (kinds.length > 0 && !kinds.includes(chunk.kind)) return false
        if (pathPrefix !== '' && !chunk.path.startsWith(pathPrefix)) return false
        if (missionId !== '' && !chunkBelongsToMission(chunk, missionId, input.trailDir)) return false
        return true
    }
}

/** Score every candidate exactly as the full walk did. */
function rankCandidates(ids: readonly string[], context: RankContext): ScoredEntry[] {
    const totalChunks = context.reader.stats.chunkCount
    const averageLength = context.reader.stats.averageLength > 0 ? context.reader.stats.averageLength : 1
    const scored: ScoredEntry[] = []
    for (const chunkId of ids) {
        const title = own(context.reader.titleTokens, chunkId) ?? []
        const symbols = own(context.reader.symbolTokens, chunkId) ?? []
        const exact = context.exact.get(chunkId)
        const titleHits: string[] = []
        const symbolHits: string[] = []
        const bodyHits: string[] = []
        let score = exact?.bonus ?? 0
        for (const token of context.tokens) {
            const inTitle = countOf(title, token)
            const inSymbols = countOf(symbols, token)
            const inBody = context.body.get(token)?.get(chunkId) ?? 0
            if (inTitle === 0 && inSymbols === 0 && inBody === 0) continue
            if (inTitle > 0) titleHits.push(token)
            if (inSymbols > 0) symbolHits.push(token)
            if (inBody > 0) bodyHits.push(token)
            const weighted = context.boosts.title * inTitle + context.boosts.symbols * inSymbols + context.boosts.body * inBody
            const documentFrequency = context.frequency.get(token) ?? 0
            const idf = Math.log(1 + (totalChunks - documentFrequency + 0.5) / (documentFrequency + 0.5))
            const length = own(context.reader.lengths, chunkId) ?? 0
            const normalisation = BM25_K1 * (1 - BM25_B + (BM25_B * length) / averageLength)
            score += (idf * (weighted * (BM25_K1 + 1))) / (weighted + normalisation)
        }
        const reasons: MatchField[] = []
        if (titleHits.length > 0) reasons.push({ field: 'title', tokens: titleHits })
        if (symbolHits.length > 0) reasons.push({ field: 'symbols', tokens: symbolHits })
        if (bodyHits.length > 0) reasons.push({ field: 'body', tokens: bodyHits })
        if (reasons.length === 0 && exact === undefined) continue
        scored.push({ chunkId, score, reasons, exactIds: exact?.ids ?? [] })
    }
    return scored
}

/**
 * Rank the index for one query. Pure: the same input always yields the same output.
 * @param input - the reader (or legacy in-memory index), the query and the filters.
 * @returns the ranked outcome, with a per-field reason for every hit.
 */
export function searchIndex(input: SearchInput): SearchOutcome {
    const tokens = uniqueTokens(tokenize(input.query, input.tokenizer))
    const idTokens = idLikeTokens(input.query)
    const limit = Math.max(1, Math.min(Math.floor(input.limit), input.maxLimit))
    const limitClamped = Math.floor(input.limit) > input.maxLimit
    const reader = input.reader ?? memoryReaderOf(input.chunks ?? [], input.postings)
    const cache = new Map<string, KbChunk>()
    const body = new Map<string, ReadonlyMap<string, number>>()
    const frequency = new Map<string, number>()
    for (const token of tokens) {
        body.set(token, reader.postingsOf(token))
        frequency.set(token, reader.documentFrequency(token))
    }
    const exact = exactEntriesOf(reader, idTokens, cache)
    const accept = filterOf(input)
    const eligible =
        accept === undefined
            ? candidateIdsOf(reader, tokens, body, exact)
            : candidateIdsOf(reader, tokens, body, exact).filter((chunkId) => {
                  const chunk = chunkOfCached(reader, cache, chunkId)
                  return chunk !== undefined && accept(chunk)
              })
    const scored = rankCandidates(eligible, { reader, tokens, body, frequency, exact, boosts: input.boosts })
    scored.sort((left, right) => right.score - left.score || compareText(left.chunkId, right.chunkId))
    const hits: SearchHit[] = []
    for (const entry of scored.slice(0, limit)) {
        const chunk = chunkOfCached(reader, cache, entry.chunkId)
        if (chunk === undefined) continue
        hits.push({ chunk, score: entry.score, reasons: entry.reasons, exactIds: entry.exactIds, snippet: snippetOf(chunk, tokens, idTokens, input.tokenizer) })
    }
    return {
        query: input.query,
        tokens,
        idTokens,
        hits,
        scored: scored.length,
        candidates: scored.length,
        totalChunks: reader.stats.chunkCount,
        limit,
        limitClamped,
        filters: {
            ...(input.kinds === undefined || input.kinds.length === 0 ? {} : { kinds: [...input.kinds] }),
            ...(input.pathPrefix === undefined || input.pathPrefix === '' ? {} : { pathPrefix: input.pathPrefix }),
            ...(input.missionId === undefined || input.missionId === '' ? {} : { missionId: input.missionId }),
        },
    }
}

/**
 * A bounded excerpt around the first matching line.
 *
 * Bounding rule: at most {@link SNIPPET_LINES} lines and
 * {@link SNIPPET_MAX_CHARS} characters; `…` marks each end that was cut. When
 * no line matches (an id bonus can carry a chunk whose tokens are all outside
 * the body), the head of the chunk is shown, so a reader still sees what the
 * chunk is about.
 * @param chunk - the chunk to excerpt.
 * @param tokens - the query's tokens.
 * @param idTokens - the query's id-like tokens.
 * @param options - tokenisation options (for the per-line match test).
 */
export function snippetOf(chunk: KbChunk, tokens: readonly string[], idTokens: readonly string[], options: TokenizerOptions): string {
    const lines = chunk.text.split('\n')
    const wanted = new Set(tokens)
    let anchor = -1
    for (let index = 0; index < lines.length; index += 1) {
        const line = lines[index] as string
        const lineTokens = tokenize(line, options)
        if (lineTokens.some((token) => wanted.has(token))) {
            anchor = index
            break
        }
    }
    if (anchor < 0 && idTokens.length > 0) {
        for (let index = 0; index < lines.length; index += 1) {
            const line = lines[index] as string
            if (idTokens.some((id) => containsId(line, id))) {
                anchor = index
                break
            }
        }
    }
    if (anchor < 0) anchor = 0
    const start = Math.max(0, anchor - 1)
    const end = Math.min(lines.length, start + SNIPPET_LINES)
    const head = anchor > 1
    const tail = end < lines.length
    let text = lines.slice(start, end).join('\n').trim()
    if (text.length > SNIPPET_MAX_CHARS) text = `${text.slice(0, SNIPPET_MAX_CHARS)}…`
    if (head) text = `…${text}`
    if (tail) text = `${text}…`
    return text
}
