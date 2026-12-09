/**
 * TC-4901..TC-4909: an unauthorized chat session may only read the knowledge base.
 *
 * The interesting half of these cases is the NEGATIVE: a refusal must be proven
 * to have stopped the original tool, not merely to have returned a sentence
 * after it ran. Every "refused" case therefore counts the calls the original
 * `execute` received (it must be 0) and every "allowed" case checks the value
 * the original returned — a wrapper that swallowed or reshaped results would
 * otherwise pass a test that only looks at the text.
 *
 * TC-4909 is structural on purpose: the wiring is what a review cannot see in a
 * single file, so the test walks `packages/<pkg>/src` and fails when a
 * registration escapes the wrapper or the whitelist grows a second home.
 *
 * TC-4910 (the full `scripts/verify.sh --quiet` acceptance run) is not a test
 * inside this suite: running the acceptance run from inside it would recurse.
 * Its evidence is the command output recorded for the mission, not an assertion
 * here.
 */

import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
// The guard is a SUBPATH export (`dsh-eng-core/tool-guard`), not part of the
// package's main entry: `index.ts` had already reached the repository's
// exported-surface budget, and the suite's convention for a new module is a
// subpath (see the module doc in `src/tool-guard.ts`).
import {
    CHAT_READONLY_TOOLS,
    CHAT_UNAUTHORIZED_REFUSAL,
    authorizationResolver,
    guardTool,
    localOnlyAuthorization,
} from '../dist/tool-guard.js'
import { CHAT_SERVICE, resolveChatAuthorization, type ChatAuthorization, type Logger } from '../dist/authorization.js'

const REPO_ROOT = fileURLToPath(new URL('../../../', import.meta.url))

const AUTHORIZED: ChatAuthorization = { state: 'authorized', reason: 'test: 会话已授权' }
const UNRESTRICTED: ChatAuthorization = { state: 'unrestricted', reason: 'test: 本地会话' }
const UNAUTHORIZED: ChatAuthorization = { state: 'unauthorized', reason: 'test: 会话未获授权' }
const NO_TARGET: ChatAuthorization = { state: 'no-target', reason: 'test: 没有绑定的会话' }

/** A logger-shaped recorder: the suite's `Logger` is callable AND has methods. */
function recorder(): { logger: Logger; warnings: string[] } {
    const warnings: string[] = []
    const record = (level: string, ...args: unknown[]): void => {
        if (level === 'warn') warnings.push(args.map((argument) => String(argument)).join(' '))
    }
    const logger = record as unknown as Logger
    logger.debug = (...args: unknown[]) => record('debug', ...args)
    logger.info = (...args: unknown[]) => record('info', ...args)
    logger.warn = (...args: unknown[]) => record('warn', ...args)
    logger.error = (...args: unknown[]) => record('error', ...args)
    logger.for = () => logger
    return { logger, warnings }
}

/** A tool definition shaped like a `defineTool` result, counting its calls. */
interface Fixture {
    definition: { name: string; description: string; parameters: object; execute: (...args: unknown[]) => unknown }
    calls: unknown[][]
}

function fixture(name: string, behavior?: (...args: unknown[]) => unknown): Fixture {
    const calls: unknown[][] = []
    return {
        calls,
        definition: {
            name,
            description: `${name} fixture`,
            parameters: { type: 'object', properties: {} },
            execute: (...args: unknown[]) => {
                calls.push(args)
                return behavior === undefined ? `ran:${name}` : behavior(...args)
            },
        },
    }
}

/** Call a guarded definition the way the host does (args + exec, as arguments). */
function call(guarded: unknown, args: unknown[] = [{}]): unknown {
    return (guarded as { execute: (...received: unknown[]) => unknown }).execute(...args)
}

function refuse(calls: unknown[][]): void {
    assert.equal(calls.length, 0, 'the original execute must not be called at all')
}

// --- 正向场景 ---------------------------------------------------------------

test('TC-4901 an authorized session runs spec_create normally', () => {
    const { definition, calls } = fixture('spec_create')
    const guarded = guardTool(definition, { name: 'spec_create', authorization: () => AUTHORIZED })
    assert.equal(call(guarded, [{ title: '规格' }]), 'ran:spec_create')
    assert.equal(calls.length, 1)
    assert.deepEqual(calls[0], [{ title: '规格' }], 'the arguments reach the original unchanged')
})

test('TC-4902 an unauthorized session may still run kb_search', () => {
    const { definition, calls } = fixture('kb_search')
    const guarded = guardTool(definition, { name: 'kb_search', authorization: () => UNAUTHORIZED })
    assert.equal(call(guarded, [{ query: 'AC-003' }]), 'ran:kb_search')
    assert.equal(calls.length, 1)
})

test('TC-4903 an unauthorized session may still run kb_status', () => {
    const { definition, calls } = fixture('kb_status')
    const guarded = guardTool(definition, { name: 'kb_status', authorization: () => UNAUTHORIZED })
    assert.equal(call(guarded, [{}]), 'ran:kb_status')
    assert.equal(calls.length, 1)
})

// --- 异常场景 ---------------------------------------------------------------

test('TC-4904 an unauthorized session is refused spec_create without running it', () => {
    const { definition, calls } = fixture('spec_create')
    const guarded = guardTool(definition, { name: 'spec_create', authorization: () => UNAUTHORIZED })
    const result = call(guarded, [{ title: '不该写进去' }])
    assert.equal(result, CHAT_UNAUTHORIZED_REFUSAL)
    assert.match(String(result), /未获授权/)
    assert.match(String(result), /只能查询知识库/)
    refuse(calls)
})

test('TC-4905 an unauthorized session is refused quality_gate_run without running it', () => {
    const { definition, calls } = fixture('quality_gate_run')
    const guarded = guardTool(definition, { name: 'quality_gate_run', authorization: () => UNAUTHORIZED })
    const result = call(guarded, [{ missionId: 'm-1' }])
    assert.equal(result, CHAT_UNAUTHORIZED_REFUSAL)
    assert.match(String(result), /门禁/)
    refuse(calls)
})

test('TC-4906 a throwing authorization() is unrestricted and logged, never a refusal', () => {
    const { logger, warnings } = recorder()
    const seam = {
        api: {
            authorization: () => {
                throw new Error('seam exploded')
            },
        },
    }
    const resolved = resolveChatAuthorization(seam, logger)
    assert.equal(resolved.state, 'unrestricted')
    assert.equal(warnings.length, 1, 'the failed read leaves exactly one log line')
    assert.match(warnings[0] ?? '', /authorization\(\) 抛错/)
    assert.match(warnings[0] ?? '', /seam exploded/)

    // The wrapper follows the same answer: a broken seam must not lock the local operator out.
    const { definition, calls } = fixture('spec_create')
    const guarded = guardTool(definition, { name: 'spec_create', authorization: () => resolveChatAuthorization(seam, logger) })
    assert.equal(call(guarded), 'ran:spec_create')
    assert.equal(calls.length, 1)
})

// --- 边界场景 ---------------------------------------------------------------

test('TC-4907 no chatInteraction service (local TUI) runs spec_create', () => {
    const resolved = resolveChatAuthorization(undefined)
    assert.equal(resolved.state, 'unrestricted')
    assert.match(resolved.reason, /本地/)
    const { definition, calls } = fixture('spec_create')
    const guarded = guardTool(definition, { name: 'spec_create', authorization: () => resolved })
    assert.equal(call(guarded), 'ran:spec_create')
    assert.equal(calls.length, 1)
})

test('TC-4908 restricted:false runs any tool', () => {
    const resolved = resolveChatAuthorization({ api: { authorization: () => ({ ok: true, restricted: false, authorized: false }) } })
    assert.equal(resolved.state, 'unrestricted')
    const { definition, calls } = fixture('quality_gate_run')
    const guarded = guardTool(definition, { name: 'quality_gate_run', authorization: () => resolved })
    assert.equal(call(guarded), 'ran:quality_gate_run')
    assert.equal(calls.length, 1)
})

// --- TC-4909: the wiring is structural --------------------------------------

/** Every non-test source file of one package (`src/` only; never `dist/`). */
function sourceFiles(packageDir: string, found: string[] = []): string[] {
    const src = path.join(packageDir, 'src')
    if (!fs.existsSync(src)) return found
    for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
        const full = path.join(src, entry.name)
        if (entry.isDirectory()) sourceFiles(full, found)
        else if (/\.(?:ts|tsx|mts|cts)$/.test(entry.name)) found.push(full)
    }
    return found
}

/** A documentation line (` *  - ctx.tools.register(defineTool(...))`) is not a call. */
function isComment(line: string): boolean {
    const trimmed = line.trim()
    return trimmed.startsWith('*') || trimmed.startsWith('//') || trimmed.startsWith('/*')
}

test('TC-4909 every registering package routes its tools through guardTool', () => {
    const packagesDir = path.join(REPO_ROOT, 'packages')
    const packages = fs
        .readdirSync(packagesDir, { withFileTypes: true })
        .filter((entry) => entry.isDirectory())
        .map((entry) => entry.name)
        .sort()
    assert.equal(packages.length, 16, `the suite has 16 packages: ${packages.join(', ')}`)

    const registering = new Set<string>()
    const callSites: string[] = []
    for (const pkg of packages) {
        for (const file of sourceFiles(path.join(packagesDir, pkg))) {
            const lines = fs.readFileSync(file, 'utf8').split('\n')
            lines.forEach((line, index) => {
                if (!line.includes('.tools.register(') || isComment(line)) return
                const where = `${path.relative(REPO_ROOT, file)}:${index + 1}`
                registering.add(pkg)
                callSites.push(where)
                assert.match(line, /guardTool\(/, `${where} registers a tool outside guardTool`)
                assert.match(line, /authorization/, `${where} does not pass the per-call authorization resolver`)
            })
        }
    }

    // eng-core is the library (it registers nothing); the other 15 are the plugins.
    const plugins = packages.filter((pkg) => pkg !== 'dsh-eng-core')
    assert.deepEqual([...registering].sort(), plugins, 'every plugin must have at least one wrapped registration')
    assert.ok(callSites.length >= plugins.length, `found ${callSites.length} registration sites`)
})

test('TC-4909 the read-only whitelist lives in dsh-eng-core only', () => {
    assert.deepEqual([...CHAT_READONLY_TOOLS], ['kb_search', 'kb_status'])
    const packagesDir = path.join(REPO_ROOT, 'packages')
    const packages = fs
        .readdirSync(packagesDir, { withFileTypes: true })
        .filter((entry) => entry.isDirectory())
        .map((entry) => entry.name)
    for (const pkg of packages) {
        if (pkg === 'dsh-eng-core') continue
        for (const file of sourceFiles(path.join(packagesDir, pkg))) {
            const text = fs.readFileSync(file, 'utf8')
            assert.equal(
                text.includes('CHAT_READONLY_TOOLS'),
                false,
                `${path.relative(REPO_ROOT, file)} keeps its own view of the whitelist (it must import from eng-core)`,
            )
        }
    }
})

// --- the four states × whitelist, and the resolver's total behaviour ----------

test('the four states answer exactly as specified', () => {
    assert.equal(resolveChatAuthorization(undefined).state, 'unrestricted', 'no service = local')
    assert.equal(resolveChatAuthorization({}).state, 'unrestricted', 'no api = local')
    assert.equal(resolveChatAuthorization({ api: {} }).state, 'unrestricted', 'no authorization() = local')
    assert.equal(resolveChatAuthorization({ api: { authorization: () => ({ ok: false }) } }).state, 'no-target')
    assert.equal(
        resolveChatAuthorization({ api: { authorization: () => ({ ok: true, restricted: true, authorized: true }) } }).state,
        'authorized',
    )
    assert.equal(
        resolveChatAuthorization({ api: { authorization: () => ({ ok: true, restricted: true, authorized: false }) } }).state,
        'unauthorized',
    )
    // An unreadable reply is a failed read: local work keeps going, and it is logged.
    const { logger, warnings } = recorder()
    assert.equal(resolveChatAuthorization({ api: { authorization: () => 42 } }, logger).state, 'unrestricted')
    assert.equal(warnings.length, 1)
})

test('no-target (not in a chat turn) runs the gate tool', () => {
    const { definition, calls } = fixture('quality_gate_run')
    const guarded = guardTool(definition, { name: 'quality_gate_run', authorization: () => NO_TARGET })
    assert.equal(call(guarded), 'ran:quality_gate_run')
    assert.equal(calls.length, 1)
})

test('each whitelisted tool stays reachable in the no-target state', () => {
    for (const name of CHAT_READONLY_TOOLS) {
        const { definition, calls } = fixture(name)
        const guarded = guardTool(definition, { name, authorization: () => NO_TARGET })
        assert.equal(call(guarded), `ran:${name}`)
        assert.equal(calls.length, 1)
    }
})

test('a throwing authorization resolver fails open (local work is never blocked)', () => {
    const { definition, calls } = fixture('spec_create')
    const guarded = guardTool(definition, {
        name: 'spec_create',
        authorization: () => {
            throw new Error('resolver exploded')
        },
    })
    assert.equal(call(guarded), 'ran:spec_create')
    assert.equal(calls.length, 1)
})

test('the wrapper keeps the metadata and only replaces execute', () => {
    const { definition } = fixture('spec_create')
    const guarded = guardTool(definition, { name: 'spec_create', authorization: () => UNRESTRICTED })
    assert.notEqual(guarded, definition, 'a copy, not the same object')
    assert.equal(guarded.name, definition.name)
    assert.equal(guarded.description, definition.description)
    assert.equal(guarded.parameters, definition.parameters, 'parameters stay the same object (schema identity)')
    assert.notEqual(guarded.execute, definition.execute)
    assert.equal(definition.execute instanceof Function, true, 'the original definition is not mutated')
})

test('unrestricted is transparent: same value, same synchronous throw, same rejection', async () => {
    const value = { answer: 42 }
    const guarded = guardTool(fixture('spec_create', () => value).definition, {
        name: 'spec_create',
        authorization: () => UNRESTRICTED,
    })
    assert.equal(call(guarded), value, 'the original return value is passed through by identity')

    const throwing = {
        name: 'spec_create',
        execute: () => {
            throw new Error('sync boom')
        },
    }
    const guardedThrowing = guardTool(throwing, { name: 'spec_create', authorization: () => UNRESTRICTED })
    assert.throws(() => call(guardedThrowing), /sync boom/, 'a synchronous throw stays synchronous (not a rejected promise)')

    const rejecting = { name: 'spec_create', execute: async () => Promise.reject(new Error('async boom')) }
    const guardedRejecting = guardTool(rejecting, { name: 'spec_create', authorization: () => UNRESTRICTED })
    await assert.rejects(async () => call(guardedRejecting), /async boom/)
})

test('the resolver reads ctx.get with its receiver and treats a throwing accessor as local', () => {
    const { logger, warnings } = recorder()
    const calls: string[] = []
    const context = {
        marker: 'runtime',
        get(name: string) {
            calls.push(`${name}@${String((this as { marker?: string }).marker)}`)
            return { api: { authorization: () => ({ ok: true, restricted: true, authorized: true }) } }
        },
    }
    assert.equal(authorizationResolver(context, logger)().state, 'authorized')
    assert.deepEqual(calls, [`${CHAT_SERVICE}@runtime`], 'this is preserved on ctx.get')

    const broken = {
        get() {
            throw new Error('service registry unavailable')
        },
    }
    const resolved = authorizationResolver(broken, logger)()
    assert.equal(resolved.state, 'unrestricted')
    assert.equal(warnings.length, 1)
    assert.match(warnings[0] ?? '', /读取服务 ctx\.get\("chatInteraction"\) 抛错/)

    assert.equal(authorizationResolver(undefined, logger)().state, 'unrestricted', 'no accessor = local')
})

test('a registration without execute is returned unchanged (nothing to guard)', () => {
    const notATool = { name: 'description-only', description: 'no execute here' }
    assert.equal(guardTool(notATool, { name: 'description-only', authorization: () => UNAUTHORIZED }), notATool)
})

test('localOnlyAuthorization is unrestricted without probing (the im.channel=off case)', () => {
    // `dsh-interaction-gate` must not touch `chatInteraction` at all when its IM
    // channel is off (its own pinned invariant), so it answers with this thunk
    // instead of a service read. It must NOT be an `unauthorized` answer: that
    // would block the local channel the operator still uses.
    const resolved = localOnlyAuthorization()
    assert.equal(resolved.state, 'unrestricted')
    assert.match(resolved.reason, /不探测|本地/)
    const { definition, calls } = fixture('interaction_ask')
    const guarded = guardTool(definition, { name: 'interaction_ask', authorization: localOnlyAuthorization })
    assert.equal(call(guarded), 'ran:interaction_ask')
    assert.equal(calls.length, 1)
})
