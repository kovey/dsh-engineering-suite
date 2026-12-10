/**
 * Stage admission: a gate may not run before the specification is approved.
 *
 * The suite gated only WRITES on `spec.approvedAt` (spec-gate's write guard).
 * Everything that does not write a repository file — `quality_gate_run`,
 * `evidence_record`, `team_delegate`, the deploy and release surfaces — ran
 * before any approval existed. A real mission did exactly that: two passing
 * quality-gate runs at 08:36/08:42, a delegated QA child at 08:42 and an
 * evidence row at 08:50, all before the specification was approved at 09:31.
 * The order is the point: a gate result produced before the thing being gated
 * was approved is not evidence about that approval.
 *
 * This module is the ONE table (a reviewer must be able to read the complete
 * list in a single place; a plugin that kept its own list could widen it), the
 * decision reads the durable mission record, and {@link stageAdmissionRefusal}
 * fails CLOSED: a mission read that throws is a refusal, never permission.
 *
 * Two scoping rules, both deliberate and both conservative:
 *
 *  - The approval requirement applies once the specification FLOW has started
 *    (`mission.spec` is recorded, which is what `spec_create` writes). A bare
 *    mission record — `MissionStore.create()` called directly by an API
 *    embedding or a unit test — has no specification to approve yet, and the
 *    gate keeps its historical behaviour there. The reported defect (a spec
 *    submitted 46 minutes before it was approved) is inside the rule.
 *  - The implement-stage requirement applies to a mission that has entered the
 *    gated pipeline: a recorded specification AND a recorded stage. Role-guard's
 *    split admission owns the stage question for a mission that never submitted
 *    a specification, and a mission with no stage has no "advance to implement"
 *    step to point the caller at (the same convention spec-gate's code-stage
 *    rule uses).
 *
 * An unparseable `mission.json` is not distinguishable from "no mission" through
 * `resolveForAgent` (both are `undefined`); the tools on this list resolve their
 * mission again in their own bodies and refuse when it is missing, so a corrupt
 * record cannot become a silent gate run. What this module adds is the case the
 * tools cannot see: the READ ITSELF fails (a binding whose id escapes the
 * missions directory, a throwing store) — that is a refusal.
 *
 * @module dsh-eng-core/stage-admission
 */

import { MissionStoreRegistry } from './mission.js'
import type { MissionRecord } from './types.js'
import { sessionCwd } from './session.js'
import type { AgentLike } from './session.js'

/**
 * Tools that require an approved specification.
 *
 * Kept sorted so the exact set is reviewable (a test pins it byte for byte).
 * Everything absent from this list is deliberately unaffected: read-only tools
 * (`kb_*`, `*_status`, `audit_report`), specification authoring
 * (`spec_create`, `spec_amend`, `test_design_review`), pipeline control
 * (`orchestrate`), planning/decision ledgers (`plan_*`, `adr_*`), questions
 * (`interaction_*`) and `suite_status` must all stay usable before approval —
 * they are how an approval is reached.
 */
export const SPEC_APPROVED_TOOLS: readonly string[] = [
    'budget_check',
    'contract_check',
    'coverage_check',
    'dependency_audit',
    'deploy_plan',
    'deploy_rollback',
    'deploy_run',
    'deploy_verify',
    'evidence_record',
    'flaky_check',
    'mission_complete',
    'mutation_check',
    'quality_gate_run',
    'release_record',
    'secret_scan',
    'split_plan',
    'team_delegate',
]

/** Tools that additionally require `mission.stage === 'implement'`. */
export const IMPLEMENT_STAGE_TOOLS: readonly string[] = ['team_delegate']

/** The slice of the mission store the decision reads (structurally typed). */
export interface StageAdmissionStore {
    /** The mission the calling agent belongs to, honouring delegation. */
    resolveForAgent(agent: AgentLike | undefined): MissionRecord | undefined
}

/** The store registry: one store per workspace root. */
export interface StageAdmissionStores {
    for(cwd: string): StageAdmissionStore
}

/** Input for {@link resolveStageAdmission}. */
export interface StageAdmissionInput {
    /** Store registry of the workspace being judged. */
    stores: StageAdmissionStores
    /** The model-facing tool name it was registered under. */
    toolName: string
    /** The calling agent (its session header carries cwd and delegation). */
    agent?: AgentLike
    /** Explicit workspace root; defaults to the calling session's `header.cwd`. */
    cwd?: string
}

/** Input for {@link stageAdmissionRefusal} (the guard's fail-closed entry). */
export interface StageAdmissionCall extends Omit<StageAdmissionInput, 'stores'> {
    /** Store registry; omitted = the suite's default layout for this workspace. */
    stores?: StageAdmissionStores
}

/**
 * The registry the tool guard uses when the registration site supplied none.
 *
 * `MissionStoreRegistry` is constructed with the default layout, i.e. the
 * session workspace's `.dsh/engineering-suite` (or `.dsh`) — the same default
 * the plugins' own registries use. A host that overrides `layout.rootDir` per
 * plugin can pass its own registry through {@link stageAdmissionRefusal}.
 */
const DEFAULT_STORES = new MissionStoreRegistry({})

/** Whether the specification flow has started for this mission (`spec_create` ran). */
function specFlowStarted(mission: MissionRecord): boolean {
    return mission.spec !== undefined
}

/** Whether the mission has entered a pipeline stage (`orchestrate` ran). */
function pipelineStarted(mission: MissionRecord): boolean {
    return mission.stage !== undefined && mission.stage !== ''
}

/** The refusal text for "submit the design, then approve the spec". */
export function specNotApprovedRefusal(toolName: string, missionId: string): string {
    return `\`${toolName}\` 需要先有已批准的规格（mission \`${missionId}\` 当前未审批）：先 \`test_design_review\` → \`spec_approve\`，再运行门禁/登记证据/派发或交付。规格批准前只允许澄清需求、写规格、评审测试设计与查询知识库。`
}

/** The refusal text for "this tool only runs in the implement stage". */
export function wrongStageRefusal(toolName: string, missionId: string, stage: string): string {
    return `\`${toolName}\` 只能在 implement 阶段运行（mission \`${missionId}\` 当前阶段：\`${stage}\`；要求阶段：\`implement\`）：先推进流水线到 implement 阶段，再派发子代理。阶段准入是硬约束，子代理的人设与工具白名单由 implement 阶段绑定。`
}

/** The refusal text for "the mission record could not be read" (fail closed). */
export function unreadableMissionRefusal(toolName: string, reason: string): string {
    return `\`${toolName}\` 无法读取 mission 记录（${reason}），按「规格未批准」处理（fail-closed）：修复 mission.json 或重新 spec_create → test_design_review → spec_approve 后再运行。`
}

/** The stage rule, for tools that declare one. */
function stageRefusal(toolName: string, mission: MissionRecord): string | undefined {
    if (!IMPLEMENT_STAGE_TOOLS.includes(toolName)) return undefined
    if (!specFlowStarted(mission) || !pipelineStarted(mission)) return undefined
    if (mission.stage === 'implement') return undefined
    return wrongStageRefusal(toolName, mission.id, mission.stage ?? '')
}

/**
 * Whether one tool may run in the calling agent's mission, and why not.
 *
 * The three answers are "not in the table" (no opinion), "no mission bound"
 * (non-mission surface, historical behaviour) and a refusal sentence. It never
 * throws on an unknown tool name and never reads a mission for a tool outside
 * {@link SPEC_APPROVED_TOOLS}.
 *
 * @param input - stores, tool name, calling agent and optional workspace root.
 * @returns `{ refusal }` when the call must not run; `{}` when it may.
 */
export function resolveStageAdmission(input: StageAdmissionInput): { refusal?: string } {
    if (!SPEC_APPROVED_TOOLS.includes(input.toolName)) return {}
    const store = input.stores.for(input.cwd ?? sessionCwd(input.agent))
    const mission = store.resolveForAgent(input.agent)
    // Unbound = the historical non-mission surface (an API embedding, a chat
    // before `spec_create`, a unit test): only a BOUND mission is judged. A read
    // that THROWS is different, and `stageAdmissionRefusal` refuses it.
    if (mission === undefined) return {}
    if (specFlowStarted(mission) && mission.spec?.approvedAt === undefined) {
        return { refusal: specNotApprovedRefusal(input.toolName, mission.id) }
    }
    const stage = stageRefusal(input.toolName, mission)
    return stage === undefined ? {} : { refusal: stage }
}

/**
 * {@link resolveStageAdmission}, but a failed read is a REFUSAL, never a pass.
 *
 * The admission precondition is a hard constraint: when the mission read throws
 * (a throwing store, a binding whose id escapes the missions directory) the gate
 * must not run, because "we could not check" is not "it was approved". This is
 * the opposite of the chat-authorization seam, whose fail-open protects a local
 * operator from a broken chat service; here the default is to run gates and sign
 * receipts, which is exactly what must not happen unattributed.
 *
 * @param input - tool name, calling agent, optional cwd and store registry.
 * @returns the refusal text, or `undefined` when the call may run.
 */
export function stageAdmissionRefusal(input: StageAdmissionCall): string | undefined {
    if (!SPEC_APPROVED_TOOLS.includes(input.toolName)) return undefined
    try {
        return resolveStageAdmission({
            stores: input.stores ?? DEFAULT_STORES,
            toolName: input.toolName,
            ...(input.agent === undefined ? {} : { agent: input.agent }),
            ...(input.cwd === undefined ? {} : { cwd: input.cwd }),
        }).refusal
    } catch (error) {
        return unreadableMissionRefusal(input.toolName, error instanceof Error ? error.message : String(error))
    }
}
