/**
 * The quality-gate and clean-tree delivery checks, split out of `delivery.ts`
 * so no single `if` block grows past the repository's own structural limits
 * (`standards.json` is measured by the same ratchet that guards this file).
 * Behaviour and messages are identical to the inline checks that preceded it.
 *
 * @module dsh-evidence-gate/gate-checks
 */

import { describeFingerprint, formatTime, type EvidenceRecord, type GateRecord, type GitFingerprint, type JsonValue } from 'dsh-eng-core'
import type { EvidenceGateConfig } from './config.js'

/** Structurally identical to `DeliveryCheck` (kept local to avoid an import cycle). */
export interface GateDeliveryCheck {
    id: string
    ok: boolean
    label: string
    detail: string
    fix?: string
    unverified?: boolean
}

/** Everything the quality-gate checks read. */
export interface GateCheckInput {
    evidence: readonly EvidenceRecord[]
    gate: GateRecord | undefined
    config: EvidenceGateConfig
    newestProof: EvidenceRecord | undefined
    now: number
}

function gateIdOf(row: EvidenceRecord): string | undefined {
    const data = row.data
    if (typeof data !== 'object' || data === null || Array.isArray(data)) return undefined
    const id = (data as Record<string, JsonValue>)['gateId']
    return typeof id === 'string' && id !== '' ? id : undefined
}

/**
 * Build the quality-gate checks: exists, is a PASS, is complete, is genuine,
 * is not stale, is not too old.
 */
export function qualityGateChecks(input: GateCheckInput): GateDeliveryCheck[] {
    if (input.gate === undefined) return [missingGateCheck(input.config)]
    const { gate, config } = input
    const checks: GateDeliveryCheck[] = [presentGateCheck(gate, config)]
    if (config.requireGate) checks.push(stateCheck(gate))
    checks.push(scopeCheck(gate), resultsCheck(gate), ledgerCheck(gate, input.evidence))
    if (config.requireGate) checks.push(...stalenessChecks(gate, config, input.newestProof, input.now))
    return checks
}

function missingGateCheck(config: EvidenceGateConfig): GateDeliveryCheck {
    return {
        id: 'gate',
        ok: !config.requireGate,
        label: config.requireGate
            ? `质量门禁已运行（source=${config.gateSource}）`
            : '质量门禁（requireGate=false：不校验，仍展示最新记录）',
        detail: config.requireGate
            ? `没有任何来自 ${config.gateSource} 的门禁记录：没有确定性裁决就没有交付依据`
            : `没有来自 ${config.gateSource} 的门禁记录（宿主已声明不要求门禁）`,
        fix: 'quality_gate_run',
    }
}

function presentGateCheck(gate: GateRecord, config: EvidenceGateConfig): GateDeliveryCheck {
    return {
        id: 'gate',
        ok: true,
        label: `质量门禁已运行（source=${config.gateSource}）`,
        detail: `${gate.id} @ ${formatTime(gate.checkedAt)}（${gate.results.length} 条命令）`,
        fix: 'quality_gate_run',
    }
}

function stateCheck(gate: GateRecord): GateDeliveryCheck {
    return {
        id: 'gate-state',
        ok: gate.state === 'PASS',
        label: '门禁裁决为 PASS（WARN/BLOCK 不放行）',
        detail: `最新裁决 ${gate.state}：${gate.reason}`,
        fix: 'quality_gate_run（修复后重跑，直到 PASS）',
    }
}

function scopeCheck(gate: GateRecord): GateDeliveryCheck {
    const scope = gate.scope
    const scopeFull = scope !== undefined && scope.full === true
    let scopeDetail: string
    if (scope === undefined) {
        scopeDetail =
            '门禁只覆盖了部分命令（scope.full=false），请重跑完整门禁（该记录没有 scope 字段，旧记录一律不视为“完整覆盖”）'
    } else if (scopeFull) {
        scopeDetail = `门禁执行了全部 ${scope.total} 条宿主命令（${scope.selected.join(', ') || '—'}）`
    } else {
        scopeDetail = `门禁只覆盖了部分命令（scope.full=false），请重跑完整门禁（已执行 ${scope.selected.length}/${scope.total} 条：${scope.selected.join(', ') || '无'}）`
    }
    return {
        id: 'gate-scope',
        ok: scopeFull,
        label: '门禁覆盖了全部宿主命令（gate.scope.full=true）',
        detail: scopeDetail,
        fix: 'quality_gate_run（不加命令过滤，跑完整门禁）',
    }
}

function resultsCheck(gate: GateRecord): GateDeliveryCheck {
    return {
        id: 'gate-results',
        ok: gate.results.length > 0,
        label: '门禁真的执行了命令（gate.results.length > 0）',
        detail:
            gate.results.length > 0
                ? `${gate.results.length} 条命令：${gate.results.map((result) => `${result.id}=${result.exitCode ?? 'null'}`).join(', ')}`
                : '门禁裁决 PASS 但 results 为空：没有验证任何命令的 PASS 不是证据',
        fix: 'quality_gate_run',
    }
}

function ledgerCheck(gate: GateRecord, evidence: readonly EvidenceRecord[]): GateDeliveryCheck {
    const gateRow = evidence.find((row) => row.kind === 'gate' && gateIdOf(row) === gate.id)
    return {
        id: 'gate-ledger',
        ok: gateRow !== undefined,
        label: '门禁裁决在证据台账中有对应记录（kind=gate 且 data.gateId 匹配）',
        detail:
            gateRow === undefined
                ? `gates/${gate.id}.json 在证据台账里没有对应的 gate 证据行（data.gateId=${gate.id}）：手工写入的 gates/*.json 没有质量门禁的落盘记录，视为伪造，拒绝交付`
                : `台账行 ${gateRow.id} 对应 ${gate.id}（${gateRow.recordedBy} @ ${formatTime(gateRow.recordedAt)}）`,
        fix: 'quality_gate_run（让质量门禁自己写裁决记录，不要手工写 gates/*.json）',
    }
}

function stalenessChecks(
    gate: GateRecord,
    config: EvidenceGateConfig,
    newestProof: EvidenceRecord | undefined,
    now: number,
): GateDeliveryCheck[] {
    // `<=`: a gate recorded in the *same millisecond* as the newest proof cannot
    // be shown to have covered it, so the tie is stale (fail closed).
    const tie = newestProof !== undefined && gate.checkedAt === newestProof.recordedAt
    const stale = newestProof !== undefined && gate.checkedAt <= newestProof.recordedAt
    const checks: GateDeliveryCheck[] = [
        {
            id: 'gate-stale',
            ok: !stale,
            label: '门禁不早于最新 command/test 证据（门禁覆盖当前证据）',
            detail:
                newestProof === undefined
                    ? '还没有 command/test 证据，门禁之后没有出现新证据'
                    : tie
                      ? `门禁与最新证据 ${newestProof.id} 记录在同一毫秒（${formatTime(newestProof.recordedAt)}）：无法证明门禁覆盖了该证据，按陈旧处理（fail closed）`
                      : stale
                        ? `门禁 ${formatTime(gate.checkedAt)} 早于最新证据 ${newestProof.id}（${formatTime(newestProof.recordedAt)}）：证据不确定，门禁裁决不再覆盖它`
                        : `门禁 ${formatTime(gate.checkedAt)} 晚于最新证据 ${newestProof.id}（${formatTime(newestProof.recordedAt)}）`,
            fix: 'quality_gate_run（重跑门禁，使其覆盖最新证据）',
        },
    ]
    if (config.maxGateAgeMinutes > 0) {
        const ageMs = now - gate.checkedAt
        const limitMs = config.maxGateAgeMinutes * 60_000
        const tooOld = ageMs > limitMs
        checks.push({
            id: 'gate-age',
            ok: !tooOld,
            label: `门禁年龄未超过 ${config.maxGateAgeMinutes} 分钟（maxGateAgeMinutes）`,
            detail: `门禁运行于 ${formatTime(gate.checkedAt)}（${Math.round(ageMs / 60_000)} 分钟前）`,
            fix: 'quality_gate_run',
        })
    }
    return checks
}

/**
 * Build the clean-tree check: the workspace must still be the state the gate observed.
 */
export function cleanTreeChecks(current: GitFingerprint, gate: GateRecord | undefined): GateDeliveryCheck[] {
    if (gate === undefined) {
        return [
            {
                id: 'clean-tree',
                ok: true,
                unverified: true,
                label: '工作区与门禁观测时的指纹一致（requireCleanTree=true）',
                detail: '无法核对（没有门禁记录可比对）：本次交付不绑定任何门禁观测的工作区状态',
                fix: 'quality_gate_run（先跑门禁，交付才能绑定它观测到的工作区状态）',
            },
        ]
    }
    const verdict = compareTree(current, gate.fingerprint)
    return [
        {
            id: 'clean-tree',
            ok: verdict.ok,
            ...(verdict.unverified === true ? { unverified: true } : {}),
            label: '工作区与门禁观测时的指纹一致（requireCleanTree=true）',
            detail: verdict.detail,
            fix: 'quality_gate_run（清理/提交工作区后重跑门禁）',
        },
    ]
}

/**
 * Whether the current tree is dirtier (or simply different) than the observed one.
 * @returns `ok: false` when the tree changed, `unverified: true` when both
 *   sides are not git repositories (the delivery proceeds, but nothing was
 *   actually compared).
 */
function compareTree(
    current: GitFingerprint,
    observed: GitFingerprint | undefined,
): { ok: boolean; unverified?: boolean; detail: string } {
    if (observed === undefined) {
        return {
            ok: false,
            detail: '门禁记录没有工作区指纹，无法验证工作区是否变更（fail closed）',
        }
    }
    if (!observed.isRepo && !current.isRepo) {
        return {
            ok: true,
            unverified: true,
            detail:
                '无法核对（非 git 工作区）：门禁与当前工作区都不是 git 仓库，本次交付只核对了证据台账与门禁，未核对工作区指纹',
        }
    }
    if (observed.isRepo !== current.isRepo) {
        return {
            ok: false,
            detail: `工作区类型已变化：门禁观测 ${describeFingerprint(observed)}，当前 ${describeFingerprint(current)}`,
        }
    }
    const dirtier = current.changedFiles > observed.changedFiles || current.diffDigest !== observed.diffDigest
    return {
        ok: !dirtier,
        detail: dirtier
            ? `当前 ${describeFingerprint(current)} ≠ 门禁观测 ${describeFingerprint(observed)}`
            : `当前 ${describeFingerprint(current)} 与门禁观测一致`,
    }
}
