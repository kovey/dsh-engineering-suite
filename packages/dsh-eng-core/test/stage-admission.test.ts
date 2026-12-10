/**
 * TC-5101..TC-5107 + TC-5203..TC-5206: stage admission — a gate cannot run
 * before the spec is approved.
 *
 * TC-5203..TC-5205 are this revision's tightening: a BARE mission (created by
 * `MissionStore.create()`, never through `spec_create`) is not an approved one.
 * An earlier revision only refused a mission with a *recorded but unapproved*
 * spec, so a bare record could still gate, delegate and record evidence; the
 * cases below pin the literal rule. TC-5206 ("an unbound session is admitted")
 * is the case TC-5106 already covers — the same fixture, no second copy.
 *
 * The interesting half of these cases is the NEGATIVE, exactly like the chat
 * authorization suite next door: a refusal must be proven to have stopped the
 * original tool, not merely to have returned a sentence after it ran. Every
 * "refused" case therefore counts the calls the original `execute` received (it
 * must be 0) and every "allowed" case checks the value the original returned.
 *
 * The fixtures are real `MissionStore` records in a throwaway workspace, and the
 * calling agent is a real-shaped session header: the decision reads
 * `agent.session.header.cwd` and the durable session → mission binding, so a
 * fake store or a hand-written "approved" boolean would test nothing.
 *
 * TC-5108 (the full `scripts/verify.sh --quiet` acceptance run) is not a test
 * inside this suite: running the acceptance run from inside it would recurse.
 * Its evidence is the command output recorded for the mission.
 */

import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { MissionStoreRegistry } from '../dist/index.js'
import { fakeAgent } from '../dist/testing.js'
import {
    IMPLEMENT_STAGE_TOOLS,
    SPEC_APPROVED_TOOLS,
    resolveStageAdmission,
    specNotApprovedRefusal,
    stageAdmissionRefusal,
    unreadableMissionRefusal,
    wrongStageRefusal,
} from '../dist/stage-admission.js'
import { guardTool } from '../dist/tool-guard.js'

const UNRESTRICTED = { state: 'unrestricted', reason: 'test: 本地会话' } as const

/** The 17 tool names the specification pins, sorted. */
const EXPECTED_SPEC_APPROVED_TOOLS = [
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

function workspace(): string {
    return fs.mkdtempSync(path.join(os.tmpdir(), 'eng-core-stage-'))
}

/** A tool definition shaped like a `defineTool` result, counting its calls. */
function fixture(name: string): { definition: { name: string; description: string; parameters: object; execute: (...args: unknown[]) => unknown }; calls: unknown[][] } {
    const calls: unknown[][] = []
    return {
        calls,
        definition: {
            name,
            description: `${name} fixture`,
            parameters: { type: 'object', properties: {} },
            execute: (...args: unknown[]) => {
                calls.push(args)
                return `ran:${name}`
            },
        },
    }
}

/** Call a guarded definition the way the host does: arguments, then the execution context. */
function call(guarded: unknown, args: unknown[]): unknown {
    return (guarded as { execute: (...received: unknown[]) => unknown }).execute(...args)
}

/** Guard one fixture tool and run it for one agent. */
function runGuarded(toolName: string, agent: unknown, args: unknown = {}): { result: unknown; calls: unknown[][] } {
    const { definition, calls } = fixture(toolName)
    const guarded = guardTool(definition, { name: toolName, authorization: () => UNRESTRICTED })
    return { result: call(guarded, [args, { agent }]), calls }
}

interface MissionFixture {
    cwd: string
    agent: ReturnType<typeof fakeAgent>
    store: ReturnType<MissionStoreRegistry['for']>
    missionId: string
}

/**
 * A workspace with one mission bound to `session-1`.
 *
 * `submitted` (default) writes the `mission.spec` record exactly as
 * `spec_create` does — the state the real defect ran in — and `approved` adds
 * the human approval. `stage` records the pipeline position.
 */
function missionFixture(options: { approved?: boolean; stage?: string; submitted?: boolean } = {}): MissionFixture {
    const cwd = workspace()
    const agent = fakeAgent(cwd)
    const store = new MissionStoreRegistry().for(cwd)
    const mission = store.create({ title: '阶段准入', cwd, sessionId: 'session-1' })
    store.bindSession('session-1', mission.id)
    const now = Date.now()
    store.update(mission.id, () => ({
        ...(options.submitted === false
            ? {}
            : {
                  spec: {
                      title: '阶段准入',
                      background: '',
                      requirements: [],
                      acceptanceCriteria: [],
                      fileBoundaries: ['src/**'],
                      negativeConstraints: [],
                      revision: 1,
                      createdAt: now,
                      updatedAt: now,
                      ...(options.approved === true ? { approvedAt: now, approvedBy: 'approval' } : {}),
                  },
              }),
        ...(options.stage === undefined ? {} : { stage: options.stage }),
    }))
    return { cwd, agent, store, missionId: mission.id }
}

// --- a bare mission is not an approved one (this revision's tightening) -----

test('TC-5203 a bare mission (never spec_create) refuses quality_gate_run, zero executes', () => {
    const { agent, store, missionId } = missionFixture({ submitted: false })
    assert.equal(store.read(missionId)?.spec, undefined, 'the fixture really is a bare mission')
    const { result, calls } = runGuarded('quality_gate_run', agent, { only: ['test'] })
    assert.equal(result, specNotApprovedRefusal('quality_gate_run', missionId), 'a bare mission is refused by the table, not admitted')
    assert.match(String(result), /需要先有已批准的规格/)
    assert.equal(calls.length, 0, 'the gate runner must never be reached')
})

test('TC-5204 a bare mission refuses team_delegate with the spec refusal, zero delegate calls', () => {
    const { agent, missionId } = missionFixture({ submitted: false })
    const { result, calls } = runGuarded('team_delegate', agent, { role: 'qa', task: '跑验证' })
    assert.equal(result, specNotApprovedRefusal('team_delegate', missionId), 'the spec rule fires before the stage rule: nothing was approved')
    assert.match(String(result), /规格批准前只允许澄清需求/)
    assert.equal(calls.length, 0, 'no child may be started')
})

test('TC-5205 a bare mission refuses evidence_record and writes no evidence row', () => {
    const { agent, store, missionId } = missionFixture({ submitted: false })
    const { result, calls } = runGuarded('evidence_record', agent, { kind: 'command', command: 'node --test', summary: 'x' })
    assert.equal(result, specNotApprovedRefusal('evidence_record', missionId))
    assert.equal(calls.length, 0, 'the evidence writer must never be reached')
    assert.equal(store.readEvidence(missionId).length, 0, 'the ledger stays empty after the refusal')
})

// --- 正向场景 ---------------------------------------------------------------

test('TC-5101 an approved mission in the implement stage lets team_delegate run', () => {
    const { agent } = missionFixture({ approved: true, stage: 'implement' })
    const { result, calls } = runGuarded('team_delegate', agent, { role: 'qa', task: '跑验证' })
    assert.equal(result, 'ran:team_delegate')
    assert.equal(calls.length, 1, 'the original execute runs exactly once')
    assert.deepEqual(calls[0]?.[0], { role: 'qa', task: '跑验证' }, 'the arguments reach the original unchanged')
})

test('TC-5102 an approved mission lets quality_gate_run run', () => {
    const { agent } = missionFixture({ approved: true })
    const { result, calls } = runGuarded('quality_gate_run', agent, { only: ['test'] })
    assert.equal(result, 'ran:quality_gate_run')
    assert.equal(calls.length, 1)
})

// --- 异常场景 ---------------------------------------------------------------

test('TC-5103 a submitted-but-unapproved mission refuses quality_gate_run without running it', () => {
    const { agent, missionId } = missionFixture({ approved: false })
    const { result, calls } = runGuarded('quality_gate_run', agent)
    assert.equal(result, specNotApprovedRefusal('quality_gate_run', missionId), 'the refusal is the table\'s text, not a tool error')
    assert.match(String(result), /test_design_review/)
    assert.match(String(result), /spec_approve/)
    assert.ok(String(result).includes(missionId), 'the refusal names the mission')
    assert.equal(calls.length, 0, 'a refusal must not call the original execute at all')
})

test('TC-5104 an approved mission outside the implement stage refuses team_delegate and names both stages', () => {
    const { agent, missionId } = missionFixture({ approved: true, stage: 'spec-clarify' })
    const { result, calls } = runGuarded('team_delegate', agent, { role: 'qa', task: '跑验证' })
    assert.equal(result, wrongStageRefusal('team_delegate', missionId, 'spec-clarify'))
    assert.match(String(result), /当前阶段：`spec-clarify`/)
    assert.match(String(result), /要求阶段：`implement`/)
    assert.equal(calls.length, 0, 'a stage refusal must not delegate')

    // Every pipeline stage except implement is refused; implement is admitted.
    for (const stage of ['spec-clarify', 'spec-approve', 'split', 'split-review', 'quality-verify', 'delivery']) {
        const other = missionFixture({ approved: true, stage })
        const refused = runGuarded('team_delegate', other.agent)
        assert.match(String(refused.result), /只能在 implement 阶段运行/, `stage ${stage} must be refused`)
        assert.equal(refused.calls.length, 0, `stage ${stage}: the original execute must not run`)
    }
    const implement = missionFixture({ approved: true, stage: 'implement' })
    const admitted = runGuarded('team_delegate', implement.agent)
    assert.equal(admitted.result, 'ran:team_delegate')
    assert.equal(admitted.calls.length, 1)
})

test('TC-5105 an unapproved mission refuses evidence_record and writes no evidence row', () => {
    const { agent, store, missionId } = missionFixture({ approved: false })
    const { result, calls } = runGuarded('evidence_record', agent, { kind: 'command', summary: 'x' })
    assert.equal(result, specNotApprovedRefusal('evidence_record', missionId))
    assert.equal(calls.length, 0, 'the evidence writer must never be reached')
    assert.equal(store.readEvidence(missionId).length, 0, 'no evidence row exists after the refusal')
})

// --- 边界场景 ---------------------------------------------------------------

test('TC-5106 an unbound session is not a mission surface: quality_gate_run is admitted', () => {
    const cwd = workspace()
    const agent = fakeAgent(cwd)
    assert.equal(new MissionStoreRegistry().for(cwd).activeMissionId('session-1'), undefined, 'the fixture really has no mission')
    const { result, calls } = runGuarded('quality_gate_run', agent)
    assert.equal(result, 'ran:quality_gate_run')
    assert.equal(calls.length, 1)
})

test('TC-5107 kb_search and spec_create stay usable on an unapproved mission', () => {
    const { agent } = missionFixture({ approved: false })
    const search = runGuarded('kb_search', agent, { query: 'AC-001' })
    assert.equal(search.result, 'ran:kb_search')
    assert.equal(search.calls.length, 1)

    const create = runGuarded('spec_create', agent, { requirements: ['R-001'] })
    assert.equal(create.result, 'ran:spec_create')
    assert.equal(create.calls.length, 1)
})

// --- the table is the contract ----------------------------------------------

test('the approval table is an exact set: a private addition or removal fails here', () => {
    assert.deepEqual([...SPEC_APPROVED_TOOLS].sort(), EXPECTED_SPEC_APPROVED_TOOLS)
    assert.equal(new Set(SPEC_APPROVED_TOOLS).size, SPEC_APPROVED_TOOLS.length, 'no duplicate entries')
    assert.deepEqual([...IMPLEMENT_STAGE_TOOLS], ['team_delegate'])
    for (const tool of IMPLEMENT_STAGE_TOOLS) {
        assert.ok(SPEC_APPROVED_TOOLS.includes(tool), `${tool} must also require an approved spec`)
    }
})

test('every table tool is refused before approval, with the original execute never called', () => {
    const { agent, missionId } = missionFixture({ approved: false })
    for (const toolName of SPEC_APPROVED_TOOLS) {
        const { result, calls } = runGuarded(toolName, agent)
        assert.equal(result, specNotApprovedRefusal(toolName, missionId), `${toolName} must carry the table's refusal text`)
        assert.equal(calls.length, 0, `${toolName}: a refusal must not run the tool`)
    }
})

test('tools outside the table are unaffected: read-only, spec authoring, pipeline and question surfaces', () => {
    const { agent } = missionFixture({ approved: false })
    const allowed = [
        'kb_search',
        'kb_status',
        'spec_create',
        'spec_amend',
        'spec_status',
        'test_design_review',
        'orchestrate',
        'suite_status',
        'audit_report',
        'standards_status',
        'plan_status',
        'adr_record',
        'interaction_ask',
        'role_list',
        'quality_gate_status',
        'evidence_status',
        'deploy_status',
        'coverage_status',
        'impact_status',
        'release_status',
    ]
    for (const toolName of allowed) {
        assert.equal(SPEC_APPROVED_TOOLS.includes(toolName), false, `${toolName} must not be in the table`)
        const { result, calls } = runGuarded(toolName, agent)
        assert.equal(result, `ran:${toolName}`, `${toolName} must stay usable before approval`)
        assert.equal(calls.length, 1, `${toolName} must actually run`)
    }
})

test('a delegated child inherits its parent mission and is judged by it', () => {
    const { cwd } = missionFixture({ approved: false })
    const child = { id: 'agent-child', session: { id: 'child-1', header: { id: 'child-1', cwd, parentSession: 'session-1', origin: 'subagent', delegationDepth: 1 } } }
    const { result, calls } = runGuarded('quality_gate_run', child)
    assert.match(String(result), /需要先有已批准的规格/)
    assert.equal(calls.length, 0)
})

// --- fail closed ------------------------------------------------------------

test('a throwing mission store is a refusal, never permission (fail closed)', () => {
    const agent = fakeAgent(workspace())
    const stores = {
        for: () => {
            throw new Error('mission 记录读不出来')
        },
    }
    assert.equal(
        stageAdmissionRefusal({ stores, toolName: 'quality_gate_run', agent }),
        unreadableMissionRefusal('quality_gate_run', 'mission 记录读不出来'),
    )
    assert.throws(() => resolveStageAdmission({ stores, toolName: 'quality_gate_run', agent }), /读不出来/, 'the decision itself propagates; the wrapper refuses')
    // A tool outside the table is answered without touching any store.
    assert.deepEqual(resolveStageAdmission({ stores, toolName: 'kb_search', agent }), {})
})

test('a binding that escapes the missions directory fails closed at the guard, zero calls', () => {
    const cwd = workspace()
    const agent = fakeAgent(cwd)
    const stateFile = path.join(cwd, '.dsh', 'state', 'sessions', 'session-1.json')
    fs.mkdirSync(path.dirname(stateFile), { recursive: true })
    fs.writeFileSync(stateFile, JSON.stringify({ sessionId: 'session-1', missionId: '../../escape' }))
    assert.throws(() => new MissionStoreRegistry().for(cwd).resolveForAgent(agent), /unsafe mission id/)
    const { result, calls } = runGuarded('quality_gate_run', agent)
    assert.match(String(result), /无法读取 mission 记录/)
    assert.match(String(result), /fail-closed/)
    assert.equal(calls.length, 0, 'a failed mission read must not run the gate')
})

// --- the optional admission hook can only add refusals ----------------------

test('the admission hook can add a refusal, cannot remove the table\'s, and fails closed when it throws', () => {
    const unbound = fakeAgent(workspace())
    const extra = guardTool(fixture('kb_search').definition, {
        name: 'kb_search',
        authorization: () => UNRESTRICTED,
        admission: () => '额外准入：拒绝',
    })
    assert.equal(call(extra, [{}, { agent: unbound }]), '额外准入：拒绝')

    const draft = missionFixture({ approved: false })
    const addingNothing = guardTool(fixture('quality_gate_run').definition, {
        name: 'quality_gate_run',
        authorization: () => UNRESTRICTED,
        admission: () => undefined,
    })
    assert.equal(
        call(addingNothing, [{}, { agent: draft.agent }]),
        specNotApprovedRefusal('quality_gate_run', draft.missionId),
        'a hook returning undefined cannot turn the table\'s refusal into permission',
    )

    const throwing = guardTool(fixture('kb_search').definition, {
        name: 'kb_search',
        authorization: () => UNRESTRICTED,
        admission: () => {
            throw new Error('准入解析失败')
        },
    })
    assert.equal(call(throwing, [{}, { agent: unbound }]), unreadableMissionRefusal('kb_search', '准入解析失败'))
})
