/**
 * The one wrapper every tool registration goes through: an unauthorized chat
 * session may only read the knowledge base.
 *
 * The wrapper answers exactly one question — "may this call run at all?" — and
 * nothing else. It resolves the authorization BEFORE delegating, and when the
 * answer is `unauthorized` and the tool is not on {@link CHAT_READONLY_TOOLS} it
 * returns a refusal TEXT WITHOUT CALLING the original `execute`: a gate that
 * returned "not allowed" from inside its own body would already have read
 * configuration, written ledgers or spawned a command. The refusal is a return
 * value, not an exception, so the model sees the sentence and the next step in
 * the tool result the host renders.
 *
 * Everything else is transparent on purpose: `authorized`, `unrestricted` and
 * `no-target` call the original `execute` with the same arguments and return its
 * value unchanged — the same promise, the same synchronous throw, the same
 * `this`. A wrapper that turned a synchronous throw into a rejected promise
 * would change every existing tool's error semantics.
 *
 * The whitelist lives HERE and only here. A plugin that kept its own list could
 * widen it without anyone noticing; plugins pass their registered name and
 * nothing else.
 *
 * @module dsh-eng-core/tool-guard
 */

import type { ChatAuthorization } from './authorization.js'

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

/**
 * Wrap one tool definition so an unauthorized chat session can only read the KB.
 *
 * @param definition - the `defineTool(...)` result (any object with `execute`).
 * @param input - the registered name and the per-call authorization resolver.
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
        return original.apply(this === undefined ? definition : this, args)
    }
    return { ...definition, execute }
}
