/**
 * The one wrapper every tool registration goes through: an unauthorized chat
 * session may only read the knowledge base, and no gate, evidence, delivery or
 * delegation tool may run before the specification is approved.
 *
 * The wrapper answers one question — "may this call run at all?" — and nothing
 * else. It resolves both preconditions BEFORE delegating, and a refusal is
 * returned as a TEXT WITHOUT CALLING the original `execute`: a gate that
 * returned "not allowed" from inside its own body would already have read
 * configuration, written ledgers or spawned a command. The refusal is a return
 * value, not an exception, so the model sees the sentence and the next step in
 * the tool result the host renders.
 *
 * Two preconditions, in order:
 *  1. chat authorization (see `authorization.ts`) — an unauthorized chat may
 *     only read the knowledge base;
 *  2. stage admission (see `stage-admission.ts`) — the 17 tools that need an
 *     approved specification, plus the implement-stage rule for `team_delegate`.
 *
 * Both are evaluated HERE, in the ONE wrapper, so every registration site gets
 * them without changing a plugin: the phase table is centralized by
 * construction (a registration that bypassed the wrapper would be the only way
 * to skip it).
 *
 * Everything else is transparent on purpose: allowed calls run the original
 * `execute` with the same arguments and return its value unchanged — the same
 * promise, the same synchronous throw, the same `this`. A wrapper that turned a
 * synchronous throw into a rejected promise would change every existing tool's
 * error semantics.
 *
 * The whitelist and the admission table live HERE and only here. A plugin that
 * kept its own list could widen it without anyone noticing; plugins pass their
 * registered name and nothing else.
 *
 * @module dsh-eng-core/tool-guard
 */

import type { ChatAuthorization } from './authorization.js'
import type { AgentLike } from './session.js'
import { stageAdmissionRefusal, unreadableMissionRefusal } from './stage-admission.js'

/**
 * The resolver lives in `authorization.ts` and is re-exported here so a
 * registration site needs ONE import (`dsh-eng-core/tool-guard`): the wrapper and
 * the answer it asks for are one contract.
 *
 * This package's main entry does not export either module: the guard was added
 * after `index.ts` had already hit the repository's exported-surface budget
 * (`.dsh/engineering-suite/standards.json`), and the suite's own convention for a
 * new module is a subpath (`dsh-eng-core/split`, `dsh-eng-core/preview`, …).
 */
export * from './authorization.js'

/**
 * The only tools an unauthorized chat session may run.
 *
 * Both are read-only queries over the project knowledge base: they answer
 * "what does this repository say", never "change it". Kept as one exported
 * constant so a reviewer (and the structural test) can see the complete list.
 */
export const CHAT_READONLY_TOOLS: readonly string[] = ['kb_search', 'kb_status']

/** The text an unauthorized call gets instead of a result. */
export const CHAT_UNAUTHORIZED_REFUSAL =
    '本会话未获授权：只能查询知识库（kb_search / kb_status）。门禁、审批、写操作与部署需要在已授权的会话里进行。'

/** What the wrapper needs from the registration site. */
export interface ToolAuthorization {
    /** The tool name it is registered under (the model-facing name). */
    name: string
    /** Resolve this turn's authorization; runs once per call, never at registration. */
    authorization: () => ChatAuthorization
    /**
     * Extra admission resolver, evaluated AFTER the centralized stage table.
     *
     * It can only ADD a refusal: the table in `stage-admission.ts` is always
     * checked first, so a registration site cannot opt out of it. The calling
     * agent is handed over because the admission question is about that
     * agent's mission; a resolver that cannot answer must throw (a throwing
     * resolver is refused, never treated as permission).
     */
    admission?: (agent?: AgentLike) => string | undefined
}

/**
 * The slice of the plugin context a tool registration site uses.
 *
 * Every plugin's `registerTools(ctx, deps)` takes exactly this shape: `get` is
 * how the wrapper reaches `chatInteraction`, `tools.register` is what it wraps.
 * Declared once so the 16 packages cannot drift into 16 slightly different
 * views of the same seam (and so the structural test has one thing to check).
 */
export interface ToolRegistrationContext {
    get?: (name: string) => unknown
    tools: { register: (definition: never) => () => void }
}

/** The slice of a tool definition the wrapper touches. */
interface ToolShape {
    execute?: (...args: unknown[]) => unknown
}

/** A throwing resolver is a failed read, and a failed read never blocks local work. */
function resolveSafely(resolve: () => ChatAuthorization): ChatAuthorization {
    try {
        const resolved = resolve()
        if (typeof resolved === 'object' && resolved !== null) return resolved
    } catch {
        // fall through: fail open (the local surface must keep working)
    }
    return { state: 'unrestricted', reason: '授权解析抛错：按本地会话处理' }
}

/** The calling agent of one tool call: the host passes it in the execution context. */
function callingAgent(exec: unknown): AgentLike | undefined {
    if (typeof exec !== 'object' || exec === null) return undefined
    let agent: unknown
    try {
        agent = (exec as { agent?: unknown }).agent
    } catch {
        return undefined
    }
    return typeof agent === 'object' && agent !== null ? (agent as AgentLike) : undefined
}

/**
 * The admission answer for one call: the centralized table, then the optional
 * registration-site hook.
 *
 * Order matters for the contract, not just the wording: the table runs first, so
 * a hook that returns `undefined` cannot turn a table refusal into permission.
 * A throwing hook fails CLOSED for the same reason the table does — a broken
 * admission read must not become a gate run.
 */
function admissionRefusal(input: ToolAuthorization, agent: AgentLike | undefined): string | undefined {
    const staged = stageAdmissionRefusal({ toolName: input.name, ...(agent === undefined ? {} : { agent }) })
    if (staged !== undefined) return staged
    if (input.admission === undefined) return undefined
    try {
        const extra = input.admission(agent)
        return typeof extra === 'string' && extra !== '' ? extra : undefined
    } catch (error) {
        return unreadableMissionRefusal(input.name, error instanceof Error ? error.message : String(error))
    }
}

/**
 * Wrap one tool definition so the suite's preconditions hold before it runs.
 *
 * @param definition - the `defineTool(...)` result (any object with `execute`).
 * @param input - the registered name, the per-call authorization resolver and an
 *   optional extra admission resolver (add-only; see {@link ToolAuthorization}).
 * @returns a shallow copy with only `execute` replaced; a definition without an
 *   `execute` function is returned unchanged (there is nothing to guard).
 */
export function guardTool<T>(definition: T, input: ToolAuthorization): T {
    if (definition === null || typeof definition !== 'object') return definition
    const original = (definition as unknown as ToolShape).execute
    if (typeof original !== 'function') return definition

    const execute = function (this: unknown, ...args: unknown[]): unknown {
        const authorization = resolveSafely(input.authorization)
        if (authorization.state === 'unauthorized' && !CHAT_READONLY_TOOLS.includes(input.name)) {
            return CHAT_UNAUTHORIZED_REFUSAL
        }
        const refusal = admissionRefusal(input, callingAgent(args[1]))
        if (refusal !== undefined) return refusal
        return original.apply(this === undefined ? definition : this, args)
    }
    return { ...definition, execute }
}
