/**
 * The index artifact: `.dsh/kb/{manifest.json,chunks.jsonl,kb.db}`.
 *
 * Three files, and the invariants that make them worth trusting:
 *
 *  - **Content-addressed ids.** A chunk's id is `<docId>:<from>-<to>` and a
 *    document's is `<kind>:<path>` — no timestamp, no counter, no clock. Two
 *    builds of an unchanged repository therefore produce byte-identical
 *    `chunks.jsonl` and byte-identical `kb.db` contents, and only
 *    `manifest.json`'s `builtAt` moves. That is what lets a reviewer diff a
 *    rebuild instead of re-reading it. A workspace whose fingerprint moved while
 *    its indexed content did not — or a build asked for a different set of
 *    sources than the manifest records — gets the manifest rewritten and the two
 *    content artifacts left alone.
 *  - **Nothing partial is ever visible.** `chunks.jsonl` is written to a
 *    temporary sibling and renamed; `kb.db` is built as `kb.db.tmp` in one
 *    transaction and renamed over `kb.db`; `manifest.json` is written LAST, so a
 *    crash mid-build leaves the previous index (or no index) rather than a
 *    database that does not match its manifest. The database also records the
 *    digest of the `chunks.jsonl` it was built from, and the pre-SQLite pair
 *    (`chunks.jsonl` + `postings.json`) is recognised as an OLD format instead
 *    of being silently answered from.
 *  - **One storage format, one reader.** `kb.db` is a plain `node:sqlite`
 *    database (`chunks`, `postings`, `meta`); a query reads the postings of its
 *    own tokens instead of parsing the whole inverted index. `postings.json` —
 *    56 MB of JSON parsed on every query — is no longer written, and the legacy
 *    `loadIndex` survives only as a deprecated adapter for callers outside this
 *    package (`scripts/kb.mjs`); see {@link loadIndex}.
 *
 * The rebuild never merges with the previous index: whenever the content changed
 * it replaces all three files together. A merge would keep a chunk of a file
 * that no longer exists, which is exactly the stale-fact failure a knowledge base
 * must not have. THREE exceptions write `manifest.json` alone, and all are taken
 * only when the computed chunk list and postings are identical to the ones on
 * disk — so none of them weakens the rule above:
 *
 *  - a fingerprint-only refresh, which records the workspace's new fingerprint
 *    (`changeKind: 'fingerprint'`);
 *  - a coverage-only change: the sources this build was ASKED for are not the
 *    ones the manifest records (`changeKind: 'coverage'`), which happens when a
 *    partial (`only`) build is followed by a full one, or the other way round —
 *    see {@link buildIndex}.
 *  - a format-only migration is NOT one of them: a missing/foreign `kb.db` means
 *    the postings have to be written, so it rewrites the content artifacts
 *    (`changeKind: 'format'`) and removes the legacy `postings.json`.
 *
 * @module dsh-knowledge-base/index-store
 */

import fs from 'node:fs'
import path from 'node:path'
import {
    ensureDir,
    nowIso,
    readText,
    resolvePath,
    sameFingerprint,
    sha256,
    writeTextAtomic,
    type GitFingerprint,
    type Layout,
    type Logger,
} from 'dsh-eng-core'
import {
    CHUNKS_FILE,
    DB_FILE,
    KB_DB_VERSION,
    KB_INDEX_VERSION,
    MANIFEST_FILE,
    POSTINGS_FILE,
    type KbChunk,
    type KbManifest,
    type KbManifestSource,
    type KbPostings,
    type KbProblem,
    type LoadedIndex,
} from './artifact.js'
import { indexDirOf as indexDirRelativeOf, type KbKind, type KnowledgeBaseConfig } from './config.js'
import { indexFingerprint, indexSpecPath, type KbFingerprint } from './fingerprint.js'
import { collectDocuments, type KbDocument, type KbSkipped, type KbSymbol, type SourceReport } from './sources.js'
import { BM25_B, BM25_K1, tokenCounts, tokenize, type TokenizerOptions } from './search.js'
import { digestPostings, readDbMeta, writeIndexDb } from './sqlite-store.js'
import { openIndex } from './sqlite-reader.js'
import { readAllChunks, readAllPostings } from './sqlite-bulk.js'

// Re-exported so every surface compares with the SAME function: the CLI entry
// point and any doctor read the manifest through this module, and a fingerprint
// computed differently from the one stored in the manifest is exactly how a
// false "过期" appears (see fingerprint.ts).
export { indexFingerprint, indexSpecPath }
export type { KbFingerprint }
// The artifact's names and shapes have one definition (`artifact.ts`); they are
// re-exported here because that is where every existing surface imports them
// from (`dist/index-store.js`), and `scripts/kb.mjs` is outside this package.
export { CHUNKS_FILE, DB_FILE, KB_INDEX_VERSION, MANIFEST_FILE, POSTINGS_FILE }
export type { KbChunk, KbManifest, KbManifestSource, KbPostings, KbProblem, LoadedIndex }

/**
 * Longest chunk text. A minified or generated file can hold a single line of
 * hundreds of kilobytes; indexing it whole would make one chunk swamp a query's
 * snippet and its length normalisation, so the line is cut and the cut is
 * labelled in the text itself.
 */
export const MAX_CHUNK_CHARS = 6_000

/** Inputs of {@link buildIndex}. */
export interface BuildInput {
    cwd: string
    layout: Layout
    config: KnowledgeBaseConfig
    /** Injected clock; the only non-deterministic input the artifact records. */
    now: number
    /** Rebuild even when nothing changed. */
    force?: boolean
    /** Build a PARTIAL index restricted to these source ids. */
    only?: readonly string[]
    logger?: Logger
}

/**
 * Why a build counted as "changed" (for the report).
 *
 * Each kind names ONE fact, and the facts are never merged. When several hold at
 * once the STRONGEST one is reported, and this is the order (documented in the
 * README's change-kind table, asserted by the tests, applied in {@link buildIndex}):
 *
 * 1. `'created'` — there is no manifest to compare with at all.
 * 2. `'coverage'` — the sources this build was ASKED for differ from the ones the
 *    manifest records. It outranks `'content'` because it explains the byte move
 *    (a narrower/wider source set collects a different document set) and because
 *    it is the fact the manifest had wrong; the coverage report states whether
 *    the chunk list was rewritten as well.
 * 3. `'content'` — the chunk list bytes differ: the indexed content moved.
 * 4. `'postings'` — the chunk list is byte-identical, the inverted index is not
 *    (the tokenizer/scoring configuration changed).
 * 5. `'format'` — the content and coverage are the same, but the artifact is not
 *    in the current storage format (a pre-SQLite `chunks.jsonl`/`postings.json`
 *    pair, or a `kb.db` whose `meta.version` this build does not speak): the
 *    postings had to be written to `kb.db`, so this is never "unchanged".
 * 6. `'forced'` — the caller asked for a rewrite (`force: true`) while nothing
 *    substantive was different; it outranks `'fingerprint'` because an explicit
 *    force is never a refresh on the build's own initiative.
 * 7. `'fingerprint'` — the indexed content did not change, but the workspace's
 *    recorded fingerprint had moved, so the manifest was refreshed on the build's
 *    own initiative.
 * 8. `'unchanged'` — nothing differs; nothing is written, not one byte.
 */
export type ChangeKind = 'unchanged' | 'created' | 'coverage' | 'content' | 'postings' | 'format' | 'forced' | 'fingerprint'

/** What a build asked for versus what the previous manifest recorded. */
export interface CoverageChange {
    /** The source ids the previous manifest recorded (`undefined`: it could not be read). */
    recorded?: string[]
    /** The source ids THIS build was asked for (config `enabled` after `only`). */
    requested: string[]
}

/** Result of one build. */
export interface BuildResult {
    dir: string
    manifest: KbManifest
    chunks: KbChunk[]
    postings: KbPostings
    reports: SourceReport[]
    /** Whether anything was written. */
    changed: boolean
    changeKind: ChangeKind
    /**
     * Whether `chunks.jsonl` and `kb.db` were (re)written. `false` means only
     * `manifest.json` moved — the case for `'fingerprint'` and for a
     * `'coverage'` change whose computed bytes already match the ones on disk.
     */
    artifactsWritten: boolean
    /** Set when `changeKind` is `'coverage'`: the recorded and requested source ids. */
    coverageChange?: CoverageChange
    /** The recorded fingerprint, including its algorithm/excludes declaration. */
    fingerprint: KbFingerprint
    /** Structural problems (a duplicate document id, a version bump…). */
    problems: string[]
    files: { manifest: string; chunks: string; db: string }
}

/** Binary (locale-independent) compare. */
function compareText(left: string, right: string): number {
    if (left < right) return -1
    if (left > right) return 1
    return 0
}

/**
 * Absolute index directory of one workspace.
 *
 * `config.js`'s `indexDirOf` answers the workspace-RELATIVE directory (the one a
 * report or the prompt quotes, following the layout root when nothing is
 * configured); every file operation needs the absolute form, so it is resolved
 * here — `resolvePath` also expands `~`, which an explicitly configured
 * directory may carry.
 */
export function indexDirOf(cwd: string, config: Pick<KnowledgeBaseConfig, 'indexDir'>): string {
    return resolvePath(indexDirRelativeOf(cwd, config), cwd)
}

/**
 * Split one document into chunks of at most `maxChunkLines` lines.
 *
 * Blank chunks are dropped, but the line cursor still advances, so `from`/`to`
 * stay the document's real line numbers (a dropped blank chunk must not shift
 * every later citation by three lines).
 * @param document - the collected document.
 * @param maxChunkLines - the configured line bound.
 * @returns the chunks, in document order.
 */
export function chunkDocument(document: KbDocument, maxChunkLines: number): KbChunk[] {
    const lines = document.text.split('\n')
    const chunks: KbChunk[] = []
    let start = 0
    while (start < lines.length) {
        let end = start
        let characters = 0
        while (end < lines.length && end - start < maxChunkLines) {
            const length = (lines[end] as string).length + 1
            if (end > start && characters + length > MAX_CHUNK_CHARS) break
            characters += length
            end += 1
        }
        const text = lines
            .slice(start, end)
            .map((line) =>
                line.length > MAX_CHUNK_CHARS ? `${line.slice(0, MAX_CHUNK_CHARS)}…[截断：本行共 ${line.length} 字符]` : line,
            )
            .join('\n')
        const from = start + 1
        const to = end
        if (text.trim() !== '') {
            const symbols = (document.symbols ?? []).filter((symbol) => symbol.line >= from && symbol.line <= to)
            chunks.push({
                id: `${document.id}:${from}-${to}`,
                docId: document.id,
                kind: document.kind,
                path: document.path,
                title: document.title,
                from,
                to,
                text,
                ...(symbols.length === 0 ? {} : { symbols }),
            })
        }
        start = end
    }
    return chunks
}

/**
 * Sorted keys as a plain object (deterministic JSON).
 *
 * The object is created with a NULL prototype on purpose: the keys are tokens
 * from the repository's own text, and a JavaScript file that contains the
 * literal `__proto__` would otherwise not get a postings entry at all — the
 * assignment would set the object's prototype instead of a key, the term would
 * vanish from the index, and nothing would report it.
 */
function sortedObject<T>(map: Map<string, T>): Record<string, T> {
    const out: Record<string, T> = Object.create(null) as Record<string, T>
    for (const [key, value] of [...map.entries()].sort((left, right) => compareText(left[0], right[0]))) out[key] = value
    return out
}

/**
 * Build the inverted index for a chunk list.
 * @param chunks - the chunks, in artifact order.
 * @param options - tokenisation options.
 * @returns the postings document (without its `chunksDigest`, filled by the caller).
 */
export function buildPostings(chunks: readonly KbChunk[], options: TokenizerOptions): KbPostings {
    const lengths = new Map<string, number>()
    const postings = new Map<string, Map<string, number>>()
    const documentFrequency = new Map<string, number>()
    const titleTokens = new Map<string, string[]>()
    const symbolTokens = new Map<string, string[]>()
    let totalTokens = 0
    for (const chunk of chunks) {
        const body = tokenCounts(chunk.text, options)
        let length = 0
        for (const [token, count] of body) {
            length += count
            const bucket = postings.get(token) ?? new Map<string, number>()
            bucket.set(chunk.id, count)
            postings.set(token, bucket)
            documentFrequency.set(token, (documentFrequency.get(token) ?? 0) + 1)
        }
        lengths.set(chunk.id, length)
        totalTokens += length
        const title = tokenize(chunk.title, options).sort(compareText)
        if (title.length > 0) titleTokens.set(chunk.id, title)
        const symbols = (chunk.symbols ?? []).flatMap((symbol) => tokenize(symbol.name, options)).sort(compareText)
        if (symbols.length > 0) symbolTokens.set(chunk.id, symbols)
    }
    const emitted = new Map<string, Record<string, number>>()
    for (const [token, bucket] of postings) emitted.set(token, sortedObject(bucket))
    const chunkCount = chunks.length
    return {
        version: KB_INDEX_VERSION,
        k1: BM25_K1,
        b: BM25_B,
        chunksDigest: '',
        chunkCount,
        totalTokens,
        averageLength: chunkCount === 0 ? 0 : totalTokens / chunkCount,
        lengths: sortedObject(lengths),
        documentFrequency: sortedObject(documentFrequency),
        postings: sortedObject(emitted),
        titleTokens: sortedObject(titleTokens),
        symbolTokens: sortedObject(symbolTokens),
    }
}

/** Serialise `chunks.jsonl` (one row per line, fixed key order). */
export function serializeChunks(chunks: readonly KbChunk[]): string {
    if (chunks.length === 0) return ''
    return `${chunks.map((chunk) => JSON.stringify(chunk)).join('\n')}\n`
}

/**
 * Whether a parsed value carries the facts a stored fingerprint is compared by.
 *
 * A manifest's `fingerprint` comes back through `JSON.parse`, so it must be
 * re-established as a `GitFingerprint` before anything compares it: an
 * unreadable or foreign shape must not be coerced into "looks the same".
 */
function isFingerprint(value: unknown): value is GitFingerprint {
    if (typeof value !== 'object' || value === null) return false
    const record = value as Record<string, unknown>
    return (
        typeof record['isRepo'] === 'boolean' &&
        typeof record['dirty'] === 'boolean' &&
        typeof record['changedFiles'] === 'number' &&
        typeof record['diffDigest'] === 'string' &&
        (record['head'] === undefined || typeof record['head'] === 'string') &&
        (record['branch'] === undefined || typeof record['branch'] === 'string')
    )
}

/**
 * The fingerprint a previous manifest recorded, or `undefined` when it cannot
 * be read (no manifest text, unparsable JSON, a shape this build does not
 * recognise). `undefined` is never treated as "equal to the current one".
 */
function recordedFingerprint(manifestText: string | undefined): GitFingerprint | undefined {
    if (manifestText === undefined) return undefined
    try {
        const parsed: unknown = JSON.parse(manifestText)
        if (typeof parsed !== 'object' || parsed === null) return undefined
        const fingerprint = (parsed as Record<string, unknown>)['fingerprint']
        return isFingerprint(fingerprint) ? fingerprint : undefined
    } catch {
        return undefined
    }
}

/**
 * Whether a recorded fingerprint still describes the current workspace, judged
 * by exactly the fields `stalenessOf` compares (isRepo, HEAD, branch, dirty,
 * changedFiles, the diff digest).
 *
 * The comparison itself lives in `dsh-eng-core`'s `sameFingerprint` and is used
 * here, by `stalenessOf`, and by the cross-package freshness view — one field
 * set, one answer. A `JSON.stringify` comparison would be wrong: the recorded
 * value has been through `JSON.parse`, and the same facts in a different key
 * order are not a change. The artifact's `algorithm`/`excludes` metadata is deliberately not
 * compared either (see `sameFingerprint`).
 */
function fingerprintMoved(recorded: GitFingerprint | undefined, current: GitFingerprint): boolean {
    return recorded === undefined || !sameFingerprint(recorded, current)
}

/**
 * The source ids a previous manifest recorded as covered, in the order it wrote
 * them, or `undefined` when they cannot be read (no manifest text, unparsable
 * JSON, a shape this build does not recognise). `undefined` is never treated as
 * "equal to what was requested": coverage that cannot be read must be rewritten,
 * not assumed.
 */
function recordedCoverage(manifestText: string | undefined): string[] | undefined {
    if (manifestText === undefined) return undefined
    try {
        const parsed: unknown = JSON.parse(manifestText)
        if (typeof parsed !== 'object' || parsed === null) return undefined
        const sources = (parsed as Record<string, unknown>)['sources']
        if (!Array.isArray(sources)) return undefined
        const ids: string[] = []
        for (const source of sources) {
            if (typeof source !== 'object' || source === null) return undefined
            const id = (source as Record<string, unknown>)['id']
            if (typeof id !== 'string') return undefined
            ids.push(id)
        }
        return ids
    } catch {
        return undefined
    }
}

/** Whether the coverage a manifest recorded is the coverage a build was asked for (as a set). */
function sameCoverage(recorded: string[] | undefined, requested: readonly string[]): boolean {
    if (recorded === undefined) return false
    const seen = [...recorded].sort(compareText)
    const wanted = [...requested].sort(compareText)
    return seen.length === wanted.length && seen.every((id, index) => id === wanted[index])
}

/**
 * DEPRECATED compatibility loader: `openIndex` plus the old whole-index shape.
 *
 * `scripts/kb.mjs` (the human/CI entry point) lives outside this package's change
 * boundary and calls `loadIndex(dir)` and then `searchIndex({ chunks, postings })`.
 * Rather than break that surface — or reach across the boundary to rewrite it —
 * this adapter opens the SAME `kb.db` and materialises `chunks` / `postings` as
 * lazy getters, from the database, only when a caller actually touches them.
 *
 * The plugin's own paths (`kb_index` / `kb_search` / `kb_status` / `/kb` / IM)
 * use {@link openIndex} and never pay this cost; it exists because a public entry
 * point outside this package still speaks the old shape.
 * @deprecated use `openIndex(dir)` from `./sqlite-reader.js` and query the reader.
 * @param dir - absolute index directory.
 * @returns the opened index, with `chunks`/`postings` materialised on first access.
 */
export function loadIndex(dir: string) {
    const opened = openIndex(dir)
    let chunks: KbChunk[] | undefined
    let postings: KbPostings | undefined
    return {
        ...opened,
        get chunks(): KbChunk[] {
            if (chunks === undefined) {
                if (opened.format !== 'current') throw new Error(`索引不是当前格式（${opened.format}）：先 kb_index 重建，再读取块列表`)
                chunks = readAllChunks(dir)
            }
            return chunks
        },
        get postings(): KbPostings {
            if (postings === undefined) {
                if (opened.format !== 'current') throw new Error(`索引不是当前格式（${opened.format}）：先 kb_index 重建，再读取倒排索引`)
                postings = readAllPostings(dir)
            }
            return postings
        },
    }
}

/** The facts a build compares with the artifact on disk (precedence: {@link ChangeKind}). */
interface ChangeFacts {
    created: boolean
    coverageChanged: boolean
    contentChanged: boolean
    dbCurrent: boolean
    postingsChanged: boolean
    forced: boolean
    fingerprintMoved: boolean
}

/** The strongest change fact, in the documented precedence order. */
function changeKindOf(facts: ChangeFacts): ChangeKind {
    if (facts.created) return 'created'
    if (facts.coverageChanged) return 'coverage'
    if (facts.contentChanged) return 'content'
    if (!facts.dbCurrent) return 'format'
    if (facts.postingsChanged) return 'postings'
    if (facts.forced) return 'forced'
    if (facts.fingerprintMoved) return 'fingerprint'
    return 'unchanged'
}

/** What one build publishes (paths and bytes are already computed). */
interface PublishInput {
    dir: string
    files: { manifest: string; chunks: string; db: string }
    manifestText: string
    chunksText: string
    chunks: readonly KbChunk[]
    postings: KbPostings
    chunksDigest: string
    postingsDigest: string
    bytesMoved: boolean
    changeKind: ChangeKind
}

/** Delete the pre-SQLite inverted index once `kb.db` exists (best effort). */
function removeLegacyPostings(file: string): void {
    try {
        fs.rmSync(file, { force: true })
    } catch {
        // A read-only leftover must not fail the build; kb.db is authoritative.
    }
}

/**
 * Write what this build changed, in the order a crash can survive.
 *
 * The manifest is always written (that is what makes the recorded coverage and
 * fingerprint true again); the two content artifacts only when their computed
 * bytes differ from the ones on disk, a format migration needs them, or the
 * caller asked for a rewrite. Order: chunk list, then the database that describes
 * it, then the manifest that commits to both — a crash in between leaves the old
 * manifest pointing at an index the digest check flags, never a torn pair.
 * @param input - the computed artifact and the change it represents.
 * @returns whether the two content artifacts were (re)written.
 */
function publish(input: PublishInput): boolean {
    if (input.changeKind === 'unchanged') return false
    ensureDir(input.dir)
    const writeArtifacts = input.changeKind === 'created' || input.bytesMoved || input.changeKind === 'forced'
    if (writeArtifacts) {
        writeTextAtomic(input.files.chunks, input.chunksText)
        writeIndexDb({ dir: input.dir, chunks: input.chunks, postings: input.postings, chunksDigest: input.chunksDigest, postingsDigest: input.postingsDigest })
        removeLegacyPostings(path.join(input.dir, POSTINGS_FILE))
    }
    writeTextAtomic(input.files.manifest, input.manifestText)
    return writeArtifacts
}

/**
 * Build (or rebuild) the index.
 * @param input - workspace, layout, configuration, clock and options.
 * @returns the artifact, the per-source report and whether anything changed.
 */
export function buildIndex(input: BuildInput): BuildResult {
    const config = input.config
    const dir = indexDirOf(input.cwd, config)
    const only = (input.only ?? []).map((id) => id.trim()).filter((id) => id !== '')
    const known = new Set(config.sources.map((source) => source.id))
    const unknownSources = only.filter((id) => !known.has(id))
    if (unknownSources.length > 0) {
        // Fail closed BEFORE anything is written: an `only` naming a source this
        // host does not have is a typo, and the alternative reading — "build an
        // index with every source disabled" — would replace a good index with an
        // empty one and report success.
        throw new Error(
            `only 里出现了未配置的来源：${unknownSources.join('、')}。可用来源：${[...known].join('、')}。未写入任何文件，现有索引保持不变。`,
        )
    }
    const sources = config.sources.map((source) => ({
        ...source,
        globs: [...source.globs],
        enabled: source.enabled && (only.length === 0 || only.includes(source.id)),
    }))
    const partial = only.length > 0
    // The coverage THIS build was asked for. A source the host disabled is not
    // requested coverage (it is in no manifest either), and `only` narrows the
    // request exactly as `collectDocuments` will.
    const requestedCoverage = sources.filter((source) => source.enabled).map((source) => source.id)

    // The index directory is excluded from the fingerprint (status, diff digest
    // and the dirty flag): a build must not make the workspace dirty and then
    // report its own artifact as "a change".
    const fingerprint = indexFingerprint(input.cwd, dir)
    const collected = collectDocuments({
        cwd: input.cwd,
        layout: input.layout,
        sources,
        maxFileBytes: config.maxFileBytes,
        indexDir: dir,
        ...(input.logger === undefined ? {} : { logger: input.logger }),
    })

    const problems: string[] = []
    const seen = new Set<string>()
    const chunks: KbChunk[] = []
    const perSource = new Map<string, number>()
    for (const document of collected.documents) {
        if (seen.has(document.id)) {
            problems.push(`文档 id 重复：${document.id}（同一来源产生了两个同 id 文档）——第二个已跳过`)
            continue
        }
        seen.add(document.id)
        const documentChunks = chunkDocument(document, config.maxChunkLines)
        perSource.set(document.kind, (perSource.get(document.kind) ?? 0) + documentChunks.length)
        chunks.push(...documentChunks)
    }
    const postings = buildPostings(chunks, config.tokenizer)
    const chunksText = serializeChunks(chunks)
    const chunksDigest = sha256(chunksText)
    postings.chunksDigest = chunksDigest
    // The digest of what goes into `kb.db` replaces the byte comparison the old
    // `postings.json` allowed: without it, "the chunk list did not move but the
    // inverted index did" would be undetectable, and an unchanged build could not
    // be told from one that has to rewrite the postings.
    const postingsDigest = digestPostings(postings)

    const reports: SourceReport[] = collected.reports.map((report) => ({
        ...report,
        chunks: perSource.get(report.kind) ?? 0,
    }))
    const manifestSources: KbManifestSource[] = reports
        .filter((report) => report.enabled)
        .map((report) => ({
            id: report.id,
            kind: report.kind,
            documents: report.documents,
            chunks: report.chunks,
            skipped: report.skipped,
        }))
    const totals = {
        documents: reports.filter((report) => report.enabled).reduce((sum, report) => sum + report.documents, 0),
        chunks: chunks.length,
        skipped: reports.filter((report) => report.enabled).reduce((sum, report) => sum + report.skipped.length, 0),
    }
    const stalenessReasons: string[] = []
    if (partial) stalenessReasons.push(`局部索引：kb_index 的 only 参数只构建了 ${only.join('、')}，其它来源的文档不在索引里`)
    if (collected.truncated) stalenessReasons.push(`工作区遍历达到 maxFiles 上限，docs/code 来源只覆盖了前一部分文件（提高 maxFiles 或收窄 globs 后重建）`)
    for (const report of reports) {
        if (report.incomplete !== undefined) stalenessReasons.push(`${report.id}：${report.incomplete}`)
    }
    const manifest: KbManifest = {
        version: KB_INDEX_VERSION,
        builtAt: nowIso(input.now),
        fingerprint,
        sources: manifestSources,
        totals,
        ...(stalenessReasons.length === 0 ? {} : { staleness: { reason: stalenessReasons.join('；') } }),
    }
    const manifestText = `${JSON.stringify(manifest, undefined, 2)}\n`

    const files = { manifest: path.join(dir, MANIFEST_FILE), chunks: path.join(dir, CHUNKS_FILE), db: path.join(dir, DB_FILE) }
    const previousManifest = readText(files.manifest)
    const previousChunks = readText(files.chunks)
    const previousDb = readDbMeta(dir)
    const contentChanged = previousChunks !== chunksText
    // A database this build does not speak (missing, or written by a format this
    // version has no reader for) means the postings must be written again; the
    // same database with a different `postingsDigest` means the tokeniser or the
    // scoring constants moved while the chunk list did not.
    const dbCurrent = previousDb !== undefined && previousDb.version === KB_DB_VERSION
    const postingsChanged = !dbCurrent || previousDb.postingsDigest !== postingsDigest
    const created = previousManifest === undefined
    // The change detection must agree with the freshness judgement every reader
    // makes (`stalenessOf` below, used by `kb_search` / `kb_status`). A tracked
    // file that no source covers (`.gitignore`), an added file outside the
    // sources, a commit or a branch switch move the workspace fingerprint while
    // leaving the indexed CONTENT byte-identical; comparing content alone then
    // answered "索引已是最新，未变" and wrote nothing, while `kb_search` still
    // reported 陈旧 — and the warning's own advice (`kb_index`) never cleared
    // it. So a moved fingerprint is a change of its own kind, and only the
    // manifest is rewritten for it.
    const fingerprintMovedNow = !created && fingerprintMoved(recordedFingerprint(previousManifest), fingerprint)
    // The third judgement of the same family: what the caller ASKED this build to
    // cover versus what the manifest records. Bytes alone cannot see it — a
    // partial build whose excluded sources happen to contribute no document
    // produces exactly the artifact a full build produces — so a manifest that
    // claimed partial coverage stayed partial forever (and a request for partial
    // coverage was never recorded at all), while `kb_status` kept describing the
    // index as narrower than what it actually held.
    const recorded = !created ? recordedCoverage(previousManifest) : undefined
    const coverageChanged = !created && !sameCoverage(recorded, requestedCoverage)
    const bytesMoved = contentChanged || postingsChanged
    const changeKind = changeKindOf({
        created,
        coverageChanged,
        contentChanged,
        dbCurrent,
        postingsChanged,
        forced: input.force === true,
        fingerprintMoved: fingerprintMovedNow,
    })
    const changed = changeKind !== 'unchanged'
    const artifactsWritten = publish({
        dir,
        files,
        manifestText,
        chunksText,
        chunks,
        postings,
        chunksDigest,
        postingsDigest,
        bytesMoved,
        changeKind,
    })
    return {
        dir,
        manifest,
        chunks,
        postings,
        reports,
        changed,
        changeKind,
        artifactsWritten,
        ...(changeKind === 'coverage'
            ? { coverageChange: { ...(recorded === undefined ? {} : { recorded }), requested: requestedCoverage } }
            : {}),
        fingerprint,
        problems,
        files,
    }
}

/** Human label of a change kind (used by the report). */
export function describeChange(kind: ChangeKind): string {
    switch (kind) {
        case 'created':
            return '首次构建'
        case 'coverage':
            return '来源覆盖与 manifest 记录的不一致（本次请求的来源集合不同，manifest 已按请求改写）'
        case 'content':
            return '内容有变化（块列表已重写）'
        case 'postings':
            return '分词/索引配置有变化（倒排索引已重写，块列表字节未变）'
        case 'format':
            return '索引存储格式已升级到 kb.db（倒排索引已写入数据库、旧的 postings.json 已移除；块列表字节未变）'
        case 'forced':
            return 'force=true：按请求重写'
        case 'fingerprint':
            return '内容未变，仅刷新了指纹（块列表与倒排索引的字节未动、未重写；manifest.json 的指纹与 builtAt 已更新）'
        default:
            return '未变'
    }
}

/** What a freshness comparison concluded. */
export interface Staleness {
    /** `true` only when the index is provably behind the workspace. */
    stale: boolean
    /** `true` when the comparison cannot be made (no git). */
    unknown?: boolean
    /** Why (a stale reason, or why it cannot be judged). */
    reason?: string
}

/**
 * Compare the fingerprint an index was built at with the workspace's current one.
 *
 * Deliberately conservative in both directions:
 *
 *  - anything that differs (HEAD, branch, dirty state, changed-file count, the
 *    diff digest) counts as stale, because each of them can mean a file the
 *    index describes no longer says that;
 *  - a workspace that is not a git repository makes the comparison UNKNOWN
 *    rather than fresh: the index cannot be shown to be current, and saying
 *    "fresh" there would be a claim with nothing behind it.
 *
 * Note the limit this shares with `git status`: an untracked file's *content*
 * change does not move the diff digest. `kb_index` therefore never trusts the
 * fingerprint for the CONTENT question — it compares the built bytes and reports
 * "未变" only when they really are identical — and for the FRESHNESS question it
 * does the opposite: a recorded fingerprint that no longer matches the workspace
 * is refreshed by the rebuild itself (`changeKind: 'fingerprint'`), so this
 * comparison and the build cannot end up disagreeing.
 * @param indexed - the fingerprint stored in the manifest.
 * @param current - the fingerprint captured now.
 */
export function stalenessOf(indexed: GitFingerprint, current: GitFingerprint): Staleness {
    if (!indexed.isRepo || !current.isRepo) {
        return { stale: false, unknown: true, reason: '工作区不是 git 仓库，无法用指纹判断索引新旧' }
    }
    // The equality decision itself is `dsh-eng-core`'s `sameFingerprint`: the
    // cross-package freshness view compares with the same field set, so the two
    // surfaces cannot answer differently about the same two fingerprints.
    if (sameFingerprint(indexed, current)) return { stale: false }
    const head = (value: string | undefined): string => (value === undefined ? 'no-commit' : value.slice(0, 8))
    if (indexed.head !== current.head) return { stale: true, reason: `HEAD 从 ${head(indexed.head)} 变成 ${head(current.head)}` }
    if (indexed.branch !== current.branch) return { stale: true, reason: `分支从 ${indexed.branch ?? 'detached'} 变成 ${current.branch ?? 'detached'}` }
    if (indexed.diffDigest !== current.diffDigest) {
        return {
            stale: true,
            reason: `工作区相对 HEAD 的改动变了（diff ${indexed.diffDigest.slice(0, 8)} → ${current.diffDigest.slice(0, 8)}）`,
        }
    }
    if (indexed.dirty !== current.dirty || indexed.changedFiles !== current.changedFiles) {
        return {
            stale: true,
            reason: `工作区改动数从 ${indexed.changedFiles} 变成 ${current.changedFiles}（可能是新增/删除的未跟踪文件）`,
        }
    }
    // Unreachable through `sameFingerprint`: every compared field is named above.
    // Kept as a truthful degenerate verdict rather than pretending "fresh".
    return { stale: true, reason: '工作区指纹已变化（差异不在已命名的字段里）' }
}

/** One-line reminder of the id bonus, reused by the status report. */
export const EXACT_ID_HINT =
    'id 形如 AC-003 / R-7 / ADR-0002 / TC-001 / GATE-… / RCP-… / <mission-id> 的查询按字面精确查找（大小写不敏感、边界校验），命中的块会得到固定加分。'

