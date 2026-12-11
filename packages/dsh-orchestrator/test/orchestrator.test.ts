/**
 * dsh-orchestrator tests: the assembly surface, the pipeline contract
 * (docs.md §5), capability probing, the deterministic stage gates, rollback
 * with the iteration circuit breaker, resume/rerun (断点恢复 / 阶段重跑), and
 * the opt-in automatic transition with its role binding (docs.md §4.3).
 */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { MissionStoreRegistry, type GateState, type MissionRecord, type MissionStore } from 'dsh-eng-core'
import { appendDelegation } from 'dsh-eng-core/delegations'
import { createFakeHost, runText, tempWorkspace, type FakeHost } from 'dsh-eng-core/testing'
import { name as scopePluginName } from 'dsh-eng-core/scope'
import { apply, inject, name } from '../dist/index.js'
import { resolveConfig } from '../dist/config.js'
import { dispatchStage } from '../dist/dispatch.js'

/** One steered message, as the harness would receive it from `agent.steer`. */
interface Steered {
    content: { text: string }[]
    source: { kind: string; plugin?: string; summary?: string }
}

/** The six stages of docs.md §5, in order. */
const DEFAULT_IDS = ['spec-clarify', 'test-design-review', 'spec-approve', 'implement', 'quality-verify', 'delivery']

/** The tool each plugin registers, per docs/PLUGIN-CONVENTIONS.md §7. */
const PLUGIN_TOOLS = [
    'spec_create',
    'test_design_review',
    'team_delegate',
    'quality_gate_run',
    'mission_complete',
    'audit_report',
]

/** Every host assembled by this module (see {@link disposeHosts}). */
const hosts: FakeHost[] = []

/** Tear every assembled host down (unregisters tools, sections and effects). */
function disposeHosts(): void {
    for (const fake of hosts.splice(0)) fake.dispose()
}

function stubTools(fake: FakeHost): void {
    for (const tool of PLUGIN_TOOLS) {
        fake.tools.set(tool, { name: tool, description: 'stub', parameters: {}, execute: async () => 'ok' } as never)
    }
}

/**
 * Create a host, assemble the plugin and optionally stub the sibling plugins.
 *
 * `hosts` keeps every host this module assembled so a test that needs an
 * isolated registry can call {@link disposeHosts} — node:test shares one module
 * instance, and a leaked tool registration would make a later test see a plugin
 * that is supposed to be "not mounted".
 */
function host(
    options: {
        cwd?: string
        withPlugins?: boolean
        config?: Record<string, unknown>
        withSubagents?: boolean
        /** Add the 0.2.2-rc.1 `startActivation(spec)` seam (a modern host). */
        withActivation?: boolean
        /** Add the `agentPresets` registry (the only way a restriction travels). */
        withAgentPresets?: boolean
        /** Provider names the fake `subagents.list()` reports. */
        providers?: string[]
        services?: Record<string, unknown>
    } = {},
): FakeHost & { steers: Steered[] } {
    const cwd = options.cwd ?? tempWorkspace('orchestrator-')
    const fake = createFakeHost({
        cwd,
        ...(options.withSubagents === true ? { withSubagents: true } : {}),
        ...(options.withActivation === true ? { withActivation: true } : {}),
        ...(options.withAgentPresets === true ? { withAgentPresets: true } : {}),
        ...(options.providers === undefined ? {} : { providers: options.providers }),
        ...(options.services === undefined ? {} : { services: options.services }),
    })
    hosts.push(fake)
    // The fake agent has no steering channel; collect what the plugin tells the
    // model (the automatic transition must be visible to it).
    const steers: Steered[] = []
    const agent = fake.agent as unknown as { steer: (message: Steered) => void }
    agent.steer = (message: Steered) => steers.push(message)
    apply(fake.ctx as never, { logFile: path.join(cwd, 'orchestrator.log'), ...(options.config ?? {}) })
    // The stub registry rejects duplicate names, so siblings are registered
    // after this plugin's own tool — exactly how a real composition behaves.
    if (options.withPlugins !== false) stubTools(fake)
    return Object.assign(fake, { steers })
}

/** Drive the `agent/turn-stopping` boundary the way the harness does. */
function turnStop(fake: FakeHost, options: { turn?: number; signal?: AbortSignal } = {}): Promise<void> {
    return fake.waterfall(
        'agent/turn-stopping',
        { agent: fake.agent, turn: options.turn ?? 1, signal: options.signal ?? new AbortController().signal },
        () => undefined,
    )
}

/** The texts of every message steered to the model. */
function steerTexts(fake: FakeHost & { steers: Steered[] }): string[] {
    return fake.steers.map((message) => message.content.map((block) => block.text).join('\n'))
}

/**
 * A three-stage pipeline for the automatic-transition tests:
 * `plan` (ungated) → `impl` (gated on the approved spec, auto-advance, role) → `review`.
 */
function autoStages(options: { autoAdvance?: boolean; gate?: unknown; successorPlugins?: string[] } = {}): unknown[] {
    return [
        { id: 'plan', prompt: '写计划', requiredPlugins: [] },
        {
            id: 'impl',
            prompt: '实现',
            requiredPlugins: ['dsh-role-guard'],
            gate: options.gate ?? 'spec-approved',
            role: 'developer',
            ...(options.autoAdvance === false ? {} : { autoAdvance: true }),
            next: 'review',
        },
        { id: 'review', prompt: '审查', requiredPlugins: options.successorPlugins ?? ['dsh-evidence-gate'], gate: 'none' },
    ]
}

/** Put a mission directly on a stage, the way an interrupted run would leave it. */
function parkMission(
    store: MissionStore,
    cwd: string,
    id: string,
    stageId: string,
    options: { approved?: boolean; state?: 'entered' | 'passed' } = {},
): void {
    store.create({ id, title: id, cwd, sessionId: 'session-1' })
    store.bindSession('session-1', id, stageId)
    store.update(id, () => ({ stage: stageId, status: 'implementing' }))
    store.writeStageResult(id, { stageId, attempt: 1, state: options.state ?? 'entered', enteredAt: Date.now() })
    if (options.approved !== false) approveMission(store, id)
}

function storeFor(cwd: string): MissionStore {
    return new MissionStoreRegistry({}).for(cwd)
}

/** Fake the durable facts three of the gates read (spec approval, design, gate). */
function approveMission(store: MissionStore, id: string): void {
    store.update(id, (record) => ({
        status: 'spec-approved',
        spec: {
            title: 'stub',
            background: '',
            requirements: [],
            acceptanceCriteria: [],
            fileBoundaries: [],
            negativeConstraints: [],
            revision: 1,
            createdAt: Date.now(),
            updatedAt: Date.now(),
            approvedAt: Date.now(),
            approvedBy: 'test',
            ...(record.spec ?? {}),
        },
        testDesign: { cases: [], covered: [], uncovered: [], passed: true, reviewedAt: Date.now() },
    }))
}

/** Record a PASS quality gate the way dsh-quality-gate does. */
function recordPassGate(store: MissionStore, id: string): void {
    store.recordGate(id, { source: 'dsh-quality-gate', state: 'PASS', reason: 'stub gate', results: [] })
}

/** Issue a receipt the way dsh-evidence-gate does. */
function issueReceipt(store: MissionStore, id: string): void {
    store.issueReceipt(id, { issuedBy: 'dsh-evidence-gate', gateId: 'GATE-1', evidenceIds: [] })
}

/**
 * Record the delegation a role-bearing stage requires before it can be settled
 * (AC-006 / TC-1552). `team_delegate` writes this row in production; the
 * orchestrator tests never start a child, so they seed it explicitly — the new
 * rule is not relaxed for them.
 */
function delegateStage(cwd: string, missionId: string, stage = 'implement', role = 'developer'): void {
    appendDelegation(cwd, { missionId, role, childSessionId: 'session-child', stage, at: Date.now() })
}

async function orchestrate(fake: FakeHost, args: Record<string, unknown>): Promise<string> {
    const run = await fake.runTool('orchestrate', args)
    assert.equal(run.isError, false, `orchestrate failed: ${String(run.content)}`)
    return runText(run)
}

function stageFile(
    cwd: string,
    missionId: string,
    stageId: string,
): {
    state: string
    attempt: number
    gateState?: string
    next?: string
    role?: string
    difficulty?: string
    route?: { provider?: string; model?: string; reasoningEffort?: string; maxTokens?: number; source: string }
    dispatch?: { runId?: string; stopReason?: string; outputFile?: string; error?: string; role?: string; at: number }
} {
    const file = path.join(cwd, '.dsh', 'missions', missionId, 'stages', `${stageId}.json`)
    assert.equal(fs.existsSync(file), true, `missing stage artifact ${file}`)
    return JSON.parse(fs.readFileSync(file, 'utf8')) as {
        state: string
        attempt: number
        gateState?: string
        role?: string
        difficulty?: string
        route?: { provider?: string; model?: string; reasoningEffort?: string; maxTokens?: number; source: string }
        dispatch?: { runId?: string; stopReason?: string; outputFile?: string; error?: string; role?: string; at: number }
    }
}

/** The `status` table row of one stage (empty when the stage is absent). */
function statusRow(text: string, stageId: string): string {
    return text.split('\n').find((line) => line.startsWith(`${stageId} |`)) ?? ''
}

function missionIdOf(cwd: string): string {
    const dirs = fs.readdirSync(path.join(cwd, '.dsh', 'missions'))
    assert.equal(dirs.length, 1, `expected one mission, got ${dirs.join(', ')}`)
    return dirs[0] ?? ''
}

// --- 1. assembly ----------------------------------------------------------

test('the plugin declares its name and required services', () => {
    assert.equal(name, 'dsh-orchestrator')
    assert.deepEqual(inject, ['tools', 'systemPrompt'])
})

test('apply() registers the single tool and the prompt section, and dispose() leaves nothing behind', () => {
    const fake = host()
    // Exactly one tool of our own: the stubs belong to the sibling plugins.
    assert.deepEqual(
        [...fake.tools.keys()].filter((tool) => tool === 'orchestrate'),
        ['orchestrate'],
    )
    assert.deepEqual(
        fake.sections.map((section) => section.name),
        ['eng:orchestrator'],
    )
    fake.dispose()
    // Only `orchestrate` goes away: the sibling stubs are other plugins'.
    assert.equal(fake.tools.has('orchestrate'), false)
    assert.equal(fake.tools.has('audit_report'), true)
    assert.equal(fake.sections.length, 0)
    assert.equal(fake.effects.length, 0)
})

test('the prompt section describes the pipeline and the rollback/breaker rules', () => {
    const fake = host()
    const text = fake.sectionText('eng:orchestrator')
    for (const id of DEFAULT_IDS) assert.ok(text.includes(id), `section is missing stage ${id}`)
    assert.match(text, /orchestrate/)
    assert.match(text, /插件未挂载时阶段不能进入/)
    assert.match(text, /熔断/)
    assert.match(text, /门禁失败是回退，不是跳过/)
})

test('the prompt section is dropped when disabled', () => {
    const fake = host({ config: { prompt: { enabled: false } } })
    assert.equal(fake.sections.length, 0)
    assert.equal(fake.sectionText('eng:orchestrator'), '')
})

// --- 2. the default pipeline matches docs.md §5 ---------------------------

test('the default pipeline matches docs.md §5 (ids, order, prompts, plugins, gates)', async () => {
    const fake = host({ withPlugins: false })
    const text = await orchestrate(fake, { action: 'stages' })
    const ids = [...text.matchAll(/^\d+\. ([\w-]+) — /gm)].map((match) => match[1])
    assert.deepEqual(ids, DEFAULT_IDS)

    const expected: [string, string[], string][] = [
        ['spec-clarify', ['dsh-spec-gate'], '澄清需求，产出规格草稿'],
        ['test-design-review', ['dsh-test-design-gate'], '评审测试设计，确保覆盖度与可执行性'],
        ['spec-approve', ['dsh-spec-gate'], '审批规格（人工审批门禁）'],
        ['implement', ['dsh-role-guard'], '按规格实现代码'],
        ['quality-verify', ['dsh-quality-gate', 'dsh-evidence-gate'], '执行质量门禁并登记证据'],
        ['delivery', ['dsh-evidence-gate', 'dsh-audit-trail'], '交付审计与回执'],
    ]
    for (const [id, plugins, prompt] of expected) {
        assert.ok(text.includes(`${id} — ${prompt}`), `stage ${id} prompt drifted: ${text}`)
        const block = text.slice(text.indexOf(`${id} —`), text.indexOf(`${id} —`) + 600)
        for (const plugin of plugins) assert.ok(block.includes(plugin), `stage ${id} is missing required plugin ${plugin}`)
    }
    // Gates: entry for spec-approve/test-design-review, exit for quality-verify/delivery.
    assert.match(text, /spec-approve[\s\S]{0,300}规格已审批/)
    assert.match(text, /test-design-review[\s\S]{0,300}测试设计已登记/)
    assert.match(text, /quality-verify[\s\S]{0,400}离开时要求：质量门禁 PASS/)
    assert.match(text, /delivery[\s\S]{0,400}离开时要求：已签发交付回执/)
    // The default rollback chain (§5 "门禁不通过时流程回退到上一合适阶段").
    assert.match(text, /quality-verify[\s\S]{0,400}回退：implement/)
    assert.match(text, /delivery[\s\S]{0,400}回退：quality-verify/)
    assert.match(text, /上限：3 次/)
})

// --- 3. capability probing ------------------------------------------------

test('stages reports every stage with the mounted/missing flag for stubbed probes', async () => {
    const fake = host({ withPlugins: false })
    const empty = await orchestrate(fake, { action: 'stages' })
    assert.match(empty, /dsh-role-guard：未挂载（探测 tool:team_delegate）/)
    assert.match(empty, /dsh-audit-trail：未挂载（探测 tool:audit_report）/)

    stubTools(fake)
    const full = await orchestrate(fake, { action: 'stages' })
    assert.equal(/未挂载/.test(full), false, `every plugin should be mounted: ${full}`)
    for (const tool of PLUGIN_TOOLS) assert.ok(full.includes(`tool:${tool}`), `probe ${tool} is missing`)
})

test('a configured probe override is honoured, and services can be probed instead of tools', async () => {
    const fake = host({ withPlugins: false, config: { probes: { 'dsh-audit-trail': { service: 'auditTrail' } } } })
    const before = await orchestrate(fake, { action: 'stages' })
    assert.match(before, /dsh-audit-trail：未挂载（探测 service:auditTrail）/)
    ;(fake.ctx as { provide: (name: string, value: unknown) => void }).provide('auditTrail', {})
    const after = await orchestrate(fake, { action: 'stages' })
    assert.match(after, /dsh-audit-trail：已挂载（service:auditTrail）/)
})

test('an unusable probe override is ignored instead of disabling the built-in probe', async () => {
    const fake = host({ withPlugins: false, config: { probes: { 'dsh-spec-gate': {} } } })
    const text = await orchestrate(fake, { action: 'stages' })
    // The half-written block must not turn a capability check into "unmounted
    // for an unknown reason": the built-in probe stays in effect.
    assert.match(text, /dsh-spec-gate：未挂载（探测 tool:spec_create）/)
    assert.equal(/未配置探测器/.test(text), false)
})

test('assembly logs the effective probe map so a misconfiguration is visible in the log file', () => {
    const fake = host({ withPlugins: false, config: { probes: { 'dsh-audit-trail': { service: 'auditTrail' } } } })
    const log = fs.readFileSync(path.join(fake.cwd, 'orchestrator.log'), 'utf8')
    assert.match(log, /probes: dsh-role-guard\(team_delegate\), dsh-spec-gate\(spec_create\)/)
    assert.match(log, /dsh-audit-trail\(auditTrail\)/)
    // Both tools are named: `orchestrate` drives the pipeline and `split_plan`
    // (AC-001) is the checked write entry — a plugin that lost one of them must
    // be visible in the log rather than in a missing tool call later.
    assert.match(log, /applied \(tool: orchestrate, split_plan; stages: spec-clarify → test-design-review/)
})

// --- 4. start -------------------------------------------------------------

test('start creates and binds the mission and returns the first stage prompt', async () => {
    const fake = host()
    const text = await orchestrate(fake, { action: 'start', summary: 'add health endpoint' })
    assert.match(text, /已开始/)
    assert.match(text, /阶段：spec-clarify（第 1 次进入/)
    assert.match(text, /任务：澄清需求，产出规格草稿/)
    assert.match(text, /dsh-spec-gate：已挂载/)
    assert.match(text, /下一步：/)

    const id = missionIdOf(fake.cwd)
    const store = storeFor(fake.cwd)
    const mission = store.read(id)
    assert.equal(mission?.stage, 'spec-clarify')
    assert.equal(mission?.status, 'draft')
    assert.equal(store.activeMissionId('session-1'), id)
    const first = stageFile(fake.cwd, id, 'spec-clarify')
    assert.equal(first.state, 'entered')
    assert.equal(first.attempt, 1)
    assert.equal(first.summary, 'add health endpoint')
})

test('start on a started mission does not restart or erase the record', async () => {
    const fake = host()
    await orchestrate(fake, { action: 'start', summary: 'task' })
    const id = missionIdOf(fake.cwd)
    await orchestrate(fake, { action: 'advance' })
    const again = await orchestrate(fake, { action: 'start', summary: 'task' })
    assert.match(again, /已经开始过：阶段 spec-clarify 的最近结果是 passed/)
    assert.match(again, /start 不会清空已落盘的阶段结果/)
    assert.match(again, /action: "resume"/)
    // …and the record is untouched: one entry, still the first attempt.
    const specClarify = stageFile(fake.cwd, id, 'spec-clarify')
    assert.equal(specClarify.state, 'passed')
    assert.equal(specClarify.attempt, 1)
})

// --- 5. advance refuses a missing plugin ----------------------------------

test('advance refuses a stage whose required plugin is missing, naming it and the fix', async () => {
    const cwd = tempWorkspace('orchestrator-missing-')
    const fake = host({ cwd, withPlugins: false })
    fake.tools.set('spec_create', { name: 'spec_create', description: 'stub', parameters: {}, execute: async () => 'ok' } as never)
    const started = await orchestrate(fake, { action: 'start', summary: 'task' })
    assert.match(started, /spec-clarify/)

    // dsh-test-design-gate is not mounted → the next stage cannot be entered.
    const blocked = await orchestrate(fake, { action: 'advance' })
    assert.match(blocked, /阶段 test-design-review 不能进入|阶段 spec-clarify 无法推进/)
    assert.match(blocked, /dsh-test-design-gate/)
    assert.match(blocked, /tool:test_design_review/)
    assert.match(blocked, /dsh\.profile\.bundles/)
    assert.match(blocked, /下一步：/)

    const id = missionIdOf(cwd)
    const specClarify = stageFile(cwd, id, 'spec-clarify')
    assert.equal(specClarify.state, 'entered')
    assert.equal(specClarify.attempt, 1)
    assert.equal(fs.existsSync(path.join(cwd, '.dsh', 'missions', id, 'stages', 'test-design-review.json')), false)

    // The refusal must not have settled the stage, and retrying must not burn
    // attempt counters: the plugin is the only thing that changed.
    const retried = await orchestrate(fake, { action: 'advance' })
    assert.match(retried, /暂不记为 passed/)
    assert.equal(stageFile(cwd, id, 'spec-clarify').attempt, 1)

    // Mount it and the very same advance succeeds.
    fake.tools.set('test_design_review', { name: 'test_design_review', description: 'stub', parameters: {}, execute: async () => 'ok' } as never)
    const advanced = await orchestrate(fake, { action: 'advance' })
    assert.match(advanced, /→ 下一阶段 test-design-review/)
    assert.equal(stageFile(cwd, id, 'spec-clarify').state, 'passed')
    assert.equal(stageFile(cwd, id, 'spec-clarify').attempt, 1)
    assert.equal(stageFile(cwd, id, 'test-design-review').state, 'entered')
})

test('advance refuses an entry gate that is not satisfied, with the concrete missing fact', async () => {
    const fake = host()
    await orchestrate(fake, { action: 'start', summary: 'task' })
    await orchestrate(fake, { action: 'advance' }) // spec-clarify → test-design-review (gate fails)
    const refused = await orchestrate(fake, { action: 'advance' })
    assert.match(refused, /阶段 test-design-review 不能进入：门禁未通过/)
    assert.match(refused, /mission\.testDesign 缺失/)
    assert.match(refused, /test_design_review/)
    const id = missionIdOf(fake.cwd)
    assert.equal(stageFile(fake.cwd, id, 'test-design-review').state, 'entered')
})

// --- 6. the happy path through all six stages -----------------------------

test('the happy path advances through all six stages and persists every stage result', async () => {
    const fake = host()
    await orchestrate(fake, { action: 'start', summary: 'happy path' })
    const id = missionIdOf(fake.cwd)
    const store = storeFor(fake.cwd)
    approveMission(store, id)
    delegateStage(fake.cwd, id)

    for (let index = 0; index < DEFAULT_IDS.length; index += 1) {
        const current = DEFAULT_IDS[index] ?? ''
        // The stage's own exit gate: a fresh PASS quality gate, evidence, receipt.
        if (current === 'quality-verify') {
            await new Promise((resolve) => setTimeout(resolve, 5))
            recordPassGate(store, id)
        }
        if (current === 'delivery') {
            // A receipt must be issued during THIS pass: same-millisecond
            // timestamps count as stale, exactly like the quality gate.
            await new Promise((resolve) => setTimeout(resolve, 5))
            issueReceipt(store, id)
        }
        const text = await orchestrate(fake, { action: 'advance', verdict: 'PASS', summary: `done ${current}` })
        const next = DEFAULT_IDS[index + 1]
        if (next === undefined) {
            assert.match(text, /已是最后一个阶段/)
        } else {
            assert.match(text, new RegExp(`→ 下一阶段 ${next}`))
        }
    }

    for (const stageId of DEFAULT_IDS) {
        const result = stageFile(fake.cwd, id, stageId)
        assert.equal(result.state, 'passed', `${stageId} should be passed`)
        assert.equal(result.attempt, 1, `${stageId} attempt`)
    }
    assert.equal(stageFile(fake.cwd, id, 'spec-clarify').gateState, 'PASS')
    assert.equal(stageFile(fake.cwd, id, 'quality-verify').gateState, 'PASS')
    assert.equal(store.read(id)?.status, 'delivered')
    assert.equal(store.read(id)?.stage, 'delivery')

    const status = await orchestrate(fake, { action: 'status' })
    for (const stageId of DEFAULT_IDS) assert.ok(status.includes(stageId), `status is missing ${stageId}`)
    assert.match(status, /状态：delivered/)
    assert.match(status, /未挂载插件：无/)
    assert.match(status, /下一步：/)
})

// --- 7. the quality-verify exit gate rolls back ---------------------------

test('quality-verify with a missing/BLOCK gate rolls back to implement instead of advancing', async () => {
    const fake = host()
    await orchestrate(fake, { action: 'start', summary: 'rollback' })
    const id = missionIdOf(fake.cwd)
    const store = storeFor(fake.cwd)
    approveMission(store, id)
    delegateStage(fake.cwd, id)
    for (const stageId of ['test-design-review', 'spec-approve', 'implement', 'quality-verify']) {
        await orchestrate(fake, { action: 'advance', verdict: 'PASS' })
        assert.ok(stageId.length > 0)
    }
    assert.equal(store.read(id)?.stage, 'quality-verify')

    const text = await orchestrate(fake, { action: 'advance', verdict: 'BLOCK', summary: '门禁没过' })
    assert.match(text, /阶段 quality-verify 未通过/)
    assert.match(text, /回退目标：implement（onFail）/)
    assert.match(text, /回退：阶段 quality-verify 门禁未通过/)
    assert.match(text, /阶段：implement（第 2 次进入/)

    const failed = stageFile(fake.cwd, id, 'quality-verify')
    assert.equal(failed.state, 'failed')
    assert.equal(failed.attempt, 1)
    assert.equal(failed.gateState, 'BLOCK')
    assert.equal(store.read(id)?.stage, 'implement')
    assert.equal(stageFile(fake.cwd, id, 'implement').attempt, 2)
    assert.equal(store.read(id)?.status, 'implementing')
})

test('a PASS gate recorded before the stage was entered does not let it advance', async () => {
    const fake = host()
    await orchestrate(fake, { action: 'start', summary: 'stale gate' })
    const id = missionIdOf(fake.cwd)
    const store = storeFor(fake.cwd)
    approveMission(store, id)
    delegateStage(fake.cwd, id)
    recordPassGate(store, id) // stale: recorded before quality-verify is entered
    for (let index = 0; index < 4; index += 1) await orchestrate(fake, { action: 'advance' })
    assert.equal(store.read(id)?.stage, 'quality-verify')

    const text = await orchestrate(fake, { action: 'advance' })
    assert.match(text, /不晚于本阶段进入时间/)
    assert.equal(store.read(id)?.stage, 'implement', 'the stale gate must roll the run back')
    assert.match(text, /回退目标：implement/)
    assert.equal(stageFile(fake.cwd, id, 'quality-verify').state, 'failed')

    // Back into quality-verify (implement passes), then a PASS gate recorded
    // strictly after that entry: only then may the run leave the stage.
    await orchestrate(fake, { action: 'advance' })
    assert.equal(store.read(id)?.stage, 'quality-verify')
    await new Promise((resolve) => setTimeout(resolve, 5))
    recordPassGate(store, id)
    const advanced = await orchestrate(fake, { action: 'advance' })
    assert.match(advanced, /→ 下一阶段 delivery/)
})

// --- 8. the iteration circuit breaker -------------------------------------

test('the circuit breaker blocks the mission after maxAttempts failures', async () => {
    const fake = host({ config: { defaultMaxAttempts: 2 } })
    await orchestrate(fake, { action: 'start', summary: 'breaker' })
    const id = missionIdOf(fake.cwd)
    const store = storeFor(fake.cwd)
    approveMission(store, id)
    delegateStage(fake.cwd, id)
    // spec-clarify → test-design-review → spec-approve → implement → quality-verify
    for (let index = 0; index < 4; index += 1) await orchestrate(fake, { action: 'advance' })
    assert.equal(store.read(id)?.stage, 'quality-verify')

    let text = ''
    for (let round = 0; round < 6; round += 1) {
        text = await orchestrate(fake, { action: 'advance' })
        if (store.read(id)?.status === 'blocked') break
    }
    assert.match(text, /熔断（迭代上限）/)
    assert.match(text, /implement/)
    assert.match(text, /maxAttempts=2/)
    assert.match(text, /需要人工介入后才能继续/)
    assert.match(text, /orchestrate\(\{ action: "rerun", stageId: "implement" \}\)/)

    assert.equal(store.read(id)?.status, 'blocked')
    // No further rollback happened: implement stopped at its budget.
    assert.equal(stageFile(fake.cwd, id, 'implement').attempt, 2)
    assert.equal(stageFile(fake.cwd, id, 'quality-verify').state, 'failed')

    // The breaker is idempotent: a repeated advance does not loop or grow. The
    // latch refuses before any further state movement.
    const again = await orchestrate(fake, { action: 'advance' })
    assert.match(again, /熔断状态（blocked）/)
    assert.match(again, /unblock/)
    assert.equal(stageFile(fake.cwd, id, 'implement').attempt, 2)
    assert.equal(stageFile(fake.cwd, id, 'quality-verify').attempt, 2)

    // The latch holds for resume/rerun too, until a human releases it.
    const resumed = await orchestrate(fake, { action: 'resume' })
    assert.match(resumed, /熔断状态（blocked）/)
    const released = await orchestrate(fake, { action: 'unblock', summary: '根因已修复，人工放行' })
    assert.match(released, /熔断已解除/)
    assert.equal(store.read(id)?.status, 'spec-approved')
    assert.ok(store.readEvidence(id).some((row) => row.kind === 'manual' && /解除熔断/.test(row.summary)))
    const after = await orchestrate(fake, { action: 'resume' })
    assert.match(after, /quality-verify/)
})

// --- 9. resume and rerun --------------------------------------------------

test('resume re-enters the persisted mission.stage without resetting attempts', async () => {
    const fake = host()
    await orchestrate(fake, { action: 'start', summary: 'resume' })
    const id = missionIdOf(fake.cwd)
    const store = storeFor(fake.cwd)
    approveMission(store, id)
    await orchestrate(fake, { action: 'advance' }) // → test-design-review
    await orchestrate(fake, { action: 'advance' }) // → spec-approve
    assert.equal(store.read(id)?.stage, 'spec-approve')

    const before = stageFile(fake.cwd, id, 'spec-approve')
    const text = await orchestrate(fake, { action: 'resume' })
    assert.match(text, /断点恢复：mission /)
    assert.match(text, /上次停在阶段 spec-approve/)
    assert.match(text, /不会重置尝试计数/)
    assert.match(text, /阶段：spec-approve（第 1 次进入/)
    assert.match(text, /下一步：/)
    const after = stageFile(fake.cwd, id, 'spec-approve')
    assert.equal(after.state, 'entered')
    assert.equal(after.attempt, before.attempt)
    assert.equal(after.enteredAt, before.enteredAt, 'resume keeps the original entry time')
    assert.equal(store.read(id)?.stage, 'spec-approve')
})

test('resume reports the missing plugin instead of entering the stage', async () => {
    const cwd = tempWorkspace('orchestrator-resume-')
    const fake = host({ cwd })
    await orchestrate(fake, { action: 'start', summary: 'resume' })
    const id = missionIdOf(cwd)
    const store = storeFor(cwd)
    approveMission(store, id)
    await orchestrate(fake, { action: 'advance' }) // → test-design-review
    await orchestrate(fake, { action: 'advance' }) // → spec-approve
    // Persist "the mission crashed while sitting on implement".
    store.writeStageResult(id, { stageId: 'implement', attempt: 1, state: 'entered', enteredAt: Date.now() })
    store.update(id, () => ({ stage: 'implement' }))
    fake.tools.delete('team_delegate')

    const text = await orchestrate(fake, { action: 'resume' })
    assert.match(text, /断点恢复/)
    assert.match(text, /阶段 implement 不能进入：所需插件未挂载/)
    assert.match(text, /dsh-role-guard/)
    assert.match(text, /tool:team_delegate/)
    assert.equal(store.read(id)?.stage, 'implement')
})

test('rerun increments the attempt counter and stops at the budget', async () => {
    const fake = host({ config: { defaultMaxAttempts: 2 } })
    await orchestrate(fake, { action: 'start', summary: 'rerun' })
    const id = missionIdOf(fake.cwd)
    const store = storeFor(fake.cwd)

    const first = await orchestrate(fake, { action: 'rerun', stageId: 'spec-clarify' })
    assert.match(first, /重跑阶段 spec-clarify（第 2 次，上限 2 次）/)
    assert.equal(stageFile(fake.cwd, id, 'spec-clarify').attempt, 2)

    const broken = await orchestrate(fake, { action: 'rerun', stageId: 'spec-clarify' })
    assert.match(broken, /熔断（迭代上限）/)
    assert.match(broken, /上限 maxAttempts=2/)
    assert.equal(store.read(id)?.status, 'blocked')
    assert.equal(stageFile(fake.cwd, id, 'spec-clarify').attempt, 2)
})

test('rerun/advance on an unknown stage id reports the next action instead of throwing', async () => {
    const fake = host()
    await orchestrate(fake, { action: 'start', summary: 'unknown' })
    const rerun = await orchestrate(fake, { action: 'rerun', stageId: 'nope' })
    assert.match(rerun, /找不到要重跑的阶段/)
    assert.match(rerun, /下一步：调用 orchestrate\(\{ action: "status" \}\)/)
})

// --- 10. invalid configuration falls back to the default ------------------

test('an invalid user stages config falls back to the default pipeline', async () => {
    const fake = host({
        config: {
            stages: [
                { id: 'a', prompt: '阶段A', requiredPlugins: [] },
                { id: 'a', prompt: '重复 id', requiredPlugins: [], next: 'ghost', maxAttempts: 0 },
            ],
        },
    })
    const text = await orchestrate(fake, { action: 'stages' })
    const ids = [...text.matchAll(/^\d+\. ([\w-]+) — /gm)].map((match) => match[1])
    assert.deepEqual(ids, DEFAULT_IDS)

    // …and a valid custom pipeline is used as-is.
    const custom = host({
        config: {
            stages: [
                { id: 'plan', prompt: '写计划', requiredPlugins: [] },
                { id: 'build', prompt: '写代码', requiredPlugins: [], gate: 'none', maxAttempts: 5 },
            ],
        },
    })
    const customText = await orchestrate(custom, { action: 'stages' })
    const customIds = [...customText.matchAll(/^\d+\. ([\w-]+) — /gm)].map((match) => match[1])
    assert.deepEqual(customIds, ['plan', 'build'])
    assert.match(customText, /回退：plan/)
    assert.match(customText, /上限：5 次/)
})

test('a broken stages array (not an array / empty / non-object entries) falls back too', async () => {
    for (const stages of ['nope', 42, [], [{ id: '' }], [null]]) {
        const fake = host({ config: { stages } })
        const text = await orchestrate(fake, { action: 'stages' })
        const ids = [...text.matchAll(/^\d+\. ([\w-]+) — /gm)].map((match) => match[1])
        assert.deepEqual(ids, DEFAULT_IDS, `stages=${JSON.stringify(stages)} should fall back`)
    }
})

// --- 11. mission resolution ----------------------------------------------

test('missionId resolution prefers the explicit id, then the session binding', async () => {
    const fake = host()
    await orchestrate(fake, { action: 'start', summary: 'mission one' })
    const one = missionIdOf(fake.cwd)
    const store = storeFor(fake.cwd)
    store.create({ id: 'explicit-two', title: 'mission two', cwd: fake.cwd })

    assert.match(await orchestrate(fake, { action: 'status', missionId: 'explicit-two' }), /mission：explicit-two/)
    assert.match(await orchestrate(fake, { action: 'status' }), new RegExp(`mission：${one}`))

    // …and an unknown explicit id is reported instead of silently re-resolving.
    assert.match(await orchestrate(fake, { action: 'status', missionId: 'ghost' }), /当前工作区没有 mission/)
})

test('an unknown explicit missionId on advance is reported without touching the state', async () => {
    const fake = host()
    await orchestrate(fake, { action: 'start', summary: 'mission one' })
    const id = missionIdOf(fake.cwd)
    const text = await orchestrate(fake, { action: 'advance', missionId: 'ghost' })
    assert.match(text, /当前工作区没有 mission/)
    assert.match(text, /下一步：/)
    assert.equal(stageFile(fake.cwd, id, 'spec-clarify').state, 'entered')
})

test('the tool schema rejects an out-of-contract call before the handler runs', async () => {
    const fake = host()
    const unknownAction = await fake.runTool('orchestrate', { action: 'nonsense' })
    assert.equal(unknownAction.isError, true)
    // The action enum is an exact set on purpose (the schema refuses an
    // out-of-contract call before the handler runs). Adding `metrics` to the
    // surface legitimately extends this list — updated here, not silently.
    assert.match(String(unknownAction.content), /must be one of \["start","status","advance","rerun","resume","stages","retro","unblock","stop","metrics"\]/)

    const missingAction = await fake.runTool('orchestrate', {})
    assert.equal(missingAction.isError, true)
    assert.match(String(missingAction.content), /missing required property "action"/)

    const badVerdict = await fake.runTool('orchestrate', { action: 'status', verdict: 'MAYBE' })
    assert.equal(badVerdict.isError, true)
    assert.match(String(badVerdict.content), /verdict/)
})

test('a failing store never breaks the tool (fail closed, not crash)', async () => {
    const fake = host()
    // A corrupt stage artifact reads as "no result" instead of throwing.
    await orchestrate(fake, { action: 'start', summary: 'corrupt' })
    const id = missionIdOf(fake.cwd)
    fs.writeFileSync(path.join(fake.cwd, '.dsh', 'missions', id, 'stages', 'spec-clarify.json'), '{not json')
    const text = await orchestrate(fake, { action: 'status' })
    assert.match(text, /spec-clarify/)
    assert.match(text, /下一步：/)
})

test('a WARN verdict becomes a declarative conditional edge when the host allows it', async () => {
    // docs.md §3.4: 只有非必需命令失败 = WARN，可以带风险交付。The host expresses that
    // policy declaratively; the default stays fail-closed (pass-only).
    disposeHosts()
    const cwd = tempWorkspace('orchestrator-edge-')
    const stages = (verdict?: 'pass-only' | 'pass-or-warn'): unknown[] => [
        { id: 'impl', prompt: '实现', requiredPlugins: ['dsh-role-guard'], next: 'quality' },
        {
            id: 'quality',
            prompt: '验证',
            requiredPlugins: ['dsh-quality-gate'],
            gate: verdict === undefined ? { kind: 'quality-pass' } : { kind: 'quality-pass', verdict },
            onFail: 'impl',
            next: 'delivery',
        },
        { id: 'delivery', prompt: '交付', requiredPlugins: ['dsh-evidence-gate'], gate: { kind: 'receipt' } },
    ]

    // Default (pass-only): WARN rolls back instead of advancing.
    const strict = host({ cwd, config: { stages: stages() } })
    const strictStore = storeFor(cwd)
    await orchestrate(strict, { action: 'start' })
    const strictId = missionIdOf(cwd)
    await orchestrate(strict, { action: 'advance', verdict: 'PASS' })
    assert.equal(missionIdOf(cwd), strictId)
    await new Promise((resolve) => setTimeout(resolve, 5))
    strictStore.recordGate(strictId, { source: 'dsh-quality-gate', state: 'WARN', reason: 'lint failed', results: [] })
    const strictResult = await orchestrate(strict, { action: 'advance', verdict: 'PASS' })
    assert.match(strictResult, /回退|impl/)
    assert.equal(stageFile(cwd, strictId, 'quality').state, 'failed')

    // Declared edge (pass-or-warn): the same WARN leaves the stage.
    disposeHosts()
    const relaxedCwd = tempWorkspace('orchestrator-edge2-')
    const relaxed = host({ cwd: relaxedCwd, config: { stages: stages('pass-or-warn') } })
    const relaxedStore = storeFor(relaxedCwd)
    await orchestrate(relaxed, { action: 'start' })
    const relaxedId = missionIdOf(relaxedCwd)
    await orchestrate(relaxed, { action: 'advance', verdict: 'PASS' })
    // `<= enteredAt` counts as stale by design, so the gate must land in a later
    // millisecond than the stage entry — otherwise this test is a coin flip.
    await new Promise((resolve) => setTimeout(resolve, 5))
    relaxedStore.recordGate(relaxedId, { source: 'dsh-quality-gate', state: 'WARN', reason: 'lint failed', results: [] })
    const advanced = await orchestrate(relaxed, { action: 'advance', verdict: 'PASS' })
    assert.match(advanced, /delivery/)
    const settled = stageFile(relaxedCwd, relaxedId, 'quality')
    assert.equal(settled.state, 'passed')
    assert.equal(settled.gateState, 'WARN')
})

test('the retrospective folds the rework facts and lands in the cross-run ledger', async () => {
    disposeHosts()
    const cwd = tempWorkspace('orchestrator-retro-')
    const fake = host({ cwd })
    const store = storeFor(cwd)
    await orchestrate(fake, { action: 'start' })
    const id = missionIdOf(cwd)

    // A mission that needed rework: gate BLOCK then PASS, one rollback.
    store.recordGate(id, { source: 'dsh-quality-gate', state: 'BLOCK', reason: 'test failed', results: [{ id: 'test', name: 'test', command: 'x', required: true, exitCode: 1, signal: null, durationMs: 1, timedOut: false, output: 'boom', outputDigest: 'd1' }] })
    store.recordGate(id, { source: 'dsh-quality-gate', state: 'PASS', reason: 'ok', results: [] })
    store.appendEvidence(id, { kind: 'test', summary: 'tests', recordedBy: 'tester' })

    const report = await orchestrate(fake, { action: 'retro' })
    assert.match(report, /复盘/)
    assert.match(report, /门禁：PASS 1 \/ WARN 0 \/ BLOCK 1/)
    assert.match(report, /test×1/)
    assert.match(report, /memory_save/)

    const retro = JSON.parse(fs.readFileSync(path.join(cwd, '.dsh', 'missions', id, 'retrospective.json'), 'utf8'))
    assert.equal(retro.gates.block, 1)
    assert.deepEqual(retro.failingCommands, [{ id: 'test', count: 1 }])
    assert.ok(Array.isArray(retro.lessons) && retro.lessons.length > 0)
    assert.match(String(retro.lessons.join('\n')), /门禁阻断/)
    assert.equal(fs.existsSync(path.join(cwd, '.dsh', 'missions', id, 'retrospective.md')), true)
    const ledger = fs.readFileSync(path.join(cwd, '.dsh', 'retrospectives.jsonl'), 'utf8').trim().split('\n')
    assert.equal(ledger.length, 1)
    assert.equal(JSON.parse(ledger[0] ?? '{}').missionId, id)

    // Running it again appends another ledger row (append-only, cross-run).
    await orchestrate(fake, { action: 'retro' })
    assert.equal(fs.readFileSync(path.join(cwd, '.dsh', 'retrospectives.jsonl'), 'utf8').trim().split('\n').length, 2)
})

test('advance can only settle the stage the mission is in (regression)', async () => {
    const fake = host()
    await orchestrate(fake, { action: 'start', summary: 'skip guard' })
    const id = missionIdOf(fake.cwd)
    const store = storeFor(fake.cwd)
    approveMission(store, id)

    // Jump straight to delivery: the old behaviour settled stages that were
    // never entered and skipped their gates.
    const jumped = await orchestrate(fake, { action: 'advance', stageId: 'delivery', verdict: 'PASS' })
    assert.match(jumped, /advance 只能结算当前阶段/)
    assert.match(jumped, /rerun/)
    assert.equal(fs.existsSync(path.join(fake.cwd, '.dsh', 'missions', id, 'stages', 'delivery.json')), false)

    // The current stage still advances normally.
    const normal = await orchestrate(fake, { action: 'advance', stageId: 'spec-clarify' })
    assert.match(normal, /test-design-review/)
})

test('a receipt from an earlier round cannot stamp the current one (regression)', async () => {
    const fake = host()
    await orchestrate(fake, { action: 'start', summary: 'stale receipt' })
    const id = missionIdOf(fake.cwd)
    const store = storeFor(fake.cwd)
    approveMission(store, id)
    delegateStage(fake.cwd, id)
    // Reach the verification stage, record a passing gate and issue a receipt
    // BEFORE the delivery stage is entered: that receipt belongs to an earlier
    // round and must not stamp this one. (The setup used to deliver first and
    // then `rerun` implement — a delivered mission is now refused by every
    // pipeline action, so the stale receipt is seeded without re-opening it.)
    for (let index = 0; index < 4; index += 1) await orchestrate(fake, { action: 'advance' })
    await new Promise((resolve) => setTimeout(resolve, 5))
    recordPassGate(store, id)
    issueReceipt(store, id)
    const enteredDelivery = await orchestrate(fake, { action: 'advance' })
    assert.match(enteredDelivery, /delivery/)
    const stale = await orchestrate(fake, { action: 'advance' })
    assert.match(stale, /这是上一轮的回执/)
    assert.equal(stageFile(fake.cwd, id, 'delivery').state, 'failed')
})

test('the cross-run ledger is fed back when the next mission starts (regression)', async () => {
    disposeHosts()
    const cwd = tempWorkspace('orchestrator-history-')
    const fake = host({ cwd })
    const store = storeFor(cwd)

    // First mission: one BLOCK, one rollback, then a retrospective.
    await orchestrate(fake, { action: 'start', summary: 'first' })
    const first = missionIdOf(cwd)
    store.recordGate(first, { source: 'dsh-quality-gate', state: 'BLOCK', reason: 'test failed', results: [] })
    store.writeStageResult(first, { stageId: 'quality-verify', attempt: 1, state: 'failed', enteredAt: Date.now(), settledAt: Date.now(), gateState: 'BLOCK', next: 'implement' })
    await orchestrate(fake, { action: 'retro' })

    // The retrospective sees the rollback (and would see a breaker row too).
    const retro = JSON.parse(fs.readFileSync(path.join(cwd, '.dsh', 'missions', first, 'retrospective.json'), 'utf8'))
    assert.deepEqual(retro.rollbacks, [{ stage: 'quality-verify', to: 'implement', count: 1 }])

    // A second mission in the same workspace is greeted with the pattern.
    disposeHosts()
    const second = host({ cwd })
    second.stores = undefined as never
    const started = runText(await second.runTool('orchestrate', { action: 'start', summary: 'second' }))
    assert.match(started, /历史返工模式/)
    assert.match(started, /BLOCK 1 次/)
    assert.match(started, /retrospectives\.jsonl/)
})

// --- 12. stage roles (docs.md §4.3) ---------------------------------------

test('a stage role lands in the stage artifact, the prompt text and mission.roles (regression)', async () => {
    const fake = host()
    await orchestrate(fake, { action: 'start', summary: 'role binding' })
    const id = missionIdOf(fake.cwd)
    const store = storeFor(fake.cwd)
    approveMission(store, id)
    delegateStage(fake.cwd, id)

    // spec-clarify → test-design-review → spec-approve → implement.
    let text = ''
    for (let index = 0; index < 3; index += 1) text = await orchestrate(fake, { action: 'advance' })
    assert.match(text, /阶段：implement/)
    // The stage text names the tool that actually activates the role.
    assert.match(text, /角色：developer/)
    assert.match(text, /本阶段请通过 team_delegate\(\{ role: "developer", \.\.\. \}\) 派发实现/)
    assert.match(text, /dsh-role-guard 执行/)

    assert.equal(stageFile(fake.cwd, id, 'implement').role, 'developer')
    assert.deepEqual(store.read(id)?.roles, ['developer'])

    // Roles are a set: re-entering the same stage does not duplicate it.
    await orchestrate(fake, { action: 'rerun', stageId: 'implement' })
    assert.deepEqual(store.read(id)?.roles, ['developer'])

    // The artifact stays self-describing after the role's stage settles…
    await orchestrate(fake, { action: 'advance' })
    const settled = stageFile(fake.cwd, id, 'implement')
    assert.equal(settled.state, 'passed')
    assert.equal(settled.role, 'developer')
    // …and a stage with no role invents none.
    assert.equal(stageFile(fake.cwd, id, 'quality-verify').role, undefined)

    // An unparseable role takes the existing "invalid stages config" path.
    const broken = host({ config: { stages: [{ id: 'a', prompt: 'A', requiredPlugins: [], role: 42 }] } })
    const brokenText = await orchestrate(broken, { action: 'stages' })
    assert.deepEqual([...brokenText.matchAll(/^\d+\. ([\w-]+) — /gm)].map((match) => match[1]), DEFAULT_IDS)
})

test('stages/status show the configured role per stage (regression)', async () => {
    const fake = host()
    const stages = await orchestrate(fake, { action: 'stages' })
    assert.match(stages, /implement[\s\S]{0,700}角色：developer（本阶段请通过 team_delegate/)
    assert.match(stages, /spec-clarify[\s\S]{0,300}角色：无/)
    // The default pipeline keeps today's model-driven transitions.
    assert.match(stages, /自动推进：未启用（默认/)

    const custom = host({
        config: { stages: [{ id: 'build', prompt: '实现', requiredPlugins: [], gate: 'spec-approved', role: 'qa', autoAdvance: true }] },
    })
    const customText = await orchestrate(custom, { action: 'stages' })
    assert.match(customText, /角色：qa（本阶段请通过 team_delegate\(\{ role: "qa", \.\.\. \}\) 派发实现）/)
    assert.match(customText, /自动推进：已启用（autoAdvance: true）/)

    // The system prompt carries the same contract, with the budget that
    // actually applies (a built-in stage declares none of its own).
    assert.match(
        fake.sectionText('eng:orchestrator'),
        /上限 3 次；角色：developer（本阶段请通过 team_delegate\(\{ role: "developer", \.\.\. \}\) 派发实现）/,
    )

    await orchestrate(fake, { action: 'start', summary: 'role view' })
    const status = await orchestrate(fake, { action: 'status' })
    assert.match(status, /门禁裁决 \| 角色 \| 所需插件/)
    assert.equal(statusRow(status, 'implement').split(' | ')[6], 'developer')
    assert.equal(statusRow(status, 'spec-clarify').split(' | ')[6], '-')
    assert.match(status, /已使用角色：无（阶段未声明 role）/)

    // Once a role-bearing stage was entered, the mission records the role.
    const id = missionIdOf(fake.cwd)
    const store = storeFor(fake.cwd)
    approveMission(store, id)
    for (let index = 0; index < 3; index += 1) await orchestrate(fake, { action: 'advance' })
    assert.match(await orchestrate(fake, { action: 'status' }), /已使用角色：developer/)
})

// --- 13. the opt-in automatic transition (docs.md §4.2) -------------------

test('auto-advance settles a gated stage whose gate passes and steers the model (regression)', async () => {
    disposeHosts()
    const cwd = tempWorkspace('orchestrator-auto-')
    const fake = host({ cwd, config: { stages: autoStages() } })
    const store = storeFor(cwd)
    await orchestrate(fake, { action: 'start', summary: 'auto' })
    const id = missionIdOf(cwd)
    approveMission(store, id)
    delegateStage(cwd, id, 'impl')
    const entered = await orchestrate(fake, { action: 'advance' }) // → impl
    assert.match(entered, /阶段：impl/)
    assert.match(entered, /自动推进：已启用/)
    assert.equal(store.read(id)?.stage, 'impl')
    assert.equal(fake.steers.length, 0, 'entering a stage is not an auto-advance')

    await turnStop(fake, { turn: 3 })
    // Exactly one transition: the stage settled, the successor is entered.
    assert.equal(store.read(id)?.stage, 'review')
    assert.equal(stageFile(cwd, id, 'impl').state, 'passed')
    assert.equal(stageFile(cwd, id, 'impl').gateState, 'PASS')
    assert.equal(stageFile(cwd, id, 'review').state, 'entered')
    assert.equal(fake.steers.length, 1)
    const notice = steerTexts(fake)[0] ?? ''
    assert.match(notice, /阶段自动推进：impl → review/)
    assert.match(notice, /依据：宿主声明 autoAdvance=true/)
    assert.match(notice, /state: passed/)
    assert.match(notice, /当前阶段：review/)
    // 0.1.7 dropped the shared `plugin` source kind: a producer declares its own.
    // The notice must still say WHERE it came from — and keep the bounded form.
    const source = fake.steers[0]?.source as { kind?: string; form?: string; summary?: string } | undefined
    assert.equal(source?.kind, 'dsh-orchestrator')
    assert.equal(source?.form, 'notice')
    assert.match(String(source?.summary), /阶段自动推进：impl → review/)
    assert.ok(String(source?.summary).length <= 120, 'the summary stays within the harness bound')

    // The successor is ungated and opted out: a second stop in the same turn
    // moves nothing and says nothing.
    await turnStop(fake, { turn: 3 })
    assert.equal(store.read(id)?.stage, 'review')
    assert.equal(fake.steers.length, 1)
})

test('auto-advance does not fire when the gate fails, the stage is ungated, the successor is missing, the mission is blocked or the signal is aborted (regression)', async () => {
    // (a) the gate does not pass: no deterministic fact to advance on.
    disposeHosts()
    const gateCwd = tempWorkspace('orchestrator-auto-gate-')
    const gateFake = host({ cwd: gateCwd, config: { stages: autoStages() } })
    const gateStore = storeFor(gateCwd)
    parkMission(gateStore, gateCwd, 'auto-gate', 'impl', { approved: false })
    await turnStop(gateFake)
    assert.equal(gateStore.read('auto-gate')?.stage, 'impl')
    assert.equal(stageFile(gateCwd, 'auto-gate', 'impl').state, 'entered')
    assert.equal(gateFake.steers.length, 0)

    // (b) an ungated stage has nothing to decide on.
    disposeHosts()
    const freeCwd = tempWorkspace('orchestrator-auto-free-')
    const freeFake = host({ cwd: freeCwd, config: { stages: autoStages({ gate: 'none' }) } })
    const freeStore = storeFor(freeCwd)
    parkMission(freeStore, freeCwd, 'auto-free', 'impl')
    await turnStop(freeFake)
    assert.equal(freeStore.read('auto-free')?.stage, 'impl')
    assert.equal(freeFake.steers.length, 0)

    // (c) the successor's plugin is not mounted: refuse, never settle.
    disposeHosts()
    const bareCwd = tempWorkspace('orchestrator-auto-bare-')
    const bareFake = host({ cwd: bareCwd, config: { stages: autoStages() } })
    const bareStore = storeFor(bareCwd)
    parkMission(bareStore, bareCwd, 'auto-bare', 'impl')
    bareFake.tools.delete('mission_complete') // dsh-evidence-gate, required by `review`
    await turnStop(bareFake)
    assert.equal(bareStore.read('auto-bare')?.stage, 'impl')
    assert.equal(stageFile(bareCwd, 'auto-bare', 'impl').state, 'entered')
    assert.equal(bareFake.steers.length, 0)

    // (d) a blocked mission is a latch: the automatic trigger respects it too.
    disposeHosts()
    const blockedCwd = tempWorkspace('orchestrator-auto-blocked-')
    const blockedFake = host({ cwd: blockedCwd, config: { stages: autoStages() } })
    const blockedStore = storeFor(blockedCwd)
    parkMission(blockedStore, blockedCwd, 'auto-blocked', 'impl')
    blockedStore.setStatus('auto-blocked', 'blocked')
    await turnStop(blockedFake)
    assert.equal(blockedStore.read('auto-blocked')?.stage, 'impl')
    assert.equal(blockedStore.read('auto-blocked')?.status, 'blocked')
    assert.equal(blockedFake.steers.length, 0)

    // (e) a pre-aborted signal belongs to a turn the harness is discarding.
    disposeHosts()
    const abortedCwd = tempWorkspace('orchestrator-auto-aborted-')
    const abortedFake = host({ cwd: abortedCwd, config: { stages: autoStages() } })
    const abortedStore = storeFor(abortedCwd)
    parkMission(abortedStore, abortedCwd, 'auto-aborted', 'impl')
    const controller = new AbortController()
    controller.abort()
    await turnStop(abortedFake, { signal: controller.signal })
    assert.equal(abortedStore.read('auto-aborted')?.stage, 'impl')
    assert.equal(abortedFake.steers.length, 0)
})

test('the per-turn auto-advance cap holds and a settled stage is never re-advanced (regression)', async () => {
    disposeHosts()
    const cwd = tempWorkspace('orchestrator-auto-cap-')
    // A → B → C all auto-advance on the same (passing) gate, D does not.
    const chain = ['a', 'b', 'c', 'd'].map((id, index) => ({
        id,
        prompt: id,
        requiredPlugins: [],
        ...(index < 3 ? { gate: 'spec-approved', autoAdvance: true } : { gate: 'none' }),
    }))
    const fake = host({ cwd, config: { stages: chain, turnStop: { maxAutoAdvancesPerTurn: 2 } } })
    const store = storeFor(cwd)
    parkMission(store, cwd, 'auto-cap', 'a')

    await turnStop(fake, { turn: 5 })
    assert.equal(store.read('auto-cap')?.stage, 'b')
    await turnStop(fake, { turn: 5 })
    assert.equal(store.read('auto-cap')?.stage, 'c')
    // Third stop in the same turn: the budget is spent, nothing moves.
    await turnStop(fake, { turn: 5 })
    assert.equal(store.read('auto-cap')?.stage, 'c')
    assert.equal(fake.steers.length, 2)
    // A new turn re-arms the budget (the cap is per turn, not per session).
    await turnStop(fake, { turn: 6 })
    assert.equal(store.read('auto-cap')?.stage, 'd')
    assert.equal(fake.steers.length, 3)

    // An already-settled stage entry is never re-advanced, even though the
    // mission still points at it (the shape a finished last stage leaves).
    disposeHosts()
    const settledCwd = tempWorkspace('orchestrator-auto-settled-')
    const settledFake = host({ cwd: settledCwd, config: { stages: autoStages() } })
    const settledStore = storeFor(settledCwd)
    parkMission(settledStore, settledCwd, 'auto-settled', 'impl', { state: 'passed' })
    await turnStop(settledFake)
    assert.equal(settledStore.read('auto-settled')?.stage, 'impl')
    assert.equal(fake.steers.length, 3)
    assert.equal(settledFake.steers.length, 0)
})

test('auto-advance is off by default: the turn-stopping listener is a no-op (regression)', async () => {
    const fake = host()
    const store = storeFor(fake.cwd)
    await orchestrate(fake, { action: 'start', summary: 'default off' })
    const id = missionIdOf(fake.cwd)
    approveMission(store, id)
    delegateStage(fake.cwd, id)
    for (let index = 0; index < 4; index += 1) await orchestrate(fake, { action: 'advance' })
    assert.equal(store.read(id)?.stage, 'quality-verify')

    // The trigger IS registered (the boundary exists), but no stage opted in…
    assert.equal(fake.listeners.get('agent/turn-stopping')?.length, 1)
    // …so even a stage whose exit gate now passes stays put and the model is
    // not steered: the default is exactly today's model-driven behaviour.
    await new Promise((resolve) => setTimeout(resolve, 5))
    recordPassGate(store, id)
    await turnStop(fake, { turn: 1 })
    await turnStop(fake, { turn: 2 })
    assert.equal(store.read(id)?.stage, 'quality-verify')
    assert.equal(stageFile(fake.cwd, id, 'quality-verify').state, 'entered')
    assert.equal(fake.steers.length, 0)

    fake.dispose()
    assert.equal(fake.listeners.get('agent/turn-stopping')?.length ?? 0, 0)
})

test('every stage declares a difficulty and the host maps it to a model (regression)', async () => {
    disposeHosts()
    const cwd = tempWorkspace('orchestrator-routing-')
    const fake = host({
        cwd,
        config: {
            routing: {
                cheap: { provider: 'deepseek-official', model: 'deepseek-v4-flash' },
                deep: { provider: 'deepseek-official', model: 'deepseek-v4-pro', reasoningEffort: 'high', maxTokens: 32000 },
            },
        },
    })
    const store = storeFor(cwd)
    await orchestrate(fake, { action: 'start' })
    const id = missionIdOf(cwd)

    // The `stages` listing shows every step's difficulty and its resolved route.
    const stages = await orchestrate(fake, { action: 'stages' })
    assert.match(stages, /难度\/模型：deepseek-official\/deepseek-v4-flash（难度 cheap → 宿主 routing）/)
    assert.match(stages, /难度\/模型：难度 standard，但宿主没有配置 routing 映射/)

    // A stage entry names the route, where it came from, and the exact call that
    // applies it — the orchestrator cannot change the session's model itself.
    const entry = await orchestrate(fake, { action: 'rerun' })
    assert.match(entry, /模型：deepseek-official\/deepseek-v4-flash（难度 cheap → 宿主 routing）/)
    assert.match(entry, /team_delegate\(\{ role: /)

    // …and the stage artifact records it, so the ledger answers "what ran this".
    const first = stageFile(cwd, id, 'spec-clarify')
    assert.equal(first.difficulty, 'cheap')
    assert.equal(first.route?.model, 'deepseek-v4-flash')
    assert.equal(first.route?.source, 'difficulty')

    // A stage whose difficulty has no mapping keeps working, and says so.
    await orchestrate(fake, { action: 'advance', verdict: 'PASS' })
    const design = stageFile(cwd, id, 'test-design-review')
    assert.equal(design.difficulty, 'standard')
    assert.equal(design.route, undefined, 'no mapping for standard → no route recorded')
})

test('a stage can name a model directly, overriding its difficulty (regression)', async () => {
    disposeHosts()
    const cwd = tempWorkspace('orchestrator-routing-stage-')
    const fake = host({
        cwd,
        config: {
            routing: { deep: { provider: 'deepseek-official', model: 'deepseek-v4-pro' } },
            stages: [
                { id: 'impl', prompt: '实现', requiredPlugins: ['dsh-role-guard'], difficulty: 'deep', next: 'review' },
                {
                    id: 'review',
                    prompt: '评审',
                    requiredPlugins: ['dsh-role-guard'],
                    model: 'deepseek-official/deepseek-v4-pro',
                    reasoningEffort: 'high',
                    next: 'done',
                },
                { id: 'done', prompt: '收尾', requiredPlugins: ['dsh-role-guard'] },
            ],
        },
    })
    const store = storeFor(cwd)
    await orchestrate(fake, { action: 'start' })
    const id = missionIdOf(cwd)
    const impl = stageFile(cwd, id, 'impl')
    assert.equal(impl.route?.model, 'deepseek-v4-pro', 'difficulty wins when the stage names no model')
    assert.equal(impl.route?.source, 'difficulty')

    await orchestrate(fake, { action: 'advance', verdict: 'PASS' })
    const review = stageFile(cwd, id, 'review')
    assert.equal(review.route?.provider, 'deepseek-official')
    assert.equal(review.route?.model, 'deepseek-v4-pro')
    assert.equal(review.route?.reasoningEffort, 'high')
    assert.equal(review.route?.source, 'stage', 'an explicit model on the stage overrides the difficulty mapping')
})

test('routing configuration is validated instead of silently mis-routing (regression)', () => {
    // Only the three classes, and an entry that names no model is dropped.
    const resolved = resolveConfig({
        routing: {
            cheap: { provider: 'p', model: 'm' },
            standard: { reasoningEffort: 'high' },
            deep: { provider: 'p' },
            bogus: { provider: 'x', model: 'y' },
        },
        stages: [{ id: 'a', prompt: 'a', difficulty: 'cheap', next: 'b' }, { id: 'b', prompt: 'b' }],
    })
    assert.deepEqual(Object.keys(resolved.config.routing).sort(), ['cheap', 'deep'])

    // A bad difficulty on a stage falls the whole pipeline back to the default
    // (the existing "invalid stages config" path), with the issue reported.
    const invalid = resolveConfig({
        stages: [{ id: 'a', prompt: 'a', difficulty: 'enormous' }, { id: 'b', prompt: 'b' }],
    })
    assert.ok(invalid.config.stages.some((stage) => stage.id === 'spec-clarify'), 'fell back to the built-in pipeline')
    assert.match(invalid.issues.join('\n'), /difficulty 只能是/)
})

// ---------------------------------------------------------------------------
// autonomous stage dispatch: entering a stage hands the work to a child agent
// ---------------------------------------------------------------------------

test('autoDispatch is off by default: entering a stage starts no child (regression)', async () => {
    disposeHosts()
    const cwd = tempWorkspace('orchestrator-no-autodispatch-')
    const fake = host({ cwd, withSubagents: true })
    await orchestrate(fake, { action: 'start' })
    assert.equal(fake.subagentStarts.length, 0, 'nothing is dispatched unless the host opts in')
    const report = await orchestrate(fake, { action: 'status' })
    assert.doesNotMatch(report, /已自动派发/)
})

test('entering a stage dispatches a child with the stage role, route and filter (regression)', async () => {
    disposeHosts()
    const cwd = tempWorkspace('orchestrator-autodispatch-')
    const fake = host({
        cwd,
        withSubagents: true,
        config: {
            routing: { deep: { provider: 'deepseek-official', model: 'deepseek-v4-pro', reasoningEffort: 'high' } },
            autoDispatch: { enabled: true, stages: ['impl'], toolFilter: { allow: ['read'] } },
            stages: [
                { id: 'impl', prompt: '实现这个需求', requiredPlugins: [], difficulty: 'deep', role: 'developer', next: 'review' },
                { id: 'review', prompt: '评审', requiredPlugins: [] },
            ],
        },
        services: {
            'role-guard': {
                plan: () => ({
                    persona: '你是开发者：只改规格允许的文件。',
                    mode: 'write',
                    toolFilter: { allow: ['read', 'grep', 'glob', 'edit', 'write', 'bash'] },
                    dropped: ['tree-sitter'],
                    route: { provider: 'deepseek-official', model: 'deepseek-v4-pro', reasoningEffort: 'high' },
                }),
            },
        },
    })
    const report = await orchestrate(fake, { action: 'start', summary: '自动派发验证' })

    assert.equal(fake.subagentStarts.length, 1, 'one child per entry')
    const start = fake.subagentStarts[0] as {
        provider: string
        request: { prompt: { text: string }[]; persona?: string; toolFilter?: { allow?: readonly string[] }; agentOptions?: Record<string, unknown> }
    }
    assert.equal(start.provider, 'spawn')
    // The ROLE decides rights — not the configured filter.
    assert.deepEqual(start.request.toolFilter?.allow, ['read', 'grep', 'glob', 'edit', 'write', 'bash'])
    assert.match(start.request.persona ?? '', /只改规格允许的文件/)
    assert.deepEqual(start.request.agentOptions, {
        provider: 'deepseek-official',
        model: 'deepseek-v4-pro',
        reasoningEffort: 'high',
    })
    // The prompt carries the stage task, the mission and the rules.
    const prompt = start.request.prompt[0]?.text ?? ''
    assert.match(prompt, /实现这个需求/)
    assert.match(prompt, /阶段 `impl`/)
    assert.match(prompt, /不要调用 orchestrate/)
    // …and the report tells the model what happened, including the dropped tool.
    assert.match(report, /### 已自动派发本阶段/)
    assert.match(report, /子代理运行：run-1/)
    assert.match(report, /本部署缺少 tree-sitter/)
    assert.match(report, /派发\*\*不结算\*\*本阶段/)

    // INVARIANT: the stage is entered, not settled — the gate still decides.
    const missionId = missionIdOf(cwd)
    const artifact = stageFile(cwd, missionId, 'impl')
    assert.equal(artifact.state, 'entered')
    assert.equal(artifact.gateState, undefined, 'a completed child is not a gate verdict')
    // …and the LEDGER (not just the report) says what worked this stage.
    assert.equal(artifact.dispatch?.runId, 'run-1')
    assert.equal(artifact.dispatch?.stopReason, 'completed')
    assert.equal(artifact.dispatch?.role, 'developer')
    assert.match(
        artifact.dispatch?.outputFile ?? '',
        /impl-dispatch-a1-run-1\.md$/,
        'the transcript name carries the attempt and the run id (a re-dispatch cannot overwrite it)',
    )

    // The pipeline listing shows which stages will run by themselves.
    const stages = await orchestrate(fake, { action: 'stages' })
    assert.match(stages, /自动派发：已开启（进入本阶段时自动派子代理执行）/)
    assert.match(stages, /自动派发：未开启（本阶段不在派发范围）/)
})

test('a failing child never breaks stage entry: it is reported, the stage stays entered (regression)', async () => {
    disposeHosts()
    const cwd = tempWorkspace('orchestrator-autodispatch-fail-')
    const fake = host({
        cwd,
        config: {
            autoDispatch: { enabled: true, stages: ['impl'] },
            stages: [
                { id: 'impl', prompt: '实现', requiredPlugins: [], next: 'review' },
                { id: 'review', prompt: '评审', requiredPlugins: [] },
            ],
        },
        services: {
            // A child whose run rejects outright.
            subagents: {
                start: async () => ({
                    id: 'run-boom',
                    result: Promise.reject(new Error('child exploded')),
                    dispose: async () => undefined,
                }),
            },
        },
    })
    const report = await orchestrate(fake, { action: 'start' })
    assert.match(report, /⚠️ 未产出可用结果：child exploded/)
    assert.equal(stageFile(cwd, missionIdOf(cwd), 'impl').state, 'entered')
    // The next action is unchanged: the model can still do the work itself.
    assert.match(report, /orchestrate\(\{ action: "advance"/)
})

test('a stage can opt out of dispatch, and a missing role-guard service is explained (regression)', async () => {
    disposeHosts()
    const cwd = tempWorkspace('orchestrator-autodispatch-optout-')
    const fake = host({
        cwd,
        withSubagents: true,
        config: {
            // The id list says "dispatch everything", the stage says no.
            autoDispatch: { enabled: true, stages: ['impl', 'review'] },
            stages: [
                { id: 'impl', prompt: '实现', requiredPlugins: [], autoDispatch: false, next: 'review' },
                { id: 'review', prompt: '评审', requiredPlugins: [], role: 'reviewer' },
            ],
        },
    })
    await orchestrate(fake, { action: 'start' })
    assert.equal(fake.subagentStarts.length, 0, 'autoDispatch:false wins over the id list')

    // A role with no role-guard service: the configured filter is the fallback,
    // and the report says who decided what.
    const other = tempWorkspace('orchestrator-autodispatch-norole-')
    const fallback = host({
        cwd: other,
        withSubagents: true,
        config: {
            autoDispatch: { enabled: true, stages: ['review'], toolFilter: { allow: ['read'] } },
            stages: [
                { id: 'impl', prompt: '实现', requiredPlugins: [], autoDispatch: false, next: 'review' },
                { id: 'review', prompt: '评审', requiredPlugins: [], role: 'reviewer' },
            ],
        },
    })
    await orchestrate(fallback, { action: 'start' })
    await orchestrate(fallback, { action: 'advance', verdict: 'PASS' })
    const start = fallback.subagentStarts[0] as { request: { toolFilter?: { allow?: readonly string[] } } }
    assert.deepEqual(start.request.toolFilter?.allow, ['read'], 'config filter is the fallback')
})

test('a dispatch that never answers is bounded, and the stage survives it (regression)', async () => {
    // Unit-level on purpose: the tool-level timeout is 20 minutes by default,
    // so the bound is proven against `dispatchStage` directly with a 50ms cap.
    const cwd = tempWorkspace('orchestrator-autodispatch-timeout-')
    const outcome = await dispatchStage(
        {
            config: {
                autoDispatch: { enabled: true, provider: 'spawn', stages: ['impl'], timeoutMs: 50 },
            } as never,
            subagents: () => ({
                start: async () => ({ id: 'run-stuck', result: new Promise(() => undefined) }),
            }),
            roleGuard: () => undefined,
            stagesDir: () => path.join(cwd, 'stages'),
        },
        {
            stage: { id: 'impl', prompt: '实现', requiredPlugins: [], gate: { kind: 'none', phase: 'exit', label: '无', verdict: 'pass-or-warn' } } as never,
            mission: { id: 'm-1', title: '超时验证', status: 'implementing', cwd, createdAt: 0, updatedAt: 0 } as never,
            cwd,
        },
    )
    assert.equal(outcome.dispatched, true)
    assert.match(outcome.error ?? '', /超时/)
    assert.ok(outcome.outputFile !== undefined, 'the attempt is still recorded for a human')
    assert.match(String(outcome.note), /未产出可用结果/)
})

// ---------------------------------------------------------------------------
// the fixes the adversarial audits demanded (each one reproduced a real defect)
// ---------------------------------------------------------------------------

test('the host-driven automatic transition dispatches too (regression: BUG-1)', async () => {
    disposeHosts()
    const cwd = tempWorkspace('orchestrator-autodispatch-hook-')
    const fake = host({
        cwd,
        withSubagents: true,
        config: {
            autoDispatch: { enabled: true, stages: ['review'] },
            stages: autoStages({ successorPlugins: [] }),
        },
    })
    const store = storeFor(cwd)
    await orchestrate(fake, { action: 'start', summary: 'hook dispatch' })
    const id = missionIdOf(cwd)
    approveMission(store, id)
    delegateStage(cwd, id, 'impl')
    await orchestrate(fake, { action: 'advance' }) // → impl (not dispatched)
    assert.equal(fake.subagentStarts.length, 0, 'impl is not in the dispatch list')

    // The turn-stopping trigger enters `review`: the one entry path with no model
    // in the loop, which used to skip dispatch entirely.
    await turnStop(fake, { turn: 3 })
    assert.equal(store.read(id)?.stage, 'review')
    assert.equal(fake.subagentStarts.length, 1, 'the automatic transition must dispatch like advance does')
    assert.equal(stageFile(cwd, id, 'review').dispatch?.runId, 'run-1')
})

test('a settled stage keeps the route and the dispatch record (regression: BUG-2)', async () => {
    disposeHosts()
    const cwd = tempWorkspace('orchestrator-settled-route-')
    const fake = host({
        cwd,
        withSubagents: true,
        config: {
            routing: { cheap: { provider: 'deepseek-official', model: 'deepseek-v4-flash' } },
            autoDispatch: { enabled: true, stages: ['plan'] },
            stages: [
                { id: 'plan', prompt: '计划', requiredPlugins: [], difficulty: 'cheap', next: 'done' },
                { id: 'done', prompt: '收尾', requiredPlugins: [] },
            ],
        },
    })
    await orchestrate(fake, { action: 'start' })
    await orchestrate(fake, { action: 'advance', verdict: 'PASS', summary: '计划完成' })
    const artifact = stageFile(cwd, missionIdOf(cwd), 'plan')
    assert.equal(artifact.state, 'passed')
    assert.equal(artifact.difficulty, 'cheap', 'the ledger still says how hard the stage was')
    assert.equal(artifact.route?.model, 'deepseek-v4-flash', 'and which model ran it')
    assert.equal(artifact.dispatch?.runId, 'run-1', 'and that a child worked it')
})

test('a cancelled caller never starts a child (regression: BUG-3)', async () => {
    disposeHosts()
    const cwd = tempWorkspace('orchestrator-abort-')
    const fake = host({
        cwd,
        withSubagents: true,
        config: {
            autoDispatch: { enabled: true, stages: ['plan'] },
            stages: [{ id: 'plan', prompt: '计划', requiredPlugins: [], next: 'done' }, { id: 'done', prompt: 'x', requiredPlugins: [] }],
        },
    })
    const controller = new AbortController()
    controller.abort()
    const run = await fake.runTool('orchestrate', { action: 'start' }, { signal: controller.signal } as never)
    assert.equal(run.isError, false)
    assert.equal(fake.subagentStarts.length, 0, 'an aborted call must not spend tokens on a child')
    assert.match(runText(run), /signal 已 abort|已取消/)
})

test('the effective route is recorded, and the label names the role (regression: BUG-4)', async () => {
    disposeHosts()
    const cwd = tempWorkspace('orchestrator-role-route-')
    const fake = host({
        cwd,
        withSubagents: true,
        config: {
            routing: { deep: { provider: 'cfg-provider', model: 'cfg-model' } },
            autoDispatch: { enabled: true, stages: ['impl'] },
            stages: [{ id: 'impl', prompt: '实现', requiredPlugins: [], difficulty: 'deep', role: 'developer', next: 'done' }, { id: 'done', prompt: 'x', requiredPlugins: [] }],
        },
        services: {
            'role-guard': {
                plan: () => ({
                    persona: 'p',
                    toolFilter: { allow: ['read'] },
                    dropped: [],
                    skills: ['spec-review'],
                    route: { provider: 'role-provider', model: 'role-model', reasoningEffort: 'high' },
                }),
                bind: () => ({ sessionId: 'run-1' }),
            },
        },
    })
    const report = await orchestrate(fake, { action: 'start' })
    const start = fake.subagentStarts[0] as { request: { agentOptions?: Record<string, unknown> } }
    assert.deepEqual(start.request.agentOptions, { provider: 'role-provider', model: 'role-model', reasoningEffort: 'high' })
    assert.match(report, /权限来源：角色 developer/, 'the report must say who decided the child rights')
    assert.match(report, /技能白名单 spec-review/)
    const artifact = stageFile(cwd, missionIdOf(cwd), 'impl')
    const transcript = fs.readFileSync(artifact.dispatch?.outputFile ?? '', 'utf8')
    assert.match(transcript, /role-provider\/role-model · effort=high（角色文件）/, 'the transcript must name the role as the route source')
    assert.equal(artifact.route?.model, 'role-model', 'the ledger must agree with the child')
    assert.equal(artifact.route?.source, 'role')
})

test('an empty allow-list refuses to dispatch instead of handing over everything (regression: BUG-5)', async () => {
    disposeHosts()
    const cwd = tempWorkspace('orchestrator-empty-allow-')
    const fake = host({
        cwd,
        withSubagents: true,
        config: {
            autoDispatch: { enabled: true, stages: ['plan'], toolFilter: { allow: [] } },
            stages: [{ id: 'plan', prompt: '计划', requiredPlugins: [], next: 'done' }, { id: 'done', prompt: 'x', requiredPlugins: [] }],
        },
    })
    const report = await orchestrate(fake, { action: 'start' })
    assert.equal(fake.subagentStarts.length, 0)
    assert.match(report, /toolFilter\.allow 为空数组/)
})

test('resume does not dispatch the same attempt twice (regression: GAP-7)', async () => {
    disposeHosts()
    const cwd = tempWorkspace('orchestrator-resume-dedupe-')
    const fake = host({
        cwd,
        withSubagents: true,
        config: {
            autoDispatch: { enabled: true, stages: ['plan'] },
            stages: [{ id: 'plan', prompt: '计划', requiredPlugins: [], next: 'done' }, { id: 'done', prompt: 'x', requiredPlugins: [] }],
        },
    })
    await orchestrate(fake, { action: 'start' })
    assert.equal(fake.subagentStarts.length, 1)
    const resumed = await orchestrate(fake, { action: 'resume' })
    assert.equal(fake.subagentStarts.length, 1, 'resume must not spawn a second child for the same attempt')
    assert.match(resumed, /已经派发过/)
})

test('a child is not dispatched into a stage whose entry gate is unmet (regression: GAP-9)', async () => {
    disposeHosts()
    const cwd = tempWorkspace('orchestrator-entry-gate-')
    const fake = host({
        cwd,
        withSubagents: true,
        config: {
            autoDispatch: { enabled: true, stages: ['gated'] },
            stages: [
                { id: 'gated', prompt: '需要规格', requiredPlugins: [], gate: { kind: 'spec-approved', phase: 'entry', label: '规格已审批', verdict: 'pass-only' }, next: 'done' },
                { id: 'done', prompt: 'x', requiredPlugins: [] },
            ],
        },
    })
    const report = await orchestrate(fake, { action: 'start' })
    assert.equal(fake.subagentStarts.length, 0, 'spending tokens before the entry gate is met is not allowed')
    assert.match(report, /进入门禁未通过/)
    assert.match(report, /规格尚未审批/)
})

test('autoDispatch configuration problems are reported, not silently defaulted (regression: GAP-10)', () => {
    const stringStages = resolveConfig({ autoDispatch: { enabled: true, stages: 'implement' } as never })
    assert.match(stringStages.config.autoDispatch.issues.join('\n'), /必须是数组/)
    const unknown = resolveConfig({ autoDispatch: { enabled: true, stages: ['nope'] }, stages: [{ id: 'a', prompt: 'a' }, { id: 'b', prompt: 'b' }] })
    assert.match(unknown.config.autoDispatch.issues.join('\n'), /未知阶段：nope/)
    const badTimeout = resolveConfig({ autoDispatch: { enabled: true, timeoutMs: '60000' } as never })
    assert.match(badTimeout.config.autoDispatch.issues.join('\n'), /timeoutMs 必须是数字/)
})

test('repeating start on a live stage does not dispatch again (regression: runaway)', async () => {
    // Found live: a scripted model that repeated `orchestrate start` produced 768
    // child sessions for ONE mission at attempt 1 — every call re-entered the
    // (still `entered`) stage and dispatched another child.
    disposeHosts()
    const cwd = tempWorkspace('orchestrator-start-idempotent-')
    const fake = host({
        cwd,
        withSubagents: true,
        config: {
            autoDispatch: { enabled: true, stages: ['plan'] },
            stages: [{ id: 'plan', prompt: '计划', requiredPlugins: [], next: 'done' }, { id: 'done', prompt: 'x', requiredPlugins: [] }],
        },
    })
    await orchestrate(fake, { action: 'start', summary: '重复 start 验证' })
    assert.equal(fake.subagentStarts.length, 1)
    const again = await orchestrate(fake, { action: 'start', summary: '重复 start 验证' })
    assert.equal(fake.subagentStarts.length, 1, 'a repeated start must not spawn another child')
    assert.match(again, /已经在阶段 plan 中/)
    const stages = fs.readdirSync(path.join(cwd, '.dsh', 'missions', missionIdOf(cwd), 'stages'))
    assert.equal(stages.filter((name) => name.includes('dispatch')).length, 1, `no extra transcript: ${stages.join(', ')}`)
})

test('a dispatched child can never re-enter the pipeline (regression: recursion runaway)', async () => {
    // Found live: the child inherited `orchestrate`, called `orchestrate start`
    // itself, and my own auto-dispatch spawned a grandchild — recursion until the
    // harness depth limit, ~800 sessions from one stage entry.
    disposeHosts()
    const cwd = tempWorkspace('orchestrator-child-no-orchestrate-')
    const fake = host({
        cwd,
        withSubagents: true,
        config: {
            autoDispatch: { enabled: true, stages: ['plan'] },
            stages: [{ id: 'plan', prompt: '计划', requiredPlugins: [], next: 'done' }, { id: 'done', prompt: 'x', requiredPlugins: [] }],
        },
    })
    await orchestrate(fake, { action: 'start' })
    const start = fake.subagentStarts[0] as { request: { toolFilter?: { allow?: readonly string[]; deny?: readonly string[] }; maxDepth?: number } }
    const filter = start.request.toolFilter
    assert.equal(filter?.allow?.includes('orchestrate') ?? false, false, 'the child must not hold orchestrate')
    assert.ok(filter?.deny?.includes('orchestrate'), `orchestrate must be denied explicitly: ${JSON.stringify(filter)}`)
    assert.equal(start.request.maxDepth, 1, 'a stage worker must not fan out further')
    // With no role, the filter is deny-only: every other tool survives untouched.
    assert.equal(filter?.allow, undefined, 'a role-less dispatch must not narrow the tool surface beyond orchestrate')
})

test('a role whitelist keeps its tools but loses orchestrate (regression)', async () => {
    disposeHosts()
    const cwd = tempWorkspace('orchestrator-child-role-filter-')
    const fake = host({
        cwd,
        withSubagents: true,
        config: {
            autoDispatch: { enabled: true, stages: ['impl'] },
            stages: [{ id: 'impl', prompt: '实现', requiredPlugins: [], role: 'developer', next: 'done' }, { id: 'done', prompt: 'x', requiredPlugins: [] }],
        },
        services: {
            'role-guard': {
                plan: () => ({
                    persona: 'p',
                    toolFilter: { allow: ['read', 'grep', 'glob', 'orchestrate'] },
                    dropped: [],
                    skills: [],
                    route: {},
                }),
                bind: () => ({ sessionId: 'run-1' }),
            },
        },
    })
    await orchestrate(fake, { action: 'start' })
    const filter = (fake.subagentStarts[0] as { request: { toolFilter?: { allow?: readonly string[]; deny?: readonly string[] } } }).request
        .toolFilter
    assert.deepEqual(filter?.allow, ['read', 'grep', 'glob'], 'the role keeps its tools, minus the pipeline one')
    assert.ok(filter?.deny?.includes('orchestrate'))
})

// ---------------------------------------------------------------------------
// dispatch on harness 0.2.2-rc.1: startActivation + an Agent Preset whose row
// mounts the scope plugin shared from eng-core (the two-arg start is gone)
// ---------------------------------------------------------------------------

/** The one activation spec a test expects (with its request). */
function activationSpec(fake: FakeHost): { provider: string; label: string; delivery: string; request: Record<string, unknown> } {
    const spec = fake.activationSpecs[0] as { provider: string; label: string; delivery: string; request: Record<string, unknown> } | undefined
    assert.ok(spec !== undefined, 'expected one startActivation call')
    return spec
}

/** The single plugin row of a registered dispatch preset. */
function presetRow(fake: FakeHost, presetId: string): { id: string; name: string; config: Record<string, unknown> } {
    const definition = fake.presetDefinitions.get(presetId)
    assert.ok(definition !== undefined, `expected preset ${presetId}, got ${[...fake.presetDefinitions.keys()].join(', ')}`)
    assert.equal(definition.plugins.length, 1)
    return definition.plugins[0] as { id: string; name: string; config: Record<string, unknown> }
}

/** A modern host with one dispatched stage, plus a role-guard stub. */
function modernDispatchHost(cwd: string, extra: { config?: Record<string, unknown>; services?: Record<string, unknown>; providers?: string[] } = {}): FakeHost {
    return host({
        cwd,
        withSubagents: true,
        withActivation: true,
        withAgentPresets: true,
        ...(extra.providers === undefined ? {} : { providers: extra.providers }),
        config: {
            autoDispatch: { enabled: true, stages: ['impl'] },
            stages: [
                { id: 'impl', prompt: '实现这个需求', requiredPlugins: [], role: 'developer', next: 'done' },
                { id: 'done', prompt: '收尾', requiredPlugins: [] },
            ],
            ...(extra.config ?? {}),
        },
        ...(extra.services === undefined
            ? {
                  services: {
                      'role-guard': {
                          plan: () => ({
                              persona: '你是开发者：只改规格允许的文件。',
                              toolFilter: { allow: ['read', 'grep', 'orchestrate'] },
                              dropped: [],
                              skills: [],
                              route: {},
                          }),
                      },
                  },
              }
            : { services: extra.services }),
    })
}

test('a modern host dispatches through startActivation and a preset that has no orchestrate (TC-901)', async () => {
    disposeHosts()
    const cwd = tempWorkspace('orchestrator-activation-')
    const fake = modernDispatchHost(cwd)
    const report = await orchestrate(fake, { action: 'start', summary: '新路径派发' })

    // The modern seam was used, and ONLY it: the deleted two-arg start must not run.
    assert.equal(fake.activationSpecs.length, 1)
    assert.equal(fake.subagentStarts.length, 0, 'the legacy seam must not be used when startActivation exists')
    const spec = activationSpec(fake)
    assert.equal(spec.provider, 'spawn')
    assert.equal(spec.delivery, 'caller', 'a stage dispatch returns its product to the caller, not as a second parent turn')
    assert.equal(spec.request['agentPreset'], 'orchestrator:developer')
    assert.equal(spec.request['maxDepth'], 1, 'a stage worker must not fan out further')
    // 0.2.2-rc.1 has no persona/toolFilter in the start request: sending them
    // would be a lie about where the restriction is enforced.
    assert.equal('toolFilter' in spec.request, false)
    assert.equal('persona' in spec.request, false)
    assert.equal('signal' in spec.request, false, 'the signal rides on the activation spec, not inside the request')
    assert.match((spec.request['prompt'] as { text: string }[])[0]?.text ?? '', /实现这个需求/)

    // THE anti-recursion guard: it lives in the preset's row, not in the prompt.
    // Found live once as ~800 child sessions from a single stage entry.
    const row = presetRow(fake, 'orchestrator:developer')
    assert.equal(row.id, 'orchestrator-scope')
    assert.equal(row.name, 'dsh-eng-core/scope', 'the row must name the plugin eng-core actually exports')
    assert.equal(row.name, scopePluginName, 'a stale specifier here is a child with NO restriction (the row cannot load)')
    assert.deepEqual(row.config['allow'], ['read', 'grep'], 'the role keeps its tools, minus the pipeline one')
    assert.match(String(row.config['deny']), /orchestrate/, 'orchestrate must be denied structurally')
    assert.match(String(row.config['persona']), /只改规格允许的文件/)

    // The report says how the child was created and that the guard is structural.
    assert.match(report, /派发: startActivation \+ Agent Preset（orchestrator:developer/)
    assert.match(report, /orchestrate 已剔除/)
    assert.match(report, /子代理运行：activation-1/)
    assert.equal(fake.activationDisposals(), 1, 'the activation is disposed after the stage entry')

    // INVARIANT: dispatch is not settlement; the stage is still entered.
    assert.equal(stageFile(cwd, missionIdOf(cwd), 'impl').state, 'entered')
    assert.equal(stageFile(cwd, missionIdOf(cwd), 'impl').dispatch?.runId, 'activation-1')
})

test('a role-less stage gets its own preset, and the guard is deny-only (TC-901)', async () => {
    disposeHosts()
    const cwd = tempWorkspace('orchestrator-activation-roleless-')
    const fake = host({
        cwd,
        withSubagents: true,
        withActivation: true,
        withAgentPresets: true,
        config: {
            autoDispatch: { enabled: true, stages: ['impl'], toolFilter: { allow: ['read'] } },
            stages: [{ id: 'impl', prompt: '计划', requiredPlugins: [], next: 'done' }, { id: 'done', prompt: 'x', requiredPlugins: [] }],
        },
    })
    await orchestrate(fake, { action: 'start' })
    assert.equal(activationSpec(fake).request['agentPreset'], 'orchestrator:stage')
    const row = presetRow(fake, 'orchestrator:stage')
    // The deployment's filter is the fallback, and it is narrowed — never dropped.
    assert.deepEqual(row.config['allow'], ['read'])
    assert.deepEqual(row.config['deny'], ['orchestrate'])
    assert.equal('persona' in row.config, false, 'a role-less stage has no persona to install')
})

test('an old host still dispatches through the legacy start, and says so (TC-903)', async () => {
    disposeHosts()
    const cwd = tempWorkspace('orchestrator-legacy-dispatch-')
    const fake = host({
        cwd,
        withSubagents: true, // no startActivation, no agentPresets: a pre-0.2.2 host
        config: {
            autoDispatch: { enabled: true, stages: ['impl'] },
            stages: [{ id: 'impl', prompt: '实现', requiredPlugins: [], next: 'done' }, { id: 'done', prompt: 'x', requiredPlugins: [] }],
        },
    })
    const report = await orchestrate(fake, { action: 'start' })
    assert.equal(fake.activationSpecs.length, 0, 'no activation exists on an old host')
    assert.equal(fake.subagentStarts.length, 1)
    const start = fake.subagentStarts[0] as { request: { toolFilter?: { allow?: readonly string[]; deny?: readonly string[] }; maxDepth?: number } }
    // Recursion protection survives the fallback: same filter, same depth cap.
    assert.equal(start.request.maxDepth, 1)
    assert.ok(start.request.toolFilter?.deny?.includes('orchestrate'), `orchestrate must be denied: ${JSON.stringify(start.request.toolFilter)}`)
    // …and the report never pretends a preset enforced it.
    assert.match(report, /legacy start\(provider, request\)/)
    assert.match(report, /旧宿主/)
    assert.match(report, /orchestrate 已在过滤里剔除/)
    assert.doesNotMatch(report, /Agent Preset/, 'an old host must never be described as preset-enforced')
})

test('a host with neither dispatch API is refused by name, never by a TypeError (TC-903)', async () => {
    disposeHosts()
    const cwd = tempWorkspace('orchestrator-no-dispatch-api-')
    const fake = host({
        cwd,
        services: { subagents: { list: () => ['spawn'] } },
        config: {
            autoDispatch: { enabled: true, stages: ['impl'] },
            stages: [{ id: 'impl', prompt: '实现', requiredPlugins: [], next: 'done' }, { id: 'done', prompt: 'x', requiredPlugins: [] }],
        },
    })
    const report = await orchestrate(fake, { action: 'start' })
    assert.match(report, /startActivation/)
    assert.match(report, /start\(provider, request\)/)
    assert.match(report, /fail closed/)
    assert.match(report, /@deepseek-ai\/dsh-agent-preset-registry/)
    assert.doesNotMatch(report, /is not a function/)
    assert.doesNotMatch(report, /TypeError/)
    assert.equal(stageFile(cwd, missionIdOf(cwd), 'impl').state, 'entered', 'a refusal leaves the stage entered for the model')
})

test('startActivation without an agentPresets registry is refused, naming the repair (TC-904)', async () => {
    disposeHosts()
    const cwd = tempWorkspace('orchestrator-no-presets-')
    const fake = host({
        cwd,
        withSubagents: true,
        withActivation: true, // the preset registry is missing
        config: {
            autoDispatch: { enabled: true, stages: ['impl'] },
            stages: [{ id: 'impl', prompt: '实现', requiredPlugins: [], next: 'done' }, { id: 'done', prompt: 'x', requiredPlugins: [] }],
        },
    })
    const report = await orchestrate(fake, { action: 'start' })
    assert.match(report, /agentPresets/)
    assert.match(report, /@deepseek-ai\/dsh-agent-preset-registry/)
    assert.match(report, /repair-profile-closure\.sh --apply/)
    assert.match(report, /拒绝派发/)
    assert.equal(fake.activationSpecs.length, 0, 'nothing may start without a way to carry the restriction')
})

test('a preset id registered by somebody else is refused, never trusted (TC-902)', async () => {
    disposeHosts()
    const cwd = tempWorkspace('orchestrator-foreign-preset-')
    const fake = modernDispatchHost(cwd)
    const service = (fake.ctx as { get: (name: string) => unknown }).get('agentPresets') as { register: (definition: unknown) => unknown }
    service.register({ id: 'orchestrator:developer', plugins: [] })
    const report = await orchestrate(fake, { action: 'start' })
    assert.match(report, /orchestrator:developer/)
    assert.match(report, /其他插件注册/)
    assert.equal(fake.activationSpecs.length, 0, 'a preset we cannot vouch for is never used')

    // A rejected registration is a refusal too — never a silent "registered".
    disposeHosts()
    const other = modernDispatchHost(tempWorkspace('orchestrator-register-fail-'))
    const failing = (other.ctx as { get: (name: string) => unknown }).get('agentPresets') as { register: (definition: unknown) => unknown }
    failing.register = () => Promise.reject(new Error('激活失败：订阅不到 tools 服务'))
    const failed = await orchestrate(other, { action: 'start' })
    assert.match(failed, /不可用（注册失败）/)
    assert.match(failed, /激活失败：订阅不到 tools 服务/)
    assert.equal(other.activationSpecs.length, 0)
})

test('an unknown provider is refused with the registered providers listed (TC-905)', async () => {
    disposeHosts()
    const cwd = tempWorkspace('orchestrator-unknown-provider-')
    const fake = modernDispatchHost(cwd, {
        providers: ['spawn', 'fork-in-process'],
        config: { autoDispatch: { enabled: true, stages: ['impl'], provider: 'nope' } },
    })
    const report = await orchestrate(fake, { action: 'start' })
    assert.match(report, /provider "nope" 没有注册/)
    assert.match(report, /已注册的 provider（service\.list\(\)）：spawn, fork-in-process/)
    assert.equal(fake.activationSpecs.length, 0, 'no silent fallback to the first registered provider')
})

test('a provider without the agentPreset capability is refused, not silently widened (TC-905)', async () => {
    disposeHosts()
    const cwd = tempWorkspace('orchestrator-no-preset-capability-')
    const fake = host({
        cwd,
        withAgentPresets: true,
        services: {
            subagents: {
                list: () => ['spawn'],
                getProvider: () => ({ name: 'spawn', capabilities: { agentOptions: true, outputSchema: true, depthLimit: true, agentPreset: false } }),
                startActivation: async () => {
                    throw new Error('must never be called')
                },
            },
        },
        config: {
            autoDispatch: { enabled: true, stages: ['impl'] },
            stages: [{ id: 'impl', prompt: '实现', requiredPlugins: [], next: 'done' }, { id: 'done', prompt: 'x', requiredPlugins: [] }],
        },
    })
    const report = await orchestrate(fake, { action: 'start' })
    assert.match(report, /capabilities\.agentPreset = false/)
    assert.match(report, /无法由宿主强制/)
    assert.equal(fake.activationSpecs.length, 0, 'without the capability orchestrate cannot be removed, so nothing starts')
})

test('the standards gate requires a PASS from this round (regression)', async () => {
    disposeHosts()
    const cwd = tempWorkspace('orchestrator-standards-gate-')
    const fake = host({
        cwd,
        config: {
            // The scenario drives several deliberate gate failures; the breaker
            // blocking the mission mid-test is correct behaviour, not the subject.
            defaultMaxAttempts: 8,
            stages: [
                { id: 'build', prompt: '实现', requiredPlugins: [] },
                {
                    id: 'verify',
                    prompt: '验证结构规范',
                    requiredPlugins: [],
                    gate: { kind: 'standards-pass', phase: 'exit', label: '规范门禁 PASS' },
                    next: 'done',
                },
                { id: 'done', prompt: '收尾', requiredPlugins: [] },
            ],
        },
    })
    const store = storeFor(cwd)
    await orchestrate(fake, { action: 'start' })
    const id = missionIdOf(cwd)
    await orchestrate(fake, { action: 'advance' }) // → verify (exit gate: entry is unrestricted)
    assert.equal(store.read(id)?.stage, 'verify')

    // No standards record at all → the stage cannot leave. A failing EXIT gate
    // rolls the mission back to `onFail` (its predecessor), the same way a
    // failing quality-pass gate does — the stage does not silently stay put.
    const blocked = await orchestrate(fake, { action: 'advance', verdict: 'PASS' })
    assert.match(blocked, /没有任何规范门禁记录/)
    assert.match(blocked, /回退目标：build/)
    assert.equal(store.read(id)?.stage, 'build', 'a failed exit gate rolls back')

    // Re-enter `verify` and record a FAILING standards verdict: same story, with
    // the reason surfaced.
    await orchestrate(fake, { action: 'advance' })
    assert.equal(store.read(id)?.stage, 'verify')
    store.recordGate(id, { source: 'dsh-standards-gate', state: 'BLOCK', reason: '新增 3 项违规', results: [] })
    const failing = await orchestrate(fake, { action: 'advance', verdict: 'PASS' })
    assert.match(failing, /新增 3 项违规/)
    assert.equal(store.read(id)?.stage, 'build')

    // A PASS recorded BEFORE this stage was entered proves nothing about the
    // current code: the gate must reject it. The record order matters — the PASS
    // has to be the NEWEST record (otherwise the earlier BLOCK decides) while
    // still predating the stage entry.
    await orchestrate(fake, { action: 'advance' }) // back into verify
    const enteredAt = Date.now()
    store.writeStageResult(id, { stageId: 'verify', attempt: 1, state: 'entered', enteredAt })
    store.recordGate(id, { source: 'dsh-standards-gate', state: 'PASS', reason: '上一轮的 PASS', results: [] })
    const gates = path.join(cwd, '.dsh', 'missions', id, 'gates')
    for (const name of fs.readdirSync(gates)) {
        const file = path.join(gates, name)
        const record = JSON.parse(fs.readFileSync(file, 'utf8'))
        if (record.source !== 'dsh-standards-gate') continue
        record.checkedAt = record.state === 'PASS' ? enteredAt - 60_000 : enteredAt - 120_000
        fs.writeFileSync(file, JSON.stringify(record))
    }
    const stale = await orchestrate(fake, { action: 'advance', verdict: 'PASS' })
    assert.match(stale, /早于本阶段进入时间/)
    assert.equal(store.read(id)?.stage, 'build', 'a stale verdict also rolls back')

    // A fresh PASS from this round lets the stage leave.
    await orchestrate(fake, { action: 'advance' }) // back into verify
    // The freshness rule is `checkedAt <= enteredAt` → stale, which is correct
    // but makes this assertion depend on the clock advancing between two calls:
    // on a fast machine both can land in the same millisecond and a genuinely
    // fresh PASS is judged stale. Pin the clock forward instead of hoping.
    const realNow = Date.now
    try {
        Date.now = () => realNow() + 5
        store.recordGate(id, { source: 'dsh-standards-gate', state: 'PASS', reason: '本轮无新增违规', results: [] })
    } finally {
        Date.now = realNow
    }
    const passed = await orchestrate(fake, { action: 'advance', verdict: 'PASS' })
    assert.match(passed, /规范门禁 .* PASS/)
    assert.equal(store.read(id)?.stage, 'done')
})

test('a NEWER standards BLOCK closes the gate again (regression: fail-open)', async () => {
    // The first version asked for "the newest PASS", so PASS@T1 followed by
    // BLOCK@T2 still returned ok:true — a later failure could not close a gate
    // that an earlier pass had opened.
    disposeHosts()
    const cwd = tempWorkspace('orchestrator-standards-newest-')
    const fake = host({
        cwd,
        config: {
            defaultMaxAttempts: 8,
            stages: [
                { id: 'build', prompt: '实现', requiredPlugins: [] },
                {
                    id: 'verify',
                    prompt: '验证结构规范',
                    requiredPlugins: [],
                    gate: { kind: 'standards-pass', phase: 'exit', label: '规范门禁 PASS' },
                    next: 'done',
                },
                { id: 'done', prompt: '收尾', requiredPlugins: [] },
            ],
        },
    })
    const store = storeFor(cwd)
    await orchestrate(fake, { action: 'start' })
    const id = missionIdOf(cwd)
    await orchestrate(fake, { action: 'advance' }) // → verify
    store.writeStageResult(id, { stageId: 'verify', attempt: 1, state: 'entered', enteredAt: Date.now() - 5_000 })

    store.recordGate(id, { source: 'dsh-standards-gate', state: 'PASS', reason: '先通过', results: [] })
    store.recordGate(id, { source: 'dsh-standards-gate', state: 'BLOCK', reason: '后来又有新增违规', results: [] })
    const blocked = await orchestrate(fake, { action: 'advance', verdict: 'PASS' })
    assert.match(blocked, /最近一次规范门禁是 BLOCK/)
    assert.match(blocked, /后来又有新增违规/)
    assert.equal(store.read(id)?.stage, 'build', 'a newer failure must not be ignored (it rolls back)')

    // …and the same-millisecond tie is stale (fail closed), like quality-pass.
    const enteredAt = Date.now()
    store.writeStageResult(id, { stageId: 'verify', attempt: 1, state: 'entered', enteredAt })
    const gateId = store.recordGate(id, { source: 'dsh-standards-gate', state: 'PASS', reason: '同毫秒', results: [] }).id
    const gatesDir = path.join(cwd, '.dsh', 'missions', id, 'gates')
    const file = path.join(gatesDir, `${gateId}.json`)
    const record = JSON.parse(fs.readFileSync(file, 'utf8'))
    record.checkedAt = enteredAt
    fs.writeFileSync(file, JSON.stringify(record))
    await orchestrate(fake, { action: 'advance' }) // back into verify
    const tie = await orchestrate(fake, { action: 'advance', verdict: 'PASS' })
    assert.match(tie, /同一毫秒/)
    assert.equal(store.read(id)?.stage, 'build')
})

test('a deploy stage needs a deployment verdict from THIS round (regression)', async () => {
    disposeHosts()
    const cwd = tempWorkspace('orchestrator-deploy-gate-')
    const fake = host({
        cwd,
        config: {
            defaultMaxAttempts: 8,
            stages: [
                { id: 'build', prompt: '实现', requiredPlugins: [] },
                {
                    id: 'deploy',
                    prompt: '部署',
                    requiredPlugins: [],
                    gate: { kind: 'deploy-go', phase: 'exit', label: '部署已执行' },
                    next: 'verify',
                    onFail: 'build',
                },
                {
                    id: 'verify',
                    prompt: '上线后验证',
                    requiredPlugins: [],
                    gate: { kind: 'deploy-verified', phase: 'exit', label: '验证通过' },
                    next: 'done',
                    onFail: 'deploy',
                },
                { id: 'done', prompt: '收尾', requiredPlugins: [] },
            ],
        },
    })
    const store = storeFor(cwd)
    await orchestrate(fake, { action: 'start' })
    const id = missionIdOf(cwd)
    await orchestrate(fake, { action: 'advance' }) // → deploy (entry gate is unrestricted)
    assert.equal(store.read(id)?.stage, 'deploy')

    // No deploy record at all: the exit gate cannot open, and it names the tool.
    const blocked = await orchestrate(fake, { action: 'advance', verdict: 'PASS' })
    assert.match(blocked, /没有任何部署门禁记录/)
    assert.match(blocked, /deploy_run/)
    assert.match(blocked, /回退目标：build/)
    assert.equal(store.read(id)?.stage, 'build', 'a failed exit gate rolls back to onFail')

    // Re-enter and record a BLOCK: a failed deployment must not open the gate.
    await orchestrate(fake, { action: 'advance' })
    store.recordGate(id, { source: 'dsh-deploy-gate', state: 'BLOCK', reason: 'deployCommands 第 1 条退出码 1', results: [] })
    const failed = await orchestrate(fake, { action: 'advance', verdict: 'PASS' })
    assert.match(failed, /最近一次部署门禁是 BLOCK/)
    assert.match(failed, /退出码 1/)

    // A deploy recorded in an EARLIER round must not open this one: the gate
    // compares against the stage entry time. `recordGate` stamps its own clock,
    // so the way to produce a stale record is to record it BEFORE re-entering.
    store.recordGate(id, { source: 'dsh-deploy-gate', state: 'PASS', reason: '上一轮的部署', results: [] })
    await orchestrate(fake, { action: 'advance' }) // re-enter deploy: entry is now newer
    assert.equal(store.read(id)?.stage, 'deploy')
    const stale = await orchestrate(fake, { action: 'advance', verdict: 'PASS' })
    assert.match(stale, /早于本阶段进入时间/)
    assert.match(stale, /上一轮的部署/)
    assert.match(stale, /回退目标：build/)

    // A deploy recorded AFTER this round's entry opens the gate and moves on.
    await orchestrate(fake, { action: 'advance' })
    await new Promise((resolve) => setTimeout(resolve, 5))
    store.recordGate(id, { source: 'dsh-deploy-gate', state: 'PASS', reason: '部署成功', results: [] })
    const moved = await orchestrate(fake, { action: 'advance', verdict: 'PASS' })
    assert.match(moved, /部署已执行并通过/)
    assert.equal(store.read(id)?.stage, 'verify')

    // deploy-verified reads the same source: the run's PASS is now stale for this
    // stage, so verification has to be recorded to leave it.
    const verifyBlocked = await orchestrate(fake, { action: 'advance', verdict: 'PASS' })
    assert.match(verifyBlocked, /早于本阶段进入时间|没有任何部署门禁记录/)
    assert.match(verifyBlocked, /deploy_verify/)
})

// ---------------------------------------------------------------------------
// 15. delivery metrics (action: 'metrics') — 交付度量
// ---------------------------------------------------------------------------

const DAY_MS = 86_400_000

/** A gate frozen in the trail (the tests own every timestamp; no clock). */
interface SeededGate {
    source: string
    state: GateState
    checkedAt: number
    reason?: string
}

/** One mission as the trail would show it, with exact timestamps. */
interface SeededMission {
    id: string
    title?: string
    createdAt: number
    status?: MissionRecord['status']
    approvedAt?: number
    stage?: string
    stageEnteredAt?: number
    stageState?: 'entered' | 'passed' | 'failed'
    gates?: SeededGate[]
    /** Receipt issue times, oldest first. */
    receipts?: number[]
}

/**
 * Write one mission the way the gates would have written it.
 *
 * `store.create`/`recordGate`/`issueReceipt` stamp their own clock, so anything
 * the metrics read as a *time* is written directly: the tests must be able to
 * hand-compute the medians they assert.
 */
function seedMission(store: MissionStore, cwd: string, spec: SeededMission): void {
    store.create({ id: spec.id, title: spec.title ?? spec.id, cwd })
    const created = store.read(spec.id)
    assert.ok(created !== undefined, `mission ${spec.id} exists`)
    store.save({
        ...created,
        createdAt: spec.createdAt,
        status: spec.status ?? 'delivered',
        ...(spec.stage === undefined ? {} : { stage: spec.stage }),
        ...(spec.approvedAt === undefined
            ? {}
            : {
                  spec: {
                      title: spec.id,
                      background: '',
                      requirements: [],
                      acceptanceCriteria: [],
                      fileBoundaries: [],
                      negativeConstraints: [],
                      revision: 1,
                      createdAt: spec.createdAt,
                      updatedAt: spec.createdAt,
                      approvedAt: spec.approvedAt,
                      approvedBy: 'test',
                  },
              }),
    })
    for (const [index, gate] of (spec.gates ?? []).entries()) {
        const id = `GATE-${String(index + 1).padStart(2, '0')}`
        store.writeArtifact(
            spec.id,
            path.join('gates', `${id}.json`),
            `${JSON.stringify({
                id,
                missionId: spec.id,
                source: gate.source,
                state: gate.state,
                checkedAt: gate.checkedAt,
                reason: gate.reason ?? `${gate.source} ${gate.state}`,
                results: [],
            })}\n`,
        )
    }
    for (const [index, issuedAt] of (spec.receipts ?? []).entries()) {
        const id = `RCP-${String(index + 1).padStart(2, '0')}`
        store.writeArtifact(
            spec.id,
            path.join('receipts', `${id}.json`),
            `${JSON.stringify({ id, missionId: spec.id, issuedAt, issuedBy: 'dsh-evidence-gate', digest: 'd', gateId: 'GATE-01', evidenceIds: [] })}\n`,
        )
    }
    if (spec.stage !== undefined && spec.stageEnteredAt !== undefined) {
        store.writeStageResult(spec.id, { stageId: spec.stage, attempt: 1, state: spec.stageState ?? 'entered', enteredAt: spec.stageEnteredAt })
    }
}

/** Append rows to one of the trail ledgers the sibling plugins own. */
function appendLedger(cwd: string, name: 'deployments' | 'releases', rows: readonly unknown[]): void {
    const file = path.join(cwd, '.dsh', `${name}.jsonl`)
    fs.mkdirSync(path.dirname(file), { recursive: true })
    for (const row of rows) fs.appendFileSync(file, `${JSON.stringify(row)}\n`)
}

/** One deployment row, shaped like `dsh-deploy-gate`'s ledger row. */
function deployRow(at: number, id: string, environment: string, revision: string, state: string, rollbackOf?: string): Record<string, unknown> {
    return { at, id, environment, revision, deployer: 'test', state, ...(rollbackOf === undefined ? {} : { rollbackOf }) }
}

/** The metrics table row whose label starts with `label` (empty when absent). */
function metricRow(text: string, label: string): string {
    return text.split('\n').find((line) => line.startsWith(`| ${label}`)) ?? ''
}

/**
 * Content hash of ONLY the paths one fixture owns.
 *
 * The whole `.dsh` tree is not ours to watch: the suite's runtime state (and a
 * parallel run of another package) can land under it at any moment, and a
 * snapshot taken mid-write accuses `metrics` of a write it did not do. So a test
 * declares the paths it seeded — its mission directories and the ledgers it
 * appended — and asserts THOSE are byte-identical. Directories are walked, so a
 * file ADDED inside an owned mission directory is still caught.
 * @param cwd - the workspace root.
 * @param owned - workspace-relative paths (files or directories) the test seeded.
 */
function snapshotOwned(cwd: string, owned: readonly string[]): Record<string, string> {
    const files: Record<string, string> = {}
    const hash = (file: string): void => {
        files[path.relative(cwd, file)] = createHash('sha256').update(fs.readFileSync(file)).digest('hex')
    }
    const walk = (dir: string): void => {
        for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
            const full = path.join(dir, entry.name)
            if (entry.isDirectory()) walk(full)
            else hash(full)
        }
    }
    for (const relative of owned) {
        const full = path.join(cwd, relative)
        if (!fs.existsSync(full)) continue
        if (fs.statSync(full).isDirectory()) walk(full)
        else hash(full)
    }
    return files
}

test('metrics reports lead time and approval wait as the median/p90 of a hand-computed sample (linear interpolation)', async () => {
    disposeHosts()
    const cwd = tempWorkspace('orchestrator-metrics-')
    const fake = host({ cwd })
    const store = storeFor(cwd)
    const now = Date.now()
    // lead time = 首个回执 - createdAt：2 / 4 / 10 天；审批等待：1 / 3 / 5 天。
    seedMission(store, cwd, { id: 'm-a', createdAt: now - 20 * DAY_MS, approvedAt: now - 19 * DAY_MS, receipts: [now - 18 * DAY_MS] })
    seedMission(store, cwd, { id: 'm-b', createdAt: now - 25 * DAY_MS, approvedAt: now - 22 * DAY_MS, receipts: [now - 21 * DAY_MS] })
    seedMission(store, cwd, { id: 'm-c', createdAt: now - 40 * DAY_MS, approvedAt: now - 35 * DAY_MS, receipts: [now - 30 * DAY_MS] })

    const report = await orchestrate(fake, { action: 'metrics' })
    // 手算：sorted [2,4,10] → median rank 1 → 4.0；p90 rank 1.8 → 4 + 0.8·(10-4) = 8.8。
    const lead = metricRow(report, 'lead time')
    assert.match(lead, /中位数 4\.0 天 \/ p90 8\.8 天/)
    assert.match(lead, /\| n=3 \|/)
    assert.match(lead, /linear-interpolation/)
    // 手算：sorted [1,3,5] → median 3.0；p90 rank 1.8 → 3 + 0.8·(5-3) = 4.6。
    const approval = metricRow(report, '审批等待')
    assert.match(approval, /中位数 3\.0 天 \/ p90 4\.6 天/)
    assert.match(approval, /\| n=3 \|/)
    assert.match(report, /样本：窗口内 mission 3 个/)
    assert.match(report, /已交付 3 个；在飞 0 个/)
})

test('metrics on an empty repository says 没有数据 for every metric instead of implying health', async () => {
    disposeHosts()
    const cwd = tempWorkspace('orchestrator-metrics-empty-')
    const fake = host({ cwd })

    const report = await orchestrate(fake, { action: 'metrics' })
    for (const label of ['lead time', '审批等待', '门禁失败率', '部署失败率', '回滚行数', '在飞 mission', '最近发布']) {
        const row = metricRow(report, label)
        assert.ok(row !== '', `missing metric row: ${label}`)
        assert.match(row, /没有数据：/, `${label} must say 没有数据 with a reason`)
    }
    // No ratio at all: a 0% would read like a measurement, and there is none.
    assert.equal(report.includes('%'), false, 'an empty trail must not produce a rate')
    for (const claim of ['健康', '全部通过', '良好', '无失败']) assert.equal(report.includes(claim), false, `must not claim ${claim}`)
    assert.match(report, /本仓库还没有任何 mission 记录/)
    assert.match(report.split('\n').at(-1) ?? '', /^下一步：/)
    assert.equal(fs.existsSync(path.join(cwd, '.dsh', 'missions')), false, 'reading metrics creates nothing')
})

test('metrics marks a one-sample lead time as 单样本 instead of pretending a distribution', async () => {
    disposeHosts()
    const cwd = tempWorkspace('orchestrator-metrics-one-')
    const fake = host({ cwd })
    seedMission(storeFor(cwd), cwd, { id: 'only', createdAt: Date.now() - 6 * DAY_MS, receipts: [Date.now()] })

    const report = await orchestrate(fake, { action: 'metrics' })
    const lead = metricRow(report, 'lead time')
    assert.match(lead, /中位数 6\.0 天 \/ p90 6\.0 天/)
    assert.match(lead, /单样本/)
    assert.match(lead, /n=1（样本不足）/)
})

test('metrics lists a mission without a receipt in flight with its age and current stage', async () => {
    disposeHosts()
    const cwd = tempWorkspace('orchestrator-metrics-flight-')
    const fake = host({ cwd })
    const store = storeFor(cwd)
    const now = Date.now()
    seedMission(store, cwd, {
        id: 'm-flight',
        title: '卡住的交付',
        status: 'implementing',
        createdAt: now - 12 * DAY_MS,
        stage: 'quality-verify',
        stageEnteredAt: now - 3 * DAY_MS,
    })

    const report = await orchestrate(fake, { action: 'metrics' })
    assert.match(metricRow(report, '在飞 mission'), /1 个（最老 12\.0 天）/)
    const row = report.split('\n').find((line) => line.startsWith('- `m-flight`')) ?? ''
    assert.match(row, /已 12\.0 天/)
    assert.match(row, /阶段 quality-verify（entered @/)
    assert.match(row, /无门禁记录/)
})

test('metrics groups gate failures by source and counts only gates recorded before the receipt', async () => {
    disposeHosts()
    const cwd = tempWorkspace('orchestrator-metrics-gates-')
    const fake = host({ cwd })
    const store = storeFor(cwd)
    const now = Date.now()
    const base = now - 30 * DAY_MS
    seedMission(store, cwd, {
        id: 'm-block',
        createdAt: base,
        gates: [{ source: 'dsh-quality-gate', state: 'BLOCK', checkedAt: base + DAY_MS, reason: '命令 go test ./... 退出码 1' }],
        receipts: [base + 2 * DAY_MS],
    })
    seedMission(store, cwd, {
        id: 'm-late',
        createdAt: base,
        gates: [
            { source: 'dsh-quality-gate', state: 'PASS', checkedAt: base + DAY_MS, reason: '交付前那次是 PASS' },
            // 回执之后补跑的门禁：不能改写这次交付的历史。
            { source: 'dsh-quality-gate', state: 'BLOCK', checkedAt: base + 5 * DAY_MS, reason: '回执之后才跑的补测' },
        ],
        receipts: [base + 2 * DAY_MS],
    })
    seedMission(store, cwd, {
        id: 'm-warn',
        createdAt: base,
        gates: [{ source: 'dsh-standards-gate', state: 'WARN', checkedAt: base + DAY_MS, reason: '非必需命令失败：可以带风险交付' }],
        receipts: [base + DAY_MS],
    })
    seedMission(store, cwd, {
        id: 'm-clean',
        createdAt: base,
        gates: [{ source: 'dsh-quality-gate', state: 'PASS', checkedAt: base + DAY_MS, reason: '一切正常' }],
        receipts: [base + DAY_MS],
    })

    const report = await orchestrate(fake, { action: 'metrics' })
    // BLOCK 与 WARN 都算"交付前最后一次门禁不是 PASS"：2/4。
    assert.match(metricRow(report, '门禁失败率'), /50\.0%（2\/4）个已交付 mission/)
    assert.match(report, /（按 source 合计：dsh-quality-gate ×1、dsh-standards-gate ×1；分母：4 个已交付 mission；PASS 2 \/ WARN 1 \/ BLOCK 1）/)
    assert.match(report, /`dsh-quality-gate` ×1：命令 go test \.\/\.\.\. 退出码 1/)
    assert.match(report, /`dsh-standards-gate` ×1：非必需命令失败/)
    assert.equal(report.includes('回执之后才跑的补测'), false, 'a gate recorded after the receipt must not count')
})

test('metrics counts a failed deployment once in the failure rate and a rollbackOf row as one rollback', async () => {
    disposeHosts()
    const cwd = tempWorkspace('orchestrator-metrics-deploy-')
    const fake = host({ cwd })
    const now = Date.now()
    seedMission(storeFor(cwd), cwd, { id: 'm-any', createdAt: now - 5 * DAY_MS, receipts: [now - DAY_MS] })
    appendLedger(cwd, 'deployments', [
        deployRow(now - 20 * DAY_MS, 'DPL-1', 'prod', 'r1', 'deployed'),
        deployRow(now - 19 * DAY_MS, 'DPL-2', 'prod', 'r1', 'verified'),
        deployRow(now - 10 * DAY_MS, 'DPL-3', 'prod', 'r2', 'deployed'),
        deployRow(now - 9 * DAY_MS, 'DPL-4', 'prod', 'r2', 'verify-failed'),
        // 这次回滚是 DPL-3 那次失败的补救：回滚算 1 行，失败不重复计。
        deployRow(now - 8 * DAY_MS, 'DPL-5', 'prod', 'r1', 'rolled-back', 'DPL-3'),
        deployRow(now - 7 * DAY_MS, 'DPL-6', 'staging', 'r3', 'deployed'),
        deployRow(now - 6 * DAY_MS, 'DPL-7', 'staging', 'r3', 'refused'),
    ])

    const report = await orchestrate(fake, { action: 'metrics' })
    assert.match(metricRow(report, '部署失败率'), /33\.3%（1\/3）次部署尝试失败/)
    assert.match(metricRow(report, '回滚行数'), /\| 1 行 \|/)
    assert.match(metricRow(report, '回滚行数'), /7 行台账/)
    assert.match(metricRow(report, '部署失败率'), /refused 1 行不计入尝试/)
})

test('metrics reports a missing deployments ledger as a named gap, never as a 0% failure rate', async () => {
    disposeHosts()
    const cwd = tempWorkspace('orchestrator-metrics-noledger-')
    const fake = host({ cwd })
    seedMission(storeFor(cwd), cwd, { id: 'm-only', createdAt: Date.now() - 2 * DAY_MS, receipts: [Date.now()] })

    const report = await orchestrate(fake, { action: 'metrics' })
    assert.match(metricRow(report, '部署失败率'), /没有数据：无部署台账/)
    assert.match(metricRow(report, '部署失败率'), /deployments\.jsonl/)
    assert.match(metricRow(report, '回滚行数'), /没有数据：无部署台账/)
    assert.equal(/部署失败率[^\n]*0\.0%/.test(report), false, 'an absent ledger is a gap, not 0%')
    assert.equal(fs.existsSync(path.join(cwd, '.dsh', 'deployments.jsonl')), false, 'metrics does not create the ledger')
})

test('metrics tolerates a truncated last line in every JSONL it reads and names the unusable line', async () => {
    disposeHosts()
    const cwd = tempWorkspace('orchestrator-metrics-truncated-')
    const fake = host({ cwd })
    const now = Date.now()
    seedMission(storeFor(cwd), cwd, { id: 'm-trunc', createdAt: now - 5 * DAY_MS, receipts: [now - DAY_MS] })
    appendLedger(cwd, 'deployments', [
        deployRow(now - 4 * DAY_MS, 'DPL-1', 'prod', 'r1', 'deployed'),
        deployRow(now - 4 * DAY_MS + 1000, 'DPL-2', 'prod', 'r1', 'verified'),
        deployRow(now - 3 * DAY_MS, 'DPL-3', 'prod', 'r2', 'deployed'),
        deployRow(now - 3 * DAY_MS + 1000, 'DPL-4', 'prod', 'r2', 'failed'),
    ])
    appendLedger(cwd, 'releases', [{ at: now - 2 * DAY_MS, version: 'v1.0.0', tag: 'v1.0.0', missionIds: ['m-trunc'], receiptIds: ['RCP-01'] }])
    // A crash mid-append leaves half a line behind — the expected shape.
    fs.appendFileSync(path.join(cwd, '.dsh', 'deployments.jsonl'), '{"at":1690000000000,"id":"DPL-5","environm')
    fs.appendFileSync(path.join(cwd, '.dsh', 'releases.jsonl'), '{"at":1690000000000,"version":"v1.1')

    const report = await orchestrate(fake, { action: 'metrics' })
    assert.match(metricRow(report, '部署失败率'), /50\.0%（1\/2）次部署尝试失败/)
    assert.match(report, /v1\.0\.0（tag v1\.0\.0）/)
    assert.match(metricRow(report, '最近发布'), /1 条/)
    const gaps = report.split('### 数据缺口')[1] ?? ''
    assert.match(gaps, /deployments\.jsonl：第 5 行无法解析（JSON 不完整，通常是写入被中断留下的截断末行）：已跳过，不影响前面的 4 行/)
    assert.match(gaps, /releases\.jsonl：第 2 行无法解析/)
})

test('metrics reports the missions its window excluded instead of silently measuring a subset', async () => {
    disposeHosts()
    const cwd = tempWorkspace('orchestrator-metrics-window-')
    const fake = host({ cwd })
    const store = storeFor(cwd)
    const now = Date.now()
    seedMission(store, cwd, { id: 'm-old-delivered', createdAt: now - 200 * DAY_MS, receipts: [now - 199 * DAY_MS] })
    seedMission(store, cwd, { id: 'm-recent', createdAt: now - 3 * DAY_MS, receipts: [now - 2 * DAY_MS] })

    const report = await orchestrate(fake, { action: 'metrics', windowDays: 30 })
    assert.match(report, /窗口 30 天/)
    assert.match(report, /样本：窗口内 mission 1 个（仓库共 2 个，被窗口排除 1 个）/)
    assert.equal(report.includes('m-old-delivered'), false, 'an excluded mission is not measured')
    assert.match(metricRow(report, 'lead time'), /n=1（样本不足）/)
})

test('metrics bounds the in-flight list oldest first and reports how many are hidden', async () => {
    disposeHosts()
    const cwd = tempWorkspace('orchestrator-metrics-bound-')
    const fake = host({ cwd })
    const store = storeFor(cwd)
    const now = Date.now()
    seedMission(store, cwd, { id: 'm-30', createdAt: now - 30 * DAY_MS, status: 'implementing', stage: 'implement', stageEnteredAt: now - 20 * DAY_MS })
    seedMission(store, cwd, { id: 'm-20', createdAt: now - 20 * DAY_MS, status: 'implementing', stage: 'quality-verify', stageEnteredAt: now - 10 * DAY_MS })
    seedMission(store, cwd, { id: 'm-10', createdAt: now - 10 * DAY_MS, status: 'draft' })

    const report = await orchestrate(fake, { action: 'metrics', maxInFlight: 2 })
    assert.match(metricRow(report, '在飞 mission'), /3 个（最老 30\.0 天）/)
    const listed = report.split('\n').filter((line) => line.startsWith('- `m-'))
    assert.deepEqual(
        listed.map((line) => line.slice(3, line.indexOf('`', 3))),
        ['m-30', 'm-20'],
        'oldest first, bounded by maxInFlight',
    )
    assert.match(report, /（另有 1 个未显示：用 metrics\.maxInFlight 或 action 入参放宽上限）/)
    assert.equal(report.includes('m-10'), false, 'the bound hides the newest one, not the oldest')
})


test('metrics is read-only: the mission trail and ledgers it reads are byte-identical before and after', async () => {
    disposeHosts()
    const cwd = tempWorkspace('orchestrator-metrics-readonly-')
    // Freeze the clock through the service seam the plugin already reads. The
    // report embeds "现在 <time>" at SECOND precision, so two calls that straddle
    // a second boundary produced different text and the final byte-identity
    // assertion failed about once in thirty runs — an assertion that depended on
    // how fast the machine was, not on whether metrics wrote anything.
    const FROZEN = Date.now()
    const fake = host({ cwd, services: { clock: { now: () => FROZEN } } })
    const store = storeFor(cwd)
    const now = Date.now()
    seedMission(store, cwd, {
        id: 'm-live',
        createdAt: now - 9 * DAY_MS,
        stage: 'implement',
        stageEnteredAt: now - 4 * DAY_MS,
        approvedAt: now - 8 * DAY_MS,
        status: 'implementing',
        gates: [{ source: 'dsh-quality-gate', state: 'BLOCK', checkedAt: now - 2 * DAY_MS, reason: 'lint 失败' }],
    })
    seedMission(store, cwd, { id: 'm-done', createdAt: now - 40 * DAY_MS, approvedAt: now - 39 * DAY_MS, gates: [{ source: 'dsh-quality-gate', state: 'PASS', checkedAt: now - 38 * DAY_MS }], receipts: [now - 36 * DAY_MS] })
    appendLedger(cwd, 'deployments', [deployRow(now - DAY_MS, 'DPL-1', 'prod', 'r1', 'deployed')])
    appendLedger(cwd, 'releases', [{ at: now - DAY_MS, version: 'v2.0.0', missionIds: ['m-done'], receiptIds: ['RCP-01'] }])
    // Snapshot ONLY what this fixture owns: its two mission directories (the
    // `mission.json` / `gates/` / `stages/` / `receipts/` files `seedMission`
    // wrote) and the two ledgers it appended. That narrower scope is not a weaker
    // assertion — it is the only scope in which "byte-identical" means "metrics
    // wrote nothing" instead of "nothing else in the process happened to write
    // while we were looking". A metrics that wrote into a mission directory or a
    // ledger it read is still caught, byte for byte; added files included.
    const owned = ['.dsh/missions/m-live', '.dsh/missions/m-done', '.dsh/deployments.jsonl', '.dsh/releases.jsonl']
    const before = snapshotOwned(cwd, owned)
    assert.ok(Object.keys(before).length > 5, 'the fixture has a trail to protect')
    const liveBefore = store.read('m-live')

    const report = await orchestrate(fake, { action: 'metrics' })
    assert.match(report, /## 交付度量/)
    // Name the difference instead of printing two opaque snapshots: "expected
    // values to be strictly equal" would not say WHICH owned file moved.
    const after = snapshotOwned(cwd, owned)
    const added = Object.keys(after).filter((key) => !(key in before))
    const removed = Object.keys(before).filter((key) => !(key in after))
    const changed = Object.keys(before).filter((key) => key in after && after[key] !== before[key])
    assert.deepEqual(
        { added, removed, changed },
        { added: [], removed: [], changed: [] },
        "metrics must not write, append or touch the mission trail or ledgers it read",
    )
    assert.deepEqual(store.read('m-live'), liveBefore, 'no mission mutation')
    // 门禁/回执/阶段计数不变：读两次的报告也必须一致（没有副作用累积）。
    assert.equal(await orchestrate(fake, { action: 'metrics' }), report)
})

test('metrics counts a failed row with no deployed row as an attempt so the rate can never exceed 100%', async () => {
    disposeHosts()
    const cwd = tempWorkspace('orchestrator-metrics-standalone-')
    const fake = host({ cwd })
    const now = Date.now()
    seedMission(storeFor(cwd), cwd, { id: 'm-dpl', createdAt: now - 5 * DAY_MS, receipts: [now - DAY_MS] })
    appendLedger(cwd, 'deployments', [
        // 部署命令直接失败：部署门禁没有写 deployed 行，这行自己就是一次尝试。
        deployRow(now - 4 * DAY_MS, 'DPL-1', 'staging', 'r1', 'failed'),
        // 验收行，但那次部署在窗口外：既不算尝试也不算成功，只进缺口。
        deployRow(now - 3 * DAY_MS, 'DPL-2', 'prod', 'r9', 'verified'),
    ])

    const report = await orchestrate(fake, { action: 'metrics' })
    assert.match(metricRow(report, '部署失败率'), /100\.0%（1\/1）次部署尝试失败/)
    assert.match(report, /1 行 verified 在窗口内没有对应的 deployed 行/)
    assert.equal(/（\d+\/\d+）/.test(report) && /（2\/1）/.test(report), false, 'failures can never exceed attempts')
})

test('metrics counts a delivered mission with no gate at all as 无门禁记录, not as a pass', async () => {
    disposeHosts()
    const cwd = tempWorkspace('orchestrator-metrics-nogate-')
    const fake = host({ cwd })
    const store = storeFor(cwd)
    const now = Date.now()
    seedMission(store, cwd, { id: 'm-gated', createdAt: now - 10 * DAY_MS, gates: [{ source: 'dsh-quality-gate', state: 'PASS', checkedAt: now - 9 * DAY_MS }], receipts: [now - 8 * DAY_MS] })
    // 回执由别的流程签发：交付前一个门禁记录都没有，度量不能把它算成"通过"。
    seedMission(store, cwd, { id: 'm-ungated', createdAt: now - 10 * DAY_MS, receipts: [now - 8 * DAY_MS] })

    const report = await orchestrate(fake, { action: 'metrics' })
    assert.match(metricRow(report, '门禁失败率'), /0\.0%（0\/2）个已交付 mission/)
    assert.match(report, /无门禁记录 1/)
    assert.match(report, /有 1 个已交付 mission 在交付前没有任何门禁记录：它们既不算通过也不算失败，但仍在门禁失败率的分母里/)
})

test('metrics config keys are validated: an unusable value keeps the host value and is reported', () => {
    const defaults = resolveConfig({})
    assert.equal(defaults.config.metrics.windowDays, 90)
    assert.equal(defaults.config.metrics.maxInFlight, 20)
    assert.deepEqual(defaults.config.metrics.issues, [])

    const tuned = resolveConfig({ metrics: { windowDays: 30, maxInFlight: 5 } })
    assert.equal(tuned.config.metrics.windowDays, 30)
    assert.equal(tuned.config.metrics.maxInFlight, 5)
    assert.deepEqual(tuned.config.metrics.issues, [])

    const broken = resolveConfig({ metrics: { windowDays: 0, maxInFlight: 'lots', windowDay: 7 } })
    assert.equal(broken.config.metrics.windowDays, 90, 'an unusable value keeps the host value')
    assert.equal(broken.config.metrics.maxInFlight, 20)
    assert.equal(broken.config.metrics.issues.length, 3)
    assert.match(broken.config.metrics.issues.join('\n'), /metrics\.windowDays 必须是 1–3650 的整数（收到 0）：已保留宿主值 90/)
    assert.match(broken.config.metrics.issues.join('\n'), /metrics\.maxInFlight 必须是 1–200 的整数（收到 "lots"）：已保留宿主值 20/)
    assert.match(broken.config.metrics.issues.join('\n'), /metrics 里有未知键：windowDay/)
    // A non-object section is reported too, never silently ignored.
    assert.match(resolveConfig({ metrics: 90 }).config.metrics.issues.join('\n'), /metrics 必须是对象/)

    // …and the host sees it at assembly time, not in a broken report later.
    disposeHosts()
    const fake = host({ withPlugins: false, config: { metrics: { windowDays: -1 } } })
    const log = fs.readFileSync(path.join(fake.cwd, 'orchestrator.log'), 'utf8')
    assert.match(log, /config\.metrics 有问题/)
    assert.match(log, /已保留宿主值 90/)
})

test('the metrics window argument overrides the config and an unusable one is reported in the report', async () => {
    disposeHosts()
    const cwd = tempWorkspace('orchestrator-metrics-arg-')
    const fake = host({ cwd, config: { metrics: { windowDays: 30 } } })
    const store = storeFor(cwd)
    const now = Date.now()
    seedMission(store, cwd, { id: 'm-60d', createdAt: now - 60 * DAY_MS, receipts: [now - 59 * DAY_MS] })

    const configured = await orchestrate(fake, { action: 'metrics' })
    assert.match(configured, /窗口 30 天/)
    assert.match(configured, /被窗口排除 1 个/)

    const widened = await orchestrate(fake, { action: 'metrics', windowDays: 90 })
    assert.match(widened, /窗口 90 天/)
    assert.match(widened, /样本：窗口内 mission 1 个/)
    assert.equal(widened.includes('被窗口排除 1 个'), false)

    const unusable = await orchestrate(fake, { action: 'metrics', windowDays: 0 })
    assert.match(unusable, /- 参数：windowDays=0 不可用（要求 1–3650 的整数），已改用配置值 30 天/)
    assert.match(unusable, /窗口 30 天/)

    const badMax = await orchestrate(fake, { action: 'metrics', maxInFlight: 1.5 })
    assert.match(badMax, /maxInFlight=1\.5 不可用（要求 1–200 的整数），已改用配置值 20/)
})

test('quality-pass: a PASS followed by a BLOCK in the same stage does not leave the stage', async () => {
    // The fail-open this pins: the stage used to ask the store for "the newest
    // PASS", so a passing run followed by a failing one still advanced — the last
    // run, the one that describes the code, was ignored. The NEWEST verdict of any
    // state must be the one that decides.
    disposeHosts()
    const cwd = tempWorkspace('orchestrator-pass-then-block-')
    const stages = [
        { id: 'impl', prompt: '实现', requiredPlugins: ['dsh-role-guard'], next: 'quality' },
        {
            id: 'quality',
            prompt: '验证',
            requiredPlugins: ['dsh-quality-gate'],
            gate: { kind: 'quality-pass' },
            onFail: 'impl',
            next: 'delivery',
        },
        { id: 'delivery', prompt: '交付', requiredPlugins: ['dsh-evidence-gate'], gate: { kind: 'receipt' } },
    ]
    const fake = host({ cwd, config: { stages } })
    const store = storeFor(cwd)
    await orchestrate(fake, { action: 'start' })
    const id = missionIdOf(cwd)
    await orchestrate(fake, { action: 'advance', verdict: 'PASS' })

    // PASS first…
    await new Promise((resolve) => setTimeout(resolve, 5))
    store.recordGate(id, { source: 'dsh-quality-gate', state: 'PASS', reason: 'first run', results: [] })
    // …then a failing run in the same stage.
    await new Promise((resolve) => setTimeout(resolve, 5))
    store.recordGate(id, { source: 'dsh-quality-gate', state: 'BLOCK', reason: 'second run failed', results: [] })

    const result = await orchestrate(fake, { action: 'advance', verdict: 'PASS' })
    assert.match(result, /回退|impl|BLOCK/, `最新裁决是 BLOCK，不得晋级：${result}`)
    assert.equal(stageFile(cwd, id, 'quality').state, 'failed', '阶段必须记为失败并回退')
})

// --- 已交付的 mission 不可被编排改写（2026-12-11，真机缺陷） -----------------------

/**
 * Every file under a directory, as raw bytes.
 *
 * "Refused without changes" must mean BYTE-identical: a delivered mission's
 * `mission.json` and `stages/*.json` are what the receipt describes, so a
 * re-serialised record (a bumped `updatedAt`, a rewritten stage file) is
 * already a changed delivery — even when the status still reads `delivered`.
 */
function snapshotTree(dir: string): Map<string, Buffer> {
    const snapshot = new Map<string, Buffer>()
    if (!fs.existsSync(dir)) return snapshot
    const walk = (current: string): void => {
        for (const entry of fs.readdirSync(current, { withFileTypes: true }).sort((left, right) => left.name.localeCompare(right.name))) {
            const full = path.join(current, entry.name)
            if (entry.isDirectory()) walk(full)
            else snapshot.set(path.relative(dir, full), fs.readFileSync(full))
        }
    }
    walk(dir)
    return snapshot
}

/**
 * Run one pipeline action against a delivered mission and assert that NOTHING
 * moved: status, stage records, and the session binding (which `start` writes
 * before it looks at the stage — the exact order this defect needed fixed).
 */
async function assertDeliveredActionRefused(action: 'start' | 'rerun' | 'resume' | 'advance', extra: Record<string, unknown> = {}): Promise<void> {
    disposeHosts()
    const cwd = tempWorkspace(`orchestrator-delivered-${action}-`)
    const fake = host({ cwd })
    const store = storeFor(cwd)
    const id = 'm-delivered'
    parkMission(store, cwd, id, 'spec-clarify')
    store.update(id, (current) => ({ ...current, status: 'delivered' }))
    // Seed an evidence row too: the byte comparison must cover every artifact a
    // refused call could have touched (mission.json, stages/*.json, evidence).
    store.appendEvidence(id, { kind: 'manual', summary: '交付时登记的证据', recordedBy: 'test' })
    const artifacts = path.join(cwd, '.dsh', 'missions', id)
    const before = snapshotTree(artifacts)
    assert.ok(before.has('mission.json'), 'precondition: the snapshot covers mission.json')
    assert.ok(before.has(path.join('stages', 'spec-clarify.json')), 'precondition: the snapshot covers the stage records')
    assert.ok(before.has('evidence.jsonl'), 'precondition: the snapshot covers the evidence ledger')
    const sessionFile = path.join(cwd, '.dsh', 'state', 'sessions', 'session-1.json')
    const bindingBefore = fs.readFileSync(sessionFile)

    const text = await orchestrate(fake, { action, ...extra })
    assert.match(text, /已交付/, `delivered mission 必须被拒绝：${text}`)
    assert.match(text, new RegExp(`拒绝执行 ${action}`))
    assert.match(text, /会话绑定/, '拒绝文案要说明绑定不会被改写')
    assert.equal(store.read(id)?.status, 'delivered', 'status 不得变化')
    assert.deepEqual(fs.readFileSync(sessionFile), bindingBefore, '会话绑定文件必须逐字节不变（start 也不得先 bindSession）')
    assert.deepEqual([...snapshotTree(artifacts)], [...before], 'mission.json 与 stages/ 必须逐字节一致')
    assert.deepEqual(fs.readdirSync(path.join(cwd, '.dsh', 'missions')), [id], '不得新建 mission')
}

test('TC-5505 orchestrate start refuses a DELIVERED mission before it can bind the session', async () => {
    await assertDeliveredActionRefused('start', { summary: '再开一次' })
})

test('TC-5506a orchestrate rerun refuses a DELIVERED mission', async () => {
    await assertDeliveredActionRefused('rerun', { stageId: 'spec-clarify' })
})

test('TC-5506b orchestrate resume refuses a DELIVERED mission', async () => {
    await assertDeliveredActionRefused('resume')
})

test('TC-5506c orchestrate advance refuses a DELIVERED mission', async () => {
    await assertDeliveredActionRefused('advance')
})

test('TC-5502 an UNDELIVERED mission still starts normally and binds the session (control)', async () => {
    disposeHosts()
    const cwd = tempWorkspace('orchestrator-undelivered-start-')
    const fake = host({ cwd })
    const text = await orchestrate(fake, { action: 'start', summary: '正常开始' })
    assert.match(text, /已开始/, text)
    const id = missionIdOf(cwd)
    const binding = JSON.parse(fs.readFileSync(path.join(cwd, '.dsh', 'state', 'sessions', 'session-1.json'), 'utf8')) as {
        missionId?: string
        stage?: string
    }
    assert.equal(binding.missionId, id, '未交付的 mission 照旧绑定会话')
    assert.equal(binding.stage, 'spec-clarify')
    assert.equal(storeFor(cwd).read(id)?.status, 'draft')
    assert.equal(stageFile(cwd, id, 'spec-clarify').state, 'entered')
})
