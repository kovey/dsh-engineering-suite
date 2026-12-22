/**
 * The fail-closed delivery pipeline: `Mission → Evidence → Quality Gate →
 * Receipt` (docs.md §3.5).
 *
 * Everything here is a verdict, never an exception: a delivery either satisfies
 * every check, or it is refused with a concrete Chinese reason and the exact
 * next tool call. The receipt is issued only on the deterministic `PASS` path,
 * and only once — `MissionStore#issueReceipt` writes it with `writeOnce`.
 *
 * @module dsh-evidence-gate/delivery
 */

import {
    formatTime,
    gitFingerprint,
    type EvidenceRecord,
    type GateRecord,
    type GitFingerprint,
    type MissionRecord,
    type MissionStore,
    type Receipt,
} from 'dsh-eng-core'
import type { EvidenceGateConfig } from './config.js'
import { evidenceShortfall } from './evidence.js'
import { cleanTreeChecks, qualityGateChecks } from './gate-checks.js'
import { recordStandardsExemption, standardsChecks, type StandardsDecision } from './standards.js'

/** The issuer recorded on receipts and override rows (equals the plugin name). */
export const ISSUER = 'dsh-evidence-gate'

/** One fail-closed delivery check. */
export interface DeliveryCheck {
    /**
     * Stable id (`mission-state`, `spec`, `gate`, `gate-state`, `gate-scope`,
     * `gate-results`, `gate-ledger`, `gate-stale`, `gate-age`,
     * `required-kinds`, `clean-tree`).
     */
    id: string
    ok: boolean
    /** The rule, in Chinese. */
    label: string
    /** What was actually observed, in Chinese. */
    detail: string
    /** The exact next tool call that repairs a failed check. */
    fix?: string
    /**
     * The check passed but could not actually be verified (today: a non-git
     * workspace has no fingerprint to compare). It never blocks delivery, but
     * every report renders it as `⚠️` and names it as an unverified item — a
     * receipt may never *imply* a verification that did not happen.
     */
    unverified?: boolean
}

/** The evaluated state of one mission's delivery. */
export interface DeliveryEvaluation {
    mission: MissionRecord
    checks: DeliveryCheck[]
    failures: DeliveryCheck[]
    /** Every check passed (before any `force` relaxation). */
    ok: boolean
    evidence: EvidenceRecord[]
    /** The newest gate from `config.gateSource`, when one exists. */
    gate?: GateRecord
    /** Evidence kinds the ledger does not carry yet. */
    missingKinds: string[]
    /** The newest `command`/`test` evidence (the proof the gate must cover). */
    newestProof?: EvidenceRecord
    /** Captured at evaluation time (used by `requireCleanTree`). */
    fingerprint: GitFingerprint
    /** The three-state standards decision (explicit true/false, or auto from standards.json). */
    standards: StandardsDecision
}

/** Result of applying `force` to a failed evaluation. */
export interface ForceRelaxation {
    /** Checks that still block delivery. */
    failures: DeliveryCheck[]
    /** Chinese note to record as a `manual` evidence row when the override is used. */
    overrideNote?: string
    /** Labels of the checks `force` is explicitly not allowed to bypass. */
    refused: string[]
}

/** What `finalizeDelivery` produced. */
export interface DeliveryOutcome {
    receipt: Receipt
    evidenceIds: string[]
    gate?: GateRecord
    overrideNote?: string
}

function newestOf(rows: readonly EvidenceRecord[]): EvidenceRecord | undefined {
    let newest: EvidenceRecord | undefined
    for (const row of rows) {
        if (newest === undefined || row.recordedAt > newest.recordedAt) newest = row
    }
    return newest
}

/** `data.gateId` of a `kind: 'gate'` ledger row, when it carries one. */

/** One ledger row the checklist refused to count, with the reason (Chinese). */
interface ProofRejection {
    row: EvidenceRecord
    reason: string
}

/**
 * Whether one ledger row may *satisfy* a required evidence kind.
 *
 * Presence is not success: see {@link evidenceShortfall} for the exact bar a
 * `command`/`test` row has to clear and why a `manual` claim never counts.
 * @param row - one ledger row.
 * @returns `{ok: true}`, or `{ok: false, reason}` naming exactly what is wrong.
 */
function proofVerdict(row: EvidenceRecord): { ok: true } | { ok: false; reason: string } {
    const reason = evidenceShortfall(row)
    return reason === undefined ? { ok: true } : { ok: false, reason }
}

/**
 * Evaluate every delivery rule against one mission.
 * @param input - store, mission, config, workspace and clock.
 * @returns the checks (ordered: mission state → spec → gate → evidence kinds →
 *   tree) plus the observed gate/evidence facts the reports render.
 */
export function evaluateDelivery(input: {
    store: MissionStore
    mission: MissionRecord
    config: EvidenceGateConfig
    cwd: string
    now?: number
    /** Whether the standards plugin is mounted (`tools.get('standards_check')`). */
    standardsGateMounted?: boolean
}): DeliveryEvaluation {
    const { store, mission, config, cwd } = input
    const now = input.now ?? Date.now()
    const checks: DeliveryCheck[] = []
    const evidence = store.readEvidence(mission.id)
    // The engineering trail (`.dsh`) changes on every tool call, so it is
    // excluded from both sides of the comparison: a receipt must bind the
    // *code* state the gate observed, never the bookkeeping of the gate itself.
    const fingerprint = gitFingerprint(cwd, { excludePaths: [store.layout.rootDir] })

    // 0. A blocked mission is a circuit breaker: no receipt may be issued.
    const blocked = mission.status === 'blocked'
    checks.push({
        id: 'mission-state',
        ok: !blocked,
        label: 'mission 未被熔断阻断（status ≠ blocked）',
        detail: blocked
            ? 'mission 处于 blocked（熔断）状态：交付通道已关闭，先解除阻断或新建 mission，再交付'
            : `mission 状态为 ${mission.status}`,
        fix: 'orchestrate（查看并解除阻断），或 spec_create（新建 mission 重新走流程）',
    })

    // 1. The specification must be approved.
    const spec = mission.spec
    const approvedAt = spec?.approvedAt
    const approved = spec !== undefined && approvedAt !== undefined
    checks.push({
        id: 'spec',
        ok: approved,
        label: '规格已审批（spec.approvedAt 存在）',
        detail:
            spec !== undefined && approvedAt !== undefined
                ? `spec rev ${spec.revision}，${formatTime(approvedAt)} 由 ${spec.approvedBy ?? 'unknown'} 审批`
                : 'mission 没有已审批的规格（未创建，或改写后审批已失效）',
        fix: 'spec_create → spec_approve',
    })

    // 1b. Code standards — a SEPARATE axis from "the commands passed".
    //     Tri-state (see standards.ts): explicit true/false wins; when omitted a
    //     repository that declares standards gets the gate automatically, and a
    //     missing plugin is refused instead of silently passing.
    const standards = standardsChecks({
        store,
        missionId: mission.id,
        evidence,
        config,
        mounted: input.standardsGateMounted ?? true,
    })
    checks.push(...standards.checks)

    // 2. The quality gate: exists, is a PASS, is complete, is genuine, is not
    //    stale, is not too old (see gate-checks.ts).
    const gate = store.lastGate(mission.id, { source: config.gateSource })
    const proofs = evidence.filter((row) => row.kind === 'command' || row.kind === 'test')
    const newestProof = newestOf(proofs)
    checks.push(...qualityGateChecks({ evidence, gate, config, newestProof, now }))

    // 3. Every configured evidence kind must be satisfied by a *successful* row.
    const usableKinds: string[] = []
    const rejections: ProofRejection[] = []
    for (const row of evidence) {
        const verdict = proofVerdict(row)
        if (verdict.ok) {
            if (!usableKinds.includes(row.kind)) usableKinds.push(row.kind)
        } else {
            rejections.push({ row, reason: verdict.reason })
        }
    }
    const missingKinds = config.requiredEvidenceKinds.filter(
        (kind) => !evidence.some((row) => row.kind === kind && proofVerdict(row).ok),
    )
    const offenders = rejections.filter((entry) => config.requiredEvidenceKinds.includes(entry.row.kind))
    const offenderText = offenders.map((entry) => `${entry.row.id} ${entry.reason}`).join('；')
    checks.push({
        id: 'required-kinds',
        ok: missingKinds.length === 0,
        label: `必填证据类型齐全（${config.requiredEvidenceKinds.join(', ') || '未配置'}）`,
        detail:
            missingKinds.length === 0
                ? `台账已有可用证据：${usableKinds.join(', ') || '无'}${
                      rejections.length === 0
                          ? ''
                          : `（另有 ${rejections.length} 条不合格行未计入：${rejections.map((entry) => `${entry.row.id} ${entry.reason}`).join('；')}）`
                  }`
                : `缺少 ${missingKinds.join(', ')}（可用：${usableKinds.join(', ') || '无'}）${
                      offenderText === '' ? '' : `；不合格的台账行：${offenderText}`
                  }`,
        ...(missingKinds.length === 0
            ? {}
            : { fix: `evidence_record（kind=${missingKinds[0]}，需 command + exitCode=0 + 真实输出）` }),
    })

    // 4. The tree must still be the one the gate observed.
    if (config.requireCleanTree) checks.push(...cleanTreeChecks(fingerprint, gate))

    const failures = checks.filter((check) => !check.ok)
    return {
        mission,
        checks,
        failures,
        ok: failures.length === 0,
        evidence,
        ...(gate === undefined ? {} : { gate }),
        missingKinds,
        ...(newestProof === undefined ? {} : { newestProof }),
        fingerprint,
        standards: standards.decision,
    }
}

/**
 * Apply the documented `force` semantics: it downgrades *only* the required
 * evidence kinds check and never the gate, the specification or staleness.
 * @param evaluation - the evaluated delivery.
 * @param force - the tool argument.
 * @returns the failures that still block, plus the note to record when the
 *   override is honoured.
 */
export function relaxForForce(evaluation: DeliveryEvaluation, force: boolean): ForceRelaxation {
    if (!force) return { failures: evaluation.failures, refused: [] }
    const relaxed = evaluation.failures.filter((check) => check.id === 'required-kinds')
    const fatal = evaluation.failures.filter((check) => check.id !== 'required-kinds')
    if (fatal.length > 0) {
        return { failures: evaluation.failures, refused: fatal.map((check) => check.label) }
    }
    if (relaxed.length === 0) {
        return {
            failures: [],
            refused: [],
            overrideNote: 'force=true 已声明人工覆盖，但所有检查均已通过（未放松任何检查）。',
        }
    }
    return {
        failures: [],
        refused: [],
        overrideNote: `force=true 放松了"必填证据类型"检查：缺少 ${evaluation.missingKinds.join(', ')}；规格审批与质量门禁仍然通过。`,
    }
}

/**
 * Issue the receipt, mark the mission delivered, and (when `force` was used)
 * leave a `manual` evidence row explaining the override first, so the receipt
 * binds the override as well.
 * @throws never — `store.issueReceipt` is write-once and idempotent per path.
 */
export function finalizeDelivery(input: {
    store: MissionStore
    mission: MissionRecord
    evaluation: DeliveryEvaluation
    /** Human decision that authorised the delivery, when one was required. */
    approval?: { by: string; source: string; messageId: string }
    /** Workspace root the evaluation ran in (the receipt uses its fingerprint). */
    cwd: string
    overrideNote?: string
}): DeliveryOutcome {
    const { store, mission, evaluation, overrideNote, approval } = input
    if (overrideNote !== undefined) {
        store.appendEvidence(mission.id, {
            kind: 'manual',
            summary: `交付覆盖（force）：${overrideNote}`,
            recordedBy: ISSUER,
            ...(evaluation.gate?.fingerprint === undefined ? {} : { git: evaluation.gate.fingerprint }),
            data: {
                note: overrideNote,
                override: true,
                missingKinds: evaluation.missingKinds,
                gateId: evaluation.gate?.id ?? null,
            },
        })
    }
    // An explicit `requireStandardsGate=false` is a human waiver: record it as
    // evidence before the receipt so the receipt binds it (never silent).
    recordStandardsExemption(store, mission.id, evaluation.standards, evaluation.gate?.fingerprint)
    const evidenceIds = store.readEvidence(mission.id).map((row) => row.id)
    // The receipt binds the fingerprint the gate observed (what was verified);
    // a workspace without a gate observation binds the (trail-excluded)
    // fingerprint captured at evaluation time, and a non-git workspace has no
    // fingerprint to bind at all.
    const git = evaluation.gate?.fingerprint ?? evaluation.fingerprint
    const receipt = store.issueReceipt(mission.id, {
        issuedBy: ISSUER,
        gateId: evaluation.gate?.id ?? '(no-gate)',
        evidenceIds,
        git,
        ...(mission.specDigest === undefined ? {} : { specDigest: mission.specDigest }),
        ...(approval === undefined ? {} : { approval }),
    })
    store.setStatus(mission.id, 'delivered')
    return {
        receipt,
        evidenceIds,
        ...(evaluation.gate === undefined ? {} : { gate: evaluation.gate }),
        ...(overrideNote === undefined ? {} : { overrideNote }),
        ...(approval === undefined ? {} : { approval }),
    }
}
