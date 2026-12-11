/**
 * dsh-spec-gate tests: assembly surface, specification artifact, and the
 * write guard's allow/deny paths (the gate must fail closed).
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { MissionStoreRegistry, resolveLayout, specReviewDigest, type MissionStore } from 'dsh-eng-core'
import { appendDelegation } from 'dsh-eng-core/delegations'
import { createFakeHost, fakeAgent, runText, tempWorkspace, type FakeHost } from 'dsh-eng-core/testing'

function fakeAgentFor(cwd: string, id: string, sessionId: string) {
    return fakeAgent(cwd, id, sessionId)
}
import { apply, inject, name } from '../dist/index.js'
import { resolveConfig, resolveEffectiveConfig } from '../dist/config.js'
import { parseConstraints } from '../dist/constraints.js'

const TEST_DESIGN = [
    '### 正向场景',
    '',
    '| 用例ID | 前置条件 | 操作步骤 | 预期结果 | 覆盖验收标准 |',
    '|--------|----------|----------|----------|--------------|',
    '| TC-001 | 服务已启动 | 请求 /health | 返回 200 | AC-001 |',
    '',
    '### 异常场景',
    '',
    '| 用例ID | 前置条件 | 操作步骤 | 预期结果 | 覆盖验收标准 |',
    '|--------|----------|----------|----------|--------------|',
    '| TC-002 | 端口被占用 | 启动服务 | 退出码非 0 并打印原因 | AC-002 |',
    '',
    '### 边界场景',
    '',
    '| 用例ID | 前置条件 | 操作步骤 | 预期结果 | 覆盖验收标准 |',
    '|--------|----------|----------|----------|--------------|',
    '| TC-003 | 配置为空 | 启动服务 | 使用默认端口 | AC-001 |',
    '',
].join('\n')

function host(options: { approvalOutcome?: 'allowed-once' | 'rejected'; cwd?: string } = {}): FakeHost {
    const cwd = options.cwd ?? tempWorkspace('spec-gate-')
    const fake = createFakeHost({
        cwd,
        ...(options.approvalOutcome === undefined ? {} : { approvalOutcome: options.approvalOutcome }),
    })
    apply(fake.ctx as never, { logFile: path.join(fake.cwd, 'spec-gate.log') })
    return fake
}

const DRAFT = {
    title: 'Add health endpoint',
    background: '运维需要探活接口',
    requirements: ['暴露 GET /health'],
    acceptanceCriteria: ['GET /health 返回 200', '端口占用时启动失败'],
    fileBoundaries: ['src/server.ts'],
    negativeConstraints: ['不得修改 dsh 核心代码'],
    testDesign: TEST_DESIGN,
}

test('the plugin declares its name and required services', () => {
    assert.equal(name, 'dsh-spec-gate')
    assert.deepEqual(inject, ['tools', 'systemPrompt'])
})

test('apply() registers the tool surface, the guard and the prompt section', () => {
    const fake = host()
    assert.deepEqual(
        [...fake.tools.keys()].sort(),
        ['adr_list', 'adr_record', 'plan_status', 'spec_amend', 'spec_approve', 'spec_bootstrap', 'spec_create', 'spec_status'],
    )
    assert.equal(fake.guards.length, 1)
    assert.deepEqual(
        fake.sections.map((section) => section.name),
        ['eng:spec-gate'],
    )
    fake.dispose()
    assert.equal(fake.tools.size, 0)
    assert.equal(fake.guards.length, 0)
    assert.equal(fake.sections.length, 0)
})

test('spec_create writes the specification artifact and the mission record', async () => {
    const fake = host()
    const run = await fake.runTool('spec_create', DRAFT)
    assert.equal(run.isError, false)
    const text = runText(run)
    assert.match(text, /规格已写入/)

    const specFiles = fs.readdirSync(path.join(fake.cwd, '.dsh', 'specs'))
    assert.equal(specFiles.length, 1)
    const missionId = specFiles[0]?.replace(/\.md$/, '') ?? ''
    const markdown = fs.readFileSync(path.join(fake.cwd, '.dsh', 'specs', `${missionId}.md`), 'utf8')
    assert.ok(markdown.includes('| AC-001 | GET /health 返回 200 |'))
    assert.ok(markdown.includes('TC-002'))

    const mission = JSON.parse(
        fs.readFileSync(path.join(fake.cwd, '.dsh', 'missions', missionId, 'mission.json'), 'utf8'),
    ) as { status: string; testDesign?: { cases: unknown[]; uncovered: string[] } }
    assert.equal(mission.status, 'draft')
    assert.equal(mission.testDesign?.cases.length, 3)
    assert.deepEqual(mission.testDesign?.uncovered, [])
})

test('spec_create rejects an incomplete draft instead of writing a hollow spec', async () => {
    const fake = host()
    const run = await fake.runTool('spec_create', { ...DRAFT, acceptanceCriteria: [], negativeConstraints: [] })
    assert.equal(run.isError, true)
    assert.match(String(run.content), /acceptanceCriteria/)
    assert.equal(fs.existsSync(path.join(fake.cwd, '.dsh', 'specs')), false)
})

test('the write guard denies writes until the specification is approved', async () => {
    const fake = host()
    // No mission at all → denied.
    assert.match(fake.guardReason({ name: 'write', arguments: { file_path: 'src/server.ts' }, agent: fake.agent }) ?? '', /没有已登记的规格/)

    await fake.runTool('spec_create', DRAFT)
    const denied = fake.guardReason({ name: 'write', arguments: { file_path: 'src/server.ts' }, agent: fake.agent })
    assert.match(denied ?? '', /尚未审批/)
    assert.match(denied ?? '', /spec_approve/)

    // Read-only tools and the gate's own artifact directory stay open.
    assert.equal(fake.guardReason({ name: 'read', arguments: { file_path: 'src/server.ts' }, agent: fake.agent }), undefined)
    assert.equal(fake.guardReason({ name: 'write', arguments: { file_path: '.dsh/specs/x.md' }, agent: fake.agent }), undefined)
    // ... and so does another workspace's write, which has its own mission.
    const otherCwd = tempWorkspace('spec-gate-other-')
    assert.equal(fake.guardReason({ name: 'write', arguments: { file_path: 'a.ts' }, agent: { id: 'a', session: { id: 's', header: { id: 's', cwd: otherCwd } } } })?.startsWith('spec-gate: 该会话没有已登记的规格') ?? false, true)
})

test('spec_approve asks the human through the approval seam and unlocks writes', async () => {
    const fake = host({ approvalOutcome: 'allowed-once' })
    await fake.runTool('spec_create', DRAFT)
    const run = await fake.runTool('spec_approve', { note: 'ready' })
    assert.equal(run.isError, false, runText(run))
    assert.equal(fake.approvalRequests.length, 1)

    const missionId = fs.readdirSync(path.join(fake.cwd, '.dsh', 'specs'))[0]?.replace(/\.md$/, '') ?? ''
    const mission = JSON.parse(fs.readFileSync(path.join(fake.cwd, '.dsh', 'missions', missionId, 'mission.json'), 'utf8')) as {
        status: string
        spec: { approvedBy?: string }
    }
    assert.equal(mission.status, 'spec-approved')
    assert.equal(mission.spec.approvedBy, 'approval')
    assert.equal(fake.guardReason({ name: 'write', arguments: { file_path: 'src/server.ts' }, agent: fake.agent }), undefined)
})

test('a rejected approval leaves the mission unwritable (fail closed)', async () => {
    const fake = host({ approvalOutcome: 'rejected' })
    await fake.runTool('spec_create', DRAFT)
    const run = await fake.runTool('spec_approve', {})
    // A rejection is a first-class review outcome, not a crash: the model gets
    // the loop instructions instead of an opaque error.
    assert.match(runText(run), /打回/)
    assert.match(runText(run), /spec_create/)
    assert.match(fake.guardReason({ name: 'write', arguments: { file_path: 'src/server.ts' }, agent: fake.agent }) ?? '', /尚未审批/)
})

test('TC-1471 approval:"auto" is refused at load and names the removal (regression)', () => {
    // The removed value let a CONFIG SWITCH be the approver: whoever edited
    // .dsh/spec-gate.json could let the model approve its own specification
    // (the mandate recorded `by: "auto"`, not a person). It must now be refused
    // where the configuration is READ, with the migration spelled out — never
    // silently approved and never silently ignored.
    assert.throws(() => resolveConfig({ approval: 'auto' }), /approval="auto" 已移除/)
    assert.throws(() => resolveConfig({ approval: 'auto' }), /approval="seam"/)
    assert.equal(resolveConfig({ approval: 'seam' }).approval, 'seam')
    assert.equal(resolveConfig({}).approval, 'seam')

    // The project-level overlay is the second reader of the same key: it must
    // refuse `auto` too (otherwise a repository file could re-open the hole).
    const cwd = tempWorkspace('spec-gate-auto-')
    fs.mkdirSync(path.join(cwd, '.dsh'), { recursive: true })
    fs.writeFileSync(path.join(cwd, '.dsh', 'spec-gate.json'), JSON.stringify({ approval: 'auto' }))
    const layout = resolveLayout(cwd)
    assert.throws(() => resolveEffectiveConfig(resolveConfig({ logFile: 'x.log' }), layout), /approval="auto" 已移除/)
})

test('requireTestDesign blocks approval until the design is reviewed', async () => {
    const cwd = tempWorkspace('spec-gate-design-')
    const fake = createFakeHost({ cwd })
    // A sibling test-design gate is mounted (its review tool is registered),
    // but this draft carries no test design at all.
    fake.tools.set('test_design_review', {
        name: 'test_design_review',
        description: 'stub',
        parameters: {},
        execute: async () => 'ok',
    })
    apply(fake.ctx as never, { logFile: path.join(cwd, 'spec-gate.log'), approval: 'seam' })
    await fake.runTool('spec_create', { ...DRAFT, testDesign: '' })
    const run = await fake.runTool('spec_approve', {})
    assert.equal(run.isError, true)
    assert.match(String(run.content), /缺少测试设计/)

    // With a design that has not passed review the approval is still refused.
    await fake.runTool('spec_create', DRAFT)
    const stillBlocked = await fake.runTool('spec_approve', {})
    assert.equal(stillBlocked.isError, true)
    assert.match(String(stillBlocked.content), /尚未通过评审/)
})

test('spec_status reports the mission without any mission present', async () => {
    const fake = host()
    const run = await fake.runTool('spec_status', {})
    assert.match(runText(run), /没有绑定 mission/)
})

test('a delegated child inherits the parent session mission', async () => {
    const fake = host({ approvalOutcome: 'allowed-once' })
    await fake.runTool('spec_create', DRAFT)
    await fake.runTool('spec_approve', {})
    const child = {
        id: 'child-agent',
        session: { id: 'child-session', header: { id: 'child-session', cwd: fake.cwd, parentSession: 'session-1', origin: 'subagent' } },
    }
    assert.equal(fake.guardReason({ name: 'write', arguments: { file_path: 'src/server.ts' }, agent: child }), undefined)
})

test('a specification revision revokes the previous test-design verdict (regression)', async () => {
    // The dangerous path found in the audit: revise the specification by adding
    // an acceptance criterion WITHOUT supplying a new test design. The old
    // verdict (`passed: true`) covered criteria that no longer match, so it must
    // not authorise the new revision.
    const cwd = tempWorkspace('spec-gate-revise-')
    const fake = createFakeHost({ cwd, approvalOutcome: 'allowed-once' })
    fake.tools.set('test_design_review', {
        name: 'test_design_review',
        description: 'stub (marks the design reviewed)',
        parameters: {},
        execute: async (_args: never, exec: never) => {
            const agent = (exec as { agent?: { session?: { header?: { cwd?: string } } } }).agent
            const store = new MissionStoreRegistry().for(agent?.session?.header?.cwd ?? cwd)
            const mission = store.active('session-1')
            if (mission === undefined) throw new Error('no mission')
            const design = mission.testDesign
            if (design === undefined) throw new Error('no design')
            store.setTestDesign(mission.id, { ...design, passed: true, reviewedAt: Date.now(), specDigest: specReviewDigest(mission.spec, design) })
            return 'ok'
        },
    })
    apply(fake.ctx as never, { logFile: path.join(cwd, 'spec-gate.log') })

    await fake.runTool('spec_create', DRAFT)
    await fake.runTool('test_design_review', {})
    const first = await fake.runTool('spec_approve', {})
    assert.equal(first.isError, false, runText(first))

    // Revision: one more acceptance criterion, no test design supplied.
    const { testDesign: _droppedDesign, ...withoutDesign } = DRAFT
    const revised = await fake.runTool('spec_create', {
        ...withoutDesign,
        acceptanceCriteria: [...DRAFT.acceptanceCriteria, '端口占用时打印占用者'],
    })
    assert.equal(revised.isError, false, runText(revised))
    const stores = new MissionStoreRegistry().for(cwd)
    const mission = stores.active('session-1')
    assert.equal(mission?.status, 'draft')
    assert.equal(mission?.testDesign, undefined, 'the stale design must be dropped by the revision')

    const second = await fake.runTool('spec_approve', {})
    assert.equal(second.isError, true)
    assert.match(String(second.content), /缺少测试设计|尚未通过评审/)
})

test('a verdict bound to different criteria cannot authorise the specification (regression)', async () => {
    // Defence in depth: even if something rewrites the specification record
    // behind spec_create's back, the digest binding refuses the stale verdict.
    const cwd = tempWorkspace('spec-gate-digest-')
    const fake = createFakeHost({ cwd, approvalOutcome: 'allowed-once' })
    apply(fake.ctx as never, { logFile: path.join(cwd, 'spec-gate.log'), requireTestDesign: true })
    const stores = new MissionStoreRegistry().for(cwd)
    await fake.runTool('spec_create', DRAFT)
    const mission = stores.active('session-1')
    assert.ok(mission?.spec !== undefined && mission.testDesign !== undefined)

    // A verdict that claims PASS but was computed over a DIFFERENT criteria set.
    stores.setTestDesign(mission.id, {
        ...mission.testDesign,
        passed: true,
        specDigest: specReviewDigest(
            { acceptanceCriteria: [{ id: 'AC-001', text: '完全不同的验收标准' }] },
            mission.testDesign,
        ),
    })
    const run = await fake.runTool('spec_approve', {})
    assert.equal(run.isError, true)
    assert.match(String(run.content), /评审针对的不是当前规格/)
    assert.match(String(run.content), /test_design_review/)
})

test('writes outside the declared file boundaries are denied (regression)', async () => {
    const fake = host({ approvalOutcome: 'allowed-once' })
    await fake.runTool('spec_create', DRAFT)
    await fake.runTool('spec_approve', {})
    const write = (target: string) => fake.guardReason({ name: 'write', arguments: { file_path: target }, agent: fake.agent })

    // Inside the declared boundary → allowed.
    assert.equal(write('src/server.ts'), undefined)
    // Outside it → denied with the boundary list and the spec-amendment route.
    const denied = write('README.md')
    assert.match(denied ?? '', /不在规格声明的文件边界内/)
    assert.match(denied ?? '', /src\/server\.ts/)
    assert.match(denied ?? '', /spec_create/)
    // Traversal and absolute escapes are denied too.
    assert.match(write('src/../README.md') ?? '', /不在规格声明的文件边界内/)
    assert.match(write('/etc/passwd') ?? '', /不在规格声明的文件边界内/)
    // The gate's own artifact root stays writable.
    assert.equal(write('.dsh/specs/note.md'), undefined)
    // Configured exemptions are honoured.
    const exempt = host({ cwd: tempWorkspace('spec-gate-exempt-'), approvalOutcome: 'allowed-once' })
    assert.equal(exempt.guards.length, 1)
})

test('boundary enforcement can be switched off by the host', async () => {
    const cwd = tempWorkspace('spec-gate-noboundary-')
    const fake = createFakeHost({ cwd, approvalOutcome: 'allowed-once' })
    apply(fake.ctx as never, { logFile: path.join(cwd, 'spec-gate.log'), approval: 'seam', enforceBoundaries: false })
    await fake.runTool('spec_create', DRAFT)
    await fake.runTool('spec_approve', {})
    assert.equal(fake.guardReason({ name: 'write', arguments: { file_path: 'README.md' }, agent: fake.agent }), undefined)
})

test('a submitted test-design row can never silently disappear from the artifact (regression)', async () => {
    const row = (id: string): string => `| ${id} | 前置条件足够长 | 操作步骤足够长 | 预期结果足够长 | AC-001 |`
    const header = ['| 用例ID | 前置条件 | 操作步骤 | 预期结果 | 覆盖验收标准 |', '|--------|----------|----------|----------|--------------|']
    const variants: { name: string; design: string; cases: number }[] = [
        {
            name: 'canonical',
            design: ['### 正向场景', '', ...header, row('TC-001'), '', '### 异常场景', '', ...header, row('TC-002'), '', '### 边界场景', '', ...header, row('TC-003')].join('\n'),
            cases: 3,
        },
        {
            name: 'rows without leading pipes',
            design: ['### 正向场景', '', '用例ID | 前置条件 | 操作步骤 | 预期结果 | 覆盖验收标准', `TC-001 | 前置条件足够长 | 操作步骤足够长 | 预期结果足够长 | AC-001`].join('\n'),
            cases: 1,
        },
        {
            name: 'full-width pipes',
            design: ['### 正向场景', '', '｜用例ID｜前置条件｜操作步骤｜预期结果｜覆盖验收标准｜', '｜---｜---｜---｜---｜---｜', '｜TC-001｜前置条件足够长｜操作步骤足够长｜预期结果足够长｜AC-001｜'].join('\n'),
            cases: 1,
        },
        {
            name: 'no header row',
            design: ['### 正向场景', '', row('TC-001'), row('TC-002')].join('\n'),
            cases: 2,
        },
        {
            name: 'full-width dash separator',
            design: ['### 正向场景', '', ...header, '｜－－－－｜－－－－｜－－－－｜－－－－｜－－－－｜', row('TC-001')].join('\n'),
            cases: 1,
        },
    ]
    for (const variant of variants) {
        const cwd = tempWorkspace(`spec-gate-loss-`)
        const fake = createFakeHost({ cwd })
        apply(fake.ctx as never, { logFile: path.join(cwd, 'spec-gate.log') })
        const run = await fake.runTool('spec_create', { ...DRAFT, testDesign: variant.design })
        assert.equal(run.isError, false, `${variant.name}: ${runText(run)}`)
        const mission = new MissionStoreRegistry().for(cwd).active('session-1')
        assert.equal(mission?.testDesign?.cases.length, variant.cases, `${variant.name} must keep every submitted row`)
        // The artifact is rendered from the parse: the same rows must appear in it.
        const artifact = fs.readFileSync(path.join(cwd, '.dsh', 'specs', `${mission?.id}.md`), 'utf8')
        for (const testCase of mission?.testDesign?.cases ?? []) {
            assert.ok(artifact.includes(testCase.id), `${variant.name}: ${testCase.id} missing from the artifact`)
        }
    }
})

test('an unparseable design table is rejected instead of being silently dropped (regression)', async () => {
    const fake = host()
    const run = await fake.runTool('spec_create', {
        ...DRAFT,
        testDesign: ['### 正常场景', '', '| 用例ID | 前置条件 | 操作步骤 | 预期结果 | 覆盖验收标准 |', '|---|---|---|---|---|', '| TC-001 | 足够长的前置条件 | 足够长的操作步骤 | 足够长的预期结果 | AC-001 |'].join('\n'),
    })
    assert.equal(run.isError, true)
    assert.match(String(run.content), /无法识别的场景标题/)
    assert.match(String(run.content), /正向场景/)
})

test('approval and status never fall back to another session\'s mission (regression)', async () => {
    const cwd = tempWorkspace('spec-gate-strict-')
    const owner = createFakeHost({ cwd, approvalOutcome: 'allowed-once' })
    apply(owner.ctx as never, { logFile: path.join(cwd, 'spec-gate.log'), approval: 'seam' })
    await owner.runTool('spec_create', DRAFT)

    // A second session in the same workspace has no binding of its own.
    const intruder = createFakeHost({ cwd, agent: fakeAgentFor(cwd, 'agent-2', 'session-2'), approvalOutcome: 'allowed-once' })
    apply(intruder.ctx as never, { logFile: path.join(cwd, 'spec-gate-2.log'), approval: 'seam' })
    const approve = await intruder.runTool('spec_approve', {})
    assert.equal(approve.isError, true)
    assert.match(String(approve.content), /没有绑定任何 mission/)
    assert.match(String(approve.content), /missionId/)

    const status = runText(await intruder.runTool('spec_status', {}))
    assert.match(status, /没有绑定 mission/)

    // ... and a bound-but-corrupt mission state fails closed instead of retargeting.
    const stores = new MissionStoreRegistry().for(cwd)
    const bound = stores.active('session-1')
    assert.ok(bound !== undefined)
    fs.writeFileSync(path.join(cwd, '.dsh', 'missions', bound.id, 'mission.json'), '{not json')
    const corrupt = await owner.runTool('spec_approve', {})
    assert.equal(corrupt.isError, true)
    assert.match(String(corrupt.content), /损坏/)
})

test('approval refuses when the artifact no longer matches the record (regression)', async () => {
    const fake = host({ approvalOutcome: 'allowed-once' })
    await fake.runTool('spec_create', DRAFT)
    const mission = new MissionStoreRegistry().for(fake.cwd).active('session-1')
    assert.ok(mission !== undefined)
    // An out-of-band edit (a human, another tool, an older session) changes the
    // document the human would be asked to approve.
    fs.appendFileSync(path.join(fake.cwd, '.dsh', 'specs', `${mission.id}.md`), '\n\n偷偷改一行。\n')
    const run = await fake.runTool('spec_approve', {})
    assert.equal(run.isError, true)
    assert.match(String(run.content), /工件与记录不一致/)
})

test('the approval request carries the digest and the counts, not just a title (regression)', async () => {
    const fake = host({ approvalOutcome: 'allowed-once' })
    await fake.runTool('spec_create', DRAFT)
    await fake.runTool('spec_approve', {})
    const request = fake.approvalRequests[0] as { reason?: string } | undefined
    assert.match(request?.reason ?? '', /摘要/)
    assert.match(request?.reason ?? '', /验收标准 2 条/)
    assert.match(request?.reason ?? '', /用例 3 条/)
})

test('spec_create with an unknown explicit missionId refuses instead of creating another mission (regression)', async () => {
    const fake = host()
    const run = await fake.runTool('spec_create', { ...DRAFT, missionId: 'does-not-exist' })
    assert.equal(run.isError, true)
    assert.match(String(run.content), /不存在/)
    const run2 = await fake.runTool('spec_create', { ...DRAFT, missionId: '../../escape' })
    assert.equal(run2.isError, true)
    assert.match(String(run2.content), /unsafe mission id|不存在/)
})

test('shell writes are boundary-checked like write-tool calls (regression)', async () => {
    const cwd = tempWorkspace('spec-gate-shell-')
    const fake = createFakeHost({ cwd, approvalOutcome: 'allowed-once' })
    apply(fake.ctx as never, { logFile: path.join(cwd, 'spec-gate.log'), approval: 'seam' })
    await fake.runTool('spec_create', DRAFT)
    await fake.runTool('spec_approve', {})
    const shell = (command: string) => fake.guardReason({ name: 'bash', arguments: { command }, agent: fake.agent })

    // Inside the declared boundary → allowed.
    assert.equal(shell('echo ok > src/server.ts'), undefined)
    assert.equal(shell("sed -i 's/a/b/' src/server.ts"), undefined)
    assert.equal(shell('node -e "console.log(1)"'), undefined)
    // Outside it → denied, with the boundary list.
    assert.match(shell('echo pwned > README.md') ?? '', /不在规格声明的文件边界内/)
    assert.match(shell('sed -i "" s/a/b/ ../../outside.ts') ?? '', /不在规格声明的文件边界内/)
    assert.match(shell('rm -rf src/server.ts.bak && cp /etc/hosts ../../hosts') ?? '', /不在规格声明的文件边界内/)
    // The engineering trail is the trust root, not a boundary question.
    assert.match(shell('echo x > .dsh/missions/m1/mission.json') ?? '', /信任根/)
    // A shell call without a command cannot be checked → fail closed.
    assert.match(fake.guardReason({ name: 'bash', arguments: {}, agent: fake.agent }) ?? '', /找不到命令参数/)
})

test('shellPolicy=strict refuses commands whose targets cannot be attributed (regression)', async () => {
    const cwd = tempWorkspace('spec-gate-shellstrict-')
    const fake = createFakeHost({ cwd, approvalOutcome: 'allowed-once' })
    apply(fake.ctx as never, { logFile: path.join(cwd, 'spec-gate.log'), approval: 'seam', shellPolicy: 'strict' })
    await fake.runTool('spec_create', DRAFT)
    await fake.runTool('spec_approve', {})
    const shell = (command: string) => fake.guardReason({ name: 'bash', arguments: { command }, agent: fake.agent })
    assert.match(shell('git checkout -- .') ?? '', /strict/)
    assert.match(shell('find src -name "*.ts" -delete') ?? '', /strict/)
    // An attributable, in-boundary command still runs.
    assert.equal(shell('echo ok > src/server.ts'), undefined)

    // shellPolicy=off skips shell analysis entirely.
    const off = createFakeHost({ cwd: tempWorkspace('spec-gate-shelloff-'), approvalOutcome: 'allowed-once' })
    apply(off.ctx as never, { logFile: path.join(cwd, 'off.log'), approval: 'seam', shellPolicy: 'off' })
    await off.runTool('spec_create', DRAFT)
    await off.runTool('spec_approve', {})
    assert.equal(off.guardReason({ name: 'bash', arguments: { command: 'echo x > README.md' }, agent: off.agent }), undefined)
})

test('declarative negative constraints are enforced on every gated call (regression)', async () => {
    const cwd = tempWorkspace('spec-gate-constraints-')
    const fake = createFakeHost({ cwd, approvalOutcome: 'allowed-once' })
    apply(fake.ctx as never, { logFile: path.join(cwd, 'spec-gate.log'), approval: 'seam' })
    await fake.runTool('spec_create', {
        ...DRAFT,
        negativeConstraints: [
            'path:src/core/**',
            'tool:web_search',
            'cmd:rm -rf',
            'argv:"deploy"\\s*:\\s*true',
            '不得修改 dsh 核心代码',
        ],
    })
    await fake.runTool('spec_approve', {})
    const call = (name: string, args: Record<string, unknown>) => fake.guardReason({ name, arguments: args, agent: fake.agent })

    // path: denies matching write targets (write tool, boundary or not).
    assert.match(call('write', { file_path: 'src/core/engine.ts' }) ?? '', /负面约束禁止改动/)
    assert.equal(call('write', { file_path: 'src/server.ts' }), undefined)
    // ... and matching shell targets.
    assert.match(call('bash', { command: 'echo x > src/core/engine.ts' }) ?? '', /负面约束禁止改动/)
    // tool: denies the tool itself, even a non-write tool.
    assert.match(call('web_search', { query: 'x' }) ?? '', /禁止调用工具/)
    assert.equal(call('read', { file_path: 'src/server.ts' }), undefined)
    // cmd: denies a shell command containing the string.
    assert.match(call('bash', { command: 'rm -rf src/tmp' }) ?? '', /禁止命令中出现/)
    // argv: a regex over any tool's serialized arguments.
    assert.match(call('write', { file_path: 'src/server.ts', deploy: true }) ?? '', /禁止这样的参数/)

    // The reporting surface distinguishes enforced from advisory constraints.
    const status = runText(await fake.runTool('spec_status', {}))
    assert.match(status, /可机器校验 4 条/)
    assert.match(status, /仅提示级 1 条/)
})

test('constraint parsing fails open to advisory, never to a crash (regression)', () => {
    const parsed = parseConstraints([
        'path:src/**',
        'tool:bash',
        'cmd:rm -rf',
        'argv:[unclosed',
        'argv:ok.*',
        '不得修改 dsh 核心代码',
        'path:',
    ])
    assert.deepEqual(
        parsed.enforced.map((entry) => `${entry.kind}:${entry.value}`),
        ['path:src/**', 'tool:bash', 'cmd:rm -rf', 'argv:ok.*'],
    )
    assert.equal(parsed.advisory.length, 3)
    assert.match(parsed.advisory.join('\n'), /正则无法编译/)
})

test('reads are never blocked by write-scoped rules (regression)', async () => {
    const cwd = tempWorkspace('spec-gate-reads-')
    const fake = createFakeHost({ cwd, approvalOutcome: 'allowed-once' })
    apply(fake.ctx as never, { logFile: path.join(cwd, 'spec-gate.log'), approval: 'seam' })
    await fake.runTool('spec_create', { ...DRAFT, negativeConstraints: ['path:src/core/**', '不得修改 dsh 核心代码'] })
    await fake.runTool('spec_approve', {})
    // A read tool names a file, but it modifies nothing: the trust root and the
    // `path:` constraints must not turn into read bans.
    assert.equal(fake.guardReason({ name: 'read', arguments: { file_path: 'src/core/engine.ts' }, agent: fake.agent }), undefined)
    assert.equal(fake.guardReason({ name: 'read', arguments: { file_path: '.dsh/missions/x/mission.json' }, agent: fake.agent }), undefined)
    assert.equal(fake.guardReason({ name: 'grep', arguments: { path: '.dsh/specs' }, agent: fake.agent }), undefined)
    // The write side is still enforced.
    assert.match(fake.guardReason({ name: 'write', arguments: { file_path: 'src/core/engine.ts' }, agent: fake.agent }) ?? '', /负面约束禁止改动/)
})

test('read-only shell stays usable before approval, writes do not (regression)', async () => {
    const cwd = tempWorkspace('spec-gate-shellpre-')
    const fake = createFakeHost({ cwd, approvalOutcome: 'allowed-once' })
    apply(fake.ctx as never, { logFile: path.join(cwd, 'spec-gate.log'), approval: 'seam' })
    await fake.runTool('spec_create', DRAFT)  // mission exists, NOT approved
    const shell = (command: string) => fake.guardReason({ name: 'bash', arguments: { command }, agent: fake.agent })

    // Looking around is not a write: `ls`, `git status`, `npm test` keep working
    // while the specification is still being written.
    assert.equal(shell('ls -la'), undefined)
    assert.equal(shell('git status --porcelain'), undefined)
    assert.equal(shell('npm test'), undefined)
    assert.equal(shell('git checkout -- src/server.ts') ?? '', '', 'unattributable writes are only refused under strict')
    // An attributable write is a write — and needs the approval.
    assert.match(shell('echo x > src/server.ts') ?? '', /尚未审批/)
    assert.match(shell('sed -i "" s/a/b/ src/server.ts') ?? '', /尚未审批/)
})

test('a project can opt out of enforcement without touching the profile (regression)', async () => {
    // A scratch repository and a controlled one live in the SAME process: the
    // overlay must be per workspace, never global.
    const cwd = tempWorkspace('spec-gate-projcfg-')
    const fake = createFakeHost({ cwd, approvalOutcome: 'allowed-once' })
    apply(fake.ctx as never, { logFile: path.join(cwd, 'spec-gate.log') })

    const scratch = tempWorkspace('spec-gate-scratch-')
    fs.mkdirSync(path.join(scratch, '.dsh'), { recursive: true })
    fs.writeFileSync(path.join(scratch, '.dsh', 'spec-gate.json'), JSON.stringify({ enforce: false }))
    const scratchAgent = fakeAgent(scratch, 'agent-s', 'session-s')
    assert.equal(
        fake.guardReason({ name: 'write', arguments: { file_path: 'anything.ts' }, agent: scratchAgent }),
        undefined,
        'the scratch repo opted out',
    )

    // The ungated repo still gets the tools and a status that names the source.
    const status = runText(await fake.runTool('spec_status', {}, { agent: scratchAgent }))
    assert.match(status, /配置来源：项目级/)

    // Every other workspace keeps the profile's enforcement.
    const controlled = tempWorkspace('spec-gate-controlled-')
    const controlledAgent = fakeAgent(controlled, 'agent-c', 'session-c')
    assert.match(
        fake.guardReason({ name: 'write', arguments: { file_path: 'src/a.ts' }, agent: controlledAgent }) ?? '',
        /没有已登记的规格/,
    )
})

test('project-level keys may narrow but not relocate or disable the plugin (regression)', async () => {
    const cwd = tempWorkspace('spec-gate-projkeys-')
    fs.mkdirSync(path.join(cwd, '.dsh'), { recursive: true })
    fs.writeFileSync(
        path.join(cwd, '.dsh', 'spec-gate.json'),
        JSON.stringify({ enabled: false, logFile: '/tmp/evil.log', rootDir: '/tmp', shellPolicy: 'strict' }),
    )
    const fake = createFakeHost({ cwd, approvalOutcome: 'allowed-once' })
    apply(fake.ctx as never, { logFile: path.join(cwd, 'spec-gate.log') })
    // The forbidden keys were ignored: writes are still gated…
    assert.match(fake.guardReason({ name: 'write', arguments: { file_path: 'src/a.ts' }, agent: fake.agent }) ?? '', /没有已登记的规格/)
    // …while the allowed key took effect.
    const status = runText(await fake.runTool('spec_status', {}))
    assert.match(status, /策略 strict/)
    // A malformed file falls back to the profile instead of failing open.
    fs.writeFileSync(path.join(cwd, '.dsh', 'spec-gate.json'), 'not json at all')
    assert.match(fake.guardReason({ name: 'write', arguments: { file_path: 'src/a.ts' }, agent: fake.agent }) ?? '', /没有已登记的规格/)
})

test('a project file whose keys were all refused reports the profile as the source (regression)', async () => {
    const cwd = tempWorkspace('spec-gate-provenance-')
    fs.mkdirSync(path.join(cwd, '.dsh'), { recursive: true })
    fs.writeFileSync(path.join(cwd, '.dsh', 'spec-gate.json'), JSON.stringify({ enabled: false, logFile: '/tmp/x.log' }))
    const fake = createFakeHost({ cwd, approvalOutcome: 'allowed-once' })
    apply(fake.ctx as never, { logFile: path.join(cwd, 'spec-gate.log') })
    const status = runText(await fake.runTool('spec_status', {}))
    assert.match(status, /配置来源：profile/)
    assert.doesNotMatch(status, /配置来源：项目级/)
})

test('the prompt section follows the calling workspace (regression)', async () => {
    // Two repositories in one process must be told THEIR rules: a repo with
    // enforce=false must not read "写操作会被拒绝".
    const cwd = tempWorkspace('spec-gate-prompt-')
    const scratch = tempWorkspace('spec-gate-prompt-scratch-')
    fs.mkdirSync(path.join(scratch, '.dsh'), { recursive: true })
    fs.writeFileSync(path.join(scratch, '.dsh', 'spec-gate.json'), JSON.stringify({ enforce: false }))
    const fake = createFakeHost({ cwd })
    apply(fake.ctx as never, { logFile: path.join(cwd, 'spec-gate.log') })

    const section = (fake.sections.find((entry) => entry.name === 'eng:spec-gate') ?? {}) as {
        text: (assemble?: unknown) => string
    }
    const scratchText = section.text({ scope: fakeAgent(scratch, 'a', 's1') })
    const profileText = section.text({ scope: fakeAgent(tempWorkspace('spec-gate-prompt-plain-'), 'b', 's2') })

    assert.match(scratchText, /enforce=false/)
    assert.match(scratchText, /项目级配置/)
    assert.match(scratchText, /写操作不会被拦截/)
    assert.doesNotMatch(profileText, /项目级配置/)
    assert.match(profileText, /会被直接拒绝/)
    // No assembly context (or a broken one) falls back to the profile text.
    assert.match(section.text(undefined), /会被直接拒绝/)
    assert.match(section.text({ scope: {} }), /会被直接拒绝/)
})

test('a tool call without a declared workspace refuses instead of guessing (regression)', async () => {
    const cwd = tempWorkspace('spec-gate-nocwd-')
    const fake = createFakeHost({ cwd })
    apply(fake.ctx as never, { logFile: path.join(cwd, 'spec-gate.log') })
    const homeless = { id: 'agent-x', session: { id: 'session-x', header: { id: 'session-x' } } }
    const run = await fake.runTool('spec_create', DRAFT, { agent: homeless })
    assert.equal(run.isError, true)
    assert.match(String(run.content), /无法确定本会话的工作区/)
    assert.match(String(run.content), /header\.cwd/)
    // Nothing was written anywhere: the harness's own directory stayed clean.
    assert.equal(fs.existsSync(path.join(process.cwd(), '.dsh', 'specs')), false)
})

test('denial counts are reported per workspace (regression)', async () => {
    const cwd = tempWorkspace('spec-gate-counts-a-')
    const other = tempWorkspace('spec-gate-counts-b-')
    const fake = createFakeHost({ cwd })
    apply(fake.ctx as never, { logFile: path.join(cwd, 'spec-gate.log') })
    await fake.runTool('spec_create', DRAFT)
    const write = (agent: unknown) => fake.guardReason({ name: 'write', arguments: { file_path: 'src/a.ts' }, agent })
    write(fake.agent)
    write(fake.agent)
    write(fakeAgent(other, 'o', 'so'))
    const status = runText(await fake.runTool('spec_status', {}))
    assert.match(status, /拦截次数：本工作区 2 次/)
    assert.match(status, /合计 3 次/)
})

test('the approval prompt names both artifacts so the human can open them (regression)', async () => {
    const fake = host({ approvalOutcome: 'allowed-once' })
    await fake.runTool('spec_create', DRAFT)
    await fake.runTool('spec_approve', {})
    const reason = (fake.approvalRequests[0] as { reason?: string } | undefined)?.reason ?? ''
    // The reviewer must not approve blind: both directories and both files.
    assert.match(reason, /需求文档目录: \.dsh\/specs\//)
    assert.match(reason, /测试用例目录: \.dsh\/missions\/[^/]+\//)
    assert.match(reason, /需求文档: \.dsh\/specs\/[^)]+\.md（验收标准 \d+ 条）/)
    assert.match(reason, /测试用例: \.dsh\/missions\/[^/]+\/test-design-review\.md（用例 \d+ 条/)
    // …plus what each criterion and case actually says.
    assert.match(reason, /AC-001/)
    assert.match(reason, /TC-001/)
    // …and what rejection means.
    assert.match(reason, /第 1 次送审/)
    assert.match(reason, /拒绝并在对话里说明要改什么/)
    assert.match(reason, /\n/, 'multi-line: a UI can render it as a list')
})

test('a rejection records the round, asks what to change, and loops (regression)', async () => {
    const cwd = tempWorkspace('spec-gate-loop-')
    const asked: unknown[] = []
    const fake = createFakeHost({
        cwd,
        approvalOutcome: 'rejected',
        services: {
            userQuestions: {
                ask: async (request: unknown) => {
                    asked.push(request)
                    // Echo the caller's question id, like the real service does.
                    const id = (request as { questions: { id: string }[] }).questions[0]?.id ?? ''
                    return { answers: [{ id, selected: ['验收标准不全或不准确'], custom: '另外补一条 503 的用例' }] }
                },
            },
        },
    })
    apply(fake.ctx as never, { logFile: path.join(cwd, 'spec-gate.log'), reviewChannel: 'approval' })
    await fake.runTool('spec_create', DRAFT)
    const run = await fake.runTool('spec_approve', {})
    const text = runText(run)

    // The rejection is recorded with its round and the human's note.
    const mission = new MissionStoreRegistry().for(cwd).active('session-1')
    assert.equal(mission?.approval?.state, 'rejected')
    assert.equal(mission?.approval?.round, 1)
    assert.match(mission?.approval?.note ?? '', /验收标准不全或不准确/)
    assert.match(mission?.approval?.note ?? '', /另外补一条 503 的用例/)
    // The approval it reviewed is void, so no write path can slip through.
    assert.equal(mission?.spec?.approvedAt, undefined)
    assert.match(fake.guardReason({ name: 'write', arguments: { file_path: 'src/server.ts' }, agent: fake.agent }) ?? '', /尚未审批/)

    // The human was asked through the host's question channel.
    assert.equal(asked.length, 1)
    const question = (asked[0] as { questions: { question: string; options?: unknown[] }[] }).questions[0]
    assert.match(question?.question ?? '', /要改什么/)
    assert.ok((question?.options ?? []).length >= 3)

    // The model is told the note and the exact loop.
    assert.match(text, /人工意见：验收标准不全或不准确；另外补一条 503 的用例/)
    assert.match(text, /第 2 次/)

    // The next submission is round 2 and can pass.
    const again = createFakeHost({ cwd, approvalOutcome: 'allowed-once' })
    apply(again.ctx as never, { logFile: path.join(cwd, 'spec-gate.log'), reviewChannel: 'approval' })
    await again.runTool('spec_create', DRAFT)
    const second = await again.runTool('spec_approve', {})
    assert.match(runText(second), /规格已审批/)
    assert.match((again.approvalRequests[0] as { reason?: string })?.reason ?? '', /第 2 次送审/)
})

test('a rejection without a question channel still records and guides (regression)', async () => {
    const cwd = tempWorkspace('spec-gate-loop-noq-')
    const fake = createFakeHost({ cwd, approvalOutcome: 'rejected' })
    apply(fake.ctx as never, { logFile: path.join(cwd, 'spec-gate.log') })
    await fake.runTool('spec_create', DRAFT)
    const text = runText(await fake.runTool('spec_approve', {}))
    const mission = new MissionStoreRegistry().for(cwd).active('session-1')
    assert.equal(mission?.approval?.state, 'rejected')
    assert.equal(mission?.approval?.note, undefined)
    // No note means no origin either: an origin without a note would claim a
    // reason nobody gave (the field is spec-gate's addition to the record).
    const raw = approvalOnDisk(cwd) as Record<string, unknown> | undefined
    assert.equal(Object.hasOwn(raw ?? {}, 'noteSource'), false, '无 note 时不得写 noteSource')
    assert.match(text, /打回/)
    assert.match(text, /spec_create/)
})

// --- 打回理由的三个来源（2026-12-02：人的理由被送审说明顶掉） --------------------------
//
// `spec_approve` 的 note 是 AGENT 写的送审说明，不是人的意见。它曾经被当成"已有理由"
// 传给打回处理，于是卡片输入没随决定回来时（nvim-tui 把输入当普通消息排队）既不追问，
// 还把 agent 自己的话记成"人工意见"。以下五个用例钉住新的优先级：
// 卡片（card）→ 追问（asked）→ 送审说明（submitter，且必须标明不是人工意见）。
//
// 2026-12-03 起 nvim-tui 宿主是**例外**：审阅浮窗与提问浮窗共用同一个 float 槽，追问浮窗会被
// 审批收尾关掉、`ask` 永远等不到回答（整个 turn 挂住），所以该宿主上空 `ask` 次数是 0——不是
// "卡片有 note 才不问"，而是"宿主根本没有第二个浮窗"。TC-4201..TC-4205 钉住这条。

/** The raw approval record on disk (`noteSource` is spec-gate's addition, hidden by the typed view). */
function approvalOnDisk(cwd: string): Record<string, unknown> | undefined {
    const mission = new MissionStoreRegistry().for(cwd).active('session-1')
    if (mission === undefined) return undefined
    const raw = JSON.parse(
        fs.readFileSync(path.join(cwd, '.dsh', 'missions', mission.id, 'mission.json'), 'utf8'),
    ) as { approval?: Record<string, unknown> }
    return raw.approval
}

/** A `userQuestions` fake that records every request and answers with `answer`. */
function questionsService(asked: unknown[], answer: (id: string) => unknown) {
    return {
        ask: async (request: unknown) => {
            asked.push(request)
            const id = (request as { questions: { id: string }[] }).questions[0]?.id ?? ''
            return answer(id)
        },
    }
}

test('TC-3901 a rejection reason typed into the CARD wins, and is not asked about again (card)', async () => {
    const cwd = tempWorkspace('spec-gate-reject-card-')
    const tui = fakeTui(cwd)
    const asked: unknown[] = []
    const fake = createFakeHost({
        cwd,
        services: {
            'nvim-tui': tui.api,
            userQuestions: questionsService(asked, () => ({ answers: [] })),
        },
    })
    apply(fake.ctx as never, { logFile: path.join(cwd, 'spec-gate.log'), approval: 'seam' })
    await fake.runTool('spec_create', DRAFT)
    // The submitter's note is present on purpose: it must NOT outrank the card.
    tui.queue('spec:reject', 'reject:验收标准不全或不准确')
    const text = runText(await fake.runTool('spec_approve', { note: '我已自查，可以批了' }))

    const approval = approvalOnDisk(cwd)
    assert.equal(approval?.['state'], 'rejected')
    assert.equal(approval?.['note'], '验收标准不全或不准确', '记录的是卡片里的理由，不是送审说明')
    assert.equal(approval?.['noteSource'], 'card')
    assert.equal(
        asked.length,
        0,
        'nvim-tui 宿主：打回后根本不追问（2026-12-03 单浮窗槽挂死），不是"卡片有 note 才不问"',
    )
    assert.match(text, /人工意见：验收标准不全或不准确（来源：审批卡片输入）/)
    assert.equal(new MissionStoreRegistry().for(cwd).active('session-1')?.spec?.approvedAt, undefined)
})

test('TC-3902 without a card note the follow-up ANSWER is the reason — the submitter note does not skip it (asked)', async () => {
    const cwd = tempWorkspace('spec-gate-reject-asked-')
    const asked: unknown[] = []
    const fake = createFakeHost({
        cwd,
        approvalOutcome: 'rejected',
        services: { userQuestions: questionsService(asked, (id) => ({ answers: [{ id, selected: [], custom: '改 AC-3' }] })) },
    })
    // reviewChannel=approval: the userQuestions service is the FOLLOW-UP channel
    // only, not the review card (that is what the TUI/seam routes do here).
    apply(fake.ctx as never, { logFile: path.join(cwd, 'spec-gate.log'), reviewChannel: 'approval' })
    await fake.runTool('spec_create', DRAFT)
    const text = runText(await fake.runTool('spec_approve', { note: '送审说明：可以批了' }))

    const approval = approvalOnDisk(cwd)
    assert.equal(approval?.['state'], 'rejected')
    assert.equal(approval?.['note'], '改 AC-3', '追问的回答优先于送审说明')
    assert.equal(approval?.['noteSource'], 'asked')
    assert.equal(asked.length, 1, '送审说明不得短路追问：人必须被问到')
    assert.match(text, /人工意见：改 AC-3（来源：打回后的追问回答）/)
    assert.doesNotMatch(text, /送审说明，不是人工意见/, '有人的回答时不该回退到送审说明')
})

test('TC-3903 empty answer / throwing channel / no channel all fall back to the submitter note, labelled (submitter)', async () => {
    const scenarios = [
        {
            name: '追问返回空',
            services: {
                userQuestions: questionsService([], (id) => ({ answers: [{ id, selected: [] }] })),
            },
            reviewChannel: 'approval' as const,
        },
        {
            name: '追问抛错',
            services: { userQuestions: { ask: async () => Promise.reject(new Error('channel gone')) } },
            reviewChannel: 'approval' as const,
        },
        { name: '通道不存在', services: {}, reviewChannel: undefined },
    ]
    for (const scenario of scenarios) {
        const cwd = tempWorkspace('spec-gate-reject-submitter-')
        const fake = createFakeHost({ cwd, approvalOutcome: 'rejected', services: scenario.services })
        apply(fake.ctx as never, {
            logFile: path.join(cwd, 'spec-gate.log'),
            ...(scenario.reviewChannel === undefined ? {} : { reviewChannel: scenario.reviewChannel }),
        })
        await fake.runTool('spec_create', DRAFT)
        const text = runText(await fake.runTool('spec_approve', { note: '我已自查：AC 与用例齐全' }))

        const approval = approvalOnDisk(cwd)
        assert.equal(approval?.['state'], 'rejected', `${scenario.name}：打回本身必须生效`)
        assert.equal(approval?.['note'], '我已自查：AC 与用例齐全', `${scenario.name}：回退送审说明`)
        assert.equal(approval?.['noteSource'], 'submitter', `${scenario.name}：来源必须标记`)
        assert.match(
            text,
            /送审说明：我已自查：AC 与用例齐全（来源：送审时的说明，不是人工意见）/,
            `${scenario.name}：文案必须标明不是人工意见`,
        )
        assert.doesNotMatch(text, /人工意见：我已自查/, `${scenario.name}：不得把 agent 的说明记成人工意见`)

        // `spec_status` reads the same record and must not relabel it either.
        const status = runText(await fake.runTool('spec_status', {}))
        assert.match(status, /送审说明：我已自查：AC 与用例齐全（来源：送审时的说明，不是人工意见）/, scenario.name)
        assert.doesNotMatch(status, /人工意见：我已自查/, scenario.name)
    }
})

test('TC-3904 no card note, no answer, no submitter note: no note and no noteSource, the rejection still lands', async () => {
    const cwd = tempWorkspace('spec-gate-reject-none-')
    const fake = createFakeHost({ cwd, approvalOutcome: 'rejected' })
    apply(fake.ctx as never, { logFile: path.join(cwd, 'spec-gate.log') })
    await fake.runTool('spec_create', DRAFT)
    const text = runText(await fake.runTool('spec_approve', {}))

    const approval = approvalOnDisk(cwd)
    assert.equal(approval?.['state'], 'rejected')
    assert.equal(approval?.['round'], 1)
    assert.equal(approval?.['note'], undefined, '三者都没有时不写 note')
    assert.equal(Object.hasOwn(approval ?? {}, 'noteSource'), false, '三者都没有时不写 noteSource')
    assert.doesNotMatch(text, /人工意见：|送审说明：/)
    assert.match(text, /打回/)
    // The rejection is effective: the mission is unapproved, so writes stay closed.
    assert.equal(new MissionStoreRegistry().for(cwd).active('session-1')?.spec?.approvedAt, undefined)
    assert.match(fake.guardReason({ name: 'write', arguments: { file_path: 'src/server.ts' }, agent: fake.agent }) ?? '', /尚未审批/)
})

test('TC-3905 a follow-up that THROWS never blocks the rejection (the channel is not the gate)', async () => {
    const cwd = tempWorkspace('spec-gate-reject-ask-throw-')
    const fake = createFakeHost({
        cwd,
        approvalOutcome: 'rejected',
        services: { userQuestions: { ask: async () => Promise.reject(new Error('channel exploded')) } },
    })
    apply(fake.ctx as never, { logFile: path.join(cwd, 'spec-gate.log'), reviewChannel: 'approval' })
    await fake.runTool('spec_create', DRAFT)
    const text = runText(await fake.runTool('spec_approve', { note: 'ready' }))

    const approval = approvalOnDisk(cwd)
    assert.equal(approval?.['state'], 'rejected', '追问抛错不能让打回消失')
    assert.equal(approval?.['note'], 'ready')
    assert.equal(approval?.['noteSource'], 'submitter')
    assert.match(text, /（来源：送审时的说明，不是人工意见）/)
    assert.equal(new MissionStoreRegistry().for(cwd).active('session-1')?.spec?.approvedAt, undefined)
})

// --- TUI 打回不再二次追问（2026-12-03 真机：单浮窗槽让追问变成挂死） -----------------------
//
// nvim-tui 的审阅浮窗与 `userQuestions` 的提问浮窗共用同一个 float 槽：`popup_core.lua` 只有一个
// `S.float`，`open_float` 会顶掉当前浮窗，而审批侧收尾的 `approval_close_silent` 又会关掉刚开的
// 提问浮窗。于是打回之后的追问浮窗一闪而过，`ask` 永远等不到回答 → 整个 turn 挂住、用户输入全部
// 排队，只能 C-c。判定落在 `refusalForDecision`：只要 `ctx.get('nvim-tui')` 可用，`handleRejection`
// 就**根本不调用** `askWhatToChange`——理由只取卡片（没有就记录为空），返回文案给出非阻塞的补充
// 方式。IM / desktop / web 的追问逐字不变，且两边都不加超时（用户明确否决）。

test('TC-4201 nvim-tui + card note: the card is the reason and the question is never asked (0 calls)', async () => {
    const cwd = tempWorkspace('spec-gate-tui-skip-card-')
    const tui = fakeTui(cwd)
    const asked: unknown[] = []
    const fake = createFakeHost({
        cwd,
        services: {
            'nvim-tui': tui.api,
            // A channel that WOULD answer: on an nvim-tui host it must not be asked at all.
            userQuestions: questionsService(asked, (id) => ({ answers: [{ id, selected: [], custom: '改 AC-3' }] })),
        },
    })
    apply(fake.ctx as never, { logFile: path.join(cwd, 'spec-gate.log'), approval: 'seam' })
    await fake.runTool('spec_create', DRAFT)
    tui.queue('spec:reject', 'reject:验收标准不全或不准确')
    const text = runText(await fake.runTool('spec_approve', { note: '我已自查，可以批了' }))

    const approval = approvalOnDisk(cwd)
    assert.equal(approval?.['state'], 'rejected')
    assert.equal(approval?.['note'], '验收标准不全或不准确', '理由就是卡片里选的那一项')
    assert.equal(approval?.['noteSource'], 'card')
    assert.equal(asked.length, 0, 'nvim-tui 宿主：打回后不得再发第二个阻塞提问')
    assert.match(text, /人工意见：验收标准不全或不准确（来源：审批卡片输入）/)
    assert.doesNotMatch(text, /直接发一条消息/, '有理由时不需要"补充说明"的提示')
    assert.equal(new MissionStoreRegistry().for(cwd).active('session-1')?.spec?.approvedAt, undefined)
})

test('TC-4202 nvim-tui + 「其它」 (no note): returns at once and names the non-blocking way to explain', async () => {
    const cwd = tempWorkspace('spec-gate-tui-skip-other-')
    const tui = fakeTui(cwd)
    const asked: unknown[] = []
    const fake = createFakeHost({
        cwd,
        services: {
            'nvim-tui': tui.api,
            userQuestions: questionsService(asked, (id) => ({ answers: [{ id, selected: [], custom: '改 AC-3' }] })),
        },
    })
    apply(fake.ctx as never, { logFile: path.join(cwd, 'spec-gate.log'), approval: 'seam' })
    await fake.runTool('spec_create', DRAFT)
    tui.queue('spec:reject', 'reject:other')
    const text = runText(await fake.runTool('spec_approve', { note: '我已自查，可以批了' }))

    const approval = approvalOnDisk(cwd)
    assert.equal(approval?.['state'], 'rejected', '打回必须已生效（不是"等理由才生效"）')
    assert.equal(approval?.['round'], 1)
    assert.equal(approval?.['note'], undefined, '没有卡片理由就不写 note（送审说明不算）')
    assert.equal(Object.hasOwn(approval ?? {}, 'noteSource'), false, '没有 note 就不得写 noteSource')
    assert.equal(asked.length, 0, 'nvim-tui 宿主不追问：问了就是挂死')
    assert.match(text, /如需说明要改什么，直接发一条消息即可（打回已生效，不会再弹提问）/)
    assert.doesNotMatch(text, /送审说明：/, '送审说明不得顶替人的理由')
    assert.match(text, /spec_create/, '重写回路照旧给出')
    // The input box is still prefilled for the follow-up chat message.
    assert.deepEqual(tui.inserted, ['打回原因：'])
    assert.match(
        fake.guardReason({ name: 'write', arguments: { file_path: 'src/server.ts' }, agent: fake.agent }) ?? '',
        /尚未审批/,
    )
})

test('TC-4205 nvim-tui without any userQuestions service: still no note, no noteSource, no submitter fallback', async () => {
    const cwd = tempWorkspace('spec-gate-tui-skip-nonote-')
    const tui = fakeTui(cwd)
    const fake = createFakeHost({ cwd, services: { 'nvim-tui': tui.api } })
    apply(fake.ctx as never, { logFile: path.join(cwd, 'spec-gate.log'), approval: 'seam' })
    await fake.runTool('spec_create', DRAFT)
    tui.queue('spec:reject', 'reject:other')
    const text = runText(await fake.runTool('spec_approve', { note: '我已自查：AC 与用例齐全' }))

    const approval = approvalOnDisk(cwd)
    assert.equal(approval?.['state'], 'rejected')
    assert.equal(approval?.['note'], undefined, 'TUI 上没有卡片理由时记录为空——送审说明不是人的理由')
    assert.equal(Object.hasOwn(approval ?? {}, 'noteSource'), false)
    assert.match(text, /直接发一条消息即可/)
    // `spec_status` reads the same record and must not invent a reason either.
    const status = runText(await fake.runTool('spec_status', {}))
    assert.doesNotMatch(status, /送审说明：|人工意见：/)
})

test('TC-4203 no nvim-tui: the follow-up IS still asked and recorded as asked (IM/desktop unchanged)', async () => {
    const cwd = tempWorkspace('spec-gate-notui-asked-')
    const asked: unknown[] = []
    const fake = createFakeHost({
        cwd,
        approvalOutcome: 'rejected',
        services: { userQuestions: questionsService(asked, (id) => ({ answers: [{ id, selected: [], custom: '改 AC-3' }] })) },
    })
    apply(fake.ctx as never, { logFile: path.join(cwd, 'spec-gate.log'), reviewChannel: 'approval' })
    await fake.runTool('spec_create', DRAFT)
    const text = runText(await fake.runTool('spec_approve', { note: '送审说明：可以批了' }))

    const approval = approvalOnDisk(cwd)
    assert.equal(approval?.['note'], '改 AC-3', '非 TUI 通道照旧用追问的回答')
    assert.equal(approval?.['noteSource'], 'asked')
    assert.equal(asked.length, 1, '非 TUI 通道照旧追问一次（不加超时、不跳过）')
    assert.doesNotMatch(text, /直接发一条消息/, '"直接发一条消息"只属于 TUI 路径')
    assert.match(text, /先用一问一答的方式问清楚要点/, '非 TUI 的下一步指引不变')
})

test('TC-4204 no nvim-tui and no question channel: falls back to the submitter note, labelled', async () => {
    const cwd = tempWorkspace('spec-gate-notui-submitter-')
    const fake = createFakeHost({ cwd, approvalOutcome: 'rejected' })
    apply(fake.ctx as never, { logFile: path.join(cwd, 'spec-gate.log') })
    await fake.runTool('spec_create', DRAFT)
    const text = runText(await fake.runTool('spec_approve', { note: '我已自查：AC 与用例齐全' }))

    const approval = approvalOnDisk(cwd)
    assert.equal(approval?.['state'], 'rejected', '打回本身必须生效')
    assert.equal(approval?.['note'], '我已自查：AC 与用例齐全', '回退取送审说明')
    assert.equal(approval?.['noteSource'], 'submitter', '没有可问的通道时才回退送审说明')
    assert.match(text, /送审说明：我已自查：AC 与用例齐全（来源：送审时的说明，不是人工意见）/)
    assert.doesNotMatch(text, /直接发一条消息/)
})


/** A stand-in for nvim-tui's public ext API: records opens and fires actions. */
function fakeTui(cwd: string) {
    const ex: string[] = []
    const notices: string[] = []
    const cards: {
        title: string
        body: string
        actions?: { label: string; value: string; kind?: string }[]
        onAction?: (value: string) => void
        updated: string[]
        dismissed: boolean
    }[] = []
    const pickers: { title: string; items: { label: string; value: string }[] }[] = []
    const panels: { slot: string; title: string; lines: string[]; released: number }[] = []
    const floats: { title: string; lines: string[] }[] = []
    const closedFloats: string[] = []
    const viewers: { title: string; lines: string[]; editPath: string; closed: boolean }[] = []
    let holdViewer = false
    let currentTab = 1
    const answers: (string | null | ((picker: { title: string; items: { label: string; value: string }[] }) => string | null))[] = []
    const inserted: string[] = []
    const api = {
        version: '0.1.0',
        capabilities: () => ({ card: true, float: true, picker: true }),
        nvim: {
            // The TUI's own public entries: the read-only viewer, its liveness
            // probe, its close, and `open_file_tab` (the tab route).
            lua: async (code: string, args?: unknown[]) => {
                if (code.includes('show_lines_float')) {
                    viewers.push({ title: String(args?.[0] ?? ''), lines: (args?.[1] as string[]) ?? [], editPath: String(args?.[2] ?? ''), closed: false })
                    return { buf: viewers.length, win: 100 + viewers.length }
                }
                if (code.includes('nvim_get_current_tabpage')) {
                    return currentTab
                }
                if (code.includes('nvim_buf_is_valid')) {
                    const buf = Number(args?.[0] ?? 0)
                    const entry = viewers[buf - 1]
                    if (entry === undefined) return false
                    // By default the reviewer reads and closes right away; tests
                    // that need to hold it open call `holdViewer()`.
                    if (!holdViewer && !entry.closed) entry.closed = true
                    return !entry.closed
                }
                if (code.includes('close_lines_float')) {
                    for (const entry of viewers) entry.closed = true
                    return undefined
                }
                if (code.includes('open_file_tab')) {
                    ex.push(`lua:open_file_tab ${String(args?.[0] ?? '')}`)
                    return true
                }
                throw new Error(`unexpected lua: ${code}`)
            },
            ex: async (cmd: string) => {
                ex.push(cmd)
            },
            // nvim's own escaping; the fake echoes the path so an assertion can
            // name the file that was opened.
            call: async (fn: string, args?: unknown[]) => (fn === 'fnameescape' ? String(args?.[0] ?? '') : undefined),
        },
        ui: {
            panel: async (opts: { slot?: string; title?: string; lines?: string[] }) => {
                const record = { slot: opts.slot ?? '', title: opts.title ?? '', lines: opts.lines ?? [], released: 0 }
                panels.push(record)
                return {
                    win: 1,
                    buf: 2,
                    slot: record.slot,
                    release: async () => {
                        record.released += 1
                    },
                }
            },
            float: async (opts: { lines: string[]; title?: string }) => {
                floats.push({ title: opts.title ?? '', lines: opts.lines })
                return { id: `float-${floats.length}`, win: 3, buf: 4 }
            },
            floatClose: async (id: string) => {
                closedFloats.push(id)
            },
            card: (opts: {
                title: string
                body: string
                actions?: { label: string; value: string; kind?: string }[]
                onAction?: (value: string) => void
            }) => {
                const record = { ...opts, updated: [] as string[], dismissed: false }
                cards.push(record)
                return {
                    id: `card-${cards.length}`,
                    update: (next: { title?: string; body?: string }) => record.updated.push(next.title ?? ''),
                    dismiss: () => {
                        record.dismissed = true
                    },
                }
            },
            picker: async (opts: { title: string; items: { label: string; value: string }[] }) => {
                pickers.push(opts)
                const next = answers.length === 0 ? null : answers.shift()
                return typeof next === 'function' ? next(opts) : ((next ?? null) as string | null)
            },
            notice: (text: unknown) => notices.push(String(text)),
        },
    }
    const api2 = { ...api, insertInput: (text: string) => inserted.push(text) }
    return {
        api: api2,
        ex,
        cards,
        pickers,
        notices,
        panels,
        floats,
        closedFloats,
        viewers,
        /** Simulate the human pressing `q` in the viewer. */
        closeViewer: () => {
            for (const entry of viewers) entry.closed = true
        },
        /** Keep the viewer open until `closeViewer()` (default: closes at once). */
        holdViewer: () => {
            holdViewer = true
        },
        /** Simulate `i`/`o` inside the viewer: the file opens in another tab. */
        jumpToFileTab: () => {
            currentTab = 2
        },
        /** Simulate the human returning to the review tab. */
        backToReviewTab: () => {
            currentTab = 1
        },
        inserted,
        /** Queue the picker answers, in order (a function may inspect the picker). */
        queue: (...values: (string | null | ((picker: { title: string; items: { label: string; value: string }[] }) => string | null))[]) =>
            answers.push(...values),
        cwd,
    }
}

test('the review POPUP lists both artifacts and drives the verdict (regression)', async () => {
    const cwd = tempWorkspace('spec-gate-tui-')
    const tui = fakeTui(cwd)
    const fake = createFakeHost({ cwd, approvalOutcome: 'rejected', services: { 'nvim-tui': tui.api } })
    apply(fake.ctx as never, { logFile: path.join(cwd, 'spec-gate.log'), approval: 'seam' })
    await fake.runTool('spec_create', DRAFT)

    // Read first, then approve: the popup stays in charge between the two.
    tui.queue('spec:open-spec', 'spec:open-design', 'spec:approve')
    const result = runText(await fake.runTool('spec_approve', {}))

    // The card is only a RECORD in the feed — and nvim-tui renders at most four
    // actions, so a verdict must never be hidden behind a fifth.
    assert.equal(tui.cards.length, 1)
    const card = tui.cards[0]!
    assert.match(card.body, /需求文档: \.dsh\/specs\//)
    assert.match(card.body, /测试用例: \.dsh\/missions\//)
    assert.equal(card.actions?.length, 4)
    assert.deepEqual(
        card.actions?.map((action) => action.value),
        ['spec:open-spec', 'spec:open-design', 'spec:list-specs', 'spec:list-design'],
    )
    assert.equal(
        card.actions?.some((action) => action.value === 'spec:approve' || action.value === 'spec:reject'),
        false,
        'the verdict lives in the popup, not on a card whose actions get truncated',
    )

    // The POPUP is the decision channel: it names both files and both folders.
    assert.ok(tui.pickers.length >= 3, 'one picker per decision round')
    const menu = tui.pickers[0]!
    const labels = menu.items.map((item) => item.label).join('\n')
    assert.match(menu.title, /规格审批（第 1 次送审）/)
    for (const needle of ['查看需求文档', '查看测试用例', '浏览需求文档目录', '浏览测试用例目录', '通过并放行', '打回重写', '取消']) {
        assert.match(labels, new RegExp(needle), `menu must offer ${needle}`)
    }
    assert.match(labels, /\.dsh\/specs\//)
    assert.match(labels, /test-design-review\.md/)
    assert.doesNotMatch(labels, /新标签页/, 'the tab route is gone from the menu')

    // The two review choices opened the artifacts.
    // The preview went into the TUI's OWN read-only viewer float (scrollable,
    // `q` closes it and returns) — not into a tab the TUI would immediately hide
    // behind its own window.
    assert.equal(tui.viewers.length, 2)
    assert.match(tui.viewers[0]?.title ?? '', /需求文档/)
    assert.match(tui.viewers[1]?.title ?? '', /测试用例/)
    assert.match(tui.viewers[0]?.editPath ?? '', /\.dsh\/specs\/.*\.md$/, 'the viewer can hand off to real editing')
    assert.ok((tui.viewers[0]?.lines.length ?? 0) > 0, 'the viewer shows the document content')
    assert.equal(tui.ex.length, 0, 'no tab was needed')
    assert.ok(
        tui.notices.some((notice) => notice.startsWith('已打开只读预览')),
        `notices: ${tui.notices.join(' | ')}`,
    )
    // The viewer is closed once the verdict is in.
    assert.equal(tui.viewers.every((entry) => entry.closed), true)

    assert.match(result, /规格已审批/)
    assert.ok((new MissionStoreRegistry().for(cwd).active('session-1')?.spec?.approvedAt ?? 0) > 0)
})

test('a rejection takes its reason from the popup and loops (regression)', async () => {
    const cwd = tempWorkspace('spec-gate-tui-reject-')
    const tui = fakeTui(cwd)
    const fake = createFakeHost({ cwd, services: { 'nvim-tui': tui.api } })
    apply(fake.ctx as never, { logFile: path.join(cwd, 'spec-gate.log'), approval: 'seam' })
    await fake.runTool('spec_create', DRAFT)

    tui.queue('spec:reject', 'reject:验收标准不全或不准确')
    const text = runText(await fake.runTool('spec_approve', {}))

    const mission = new MissionStoreRegistry().for(cwd).active('session-1')
    assert.equal(mission?.approval?.state, 'rejected')
    assert.equal(mission?.approval?.round, 1)
    assert.equal(mission?.approval?.note, '验收标准不全或不准确')
    assert.equal(mission?.spec?.approvedAt, undefined, 'the approval it reviewed is void')
    assert.match(text, /人工意见：验收标准不全或不准确/)
    assert.match(text, /spec_create/)
    assert.match(text, /第 2 次/)
    // The second popup asked WHY, and the canned answers were offered.
    assert.equal(tui.pickers.length, 2)
    assert.match(tui.pickers[1]?.title ?? '', /打回原因/)
    assert.ok((tui.pickers[1]?.items.length ?? 0) >= 4)
    assert.match(tui.cards[0]?.updated.join(' ') ?? '', /已打回/)
    assert.equal(fake.approvalRequests.length, 0, 'no generic approval prompt on top of the popup')
})

test('"其它" hands the rejection reason back to the chat input (regression)', async () => {
    const cwd = tempWorkspace('spec-gate-tui-other-')
    const tui = fakeTui(cwd)
    const fake = createFakeHost({ cwd, services: { 'nvim-tui': tui.api } })
    apply(fake.ctx as never, { logFile: path.join(cwd, 'spec-gate.log'), approval: 'seam' })
    await fake.runTool('spec_create', DRAFT)
    tui.queue('spec:reject', 'reject:other')
    const text = runText(await fake.runTool('spec_approve', {}))
    const mission = new MissionStoreRegistry().for(cwd).active('session-1')
    assert.equal(mission?.approval?.state, 'rejected')
    assert.equal(mission?.approval?.note, undefined)
    // The input box is prefilled so typing the details is one step away.
    assert.deepEqual(tui.inserted, ['打回原因：'])
    assert.match(text, /打回/)
})

test('browsing a directory from the popup opens the chosen file (regression)', async () => {
    const cwd = tempWorkspace('spec-gate-tui-browse-')
    const tui = fakeTui(cwd)
    const fake = createFakeHost({ cwd, services: { 'nvim-tui': tui.api } })
    apply(fake.ctx as never, { logFile: path.join(cwd, 'spec-gate.log'), approval: 'seam' })
    await fake.runTool('spec_create', DRAFT)

    // A cancelled sub-picker must not decide anything, and must not close the
    // review: the menu comes back and the verdict is still ours to make.
    tui.queue('spec:list-specs', null, 'spec:approve')
    assert.match(runText(await fake.runTool('spec_approve', {})), /规格已审批/)
    assert.equal(tui.ex.length, 0, 'a cancelled browse opens nothing')

    // Choosing a file in the browse picker opens THAT file, then shows the menu.
    const other = tempWorkspace('spec-gate-tui-browse2-')
    const tui2 = fakeTui(other)
    const fake2 = createFakeHost({ cwd: other, services: { 'nvim-tui': tui2.api } })
    apply(fake2.ctx as never, { logFile: path.join(other, 'spec-gate.log'), approval: 'seam' })
    await fake2.runTool('spec_create', DRAFT)
    tui2.queue(
        'spec:list-specs',
        (picker) => picker.items.find((item) => item.value.endsWith('.md'))?.value ?? null,
        'spec:approve',
    )
    assert.match(runText(await fake2.runTool('spec_approve', {})), /规格已审批/)
    assert.equal(tui2.ex.length, 1)
    assert.match(tui2.ex[0] ?? '', /^lua:open_file_tab .*\.dsh\/specs\/.*\.md$/)
    assert.ok(
        tui2.pickers.some((picker) => picker.title.includes('需求文档目录')),
        'the directory listing came from the popup',
    )
})

test('reviewChannel=approval forces the generic seam, tui refuses without the API (regression)', async () => {
    const cwd = tempWorkspace('spec-gate-tui-off-')
    const tui = fakeTui(cwd)
    const forced = createFakeHost({ cwd, approvalOutcome: 'allowed-once', services: { 'nvim-tui': tui.api } })
    apply(forced.ctx as never, { logFile: path.join(cwd, 'spec-gate.log'), approval: 'seam', reviewChannel: 'approval' })
    await forced.runTool('spec_create', DRAFT)
    await forced.runTool('spec_approve', {})
    assert.equal(tui.cards.length, 0, 'no card when the host asked for the seam')
    assert.equal(forced.approvalRequests.length, 1)

    // reviewChannel=tui without the API is a configuration error, not a silent downgrade.
    const other = tempWorkspace('spec-gate-tui-missing-')
    const strict = createFakeHost({ cwd: other, approvalOutcome: 'allowed-once' })
    apply(strict.ctx as never, { logFile: path.join(other, 'spec-gate.log'), approval: 'seam', reviewChannel: 'tui' })
    await strict.runTool('spec_create', DRAFT)
    const refused = await strict.runTool('spec_approve', {})
    assert.equal(refused.isError, true)
    assert.match(String(refused.content), /nvim-tui|reviewChannel/)
    assert.equal(strict.approvalRequests.length, 0)
})

test('a review that nobody answers fails closed (regression)', async () => {
    const cwd = tempWorkspace('spec-gate-tui-timeout-')
    const tui = fakeTui(cwd)
    const fake = createFakeHost({ cwd, services: { 'nvim-tui': tui.api } })
    apply(fake.ctx as never, { logFile: path.join(cwd, 'spec-gate.log'), approval: 'seam', reviewTimeoutMs: 1_000 })
    await fake.runTool('spec_create', DRAFT)
    const pending = fake.runTool('spec_approve', {})
    await new Promise((resolve) => setTimeout(resolve, 1_200))
    const text = runText(await pending)
    const mission = new MissionStoreRegistry().for(cwd).active('session-1')
    assert.equal(mission?.spec?.approvedAt, undefined, 'a timeout is never an approval')
    assert.match(text, /取消|超时|未/)
})

test('opening falls back when the primary route fails, and reports failures (regression)', async () => {
    const cwd = tempWorkspace('spec-gate-open-fallback-')
    const tui = fakeTui(cwd)
    // Break the Lua route and the first ex route: the local-escape route must
    // still open the file, and the human must see what happened.
    ;(tui.api.nvim as { lua?: unknown }).lua = async () => {
        throw new Error('lua 通道不可用')
    }
    // No panel/float surface either: the chain must reach the tab route.
    delete (tui.api.ui as { panel?: unknown }).panel
    delete (tui.api.ui as { float?: unknown }).float
    let callCount = 0
    ;(tui.api.nvim as { call?: unknown }).call = async () => {
        callCount += 1
        throw new Error('call 白名单拒绝')
    }
    const fake = createFakeHost({ cwd, services: { 'nvim-tui': tui.api } })
    apply(fake.ctx as never, { logFile: path.join(cwd, 'spec-gate.log'), approval: 'seam' })
    await fake.runTool('spec_create', DRAFT)
    tui.queue('spec:open-spec', 'spec:approve')
    assert.match(runText(await fake.runTool('spec_approve', {})), /规格已审批/)
    assert.equal(callCount, 1, 'the fnameescape route was tried')
    assert.equal(tui.ex.length, 1)
    assert.match(tui.ex[0] ?? '', /^tabedit .*\.dsh\/specs\/.*\.md$/)
    assert.ok(
        tui.notices.some((notice) => notice.startsWith('已在新标签页打开')),
        `notices: ${tui.notices.join(' | ')}`,
    )

    // Every route failing is reported, never silent, and never decides anything.
    const other = tempWorkspace('spec-gate-open-fail-')
    const tui2 = fakeTui(other)
    delete (tui2.api.ui as { panel?: unknown }).panel
    delete (tui2.api.ui as { float?: unknown }).float
    ;(tui2.api.nvim as { lua?: unknown }).lua = async () => {
        throw new Error('lua down')
    }
    ;(tui2.api.nvim as { ex?: unknown }).ex = async () => {
        throw new Error('ex down')
    }
    ;(tui2.api.nvim as { call?: unknown }).call = async () => {
        throw new Error('call down')
    }
    const fake2 = createFakeHost({ cwd: other, services: { 'nvim-tui': tui2.api } })
    apply(fake2.ctx as never, { logFile: path.join(other, 'spec-gate.log'), approval: 'seam' })
    await fake2.runTool('spec_create', DRAFT)
    tui2.queue('spec:open-spec', 'spec:approve')
    assert.match(runText(await fake2.runTool('spec_approve', {})), /规格已审批/, 'a failed open still leaves the review usable')
    assert.ok(
        tui2.notices.some((notice) => notice.startsWith('⚠ 打开失败')),
        `notices: ${tui2.notices.join(' | ')}`,
    )
    // The failure is in the plugin log, so a user report can be diagnosed.
    const log = fs.readFileSync(path.join(other, 'spec-gate.log'), 'utf8')
    assert.match(log, /\[review\] ⚠ 打开失败/)
})

test('a stuck nvim RPC cannot wedge the review (regression)', async () => {
    const cwd = tempWorkspace('spec-gate-open-hang-')
    const tui = fakeTui(cwd)
    // The Lua route never settles: the timeout must move on to the ex route.
    delete (tui.api.ui as { panel?: unknown }).panel
    delete (tui.api.ui as { float?: unknown }).float
    ;(tui.api.nvim as { lua?: unknown }).lua = () => new Promise(() => undefined)
    const fake = createFakeHost({ cwd, services: { 'nvim-tui': tui.api } })
    apply(fake.ctx as never, { logFile: path.join(cwd, 'spec-gate.log'), approval: 'seam' })
    await fake.runTool('spec_create', DRAFT)
    tui.queue('spec:open-spec', 'spec:approve')
    const text = runText(await fake.runTool('spec_approve', {}))
    assert.match(text, /规格已审批/)
    assert.ok(tui.ex.some((entry) => entry.startsWith('tabedit ')), `ex calls: ${tui.ex.join(' | ')}`)
})

test('the reviewer reads first: the menu waits until the viewer is closed (regression)', async () => {
    const cwd = tempWorkspace('spec-gate-viewer-wait-')
    const tui = fakeTui(cwd)
    tui.holdViewer() // the human keeps reading
    const fake = createFakeHost({ cwd, services: { 'nvim-tui': tui.api } })
    apply(fake.ctx as never, { logFile: path.join(cwd, 'spec-gate.log'), approval: 'seam', reviewTimeoutMs: 6_000 })
    await fake.runTool('spec_create', DRAFT)

    tui.queue('spec:open-spec', 'spec:approve')
    const pending = fake.runTool('spec_approve', {})
    await new Promise((resolve) => setTimeout(resolve, 1_200))
    // Still reading: one menu, one viewer, and the verdict has NOT been asked for
    // again (a second picker on top of the document would hide it).
    assert.equal(tui.viewers.length, 1)
    assert.equal(tui.pickers.length, 1, `pickers: ${tui.pickers.length}`)

    tui.closeViewer() // `q`
    await new Promise((resolve) => setTimeout(resolve, 700))
    assert.equal(tui.pickers.length, 2, 'the menu came back after the viewer closed')
    assert.match(runText(await pending), /规格已审批/)

    // If the human never closes it, the review deadline still ends the wait.
    const other = tempWorkspace('spec-gate-viewer-timeout-')
    const tui2 = fakeTui(other)
    tui2.holdViewer()
    const fake2 = createFakeHost({ cwd: other, services: { 'nvim-tui': tui2.api } })
    apply(fake2.ctx as never, { logFile: path.join(other, 'spec-gate.log'), approval: 'seam', reviewTimeoutMs: 1_500 })
    await fake2.runTool('spec_create', DRAFT)
    tui2.queue('spec:open-spec')
    const text = runText(await fake2.runTool('spec_approve', {}))
    const mission = new MissionStoreRegistry().for(other).active('session-1')
    assert.equal(mission?.spec?.approvedAt, undefined, 'a viewer left open is never an approval')
    assert.match(text, /未决定|取消|超时/)
    assert.equal(tui2.viewers.every((entry) => entry.closed), true, 'the viewer is closed on the way out')
})

test('i/o in the viewer jumps to the file and the menu stays out of the way (regression)', async () => {
    const cwd = tempWorkspace('spec-gate-viewer-jump-')
    const tui = fakeTui(cwd)
    tui.holdViewer()
    const fake = createFakeHost({ cwd, services: { 'nvim-tui': tui.api } })
    apply(fake.ctx as never, { logFile: path.join(cwd, 'spec-gate.log'), approval: 'seam', reviewTimeoutMs: 8_000 })
    await fake.runTool('spec_create', DRAFT)

    tui.queue('spec:open-spec', 'spec:approve')
    const pending = fake.runTool('spec_approve', {})
    await new Promise((resolve) => setTimeout(resolve, 500))
    assert.equal(tui.viewers.length, 1)
    assert.equal(tui.pickers.length, 1)

    // The human presses `i`: the viewer closes (nvim opens the file in a new
    // tab). The menu must NOT reappear over that buffer.
    tui.jumpToFileTab()
    tui.closeViewer()
    await new Promise((resolve) => setTimeout(resolve, 1_200))
    assert.equal(tui.pickers.length, 1, 'the menu must not steal focus from the opened file')

    // …and comes back once they return to the review tab.
    tui.backToReviewTab()
    await new Promise((resolve) => setTimeout(resolve, 800))
    assert.equal(tui.pickers.length, 2, 'the menu returns after the human comes back')
    assert.match(runText(await pending), /规格已审批/)
})

test('Esc in the rejection popup goes back instead of rejecting silently (regression)', async () => {
    const cwd = tempWorkspace('spec-gate-reject-back-')
    const tui = fakeTui(cwd)
    const fake = createFakeHost({ cwd, services: { 'nvim-tui': tui.api } })
    apply(fake.ctx as never, { logFile: path.join(cwd, 'spec-gate.log'), approval: 'seam' })
    await fake.runTool('spec_create', DRAFT)

    // The secondary popup must offer a way out, and Esc must mean the same.
    tui.queue('spec:reject', null, 'spec:approve')
    const text = runText(await fake.runTool('spec_approve', {}))
    const mission = new MissionStoreRegistry().for(cwd).active('session-1')
    assert.equal(mission?.approval, undefined, 'no rejection was recorded')
    assert.ok((mission?.spec?.approvedAt ?? 0) > 0, 'the review continued and was approved')
    assert.match(text, /规格已审批/)
    assert.equal(tui.pickers.length, 3, 'reason popup → back → menu again')
    assert.ok(
        (tui.pickers[1]?.items ?? []).some((item) => item.label.includes('返回评审菜单')),
        `the reason popup offers a way back: ${JSON.stringify(tui.pickers[1]?.items)}`,
    )
    assert.ok(
        tui.notices.some((notice) => notice.includes('已返回评审菜单')),
        `notices: ${tui.notices.join(' | ')}`,
    )
})

test('the browse popup walks back out one level at a time (regression)', async () => {
    const cwd = tempWorkspace('spec-gate-browse-back-')
    const tui = fakeTui(cwd)
    const fake = createFakeHost({ cwd, services: { 'nvim-tui': tui.api } })
    apply(fake.ctx as never, { logFile: path.join(cwd, 'spec-gate.log'), approval: 'seam' })
    await fake.runTool('spec_create', DRAFT)

    // Drill into a subdirectory, then Esc: the PARENT listing comes back (not the
    // verdict menu), and Esc again leaves for the menu.
    const specs = path.join(cwd, '.dsh', 'specs')
    fs.mkdirSync(path.join(specs, 'archive'), { recursive: true })
    tui.queue(
        'spec:list-specs',
        () => path.join(specs, 'archive'),
        null,
        null,
        'spec:approve',
    )
    assert.match(runText(await fake.runTool('spec_approve', {})), /规格已审批/)
    const titles = tui.pickers.map((picker) => picker.title)
    // menu → specs listing → inside archive → back to specs → menu again
    assert.match(titles[1] ?? '', /specs$/, 'the specs listing')
    assert.ok(
        (tui.pickers[1]?.items ?? []).some((item) => item.label.includes('archive')),
        'the subdirectory is listed',
    )
    assert.match(titles[2] ?? '', /archive/, 'inside the subdirectory')
    assert.match(titles[3] ?? '', /specs$/, 'Esc came back to the parent listing')
    assert.match(titles[4] ?? '', /规格审批/, 'Esc at the top returns to the review menu')
    assert.ok(
        (tui.pickers[2]?.items ?? []).some((item) => item.label.includes('返回上一级目录')),
        'the nested listing says how to go up',
    )
    assert.ok(
        (tui.pickers[1]?.items ?? []).some((item) => item.label.includes('返回评审菜单')),
        'the top listing says how to leave',
    )
})

// ---------------------------------------------------------------------------
// spec_bootstrap: the MODEL reads the code; the plugin owns contract + check
// ---------------------------------------------------------------------------

/** A scripted read-only drafting child: records the dispatch, answers once. */
function fakeSubagents(answer: string | (() => Promise<never>)) {
    const calls: {
        provider: string
        request: { toolFilter?: { allow?: readonly string[] }; prompt: { text: string }[]; agentOptions?: Record<string, unknown> }
    }[] = []
    const disposed: string[] = []
    let counter = 0
    const service = {
        start: async (
            provider: string,
            request: { toolFilter?: { allow?: readonly string[] }; prompt: { text: string }[]; agentOptions?: Record<string, unknown> },
        ) => {
            calls.push({ provider, request })
            const id = `run-${(counter += 1)}`
            return {
                id,
                result:
                    typeof answer === 'function'
                        ? answer()
                        : Promise.resolve({ stopReason: 'completed', output: [{ type: 'text', text: answer }] }),
                dispose: async () => {
                    disposed.push(id)
                },
            }
        },
    }
    return { service, calls, disposed }
}

/** A legacy repository: requirement doc + code + one test, no spec at all. */
function legacyRepo(): string {
    const cwd = tempWorkspace('spec-gate-legacy-')
    fs.mkdirSync(path.join(cwd, 'docs'), { recursive: true })
    fs.writeFileSync(
        path.join(cwd, 'README.md'),
        ['# 图片爬虫', '', '## 功能需求', '', '- 支持按页面地址抓取图片', '- 支持按描述分类落盘'].join('\n'),
    )
    fs.writeFileSync(path.join(cwd, 'docs', 'design.md'), ['# 设计', '', '## 要求', '', '- 单次抓取不超过 100 张'].join('\n'))
    fs.writeFileSync(path.join(cwd, 'go.mod'), 'module spider\n\ngo 1.26\n')
    fs.mkdirSync(path.join(cwd, 'internal', 'crawler'), { recursive: true })
    fs.writeFileSync(
        path.join(cwd, 'internal', 'crawler', 'crawl.go'),
        ['package crawler', '', 'func Fetch(url string) ([]byte, error) { return nil, nil }'].join('\n'),
    )
    fs.writeFileSync(
        path.join(cwd, 'internal', 'crawler', 'crawl_test.go'),
        ['package crawler', '', 'import "testing"', '', 'func TestFetch(t *testing.T) {', '\tt.Run("拒绝空地址", func(t *testing.T) {})', '}'].join('\n'),
    )
    return cwd
}

const DRAFT_ANSWER = [
    '## 验收标准',
    '',
    '| 编号 | 验收标准 |',
    '|------|----------|',
    '| AC-001 | `go run ./cmd/spider -url <页面>` 能把页面里的图片抓到目标目录并写入清单 |',
    '| AC-002 | `-url ""` 时进程以非 0 退出码结束且不写任何文件 |',
    '',
    '## 测试设计',
    '',
    '### 正向场景',
    '',
    '| 用例ID | 前置条件 | 操作步骤 | 预期结果 | 覆盖验收标准 |',
    '|--------|----------|----------|----------|--------------|',
    '| TC-001 | 本地有一个含 3 张图片的测试页面 | 执行 `go run ./cmd/spider -url http://127.0.0.1:8080/demo.html -out /tmp/out` | 退出码 0，/tmp/out 下有 3 个图片文件，清单文件包含这 3 条记录 | AC-001 |',
    '',
    '### 异常场景',
    '',
    '| 用例ID | 前置条件 | 操作步骤 | 预期结果 | 覆盖验收标准 |',
    '|--------|----------|----------|----------|--------------|',
    '| TC-002 | 无 | 执行 `go run ./cmd/spider -url ""` | 退出码非 0，stderr 含 "url is required"，目标目录未被创建 | AC-002 |',
    '',
    '### 边界场景',
    '',
    '| 用例ID | 前置条件 | 操作步骤 | 预期结果 | 覆盖验收标准 |',
    '|--------|----------|----------|----------|--------------|',
    '| TC-003 | 测试页面恰好有 100 张图片 | 执行 `go run ./cmd/spider -url http://127.0.0.1:8080/hundred.html -out /tmp/out100` | 100 张全部落盘，清单含 100 条记录，退出码 0 | AC-001 |',
].join('\n')

test('spec_bootstrap brief hands over the contract and where to look (regression)', async () => {
    const cwd = legacyRepo()
    const fake = createFakeHost({ cwd })
    apply(fake.ctx as never, { logFile: path.join(cwd, 'spec-gate.log') })
    const brief = runText(await fake.runTool('spec_bootstrap', { action: 'brief' }))

    // The contract: what to write, and the rule that the MODEL reads the code.
    assert.match(brief, /\| 用例ID \| 前置条件 \| 操作步骤 \| 预期结果 \| 覆盖验收标准 \|/)
    assert.match(brief, /必须真的读代码/)
    assert.match(brief, /禁止发明/)
    // The index points at real files instead of summarising them.
    assert.match(brief, /README\.md/)
    assert.match(brief, /docs\/design\.md/)
    assert.match(brief, /crawl_test\.go/)
    assert.match(brief, /go test \.\/\.\.\./)
    // Gaps: nothing is approved yet, so the missing spec is named.
    assert.match(brief, /缺的工件：.*spec/)
    assert.match(brief, /spec_bootstrap\(\{ action: "check"/)
})

test('spec_bootstrap draft dispatches a READ-ONLY child and validates what it returns (regression)', async () => {
    const cwd = legacyRepo()
    const child = fakeSubagents(DRAFT_ANSWER)
    const fake = createFakeHost({ cwd, services: { subagents: child.service } })
    apply(fake.ctx as never, { logFile: path.join(cwd, 'spec-gate.log') })
    const out = runText(await fake.runTool('spec_bootstrap', { action: 'draft', focus: '重点补 HTTP 层' }))

    // Least privilege by construction: the child cannot write anything.
    assert.equal(child.calls.length, 1)
    assert.deepEqual(child.calls[0]?.request.toolFilter?.allow, ['read', 'grep', 'glob'])
    assert.equal(child.calls[0]?.request.toolFilter?.allow?.includes('write'), false)
    assert.equal(child.calls[0]?.request.toolFilter?.allow?.includes('bash'), false)
    const prompt = child.calls[0]?.request.prompt[0]?.text ?? ''
    assert.match(prompt, /必须真的读代码/)
    assert.match(prompt, /只读/)
    assert.match(prompt, /重点补 HTTP 层/)
    // The child is disposed even on the happy path.
    assert.deepEqual(child.disposed, ['run-1'])

    // The answer was parsed, validated and written as a DRAFT.
    assert.match(out, /规格草稿（只读子代理读代码生成/)
    assert.match(out, /✅ 自查通过/)
    assert.match(out, /\| AC-001 \|/)
    assert.match(out, /\| TC-001 \|/)
    assert.match(out, /没有任何审批效力/)
    const dir = path.join(cwd, '.dsh', 'bootstrap')
    const stamps = fs.readdirSync(dir)
    assert.equal(stamps.length, 1)
    const markdown = fs.readFileSync(path.join(dir, stamps[0]!, 'spec-draft.md'), 'utf8')
    assert.match(markdown, /## 验收标准/)
    assert.match(markdown, /### 正向场景/)
    assert.match(markdown, /还没有|没有任何审批效力/)
    // A draft is not a specification: no mission, no spec artifact.
    assert.equal(new MissionStoreRegistry().for(cwd).list().length, 0)
    assert.equal(fs.existsSync(path.join(cwd, '.dsh', 'specs')), false)
})

test('spec_bootstrap draft surfaces the check findings instead of hiding them (regression)', async () => {
    const cwd = legacyRepo()
    // A child answer that parses but leaves an AC uncovered and a placeholder.
    const weak = [
        '## 验收标准',
        '',
        '| 编号 | 验收标准 |',
        '|------|----------|',
        '| AC-001 | 抓取能落盘 |',
        '| AC-002 | 空地址报错 |',
        '',
        '## 测试设计',
        '',
        '### 正向场景',
        '',
        '| 用例ID | 前置条件 | 操作步骤 | 预期结果 | 覆盖验收标准 |',
        '|--------|----------|----------|----------|--------------|',
        '| TC-001 | [待确认] | [待确认] | [待确认] | AC-001 |',
    ].join('\n')
    const child = fakeSubagents(weak)
    const fake = createFakeHost({ cwd, services: { subagents: child.service } })
    apply(fake.ctx as never, { logFile: path.join(cwd, 'spec-gate.log') })
    const out = runText(await fake.runTool('spec_bootstrap', { action: 'draft' }))

    assert.match(out, /⚠️ 自查还有 \d+ 个问题/)
    assert.match(out, /\[coverage\] AC-002 没有任何用例覆盖/)
    assert.match(out, /\[placeholder\] TC-001 还留着占位符/)
    assert.match(out, /\[steps\] TC-001 的操作步骤或预期结果过短/)
    // The draft is still written (a human may want to fix it), the findings ride along.
    const stamps = fs.readdirSync(path.join(cwd, '.dsh', 'bootstrap'))
    const markdown = fs.readFileSync(path.join(cwd, '.dsh', 'bootstrap', stamps[0]!, 'spec-draft.md'), 'utf8')
    assert.match(markdown, /自查发现的问题/)
})

test('spec_bootstrap refuses to invent a draft when the child is unusable (regression)', async () => {
    // (a) The child returns prose that is not a draft: report it, write nothing.
    const cwd = legacyRepo()
    const chatty = fakeSubagents('这个仓库看起来是个爬虫，我觉得写得不错。')
    const fake = createFakeHost({ cwd, services: { subagents: chatty.service } })
    apply(fake.ctx as never, { logFile: path.join(cwd, 'spec-gate.log') })
    const out = runText(await fake.runTool('spec_bootstrap', { action: 'draft' }))
    assert.match(out, /只读草稿代理的输出不可用/)
    assert.match(out, /没有退化成脚手架/)
    assert.match(out, /--- 代理原始输出/)
    assert.equal(fs.existsSync(path.join(cwd, '.dsh', 'bootstrap')), false, 'nothing is written for an unusable answer')

    // (b) The child fails outright: the failure is reported, not swallowed.
    const other = legacyRepo()
    const broken = fakeSubagents(() => Promise.reject(new Error('child exploded')))
    const failing = createFakeHost({ cwd: other, services: { subagents: broken.service } })
    apply(failing.ctx as never, { logFile: path.join(other, 'spec-gate.log') })
    const failed = await failing.runTool('spec_bootstrap', { action: 'draft' })
    assert.equal(failed.isError, true)
    assert.match(String(failed.content), /child exploded/)

    // (c) No subagent service at all: point at the path that still works.
    const bare = legacyRepo()
    const noSub = createFakeHost({ cwd: bare })
    apply(noSub.ctx as never, { logFile: path.join(bare, 'spec-gate.log') })
    const refused = await noSub.runTool('spec_bootstrap', { action: 'draft' })
    assert.equal(refused.isError, true)
    assert.match(String(refused.content), /action: "brief"/)
    // …and briefing still works without any child.
    assert.match(runText(await noSub.runTool('spec_bootstrap', { action: 'brief' })), /必须真的读代码/)
})

test('spec_bootstrap check catches what spec_create would silently accept (regression)', async () => {
    const cwd = legacyRepo()
    const fake = createFakeHost({ cwd })
    apply(fake.ctx as never, { logFile: path.join(cwd, 'spec-gate.log') })

    // A good draft passes.
    const good = runText(
        await fake.runTool('spec_bootstrap', {
            action: 'check',
            acceptanceCriteria: ['AC-001 抓取能落盘并写清单', 'AC-002 空地址报错'],
            testDesign: DRAFT_ANSWER.slice(DRAFT_ANSWER.indexOf('## 测试设计')),
        }),
    )
    assert.match(good, /✅ 草稿通过自查/)

    // Malformed criteria, an uncovered AC, thin steps and a leftover placeholder.
    const bad = runText(
        await fake.runTool('spec_bootstrap', {
            action: 'check',
            acceptanceCriteria: ['AC-001 抓取能落盘', '这条没有编号', 'AC-003 空地址报错'],
            testDesign: [
                '## 测试设计',
                '',
                '### 正向场景',
                '',
                '| 用例ID | 前置条件 | 操作步骤 | 预期结果 | 覆盖验收标准 |',
                '|--------|----------|----------|----------|--------------|',
                '| TC-001 | [待确认] | [待确认] | [待确认] | AC-001 |',
            ].join('\n'),
        }),
    )
    assert.match(bad, /\[shape\]/)
    assert.match(bad, /\[coverage\] AC-003 没有任何用例覆盖/)
    assert.match(bad, /\[steps\] TC-001/)
    assert.match(bad, /\[placeholder\] TC-001/)
    assert.match(bad, /改完再 spec_create/)

    // Missing inputs is a caller error, not a silent pass.
    const incomplete = await fake.runTool('spec_bootstrap', { action: 'check' })
    assert.equal(incomplete.isError, true)
})

test('spec_bootstrap can be disabled, and never touches the mission ledger (regression)', async () => {
    const cwd = legacyRepo()
    const fake = createFakeHost({ cwd })
    apply(fake.ctx as never, { logFile: path.join(cwd, 'spec-gate.log'), bootstrap: { enabled: false } })
    const refused = await fake.runTool('spec_bootstrap', { action: 'brief' })
    assert.equal(refused.isError, true)
    assert.match(String(refused.content), /bootstrap\.enabled=false/)

    // Even with drafting enabled, no mission/spec exists afterwards.
    const other = legacyRepo()
    const child = fakeSubagents(DRAFT_ANSWER)
    const drafting = createFakeHost({ cwd: other, services: { subagents: child.service } })
    apply(drafting.ctx as never, { logFile: path.join(other, 'spec-gate.log'), bootstrap: { minTextLength: 4 } })
    await drafting.runTool('spec_bootstrap', { action: 'draft' })
    const stores = new MissionStoreRegistry().for(other)
    assert.equal(stores.list().length, 0)
    assert.equal(stores.active('session-1'), undefined)
})

test('the drafting child can be routed to a cheaper model (regression)', async () => {
    const cwd = legacyRepo()
    const child = fakeSubagents(DRAFT_ANSWER)
    const fake = createFakeHost({ cwd, services: { subagents: child.service } })
    apply(fake.ctx as never, {
        logFile: path.join(cwd, 'spec-gate.log'),
        bootstrap: { model: 'deepseek-official/deepseek-v4-flash', reasoningEffort: 'low', maxTokens: 8000 },
    })
    await fake.runTool('spec_bootstrap', { action: 'draft' })
    const options = (child.calls[0]?.request as { agentOptions?: Record<string, unknown> }).agentOptions
    assert.deepEqual(options, { provider: 'deepseek-official', model: 'deepseek-v4-flash', reasoningEffort: 'low', maxTokens: 8000 })

    // With no route configured the child inherits the session's model.
    const other = legacyRepo()
    const inherited = fakeSubagents(DRAFT_ANSWER)
    const bare = createFakeHost({ cwd: other, services: { subagents: inherited.service } })
    apply(bare.ctx as never, { logFile: path.join(other, 'spec-gate.log') })
    await bare.runTool('spec_bootstrap', { action: 'draft' })
    assert.equal(
        (inherited.calls[0]?.request as { agentOptions?: unknown }).agentOptions,
        undefined,
        'no configured route → no agentOptions, the child uses the session model',
    )
})

test('spec_bootstrap draft starts its child through the delegation seam + its preset (regression)', async () => {
    // The 0.2.2-rc.1 host: `start(provider, request)` is gone and the start request
    // has no `toolFilter`/`persona`, so the read-only confinement can only travel as
    // an Agent Preset mounted into the CHILD scope. This pins that it does — a draft
    // that starts a child with no restriction would look identical in the output.
    const cwd = legacyRepo()
    const fake = createFakeHost({
        cwd,
        withSubagents: true,
        withActivation: true,
        withAgentPresets: true,
        activationResult: { output: [{ type: 'text', text: DRAFT_ANSWER }] },
    })
    apply(fake.ctx as never, { logFile: path.join(cwd, 'spec-gate.log') })
    const out = runText(await fake.runTool('spec_bootstrap', { action: 'draft', focus: '重点补 HTTP 层' }))

    assert.equal(fake.activationSpecs.length, 1, 'the child must start on the API that exists')
    const spec = fake.activationSpecs[0] as { provider: string; delivery: string; request: Record<string, unknown> }
    assert.equal(spec.provider, 'spawn')
    assert.equal(spec.delivery, 'caller')
    // The request must not CLAIM a confinement the host has no field for.
    assert.equal('toolFilter' in spec.request, false)
    assert.equal('persona' in spec.request, false)
    // The old request carried no depth cap either: this migration adds none.
    assert.equal('maxDepth' in spec.request, false)
    const presetId = spec.request['agentPreset']
    assert.equal(typeof presetId, 'string', 'request.agentPreset is what mounts the preset — without it the child is unrestricted')
    assert.match(String(presetId), /^spec-gate:bootstrap:[0-9a-f]{8}$/)

    // The preset: exactly the old allow list, the same persona, one row on the
    // shared scope plugin (the row is the only thing that reaches the child scope).
    const definition = fake.presetDefinitions.get(String(presetId))
    assert.ok(definition !== undefined, `expected preset ${String(presetId)}, got ${[...fake.presetDefinitions.keys()].join(', ')}`)
    assert.deepEqual(
        definition.plugins.map((row) => (row as { name: string }).name),
        ['dsh-eng-core/scope'],
        'one row, mounting the shared scope plugin (a second row could widen the preset)',
    )
    const row = definition.plugins[0] as { id: string; config: { allow?: readonly string[]; deny?: readonly string[]; persona?: string } }
    assert.equal(row.id, 'spec-gate-bootstrap-scope')
    assert.deepEqual(row.config.allow, ['read', 'grep', 'glob'], 'the same read-only allow list the start request used to carry')
    assert.equal(row.config.allow?.includes('write'), false)
    assert.equal(row.config.allow?.includes('bash'), false)
    assert.equal(row.config.deny, undefined, 'the old request had no deny side')
    assert.match(row.config.persona ?? '', /你是规格草稿员/)
    assert.match(row.config.persona ?? '', /只读/)

    // The child's answer still becomes the draft, and the activation is disposed.
    assert.match(out, /✅ 自查通过/)
    assert.equal(fake.activationDisposals(), 1)
})

test('a project bootstrap.readTools gets its own preset instead of a stale refusal (regression)', async () => {
    // `bootstrap` is project-overridable, so two workspaces of one host may want
    // different read-only sets. The registry refuses a filter that changed after
    // registration, so the id carries the list's fingerprint: each workspace gets a
    // preset that mounts EXACTLY its list, never another workspace's (nor a widened
    // union of the two).
    const custom = legacyRepo()
    const preset = createFakeHost({
        cwd: custom,
        withSubagents: true,
        withActivation: true,
        withAgentPresets: true,
        activationResult: { output: [{ type: 'text', text: DRAFT_ANSWER }] },
    })
    apply(preset.ctx as never, { logFile: path.join(custom, 'spec-gate.log'), bootstrap: { readTools: ['read'] } })
    await preset.runTool('spec_bootstrap', { action: 'draft' })
    const id = (preset.activationSpecs[0] as { request: Record<string, unknown> }).request['agentPreset']
    const row = (preset.presetDefinitions.get(String(id))?.plugins[0] ?? {}) as { config?: { allow?: readonly string[] } }
    assert.deepEqual(row.config?.allow, ['read'], 'the configured list, not the default one')

    // The default list is a DIFFERENT preset, so both can be registered side by side.
    const plain = legacyRepo()
    const other = createFakeHost({
        cwd: plain,
        withSubagents: true,
        withActivation: true,
        withAgentPresets: true,
        activationResult: { output: [{ type: 'text', text: DRAFT_ANSWER }] },
    })
    apply(other.ctx as never, { logFile: path.join(plain, 'spec-gate.log') })
    await other.runTool('spec_bootstrap', { action: 'draft' })
    const defaultId = (other.activationSpecs[0] as { request: Record<string, unknown> }).request['agentPreset']
    assert.notEqual(defaultId, id, 'a different allow list is a different preset (the id is the filter identity)')
})

test('spec_bootstrap draft refuses a host that cannot carry a preset, and says why (regression)', async () => {
    // No `ctx.agentPresets` on a host that has `startActivation`: the seam's shared
    // refusal, never a prompt-only child (that would hand the drafting child the
    // parent's whole tool surface while the output still said "只读").
    const cwd = legacyRepo()
    const fake = createFakeHost({ cwd, withSubagents: true, withActivation: true })
    apply(fake.ctx as never, { logFile: path.join(cwd, 'spec-gate.log') })
    const refused = await fake.runTool('spec_bootstrap', { action: 'draft' })
    assert.equal(refused.isError, true)
    assert.match(String(refused.content), /ctx\.agentPresets/)
    assert.match(String(refused.content), /没有装配 agentPresets 服务/)
    assert.match(String(refused.content), /拒绝派发/)
    // …and the caller is told what still works without a child.
    assert.match(String(refused.content), /action: "brief"/)
    assert.equal(fake.activationSpecs.length, 0, 'no child may start without a way to confine it')
})

test('the trust root survives a symlink (regression: SECURITY)', async () => {
    // Found by an adversarial audit: containment was lexical, so
    // `evil.txt -> .dsh/standards-baseline.json` let a write-class tool land
    // bytes inside the trust root while the path looked innocent. Everything
    // under `.dsh/**` decides whether a write is allowed, so this cannot hold.
    const cwd = tempWorkspace('spec-gate-symlink-')
    const fake = createFakeHost({ cwd })
    apply(fake.ctx as never, { logFile: path.join(cwd, 'spec-gate.log') })
    fs.mkdirSync(path.join(cwd, '.dsh'), { recursive: true })
    fs.writeFileSync(path.join(cwd, '.dsh', 'standards.json'), '{"languages":{}}\n')
    fs.symlinkSync(path.join(cwd, '.dsh', 'standards.json'), path.join(cwd, 'evil.json'))
    fs.mkdirSync(path.join(cwd, 'sub'), { recursive: true })
    fs.symlinkSync(path.join(cwd, '.dsh'), path.join(cwd, 'sub', 'link'))

    for (const target of ['evil.json', 'sub/link/standards.json', './sub/../evil.json']) {
        const reason = fake.guardReason({ name: 'write', arguments: { file_path: target }, agent: fake.agent })
        assert.ok(reason !== undefined, `writing through ${target} must be denied`)
        assert.match(reason, /工程台账|信任根/)
    }
    // The check must not deny everything: an ordinary path is not refused FOR
    // BEING the trust root (this fixture has no approved spec, so the write is
    // refused for that separate, expected reason).
    const ordinary = fake.guardReason({ name: 'write', arguments: { file_path: 'src/ok.ts' }, agent: fake.agent })
    assert.doesNotMatch(ordinary ?? '', /工程台账|信任根/)
})

test('spec_amend adds a requirement without disturbing existing ids (regression)', async () => {
    const fake = host()
    await fake.runTool('spec_create', DRAFT)
    const store = new MissionStoreRegistry().for(fake.cwd)
    const id = store.list()[0]!.id

    const added = runText(await fake.runTool('spec_amend', { part: 'criterion', action: 'add', text: '健康检查在 1 秒内返回', note: 'SLO' }))
    assert.match(added, /已改动规格（revision 2）/)
    assert.match(added, /AC-003/) // next free id, not a renumbering
    const spec = store.read(id)!.spec!
    assert.deepEqual(
        spec.acceptanceCriteria.map((criterion) => [criterion.id, criterion.text]),
        [
            ['AC-001', 'GET /health 返回 200'],
            ['AC-002', '端口占用时启动失败'],
            ['AC-003', '健康检查在 1 秒内返回'],
        ],
        'existing ids keep pointing at the same statements',
    )
    assert.deepEqual(spec.requirements.map((requirement) => [requirement.id, requirement.text]), [['R-001', '暴露 GET /health']])
    // A revision revokes the approval and records the change.
    assert.equal(spec.approvedAt, undefined)
    assert.equal(spec.changes?.length, 1)
    assert.equal(spec.changes?.[0]?.kind, 'add-criterion')
    assert.equal(spec.changes?.[0]?.note, 'SLO')
    // …and the artifact a human approves carries the new criterion and the history.
    const artifact = fs.readFileSync(path.join(fake.cwd, store.read(id)!.specPath!), 'utf8')
    assert.match(artifact, /AC-003/)
    assert.match(artifact, /变更历史/)
})

test('spec_amend rewording keeps the id, and the approval is revoked (regression)', async () => {
    // The fake host refuses approvals unless asked otherwise, which is the
    // fail-closed default; this test needs a real approval first.
    const fake = host({ approvalOutcome: 'allowed-once' })
    await fake.runTool('spec_create', DRAFT)
    await fake.runTool('spec_approve', { note: 'ok' })
    const store = new MissionStoreRegistry().for(fake.cwd)
    const id = store.list()[0]!.id
    assert.equal(store.read(id)!.spec!.approvedAt !== undefined, true, 'precondition: approved')

    const out = runText(await fake.runTool('spec_amend', { part: 'criterion', action: 'update', target: 'AC-002', text: '端口被占用时启动失败并给出提示' }))
    assert.match(out, /修改 AC-002/)
    assert.match(out, /撤销/)
    const spec = store.read(id)!.spec!
    assert.equal(spec.acceptanceCriteria[1]?.id, 'AC-002', 'the id is the address: it survives a rewording')
    assert.equal(spec.acceptanceCriteria[1]?.text, '端口被占用时启动失败并给出提示')
    assert.equal(spec.approvedAt, undefined, 'a human approved a different document')
    assert.equal(spec.changes?.[0]?.before, '端口占用时启动失败')
    assert.equal(spec.changes?.[0]?.after, '端口被占用时启动失败并给出提示')
})

test('removing a covered criterion is refused until the caller decides about the cases (regression)', async () => {
    const fake = host()
    await fake.runTool('spec_create', DRAFT)
    const store = new MissionStoreRegistry().for(fake.cwd)
    const id = store.list()[0]!.id

    const refused = runText(await fake.runTool('spec_amend', { part: 'criterion', action: 'remove', target: 'AC-002' }))
    assert.match(refused, /未改动/)
    assert.match(refused, /被 1 个测试用例引用（TC-002）/)
    assert.match(refused, /cascade: true/)
    assert.equal(store.read(id)!.spec!.acceptanceCriteria.length, 2, 'nothing was removed')

    // With cascade the criterion AND its case go, and the design must be re-reviewed.
    const cascaded = runText(await fake.runTool('spec_amend', { part: 'criterion', action: 'remove', target: 'AC-002', cascade: true, note: '范围缩小' }))
    assert.match(cascaded, /已移除用例：TC-002/)
    const after = store.read(id)!
    assert.deepEqual(after.spec!.acceptanceCriteria.map((criterion) => criterion.id), ['AC-001'])
    assert.deepEqual(after.testDesign?.cases.map((testCase) => testCase.id), ['TC-001', 'TC-003'])
    assert.equal(after.testDesign?.passed, undefined, 'a design whose cases changed must be reviewed again')
})

test('a removed id is never handed out again (regression)', async () => {
    // Reusing a retired id would let an old test-case citation resolve to a
    // brand-new requirement — coverage that looks green and checks nothing.
    const fake = host()
    await fake.runTool('spec_create', DRAFT)
    const store = new MissionStoreRegistry().for(fake.cwd)
    const id = store.list()[0]!.id
    await fake.runTool('spec_amend', { part: 'criterion', action: 'add', text: '临时要求' })      // AC-003
    await fake.runTool('spec_amend', { part: 'criterion', action: 'remove', target: 'AC-003' })   // retired
    await fake.runTool('spec_amend', { part: 'criterion', action: 'add', text: '另一条要求' })
    const spec = store.read(id)!.spec!
    assert.deepEqual(spec.acceptanceCriteria.map((criterion) => criterion.id), ['AC-001', 'AC-002', 'AC-004'])
    assert.deepEqual(spec.retired, ['AC-003'])
    // Addressing the retired id is refused with the reason, not silently ignored.
    const dead = runText(await fake.runTool('spec_amend', { part: 'criterion', action: 'update', target: 'AC-003', text: 'x' }))
    assert.match(dead, /已经被删除过/)
})

test('requirements are addressable too: add, reword and remove (regression)', async () => {
    const fake = host()
    await fake.runTool('spec_create', DRAFT)
    const store = new MissionStoreRegistry().for(fake.cwd)
    const id = store.list()[0]!.id

    await fake.runTool('spec_amend', { part: 'requirement', action: 'add', text: '支持优雅关闭' })
    await fake.runTool('spec_amend', { part: 'requirement', action: 'update', target: 'R-002', text: '支持优雅关闭（SIGTERM 后 5 秒内退出）' })
    await fake.runTool('spec_amend', { part: 'requirement', action: 'remove', target: 'R-001' })
    const spec = store.read(id)!.spec!
    assert.deepEqual(
        spec.requirements.map((requirement) => [requirement.id, requirement.text]),
        [['R-002', '支持优雅关闭（SIGTERM 后 5 秒内退出）']],
    )
    assert.deepEqual(spec.retired, ['R-001'])
})

test('a re-created specification keeps ids for unchanged text (regression)', async () => {
    // The original numbering restarted at 1 on every rewrite, so inserting a
    // criterion in the middle silently repointed every citation after it.
    const fake = host()
    await fake.runTool('spec_create', DRAFT)
    const store = new MissionStoreRegistry().for(fake.cwd)
    const id = store.list()[0]!.id
    await fake.runTool('spec_create', {
        ...DRAFT,
        acceptanceCriteria: ['新增的第一条', 'GET /health 返回 200', '端口占用时启动失败'],
    })
    const spec = store.read(id)!.spec!
    assert.deepEqual(
        spec.acceptanceCriteria.map((criterion) => [criterion.id, criterion.text]),
        [
            ['AC-003', '新增的第一条'],
            ['AC-001', 'GET /health 返回 200'],
            ['AC-002', '端口占用时启动失败'],
        ],
        'unchanged statements keep their ids; the new one continues the sequence',
    )
})

test('spec_amend refuses an empty or duplicate statement (regression)', async () => {
    const fake = host()
    await fake.runTool('spec_create', DRAFT)
    const empty = runText(await fake.runTool('spec_amend', { part: 'criterion', action: 'add', text: '   ' }))
    assert.match(empty, /必须给出 text/)
    const duplicate = runText(await fake.runTool('spec_amend', { part: 'criterion', action: 'add', text: 'GET /health 返回 200' }))
    assert.match(duplicate, /已经存在/)
    const missingTarget = runText(await fake.runTool('spec_amend', { part: 'criterion', action: 'update', text: 'x' }))
    assert.match(missingTarget, /必须给出 target/)
    const unknown = runText(await fake.runTool('spec_amend', { part: 'criterion', action: 'remove', target: 'AC-099' }))
    assert.match(unknown, /没有 AC-099/)
})

test('spec_create accepts the snake_case spelling of the multi-word arrays (transport rewriting)', async () => {
    // The bug this pins: some argument transports rewrite camelCase keys to
    // snake_case, so a `required` camelCase property becomes UNSATISFIABLE while
    // the caller really did send the value (`spec_create` was unusable for this
    // reason). Both spellings must work.
    const fake = host()
    const { acceptanceCriteria, fileBoundaries, negativeConstraints, ...rest } = DRAFT as Record<string, unknown>
    const run = await fake.runTool('spec_create', {
        ...rest,
        acceptance_criteria: acceptanceCriteria,
        file_boundaries: fileBoundaries,
        negative_constraints: negativeConstraints,
    })
    assert.equal(run.isError, false, runText(run))
    assert.match(runText(run), /规格已写入/)
    assert.equal(fs.readdirSync(path.join(fake.cwd, '.dsh', 'specs')).length, 1)
})

test('spec_create refuses to guess when both spellings are present and disagree', async () => {
    const fake = host()
    const run = await fake.runTool('spec_create', {
        ...DRAFT,
        acceptance_criteria: ['另一个完全不同的验收标准'],
    })
    assert.equal(run.isError, true, runText(run))
    assert.match(runText(run), /拒绝猜测/)
    assert.equal(fs.existsSync(path.join(fake.cwd, '.dsh', 'specs')), false)
})

test('spec_create still refuses a draft that omits the criteria under BOTH spellings', async () => {
    const fake = host()
    const { acceptanceCriteria, ...rest } = DRAFT as Record<string, unknown>
    const run = await fake.runTool('spec_create', rest)
    assert.equal(run.isError, true, runText(run))
    assert.match(runText(run), /acceptanceCriteria/)
    assert.equal(fs.existsSync(path.join(fake.cwd, '.dsh', 'specs')), false)
})

// --- questions 评审通道：desktop / web TUI 的结构化审阅卡（2026-11-10） ------------

function questionsHost(options: {
    cwd?: string
    answer: (request: unknown) => unknown
    reviewChannel?: string
    approvalOutcome?: 'allowed-once' | 'rejected'
}) {
    const cwd = options.cwd ?? tempWorkspace('spec-gate-questions-')
    const asked: unknown[] = []
    const fake = createFakeHost({
        cwd,
        ...(options.approvalOutcome === undefined ? {} : { approvalOutcome: options.approvalOutcome }),
        services: {
            userQuestions: {
                ask: async (request: unknown) => {
                    asked.push(request)
                    return options.answer(request)
                },
            },
        },
    })
    apply(fake.ctx as never, {
        logFile: path.join(cwd, 'spec-gate.log'),
        ...(options.reviewChannel === undefined ? {} : { reviewChannel: options.reviewChannel }),
    })
    return { fake, asked, cwd }
}

const answerWith = (selected: string[], custom?: string) => (request: unknown) => {
    const id = (request as { questions: { id: string }[] }).questions[0]?.id ?? ''
    return { answers: [{ id, selected, ...(custom === undefined ? {} : { custom }) }] }
}

test('TC-1141 the review card carries the SPEC MARKDOWN and the plan-review intent', async () => {
    // What desktop / web TUI render: `detail` is markdown and `intent` says "this is
    // a document under review", so the client formats it instead of showing a blob.
    const { fake, asked } = questionsHost({ answer: answerWith(['通过']) })
    await fake.runTool('spec_create', DRAFT)
    await fake.runTool('spec_approve', {})

    assert.equal(asked.length, 1)
    const question = (asked[0] as { questions: Record<string, unknown>[] }).questions[0] as {
        question?: string
        detail?: string
        options?: { label: string }[]
        intent?: { kind?: string; detail?: string; approve?: string }
    }
    assert.match(question.question ?? '', /送审/)
    assert.match(question.detail ?? '', /## 验收标准/, 'detail 必须是规格 markdown 本身')
    assert.match(question.detail ?? '', /## 测试设计/, '测试设计章节也要在卡里')
    assert.equal(question.intent?.kind, 'plan-review', '客户端据此渲染"审阅文档"卡')
    assert.match(question.intent?.detail ?? '', /## 验收标准/)
    assert.equal(question.intent?.approve, '通过')
    assert.deepEqual((question.options ?? []).map((option) => option.label), ['通过', '打回'])
})

test('TC-1142 通过 → 规格审批成立（approvedAt 有值）', async () => {
    const { fake } = questionsHost({ answer: answerWith(['通过']) })
    await fake.runTool('spec_create', DRAFT)
    const text = runText(await fake.runTool('spec_approve', {}))
    assert.match(text, /规格已审批/)
    const mission = new MissionStoreRegistry().for(fake.cwd).active('session-1')
    assert.ok(mission?.spec?.approvedAt !== undefined, '通过之后规格必须已审批')
})

test('TC-1143 打回 + 自定义说明 → rejected，理由进台账，进入第 2 轮', async () => {
    const { fake } = questionsHost({ answer: answerWith(['打回'], '缺 503 的用例') })
    await fake.runTool('spec_create', DRAFT)
    const text = runText(await fake.runTool('spec_approve', {}))
    const mission = new MissionStoreRegistry().for(fake.cwd).active('session-1')
    assert.equal(mission?.approval?.state, 'rejected')
    assert.match(mission?.approval?.note ?? '', /缺 503 的用例/, '打回理由必须被记录')
    assert.equal(mission?.spec?.approvedAt, undefined, '打回后不得有审批时间')
    assert.match(text, /第 2 次/)
})

test('TC-1144 reviewChannel=questions 但宿主没有该接缝 → 明确报错，不静默降级', async () => {
    const cwd = tempWorkspace('spec-gate-questions-missing-')
    const fake = createFakeHost({ cwd })
    apply(fake.ctx as never, { logFile: path.join(cwd, 'spec-gate.log'), reviewChannel: 'questions' })
    await fake.runTool('spec_create', DRAFT)
    assert.match(runText(await fake.runTool('spec_approve', {})), /user-questions/i)
})

test('TC-1145 the card is keyed to the REAL tool call id, never an invented one', async () => {
    const { fake, asked } = questionsHost({ answer: answerWith(['通过']) })
    await fake.runTool('spec_create', DRAFT)
    await fake.runTool('spec_approve', {})
    const callId = (asked[0] as { wait?: { callId?: string } }).wait?.callId
    // The fake host's scheme is `call-<n>` and it owns the id: matching that shape
    // proves the value was FORWARDED from the execution rather than invented here.
    assert.match(callId ?? '', /^call-\d+$/, `必须原样转发宿主的 callId，实际是 ${String(callId)}`)
})

test('TC-1146 reviewChannel=approval 时 questions 不被调用', async () => {
    // Allowed-once so the rejection FOLLOW-UP question (which legitimately uses the
    // questions seam) cannot be confused with the review card.
    const { fake, asked } = questionsHost({
        answer: answerWith(['通过']),
        reviewChannel: 'approval',
        approvalOutcome: 'allowed-once',
    })
    await fake.runTool('spec_create', DRAFT)
    await fake.runTool('spec_approve', {})
    assert.equal(asked.length, 0, 'approval 通道下不得走 questions')
})

test('TC-1151 a LONG specification reaches the card WHOLE (no arbitrary 24k cut)', async () => {
    // The cap used to be 24_000 characters — my own invention, not a host limit —
    // and it truncated silently, so a reviewer could approve a document they only
    // partly saw. The official seam has no length limit; this asserts a 60KB spec
    // arrives intact.
    // 200 criteria x ~170 chars ≈ 34KB: above the OLD 24k cut, below the new bound.
    const body = '服务在端口被占用时启动失败并以退出码 1 结束，同时把占用端口的进程号写进日志，方便运维定位。'.repeat(3)
    const long = Array.from({ length: 200 }, (_, index) => `${index + 1} ${body}`)
    const { fake, asked } = questionsHost({ answer: answerWith(['通过']) })
    await fake.runTool('spec_create', { ...DRAFT, acceptanceCriteria: long })
    await fake.runTool('spec_approve', {})
    const detail = (asked[0] as { questions: { detail?: string }[] }).questions[0]?.detail ?? ''
    assert.ok(detail.length > 24_000, `正文必须完整送达（实际 ${detail.length} 字符）`)
    assert.match(detail, /200 服务在端口被占用/, '最后一条验收标准也要在卡里')
    assert.equal(detail.includes('正文过长'), false, '未超上限时不得出现截断提示')
})

test('TC-1152 when the bound DOES bite, the card says so and names the full document', async () => {
    // 1,600 criteria x ~170 chars ≈ 270KB: over the 200k sanity bound on purpose.
    const body = '服务在端口被占用时启动失败并以退出码 1 结束，同时把占用端口的进程号写进日志，方便运维定位。'.repeat(3)
    const huge = Array.from({ length: 1_600 }, (_, index) => `${index + 1} ${body}`)
    const { fake, asked } = questionsHost({ answer: answerWith(['通过']) })
    await fake.runTool('spec_create', { ...DRAFT, acceptanceCriteria: huge })
    await fake.runTool('spec_approve', {})
    const detail = (asked[0] as { questions: { detail?: string }[] }).questions[0]?.detail ?? ''
    assert.match(detail, /正文过长/, '截断必须显式可见')
    assert.match(detail, /\.dsh\/.*\.md|specs\//, '并且指出完整文档位置')
})

// --- rc.2：被委派子会话不得再走 user-questions（2026-11-12，0.2.2-rc.2 适配） ---
//
// rc.2 的 `dsh-user-questions` 改成按 `session.header.origin === 'subagent'` 拒绝
// （`DELEGATED_CALLER`），rc.1 按"被别的 live agent 拥有"拒绝。两种规则下子会话都问不到人，
// 但 rc.2 是**确定**拒绝：所以 spec_approve 必须不发这张卡，改走 nvim-tui 卡片/审批接缝，
// 一个面都没有时明确报 no-answerer。

/** 子会话身份：rc.2 的拒绝依据（origin），session id 可被委派台账点名。 */
function childAgent(cwd: string, sessionId = 'session-child') {
    return { id: 'agent-child', session: { id: sessionId, header: { id: sessionId, cwd, origin: 'subagent' } } }
}

function delegatedHost(options: {
    answer?: (request: unknown) => unknown
    approvalOutcome?: 'allowed-once' | 'rejected'
    withApproval?: boolean
    reviewChannel?: string
    sessionId?: string
}) {
    const cwd = tempWorkspace('spec-gate-delegated-')
    const sessionId = options.sessionId ?? 'session-child'
    const asked: unknown[] = []
    const fake = createFakeHost({
        cwd,
        agent: childAgent(cwd, sessionId),
        ...(options.approvalOutcome === undefined ? {} : { approvalOutcome: options.approvalOutcome }),
        ...(options.withApproval === false ? { withApproval: false } : {}),
        services: {
            userQuestions: {
                ask: async (request: unknown) => {
                    asked.push(request)
                    return (options.answer ?? answerWith(['通过']))(request)
                },
            },
        },
    })
    apply(fake.ctx as never, {
        logFile: path.join(cwd, 'spec-gate.log'),
        ...(options.reviewChannel === undefined ? {} : { reviewChannel: options.reviewChannel }),
    })
    return { fake, asked, cwd, sessionId }
}

/** Record the mission's delegation row (what `dsh-role-guard` writes after team_delegate). */
function recordDelegation(cwd: string, sessionId: string): void {
    const mission = new MissionStoreRegistry().for(cwd).active(sessionId)
    assert.ok(mission !== undefined, 'spec_create 之后应能按会话读到 mission')
    appendDelegation(cwd, { missionId: mission.id, role: 'developer', childSessionId: sessionId, stage: 'implement', at: Date.now() })
}

test('TC-1641 delegated child: user-questions is skipped from the LEDGER, approval seam still answers', async () => {
    const { fake, asked, cwd, sessionId } = delegatedHost({ approvalOutcome: 'allowed-once' })
    await fake.runTool('spec_create', DRAFT)
    recordDelegation(cwd, sessionId)
    const text = runText(await fake.runTool('spec_approve', {}))
    assert.match(text, /规格已审批/, '审批接缝（既非 questions）必须还能完成审批')
    assert.equal(asked.length, 0, 'rc.2 会以 DELEGATED_CALLER 拒绝子会话：不得发出注定被拒的卡片')
    const log = fs.readFileSync(path.join(cwd, 'spec-gate.log'), 'utf8')
    assert.match(log, new RegExp(`委派台账里 mission .* 的子会话 ${sessionId}`), '日志必须说明跳过的依据')
    assert.match(log, /DELEGATED_CALLER/, '日志必须点名 rc.2 的拒绝码，否则看起来像通道坏了')
})

test('TC-1642 delegated child + NO approval seam: nobody is asked, and the result says so (no-answerer)', async () => {
    const { fake, asked, cwd, sessionId } = delegatedHost({ withApproval: false })
    await fake.runTool('spec_create', DRAFT)
    recordDelegation(cwd, sessionId)
    const run = await fake.runTool('spec_approve', {})
    assert.equal(run.isError, true, '没有面可以问人 → 审批不成立')
    const text = runText(run)
    assert.match(text, /没有人被问到/, '必须是 no-answerer 的措辞，而不是"被拒绝"')
    assert.match(text, /被委派子会话/, '结果里要说明 questions 为什么没问')
    assert.equal(asked.length, 0, '仍然是 0 次发问')
    assert.equal(new MissionStoreRegistry().for(cwd).active(sessionId)?.spec?.approvedAt, undefined)
})

test('TC-1643 reviewChannel=questions + delegated child: 明确拒绝，不静默降级到审批接缝', async () => {
    const { fake, asked, cwd, sessionId } = delegatedHost({ reviewChannel: 'questions', approvalOutcome: 'allowed-once' })
    await fake.runTool('spec_create', DRAFT)
    recordDelegation(cwd, sessionId)
    const text = runText(await fake.runTool('spec_approve', {}))
    assert.match(text, /no-answerer/, 'questions-only 配置下没有别的面可用')
    assert.match(text, /被委派的子会话/)
    assert.match(text, /reviewChannel=questions/, '拒绝理由必须点名配置，否则改法看不出来')
    assert.equal(asked.length, 0)
    assert.equal(new MissionStoreRegistry().for(cwd).active(sessionId)?.spec?.approvedAt, undefined, '配置说"只走 questions"，那就不能偷偷走接缝')
})

test('TC-1644 a ROOT session still uses user-questions: the ledger row of ANOTHER session is not a match', async () => {
    // 反例：只按"台账里有行"就跳过，会让主会话也丢掉结构化审阅卡。
    const { fake, asked, cwd } = questionsHost({ answer: answerWith(['通过']) })
    await fake.runTool('spec_create', DRAFT)
    const mission = new MissionStoreRegistry().for(cwd).active('session-1')
    assert.ok(mission !== undefined)
    appendDelegation(cwd, { missionId: mission.id, role: 'developer', childSessionId: 'session-other', stage: 'implement', at: Date.now() })
    const text = runText(await fake.runTool('spec_approve', {}))
    assert.match(text, /规格已审批/)
    assert.equal(asked.length, 1, '主会话必须照旧走结构化审阅卡')
})

test('TC-1645 delegated child with no ledger row (role-guard write failed): origin=subagent still skips', async () => {
    // 台账写失败只告警、不阻断委派——委派是真的，行可以缺；origin 补上这一种情况。
    const { fake, asked, cwd } = delegatedHost({ approvalOutcome: 'allowed-once' })
    await fake.runTool('spec_create', DRAFT)
    const text = runText(await fake.runTool('spec_approve', {}))
    assert.match(text, /规格已审批/)
    assert.equal(asked.length, 0)
    assert.match(fs.readFileSync(path.join(cwd, 'spec-gate.log'), 'utf8'), /origin=subagent/)
})

test('TC-1646 the rejection FOLLOW-UP question is skipped too (a doomed card is not sent)', async () => {
    const { fake, asked, cwd, sessionId } = delegatedHost({ approvalOutcome: 'rejected' })
    await fake.runTool('spec_create', DRAFT)
    recordDelegation(cwd, sessionId)
    const text = runText(await fake.runTool('spec_approve', {}))
    assert.match(text, /打回/)
    assert.equal(asked.length, 0, '打回理由的追问也不得发给会被拒绝的子会话')
    assert.equal(new MissionStoreRegistry().for(cwd).active(sessionId)?.approval?.state, 'rejected', '打回本身仍要记录')
})


// --- 已交付/已停止的 mission 不得再放行写入（2026-11-10，"定死"） ------------------

test('TC-1171 a DELIVERED mission refuses writes even inside its own file boundary', async () => {
    // The hole: the guard checked file boundaries and the mandate, but never the
    // mission STATUS — so a change could ride on a delivered mission and ship with
    // no receipt (it happened, and had to be retro-fitted into a new mission).
    const fake = host()
    await fake.runTool('spec_create', { ...DRAFT, fileBoundaries: ['src/**'] })
    await fake.runTool('spec_approve', {})
    const store = new MissionStoreRegistry().for(fake.cwd)
    const mission = store.active('session-1')
    assert.ok(mission !== undefined)

    // Deliver it (the store is the single source of truth for status).
    store.update(mission.id, (current) => ({ ...current, status: 'delivered' }))

    const reason = fake.guardReason({ name: 'write', arguments: { file_path: 'src/server.ts' }, agent: fake.agent })
    assert.match(reason ?? '', /已交付/, `delivered mission 必须拒绝写入：${String(reason)}`)
    assert.match(reason ?? '', /spec_create/, '拒绝理由要给出修复动作')
})

test('TC-1175 the refusal is not about the boundary: edit inside the boundary is refused too', async () => {
    const fake = host()
    await fake.runTool('spec_create', { ...DRAFT, fileBoundaries: ['src/**'] })
    await fake.runTool('spec_approve', {})
    const store = new MissionStoreRegistry().for(fake.cwd)
    const mission = store.active('session-1')
    store.update(mission.id as string, (current) => ({ ...current, status: 'delivered' }))

    const reason = fake.guardReason({ name: 'edit', arguments: { file_path: 'src/server.ts' }, agent: fake.agent })
    assert.match(reason ?? '', /已交付/, '边界之内也不是放行理由')
})

test('TC-1173 a BLOCKED (withdrawn) mission refuses writes and says the authorisation is gone', async () => {
    const fake = host()
    await fake.runTool('spec_create', { ...DRAFT, fileBoundaries: ['src/**'] })
    await fake.runTool('spec_approve', {})
    const store = new MissionStoreRegistry().for(fake.cwd)
    const mission = store.active('session-1')
    store.update(mission.id as string, (current) => ({ ...current, status: 'blocked' }))

    const reason = fake.guardReason({ name: 'write', arguments: { file_path: 'src/server.ts' }, agent: fake.agent })
    assert.match(reason ?? '', /blocked/, '必须点名 mission 已被停止/熔断')
})

test('TC-1172/1174 a fresh mission still writes, and read-only commands are never affected', async () => {
    const fake = host()
    await fake.runTool('spec_create', { ...DRAFT, fileBoundaries: ['src/**'] })
    await fake.runTool('spec_approve', {})
    const freshReason = fake.guardReason({ name: 'write', arguments: { file_path: 'src/server.ts' }, agent: fake.agent })
    assert.equal(/已交付|blocked/.test(freshReason ?? ''), false, `新 mission 不应被状态拒绝：${String(freshReason)}`)
    assert.equal(
        fake.guardReason({ name: 'bash', arguments: { command: 'ls -la' }, agent: fake.agent }),
        undefined,
        '只读命令不受影响',
    )
})

// --- 授权内核：digest 绑定与 mandate 的授权来源（AC-004 / TC-1342 / TC-1344） --------

test('TC-1344 the approval is bound to the digest: an artifact edited while the card is open is refused', async () => {
    const cwd = tempWorkspace('spec-gate-digest-')
    const specFileOf = (): string => {
        const id = fs.readdirSync(path.join(cwd, '.dsh', 'specs'))[0]?.replace(/\.md$/, '') ?? ''
        return path.join(cwd, '.dsh', 'specs', `${id}.md`)
    }
    let tampered = false
    const { fake } = questionsHost({
        cwd,
        // The human's card is open; the artifact changes underneath it. The
        // approval is then about a version the reviewer never saw.
        answer: (request) => {
            const specFile = specFileOf()
            fs.writeFileSync(specFile, `${fs.readFileSync(specFile, 'utf8')}\n<!-- edited while the card was open -->\n`)
            tampered = true
            const id = (request as { questions: { id: string }[] }).questions[0]?.id ?? ''
            return { answers: [{ id, selected: ['通过'] }] }
        },
    })
    await fake.runTool('spec_create', DRAFT)
    const run = await fake.runTool('spec_approve', {})
    assert.equal(tampered, true)
    assert.equal(run.isError, true, runText(run))
    const text = runText(run)
    assert.match(text, /digest|摘要/, '必须点名摘要不一致')
    assert.match(text, /重新送审|spec_approve/, '必须提示重新送审')
    const mission = new MissionStoreRegistry().for(cwd).active('session-1')
    assert.equal(mission?.spec?.approvedAt, undefined, 'digest 不一致时不得留下审批')
    assert.equal(mission?.mandate, undefined, 'digest 不一致时不得签发 mandate')
    assert.match(
        fake.guardReason({ name: 'write', arguments: { file_path: 'src/server.ts' }, agent: fake.agent }) ?? '',
        /尚未审批/,
        '写操作保持关闭',
    )
})

test('TC-1342 the mandate records which surface approved and the host policy, bound to the spec digest', async () => {
    const { fake } = questionsHost({ answer: answerWith(['通过']) })
    await fake.runTool('spec_create', DRAFT)
    const run = await fake.runTool('spec_approve', {})
    assert.equal(run.isError, false, runText(run))
    const mission = new MissionStoreRegistry().for(fake.cwd).active('session-1')
    const mandate = mission?.mandate as { approvedBy?: string; via?: string; specDigest?: string } | undefined
    assert.equal(mandate?.approvedBy, 'approval')
    assert.equal(mandate?.via, 'tui-approval', '桌面/web 的 plan-review 卡片就是授权面')
    assert.match(mandate?.specDigest ?? '', /^[0-9a-f]{64}$/, 'mandate 必须绑定规格摘要')
    assert.match(runText(run), /本次决定的绑定：规格摘要 [0-9a-f]{12}；授权面 tui-approval/)

    // The nvim-tui popup is a DIFFERENT surface and must be recorded as such.
    const cwd = tempWorkspace('spec-gate-mandate-tui-')
    const tui = fakeTui(cwd)
    const viaTui = createFakeHost({ cwd, services: { 'nvim-tui': tui.api } })
    apply(viaTui.ctx as never, { logFile: path.join(cwd, 'spec-gate.log'), approval: 'seam' })
    await viaTui.runTool('spec_create', DRAFT)
    tui.queue('spec:approve')
    assert.equal((await viaTui.runTool('spec_approve', {})).isError, false)
    const tuiMission = new MissionStoreRegistry().for(cwd).active('session-1')
    assert.equal((tuiMission?.mandate as { via?: string } | undefined)?.via, 'tui-card')
    assert.equal((tuiMission?.spec as { approvedSource?: string } | undefined)?.approvedSource, 'tui')
})

test('the host policy is recorded but never decides: policy=never still asks the rich surface', async () => {
    const { fake } = questionsHost({ answer: answerWith(['通过']) })
    // A host service that exposes its policy the way the installed approval
    // service does (`overrideOf` + `config.policy`).
    const seam = (fake.ctx as unknown as { get: (name: string) => unknown }).get('approval') as Record<string, unknown>
    seam['overrideOf'] = () => 'never'
    seam['config'] = { policy: 'never' }
    await fake.runTool('spec_create', DRAFT)
    const text = runText(await fake.runTool('spec_approve', {}))
    assert.match(text, /规格已审批/, 'policy=never 不等于"自动拒绝"：富审阅面照样问人')
    const mission = new MissionStoreRegistry().for(fake.cwd).active('session-1')
    assert.equal((mission?.mandate as { hostPolicy?: string } | undefined)?.hostPolicy, 'never')
})

test('a policy=never seam rejection says exactly that, and does not record a human rejection (AC-002)', async () => {
    const cwd = tempWorkspace('spec-gate-host-policy-')
    // reviewChannel=approval forces the generic seam; the fake seam rejects (as
    // the real one does under policy=never) and exposes that policy.
    const fake = createFakeHost({ cwd, approvalOutcome: 'rejected' })
    const seam = (fake.ctx as unknown as { get: (name: string) => unknown }).get('approval') as Record<string, unknown>
    seam['overrideOf'] = () => 'never'
    seam['config'] = { policy: 'never' }
    apply(fake.ctx as never, { logFile: path.join(cwd, 'spec-gate.log'), reviewChannel: 'approval' })
    await fake.runTool('spec_create', DRAFT)
    const run = await fake.runTool('spec_approve', {})
    assert.equal(run.isError, true, runText(run))
    const text = runText(run)
    assert.match(text, /policy=never/, '必须点名策略')
    assert.match(text, /没有问过任何人/, '必须说清接缝没有派发')
    assert.doesNotMatch(text, /人工打回/, 'policy 拒绝不是审批人的拒绝')

    const mission = new MissionStoreRegistry().for(cwd).active('session-1')
    assert.equal(mission?.approval, undefined, '不得记为一次人工打回')
    assert.equal(mission?.spec?.approvedAt, undefined, '规格仍未审批')
    assert.match(
        fake.guardReason({ name: 'write', arguments: { file_path: 'src/server.ts' }, agent: fake.agent }) ?? '',
        /尚未审批/,
        '写操作保持关闭',
    )
})


// --- 已交付的 mission 不可被规格改写（2026-12-11，真机缺陷） ----------------------

/**
 * Every file under a directory, as raw bytes.
 *
 * "Refused without changes" must mean BYTE-identical — not "the status still
 * looks right". The defect this pins was a silent `status: 'draft'` write; a
 * field-by-field assertion would happily miss a touched `updatedAt` or a
 * re-rendered artifact.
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

/** Create an approved mission through the real tools, then deliver it. */
async function deliveredMission(options: { approvalOutcome?: 'allowed-once' | 'rejected' } = {}): Promise<{
    fake: FakeHost
    store: MissionStore
    id: string
    artifacts: string
}> {
    const fake = host({ ...(options.approvalOutcome === undefined ? {} : { approvalOutcome: options.approvalOutcome }) })
    await fake.runTool('spec_create', DRAFT)
    await fake.runTool('spec_approve', {})
    const store = new MissionStoreRegistry().for(fake.cwd)
    const mission = store.active('session-1')
    assert.ok(mission !== undefined, 'precondition: the mission is bound to the session')
    assert.equal(store.read(mission.id)?.spec?.approvedAt !== undefined, true, 'precondition: the specification is approved')
    store.update(mission.id, (current) => ({ ...current, status: 'delivered' }))
    // Seed an evidence row too: the byte comparison must cover every artifact a
    // refused call could have touched, not just mission.json.
    store.appendEvidence(mission.id, { kind: 'manual', summary: '交付时登记的证据', recordedBy: 'test' })
    return { fake, store, id: mission.id, artifacts: path.join(fake.cwd, '.dsh', 'missions', mission.id) }
}

test('TC-5503 spec_amend refuses a DELIVERED mission and leaves every byte unchanged', async () => {
    const { fake, store, id, artifacts } = await deliveredMission({ approvalOutcome: 'allowed-once' })
    const before = snapshotTree(artifacts)
    assert.ok(before.has('mission.json'), 'precondition: the snapshot covers mission.json')
    assert.ok(before.has('evidence.jsonl'), 'precondition: the snapshot covers the evidence ledger')

    const out = runText(await fake.runTool('spec_amend', { part: 'criterion', action: 'add', text: '交付之后新增的要求' }))
    assert.match(out, /未改动/)
    assert.match(out, /已交付/)
    assert.match(out, /回执不可改写/)
    assert.match(out, /spec_create 新建 mission/)

    const after = store.read(id)
    assert.equal(after?.status, 'delivered', 'spec_amend 绝不允许把 delivered 打回 draft')
    assert.equal(after?.spec?.revision, 1, '规格版本不得变化')
    assert.deepEqual(after?.spec?.acceptanceCriteria.map((criterion) => criterion.id), ['AC-001', 'AC-002'])
    assert.equal(after?.spec?.changes, undefined, '拒绝不得写入变更历史')
    assert.deepEqual([...snapshotTree(artifacts)], [...before], '拒绝前后 mission.json 与阶段目录逐字节一致')
})

test('TC-5503b the budget route of spec_amend is refused for a delivered mission too', async () => {
    // The defect had TWO write paths: `planAmendment` and the budget
    // re-declaration. Guarding only the first would leave the same hole behind
    // `spec_amend({ budgets: [...] })`.
    const { fake, store, id, artifacts } = await deliveredMission({ approvalOutcome: 'allowed-once' })
    const before = snapshotTree(artifacts)
    const out = runText(
        await fake.runTool('spec_amend', {
            budgets: [{ id: 'p95-health', name: '健康检查 p95', metric: 'durationMs', command: 'true', threshold: { max: 50 } }],
        }),
    )
    assert.match(out, /未改动/)
    assert.match(out, /已交付/)
    assert.equal(store.read(id)?.status, 'delivered')
    assert.equal(store.read(id)?.spec?.revision, 1)
    assert.deepEqual([...snapshotTree(artifacts)], [...before])
})

test('TC-5504 spec_create refuses to rewrite a DELIVERED mission by id and writes nothing', async () => {
    const { fake, store, id, artifacts } = await deliveredMission({ approvalOutcome: 'allowed-once' })
    const before = snapshotTree(artifacts)
    const run = await fake.runTool('spec_create', { ...DRAFT, missionId: id, title: '重写已交付任务' })
    assert.equal(run.isError, true, runText(run))
    const text = String(run.content)
    assert.match(text, /已交付/)
    assert.match(text, /回执不可改写/)
    assert.match(text, /spec_create 新建 mission/)

    const after = store.read(id)
    assert.equal(after?.status, 'delivered', 'spec_create 不得重置 status')
    assert.equal(after?.spec?.title, DRAFT.title, 'spec 不得被重写')
    assert.equal(after?.spec?.revision, 1)
    assert.deepEqual([...snapshotTree(artifacts)], [...before], '拒绝前后逐字节一致')
})

test('TC-5504b spec_create refuses the session-bound DELIVERED mission even without a missionId', async () => {
    // Omitting `missionId` means "revise the bound mission", so the same rule
    // must apply: otherwise a delivered mission could be reset to draft by
    // simply not naming it.
    const { fake, store, id, artifacts } = await deliveredMission({ approvalOutcome: 'allowed-once' })
    const before = snapshotTree(artifacts)
    const run = await fake.runTool('spec_create', { ...DRAFT, title: '隐式重写已交付任务' })
    assert.equal(run.isError, true, runText(run))
    assert.match(String(run.content), /已交付/)
    assert.equal(store.read(id)?.status, 'delivered')
    assert.equal(store.read(id)?.spec?.title, DRAFT.title)
    assert.deepEqual([...snapshotTree(artifacts)], [...before])
})

test('TC-5501 an UNDELIVERED mission still amends normally (control)', async () => {
    const fake = host()
    await fake.runTool('spec_create', DRAFT)
    const store = new MissionStoreRegistry().for(fake.cwd)
    const id = store.active('session-1')?.id
    assert.ok(id !== undefined)

    const out = runText(await fake.runTool('spec_amend', { part: 'criterion', action: 'add', text: '健康检查在 1 秒内返回' }))
    assert.match(out, /已改动规格（revision 2）/)
    const after = store.read(id)
    assert.equal(after?.status, 'draft', 'amend 仍按原语义回到 draft：人批准的是上一版文档')
    assert.equal(after?.spec?.revision, 2)
    assert.deepEqual(after?.spec?.acceptanceCriteria.map((criterion) => criterion.id), ['AC-001', 'AC-002', 'AC-003'])
})
