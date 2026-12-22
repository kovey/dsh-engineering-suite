/**
 * The delivery side of the code-standards gate (`requireStandardsGate`): the
 * three-state rule plus the checks it drives.
 *
 * The rule is deliberately tri-state rather than a boolean default:
 *  - explicit `true`  → require a PASS from the standards gate;
 *  - explicit `false` → the human waived it (recorded, never silent);
 *  - omitted          → auto-require when the repository declares standards.
 *
 * Why auto (a real gateway repository): it had `.dsh/engineering-suite/standards.json`
 * (`maxFileLines: 400`), a 1446-line `internal/server/server.go` and no baseline,
 * yet its host config never set this key. The old boolean default (`false`) let
 * every delivery skip `standards_check` completely. The repository's own
 * declaration is enough to ask for the gate; a host that wants to skip it must
 * say so explicitly.
 *
 * The standards file is located with the SAME rule `dsh-standards-gate` uses,
 * through `dsh-eng-core`'s `projectArtifactOf`: an explicit `standardsFile` in
 * the repository's `.dsh/standards-gate.json`, otherwise
 * `<layout root>/standards.json` (the namespace root when migrated).
 *
 * @module dsh-evidence-gate/standards
 */

import fs from 'node:fs'
import path from 'node:path'
import {
    formatTime,
    loadProjectConfig,
    projectArtifactOf,
    type EvidenceRecord,
    type GateRecord,
    type GitFingerprint,
    type JsonValue,
    type Layout,
    type MissionStore,
} from 'dsh-eng-core'
import type { EvidenceGateConfig } from './config.js'

/** How the delivery checklist treats the standards gate in one workspace. */
export type StandardsMode = 'required' | 'exempt' | 'not-required'

/** The repository's standards declaration as found on disk. */
export interface StandardsDeclaration {
    /** Absolute path (resolved with the standards-gate rule). */
    file: string
    /** Workspace-relative POSIX path, for reports. */
    relative: string
    exists: boolean
}

/** The three-state decision for one workspace. */
export interface StandardsDecision {
    mode: StandardsMode
    /** The requirement came from the repository's declaration, not explicit config. */
    auto: boolean
    declaration: StandardsDeclaration
    /** Note recorded when the config explicitly waived the gate (requireStandardsGate=false). */
    exemptionNote?: string
}

/** One delivery check, structurally identical to `DeliveryCheck`. */
export interface StandardsCheck {
    id: string
    ok: boolean
    label: string
    detail: string
    fix?: string
}

/** Everything the standards checks read. */
export interface StandardsInput {
    store: MissionStore
    missionId: string
    evidence: readonly EvidenceRecord[]
    config: EvidenceGateConfig
    /** Whether the standards plugin is mounted (`tools.get('standards_check')`). */
    mounted: boolean
}

interface DetailInput {
    gate: GateRecord | undefined
    fresh: boolean
    forged: boolean
    newestProofAt: number
    decision: StandardsDecision
    config: EvidenceGateConfig
}

/**
 * Locate the repository's standards file with the standards-gate resolution rule.
 * @param layout - the workspace layout (namespace-first, legacy fallback).
 * @returns the absolute path, relative path and whether it exists.
 */
export function standardsDeclarationOf(layout: Layout): StandardsDeclaration {
    const project = loadProjectConfig<Record<string, unknown>>(layout, 'standards-gate')
    const file = projectArtifactOf(layout, project.value, 'standardsFile', 'standards.json')
    const relative = path.relative(layout.cwd, file).split(path.sep).join('/')
    return { file, relative: relative === '' ? 'standards.json' : relative, exists: fs.existsSync(file) }
}

/**
 * Decide whether this workspace requires the standards gate.
 *
 * Explicit configuration always wins (and `false` is an audited human waiver);
 * when the key is omitted, a declared `standards.json` makes the gate required.
 * @param config - effective evidence-gate configuration.
 * @param layout - the workspace layout.
 */
export function decideStandards(config: EvidenceGateConfig, layout: Layout): StandardsDecision {
    const declaration = standardsDeclarationOf(layout)
    const explicit = config.requireStandardsGate
    if (explicit === false) {
        const where = declaration.exists ? `；仓库仍声明了 ${declaration.relative}` : ''
        return {
            mode: 'exempt',
            auto: false,
            declaration,
            exemptionNote: `requireStandardsGate=false（显式人工豁免）：本轮不要求 standards 门禁 PASS${where}`,
        }
    }
    if (explicit === true) return { mode: 'required', auto: false, declaration }
    if (declaration.exists) return { mode: 'required', auto: true, declaration }
    return { mode: 'not-required', auto: false, declaration }
}

/**
 * Build the delivery checks for the standards axis.
 * @param input - store, mission, evidence, effective config and mount probe.
 * @returns the checks (empty when the gate is not required) and the decision.
 */
export function standardsChecks(input: StandardsInput): { checks: StandardsCheck[]; decision: StandardsDecision } {
    const decision = decideStandards(input.config, input.store.layout)
    if (decision.mode === 'not-required') return { checks: [], decision }
    if (decision.mode === 'exempt') return { checks: [exemptCheck(decision)], decision }
    if (decision.declaration.exists && !input.mounted) {
        return { checks: [unmountedCheck(decision, input.config)], decision }
    }
    return { checks: [requiredCheck(input, decision)], decision }
}

function gateIdOf(row: EvidenceRecord): string | undefined {
    const data = row.data
    if (typeof data !== 'object' || data === null || Array.isArray(data)) return undefined
    const id = (data as Record<string, JsonValue>)['gateId']
    return typeof id === 'string' && id !== '' ? id : undefined
}

function requiredCheck(input: StandardsInput, decision: StandardsDecision): StandardsCheck {
    const { store, missionId, evidence, config } = input
    const gate = store.lastGate(missionId, { source: config.standardsGateSource })
    const proofs = evidence.filter((row) => row.kind === 'command' || row.kind === 'test')
    const newestProofAt = proofs.reduce((newest, row) => (row.recordedAt > newest ? row.recordedAt : newest), 0)
    const fresh = gate !== undefined && (proofs.length === 0 || gate.checkedAt > newestProofAt)
    const ledgerRow = gate === undefined ? undefined : evidence.find((row) => row.kind === 'gate' && gateIdOf(row) === gate.id)
    const forged = gate !== undefined && ledgerRow === undefined
    return {
        id: 'standards',
        ok: gate?.state === 'PASS' && fresh && !forged,
        label: `规范门禁 PASS（source=${config.standardsGateSource}，且晚于最新改动）`,
        detail: standardsDetail({ gate, fresh, forged, newestProofAt, decision, config }),
        fix: '运行 standards_check，然后重跑 quality_gate_run → mission_complete（standards 门禁要覆盖最新证据）',
    }
}

function standardsDetail(input: DetailInput): string {
    const { gate, fresh, forged, newestProofAt, decision, config } = input
    const prefix = decision.auto
        ? `仓库声明了结构规范（${decision.declaration.relative}），requireStandardsGate 未配置 → 自动要求本轮 standards 门禁 PASS。`
        : ''
    if (forged) {
        return `${prefix}gates/${gate?.id}.json 在证据台账里没有对应的 gate 证据行（data.gateId=${gate?.id}）：手工写入的 gates/*.json 视为伪造，拒绝交付`
    }
    if (gate === undefined) {
        return `${prefix}没有任何来自 ${config.standardsGateSource} 的门禁记录：运行 standards_check，然后重跑 quality_gate_run → mission_complete`
    }
    if (gate.state !== 'PASS') return `${prefix}${gate.id} 是 ${gate.state}：${gate.reason}`
    if (!fresh) return `${prefix}${staleDetail(gate, newestProofAt)}`
    return `${prefix}${gate.id} PASS @ ${formatTime(gate.checkedAt)}`
}

function staleDetail(gate: GateRecord, newestProofAt: number): string {
    if (gate.checkedAt === newestProofAt) {
        return `${gate.id} 与最新 command/test 证据记录在同一毫秒（${formatTime(newestProofAt)}）：无法证明它覆盖了该证据，按陈旧处理（fail closed）`
    }
    return `${gate.id} PASS 于 ${formatTime(gate.checkedAt)}，早于最新证据（${formatTime(newestProofAt)}）：这是上一轮代码的结论`
}

function exemptCheck(decision: StandardsDecision): StandardsCheck {
    return {
        id: 'standards',
        ok: true,
        label: '规范门禁（显式 requireStandardsGate=false：人工豁免，已留痕）',
        detail: `${decision.exemptionNote ?? 'requireStandardsGate=false'}；本轮不要求 standards 门禁 PASS，豁免会写成一条 manual 证据并在交付报告中列明（不得静默跳过）`,
    }
}

function unmountedCheck(decision: StandardsDecision, config: EvidenceGateConfig): StandardsCheck {
    return {
        id: 'standards',
        ok: false,
        label: '规范门禁 PASS（仓库声明了结构规范，但 standards 门禁插件未挂载）',
        detail: `仓库声明了结构规范（${decision.declaration.relative}），但 standards 门禁插件未挂载（探测不到 standards_check，source=${config.standardsGateSource}）：挂载 dsh-standards-gate 后运行 standards_check 并重跑 quality_gate_run → mission_complete，或由人在项目配置 .dsh/evidence-gate.json 里显式写 "requireStandardsGate": false 豁免（会记录为人工豁免）。不得静默通过。`,
        fix: '挂载 dsh-standards-gate 后运行 standards_check → quality_gate_run → mission_complete；或由人在项目/宿主配置显式 requireStandardsGate=false 豁免',
    }
}

/**
 * Append the `manual` evidence row that records a human standards exemption.
 * Called by `finalizeDelivery` before the receipt is issued, so the receipt
 * binds the exemption. A no-op unless the decision is `exempt`.
 * @param store - the mission store.
 * @param missionId - mission being delivered.
 * @param decision - the evaluated standards decision.
 * @param git - fingerprint the delivery gate observed, when one exists.
 */
export function recordStandardsExemption(
    store: MissionStore,
    missionId: string,
    decision: StandardsDecision,
    git: GitFingerprint | undefined,
): void {
    if (decision.mode !== 'exempt') return
    const note = decision.exemptionNote ?? 'requireStandardsGate=false（显式人工豁免）：本轮不要求 standards 门禁 PASS'
    store.appendEvidence(missionId, {
        kind: 'manual',
        summary: `规范门禁人工豁免：${note}`,
        recordedBy: 'dsh-evidence-gate',
        ...(git === undefined ? {} : { git }),
        data: {
            note,
            standardsExemption: true,
            requireStandardsGate: false,
            standardsFile: decision.declaration.file,
        },
    })
}
