/**
 * The workspace-bound operations behind every knowledge-base surface.
 *
 * The model tools (`kb_index` / `kb_search`), the person's TUI command (`/kb …`)
 * and the optional `knowledge-base` service all run the SAME pipeline: what may
 * differ is the rendering (`report.ts`) and the grammar (`command.ts`); what
 * must not differ is which configuration is read, which refusals fire, how the
 * artifact is built, how a stale index is healed and how a query is ranked. That
 * part lives here so a citation, a refusal or a freshness warning cannot say one
 * thing to a model, another to a person and a third to a sibling plugin. Nothing
 * here decides policy: the configuration is already resolved and the caller
 * passes it in; refusals throw, and each surface renders them its own way.
 *
 * The opening/healing half lives in `index-view.ts` (it is shared with the
 * `kb_status` path and keeps this file to the query itself). A query ranks
 * against the index READER, so nothing here loads the chunk list or the inverted
 * index whole — see `search.ts`.
 *
 * @module dsh-knowledge-base/operations
 */

import path from 'node:path'
import type { AgentLike, Logger, MissionStoreRegistry } from 'dsh-eng-core'
import { KB_KINDS, type EffectiveConfig, type KnowledgeBaseConfig, type KbKind } from './config.js'
import { indexDirOf, type KbManifest, type LoadedIndex } from './index-store.js'
import { idLikeTokens, searchIndex, tokenize, type SearchOutcome } from './search.js'
import { disabledRefusal, viewOf, type IndexBuildInput, type IndexViewInput } from './index-view.js'
import type { SelfHealInfo } from './freshness.js'
import type { Freshness } from './report.js'

export { buildWorkspaceIndex, onlyOption, type IndexBuildInput, type UsableIndex } from './index-view.js'

/** What the operations need from the plugin (the tools add their clock). */
export interface OperationDeps {
    /** Resolved configuration for a calling agent's workspace. */
    configFor: (agent: AgentLike | undefined) => EffectiveConfig
    stores: MissionStoreRegistry
    logger: Logger
}

/** Arguments of one index build (the `kb_index` / `/kb index` surface). */
export interface IndexOptions {
    force?: boolean
    only?: string[]
}

/** Arguments of one query (the `kb_search` / `/kb search` / IM surface). */
export interface SearchOptions {
    query?: string
    limit?: number
    kinds?: string[]
    pathPrefix?: string
    missionId?: string
}

/** Everything a completed query observed, ready to be rendered. */
export interface SearchResult {
    config: KnowledgeBaseConfig
    loaded: LoadedIndex & { manifest: KbManifest }
    outcome: SearchOutcome
    freshness: Freshness
    /** The automatic rebuild attempted before ranking (absent when fresh). */
    selfHeal?: SelfHealInfo
    /** The stale verdict that triggered it (names WHY the rebuild ran). */
    staleBefore?: Freshness
}

/** The work of one query: the workspace, its effective configuration and the arguments. */
export interface SearchInput extends IndexViewInput {
    options?: SearchOptions
}

/** The query, refusing an empty one with the fix (shared by every search surface). */
function requiredQuery(options: SearchOptions): string {
    const query = typeof options.query === 'string' ? options.query.trim() : ''
    if (query === '') {
        throw new Error(
            'kb_search 需要非空的 query。下一步：给出要查的关键词或 id，例如 `{ "query": "AC-003" }`、`{ "query": "发布流程" }`、`{ "query": "登录失败", "kinds": ["docs"] }`。',
        )
    }
    return query
}

/** The `kinds` filter, validated against the known kinds. */
function kindsOption(options: SearchOptions): string[] | undefined {
    if (options.kinds === undefined) return undefined
    if (!Array.isArray(options.kinds)) throw new Error(`kinds 必须是字符串数组。可用值：${KB_KINDS.join('、')}。`)
    const wanted = options.kinds.filter((kind): kind is string => typeof kind === 'string' && kind.trim() !== '').map((kind) => kind.trim())
    const unknown = wanted.filter((kind) => !KB_KINDS.includes(kind as KbKind))
    if (unknown.length > 0) {
        throw new Error(`kinds 里有未知类型：${unknown.join('、')}。可用值：${KB_KINDS.join('、')}。下一步：改用上列类型，或去掉 kinds 查全部来源。`)
    }
    return wanted.length === 0 ? undefined : wanted
}

/** The requested limit, floored and validated (a cap is applied by `searchIndex`). */
function limitOption(options: SearchOptions, config: KnowledgeBaseConfig): number {
    if (options.limit === undefined) return config.search.limit
    if (typeof options.limit !== 'number' || !Number.isFinite(options.limit) || options.limit < 1) {
        throw new Error(
            `limit 必须是不小于 1 的数（当前值 ${JSON.stringify(options.limit)}）。下一步：给一个 1..${config.search.maxLimit} 的整数，或去掉 limit 用默认 ${config.search.limit}。`,
        )
    }
    return Math.floor(options.limit)
}

/** The query and filters, validated BEFORE anything is read or written. */
function searchOptions(options: SearchOptions, config: KnowledgeBaseConfig): { query: string; kinds?: string[]; limit: number } {
    const query = requiredQuery(options)
    const kinds = kindsOption(options)
    const limit = limitOption(options, config)
    if (tokenize(query, config.tokenizer).length === 0 && idLikeTokens(query).length === 0) {
        throw new Error(
            `query 里没有可检索的内容（分词后为空："${query}"）。当前分词设置：CJK bigram ${config.tokenizer.cjkBigrams ? '开' : '关'}、minTokenLength=${config.tokenizer.minTokenLength}，` +
                '标点与长度不足 1 的片段会被丢弃。下一步：换成有实际内容的词或 id（如 "登录"、"AC-003"、"docs/"），或由宿主调低 tokenizer.minTokenLength 后重建索引。',
        )
    }
    return { query, limit, ...(kinds === undefined ? {} : { kinds }) }
}

/**
 * Load the workspace's index and rank one query against it.
 *
 * Refusals are the tool surface's own: a missing/unusable artifact names
 * `kb_index`, an unknown kind names the known ones, a limit below one names the
 * default, and a query with nothing tokenisable explains the tokenizer in force.
 * A stale index is rebuilt before ranking (see `index-view.ts`), and a pre-SQLite
 * artifact is reported as 「索引为旧格式，需重建」 and migrated once; the result
 * says which happened so every surface can print it.
 *
 * The reader is CLOSED before this returns: the hits already carry their chunk
 * rows, and every renderer works from the manifest and the outcome, so a caller
 * cannot hold a database handle open by keeping the result.
 * @param input - workspace, effective configuration, stores, logger, clock and query arguments.
 * @returns the artifact, the ranked outcome, the freshness verdict and the self-heal report.
 */
export function searchWorkspace(input: SearchInput): SearchResult {
    const { cwd, effective, stores } = input
    const config = effective.config
    if (!config.enabled) disabledRefusal('search')
    const options = input.options ?? {}
    const { query, kinds, limit } = searchOptions(options, config)
    const dir = indexDirOf(cwd, config)
    const view = viewOf(input, dir)
    try {
        // The mission filter matches the specification and mission directory by
        // PATH, so it needs this workspace's trail root (namespace-first).
        const trailDir = path.relative(cwd, stores.for(cwd).layout.rootDir).split(path.sep).join('/')
        const outcome = searchIndex({
            reader: view.loaded.reader,
            query,
            limit,
            maxLimit: config.search.maxLimit,
            boosts: config.search.fieldBoosts,
            tokenizer: config.tokenizer,
            ...(kinds === undefined ? {} : { kinds }),
            ...(typeof options.pathPrefix === 'string' && options.pathPrefix.trim() !== '' ? { pathPrefix: options.pathPrefix.trim() } : {}),
            ...(typeof options.missionId === 'string' && options.missionId.trim() !== '' ? { missionId: options.missionId.trim() } : {}),
            trailDir,
        })
        return {
            config,
            loaded: view.loaded,
            outcome,
            freshness: view.freshness,
            ...(view.selfHeal === undefined ? {} : { selfHeal: view.selfHeal }),
            ...(view.staleBefore === undefined ? {} : { staleBefore: view.staleBefore }),
        }
    } finally {
        view.loaded.reader.close()
    }
}
