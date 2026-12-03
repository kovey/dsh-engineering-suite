/**
 * Opening the index for a read, and the ONE automatic rebuild a read may perform.
 *
 * Two reasons make an index unusable for answering, and both are healed the same
 * way — before ranking, so a successful heal means the answer includes the change
 * that triggered it:
 *
 *  - **stale**: the git fingerprint moved since the build (`stalenessOf`);
 *  - **old format**: there is no `kb.db` (a pre-SQLite `chunks.jsonl` +
 *    `postings.json` pair), or the database's `meta.version` is not one this build
 *    speaks. The old artifact cannot be answered from any more, so a read reports
 *    「索引为旧格式，需重建」 and rebuilds it once, through exactly the same
 *    pipeline as `kb_index` (incremental, atomic, one rebuild per cooldown).
 *
 * A CORRUPT database is deliberately NOT rebuilt on a read: it is reported with
 * the fix (`kb_index`) and the read refuses, because silently rewriting an
 * artifact a person may be inspecting is worse than saying it is broken.
 *
 * A failed rebuild keeps the old index (a warned answer beats a tool error) and
 * names the reason — except in the old-format case, where there is no answerable
 * old index to keep, so the reason becomes the error.
 *
 * @module dsh-knowledge-base/index-view
 */

import type { Logger, MissionStoreRegistry } from 'dsh-eng-core'
import { buildIndex, indexDirOf, type BuildResult, type KbManifest, type LoadedIndex } from './index-store.js'
import { openIndex } from './sqlite-reader.js'
import type { IndexReader } from './artifact.js'
import { indexFingerprint } from './fingerprint.js'
import { displayPath, freshnessLines, missingIndexMessage, unusableProblems, type Freshness } from './report.js'
import { claimAutoRebuild, finishAutoRebuild, noteBuildCompleted, type SelfHealInfo } from './freshness.js'
import type { EffectiveConfig, KnowledgeBaseConfig } from './config.js'

/** The refusal every surface shares when the host disabled the plugin. */
export function disabledRefusal(what: 'index' | 'search'): never {
    throw new Error(
        what === 'index'
            ? 'dsh-knowledge-base 已被宿主禁用（enabled=false）：不会索引也不会检索。下一步：由宿主在 profile 行里把 enabled 改回 true（项目级配置只能收紧，不能启用）。'
            : 'dsh-knowledge-base 已被宿主禁用（enabled=false）：没有可检索的索引。下一步：由宿主把 profile 的 enabled 改回 true 并 kb_index。',
    )
}

/** The work of one build: the workspace, its effective configuration and the clock. */
export interface IndexBuildInput {
    cwd: string
    effective: EffectiveConfig
    stores: MissionStoreRegistry
    /** Absent is a diagnostic sink-less build (the auto-rebuild path may have none). */
    logger?: Logger
    now: number
    options?: { force?: boolean; only?: string[] }
}

/** The `only` list, validated against the configured source ids (empty = all). */
export function onlyOption(options: { force?: boolean; only?: string[] }, config: KnowledgeBaseConfig): string[] | undefined {
    const only = Array.isArray(options.only)
        ? options.only.filter((id): id is string => typeof id === 'string' && id.trim() !== '').map((id) => id.trim())
        : undefined
    if (only === undefined || only.length === 0) return undefined
    const known = config.sources.map((source) => source.id)
    const unknown = only.filter((id) => !known.includes(id))
    if (unknown.length > 0) {
        throw new Error(
            `only 里出现了未配置的来源：${unknown.join('、')}。可用来源：${known.join('、')}。` +
                '下一步：改用上列 id，或不带 only 构建完整索引（kb_index 不会把未知来源当成"没问题"跳过）。',
        )
    }
    return only
}

/**
 * Build (or refresh) the index of one workspace.
 * @param input - workspace, effective configuration, stores, clock and options.
 * @returns the finished build (reports and change kind included).
 */
export function buildWorkspaceIndex(input: IndexBuildInput): BuildResult {
    const { cwd, effective, stores, logger, now } = input
    const config = effective.config
    if (!config.enabled) disabledRefusal('index')
    const options = input.options ?? {}
    const only = onlyOption(options, config)
    const result = buildIndex({
        cwd,
        layout: stores.for(cwd).layout,
        config,
        now,
        ...(options.force === true ? { force: true } : {}),
        ...(only === undefined ? {} : { only }),
        ...(logger === undefined ? {} : { logger: logger.for(cwd) }),
    })
    // ANY real build restarts the self-heal cooldown: a search right after a full
    // build has nothing to heal, and must not rebuild again just to learn that.
    noteBuildCompleted(cwd, now)
    return result
}

/** A loaded index that is guaranteed answerable (manifest AND reader present). */
export type UsableIndex = LoadedIndex & { manifest: KbManifest; reader: IndexReader }

/** The context one read needs (workspace + configuration + clock). */
export interface IndexViewInput {
    cwd: string
    effective: EffectiveConfig
    stores: MissionStoreRegistry
    logger?: Logger
    /** Injected clock for the freshness/cooldown decision (defaults to `Date.now`). */
    now?: () => number
}

/** What one read observed about the artifact (and what it did about it). */
export interface IndexView {
    loaded: UsableIndex
    freshness: Freshness
    selfHeal?: SelfHealInfo
    staleBefore?: Freshness
}

/** The old-format verdict: a note, or an answerable index. */
type Opened = { loaded: UsableIndex } | { oldFormat: string }

/**
 * Open the workspace's index, refusing when it cannot be answered from.
 * @param cwd - workspace root (for the report paths).
 * @param dir - absolute index directory.
 */
function openUsable(cwd: string, dir: string): Opened {
    const opened = openIndex(dir)
    if (opened.format === 'old' && opened.manifest !== undefined) {
        opened.reader?.close()
        return { oldFormat: opened.problems.map((problem) => problem.message).join('；') }
    }
    if (opened.manifest === undefined || opened.reader === undefined) throw new Error(missingIndexMessage(dir, cwd, opened))
    if (unusableProblems(opened).length > 0) {
        // An index that opened but cannot be trusted must not keep a handle alive:
        // the caller is about to refuse (or to rebuild over it).
        opened.reader.close()
        throw new Error(missingIndexMessage(dir, cwd, opened))
    }
    return { loaded: { ...opened, manifest: opened.manifest, reader: opened.reader } }
}

/** The ONE automatic rebuild (the `kb_index` pipeline, behind cooldown/exclusivity). */
function autoRebuild(input: { cwd: string; effective: EffectiveConfig; stores: MissionStoreRegistry; logger?: Logger; now: number }): SelfHealInfo {
    const claim = claimAutoRebuild(input.cwd, input.effective.config.freshness.cooldownMs, input.now)
    if (!claim.ok) return { outcome: 'skipped', reason: claim.reason }
    let built: BuildResult
    try {
        built = buildWorkspaceIndex(input)
    } catch (error) {
        const reason = error instanceof Error ? error.message : String(error)
        try {
            input.logger?.for(input.cwd).warn(`kb_search: 索引过期且自动重建失败：${reason}；返回旧索引的结果（可能缺少最近改动）`)
        } catch {
            // A log sink that throws must not turn a readable answer into a tool error.
        }
        return { outcome: 'failed', error: reason }
    } finally {
        finishAutoRebuild(input.cwd, input.now)
    }
    try {
        input.logger?.for(input.cwd).info(`kb_search: 索引过期，已自动重建（${built.manifest.totals.chunks} 块；${built.changeKind}）`)
    } catch {
        // Same for the success line: the answer is what matters.
    }
    return { outcome: 'rebuilt', changeKind: built.changeKind, chunks: built.manifest.totals.chunks }
}

/** The details a reopen needs (kept in one object to stay within the parameter budget). */
interface ViewContext {
    input: IndexViewInput
    dir: string
    /** Display path of the index directory (for the freshness line). */
    ignored: string
}

/** Reopen after a successful rebuild; a failure keeps the index we were answering from. */
function reopen(context: ViewContext, fallback: UsableIndex, outcome: { selfHeal: SelfHealInfo; staleBefore?: Freshness }): IndexView {
    const { input, dir, ignored } = context
    try {
        const opened = openUsable(input.cwd, dir)
        if ('oldFormat' in opened) throw new Error(opened.oldFormat)
        fallback.reader.close()
        const freshness = freshnessLines(opened.loaded.manifest.fingerprint, indexFingerprint(input.cwd, dir), ignored)
        return { loaded: opened.loaded, freshness, ...outcome }
    } catch (error) {
        const reason = error instanceof Error ? error.message : String(error)
        return { loaded: fallback, freshness: outcome.staleBefore ?? { lines: [], stale: false }, selfHeal: { outcome: 'failed', error: `重建后索引仍不可用：${reason}` }, ...(outcome.staleBefore === undefined ? {} : { staleBefore: outcome.staleBefore }) }
    }
}

/**
 * The old-format read: report it, rebuild once, answer from the rebuilt index.
 *
 * There is no answerable old index to fall back to (that is what "old format"
 * means), so a failed or throttled rebuild becomes the error — with the reason and
 * the fix in it — instead of a warning over a half answer.
 */
function migrate(context: ViewContext, reason: string): IndexView {
    const { input, dir, ignored } = context
    const now = (input.now ?? Date.now)()
    const selfHeal = autoRebuild({ cwd: input.cwd, effective: input.effective, stores: input.stores, ...(input.logger === undefined ? {} : { logger: input.logger }), now })
    if (selfHeal.outcome !== 'rebuilt') {
        const detail = selfHeal.outcome === 'skipped' ? (selfHeal.reason ?? '未知原因') : (selfHeal.error ?? '未知原因')
        throw new Error(`${reason}\n自动重建没有完成（${detail}）。下一步：直接运行 kb_index 重建索引（旧格式无法作答）。`)
    }
    const opened = openUsable(input.cwd, dir)
    if ('oldFormat' in opened) throw new Error(`${reason}\n重建后仍是旧格式。下一步：直接运行 kb_index。`)
    const freshness = freshnessLines(opened.loaded.manifest.fingerprint, indexFingerprint(input.cwd, dir), ignored)
    return { loaded: opened.loaded, freshness, selfHeal, staleBefore: { lines: [reason], stale: true } }
}

/**
 * Open the workspace's index for a read, healing it once when it is stale or old.
 *
 * The rebuild happens before ranking, so a successful heal means the answer
 * includes the edit that made the index stale. A failed rebuild keeps the old
 * artifact (a warned answer beats a tool error) and names the reason.
 * @param input - workspace, effective configuration, stores, logger and clock.
 * @param dir - absolute index directory.
 * @returns the answerable index, the freshness verdict and the self-heal record.
 */
export function viewOf(input: IndexViewInput, dir: string): IndexView {
    const context: ViewContext = { input, dir, ignored: displayPath(input.cwd, dir) }
    const opened = openUsable(input.cwd, dir)
    if ('oldFormat' in opened) return migrate(context, opened.oldFormat)
    const initial = opened.loaded
    const staleBefore = freshnessLines(initial.manifest.fingerprint, indexFingerprint(input.cwd, dir), context.ignored)
    if (!staleBefore.stale) return { loaded: initial, freshness: staleBefore }
    const now = (input.now ?? Date.now)()
    const selfHeal = autoRebuild({ cwd: input.cwd, effective: input.effective, stores: input.stores, ...(input.logger === undefined ? {} : { logger: input.logger }), now })
    if (selfHeal.outcome !== 'rebuilt') return { loaded: initial, freshness: staleBefore, selfHeal, staleBefore }
    return reopen(context, initial, { selfHeal, staleBefore })
}

/** The index directory of one workspace (absolute). */
export function indexDirFor(cwd: string, config: KnowledgeBaseConfig): string {
    return indexDirOf(cwd, config)
}
