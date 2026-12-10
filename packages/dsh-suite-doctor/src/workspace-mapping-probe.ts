/**
 * Parse the workspace-mapping projection (`im(workspace).workspaceMapping`).
 *
 * Split out of `probe.ts` because this parser is where the doctor's vocabulary
 * MEETS the runtime's, and that is exactly where the `local` bug happened: the
 * projection reported `policy: 'local'`, this file's predecessor only accepted
 * `refuse` / `host-default`, and the fact silently became "no policy" — which
 * the check then judged as the documented default `refuse`. The self-check
 * reported a REQUIRED failure for a workspace whose approvals were never going
 * to IM at all, contradicting `interaction_status` in the same process.
 *
 * The rules that came out of it:
 *  - the accepted policy list MIRRORS the runtime's (`refuse` / `host-default` /
 *    `local`); a new runtime policy has to be added here too, or the doctor is
 *    behind the process it is checking;
 *  - a value this file does not know is a recorded `problem`, never a silent
 *    drop — "the doctor does not understand the deployment" must be visible;
 *  - everything else stays strict and field by field (`matched` without a
 *    usable `workspace` key is no match at all, never a guess).
 *
 * @module dsh-suite-doctor/workspace-mapping-probe
 */

import type { WorkspaceMappingFact } from './im-approval-contract.js'

/**
 * Every `im.unmappedWorkspace` value the gate can report, most conservative
 * first — a mirror of `dsh-interaction-gate`'s `UNMAPPED_WORKSPACE_POLICIES`
 * (the doctor reads the service structurally and cannot import the runtime).
 */
const WORKSPACE_MAPPING_POLICIES = ['refuse', 'host-default', 'local'] as const

/** The policy union as the fact type spells it. */
type WorkspaceMappingPolicy = NonNullable<WorkspaceMappingFact['policy']>

/** A short, safe preview of an untrusted value (never throws). */
function preview(value: unknown): string {
    try {
        const text = JSON.stringify(value)
        return text === undefined ? String(value) : text.slice(0, 120)
    } catch {
        return '(无法序列化)'
    }
}

/** A finite number field, or `undefined` when absent/unusable. */
function numberField(record: Record<string, unknown>, key: string): number | undefined {
    const value = record[key]
    return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

/** A string field, or `undefined` when absent/unusable. */
function stringField(record: Record<string, unknown>, key: string): string | undefined {
    return typeof record[key] === 'string' ? (record[key] as string) : undefined
}

/** Whether `value` is a policy the doctor understands. */
function isPolicy(value: unknown): value is WorkspaceMappingPolicy {
    return typeof value === 'string' && (WORKSPACE_MAPPING_POLICIES as readonly string[]).includes(value)
}

/**
 * The `policy` field, plus the problem an UNKNOWN value has to leave behind.
 *
 * "Absent" (an older service that does not report a policy) and "present but
 * unreadable" are different facts: the first is judged by the documented
 * default and stays quiet, the second is the doctor falling behind the runtime
 * and must be visible.
 * @param record - the raw projection.
 * @returns the fact's policy (when known) and the problem (when not).
 */
function policyFactOf(record: Record<string, unknown>): { policy?: WorkspaceMappingPolicy; problem?: string } {
    const raw = record['policy']
    if (isPolicy(raw)) return { policy: raw }
    if (raw === undefined) return {}
    return {
        problem:
            `im.unmappedWorkspace 报告了本 doctor 不认识的值 ${preview(raw)}` +
            `（认识：${WORKSPACE_MAPPING_POLICIES.join(' / ')}）：按缺失处理，未映射工作区仍按 refuse 判定——` +
            'doctor 与运行时的策略表不同步，请升级 dsh-suite-doctor',
    }
}

/** One `im.approvals` entry, reduced to the keys a report may show. */
function entryOf(raw: unknown): { index?: number; workspace?: string; chatId?: string } | undefined {
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return undefined
    const candidate = raw as Record<string, unknown>
    const workspace = stringField(candidate, 'workspace')
    if (workspace === undefined) return undefined
    const index = numberField(candidate, 'index')
    const chatId = stringField(candidate, 'chatId')
    return {
        workspace,
        ...(index === undefined ? {} : { index }),
        ...(chatId === undefined ? {} : { chatId }),
    }
}

/** The entry that claimed the workspace, with its approver facts. */
function matchedFactOf(raw: unknown): WorkspaceMappingFact['matched'] {
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return undefined
    const found = entryOf(raw)
    if (found === undefined) return undefined
    const record = raw as Record<string, unknown>
    const approvers = numberField(record, 'approvers')
    return {
        ...found,
        ...(approvers === undefined ? {} : { approvers }),
        ...(typeof record['approversFallback'] === 'boolean' ? { approversFallback: record['approversFallback'] } : {}),
    }
}

/** The entries of equal specificity (the routing refuses to pick one). */
function conflictFactOf(raw: unknown): WorkspaceMappingFact['conflict'] {
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return undefined
    const candidatesRaw = (raw as Record<string, unknown>)['candidates']
    if (!Array.isArray(candidatesRaw)) return undefined
    const candidates = candidatesRaw
        .map(entryOf)
        .filter((candidate): candidate is { index?: number; workspace: string; chatId?: string } => candidate !== undefined)
    return { candidates }
}

/** The projection's own `problems`, plus the unknown-policy one (when any). */
function problemsOf(record: Record<string, unknown>, policyProblem: string | undefined): string[] | undefined {
    const reported = Array.isArray(record['problems'])
        ? record['problems'].filter((item): item is string => typeof item === 'string')
        : undefined
    if (policyProblem === undefined) return reported
    return [...(reported ?? []), policyProblem]
}

/**
 * Parse the workspace-mapping projection (`im(workspace).workspaceMapping`).
 *
 * Structural, field by field, and deliberately strict about the spellings that
 * matter: `policy` must be one of the three values the runtime can report (an
 * unknown one is recorded as a `problem`, and the fact then carries no policy,
 * which the check judges as `refuse`); a `matched` object without a usable
 * `workspace` key is treated as no match at all — "an entry matched, I just
 * cannot say which" would be a claim the report cannot support.
 * @param value - the raw field.
 * @returns the fact, or `undefined` when the field is absent/unusable.
 */
export function parseWorkspaceMapping(value: unknown): WorkspaceMappingFact | undefined {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
    const record = value as Record<string, unknown>
    const { policy, problem: policyProblem } = policyFactOf(record)
    const matched = matchedFactOf(record['matched'])
    const conflict = conflictFactOf(record['conflict'])
    const configured = typeof record['configured'] === 'boolean' ? record['configured'] : undefined
    if (configured === undefined && matched === undefined && conflict === undefined) return undefined
    const declared = numberField(record, 'declared')
    const usable = numberField(record, 'usable')
    const workspace = stringField(record, 'workspace')
    const resolved = stringField(record, 'resolved')
    const realpathProblem = stringField(record, 'realpathProblem')
    const problems = problemsOf(record, policyProblem)
    return {
        ...(configured === undefined ? {} : { configured }),
        ...(declared === undefined ? {} : { declared }),
        ...(usable === undefined ? {} : { usable }),
        ...(policy === undefined ? {} : { policy }),
        ...(workspace === undefined ? {} : { workspace }),
        ...(resolved === undefined ? {} : { resolved }),
        ...(realpathProblem === undefined ? {} : { realpathProblem }),
        ...(matched === undefined ? {} : { matched }),
        ...(conflict === undefined ? {} : { conflict }),
        ...(problems === undefined ? {} : { problems }),
    }
}
