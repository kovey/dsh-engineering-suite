/**
 * Whether the CHAT SESSION that triggered this turn may run gates and writes.
 *
 * The suite's tools used to be reachable by anyone who could reach the agent:
 * a terminal operator, an SDK embedder, and — since IM was wired in — a chat
 * user whose session was never authorized. `dsh-chat-interaction` answers that
 * question (`api.authorization()`) and this module is the ONE place the suite
 * reads it.
 *
 * Two reply shapes are recognised (both are real, one per upstream generation):
 *
 *  - 0.4.0–0.4.1 (flat): `{ ok: true, authorized, restricted }`.
 *  - 0.4.2 (wrapped): `ApiResult` — `{ ok: true, value: { authorized, restricted } }`
 *    and `{ ok: false, code, message }` (`fail()` in `dist/api.js`). The nested
 *    `value` is read first; a missing field there falls back to the top level.
 *
 * Four states, and why each is what it is:
 *
 *  - `unrestricted` — no chat service, no `authorization()` method, or
 *    `restricted: false`. This is the local surface (TUI / SDK / CLI): there is
 *    nobody to authorize, and blocking it would break every existing session.
 *    A *failed read* also lands here (and logs a line): fail-open for the local
 *    surface is deliberate — the alternative is letting a broken seam stop work
 *    that never went through chat at all.
 *  - `authorized` — the chat service says this turn's session is authorized.
 *  - `unauthorized` — the chat service says it is not. Only the knowledge base
 *    stays reachable (see `tool-guard.ts`).
 *  - `no-target` — `ok: false` with `code: 'no-target'` (0.4.2) or no `code`
 *    at all (0.4.0–0.4.1): there is no chat session bound to this turn (nobody
 *    asked from a chat, or no source record). Treated like the local surface:
 *    the caller is the operator at the keyboard. Any OTHER `ok: false` code is
 *    a failed read (fail-open + logged), never silently treated as a denial.
 *
 * The seam is read WITHOUT a target on purpose: `authorization()` with no
 * argument means "the session of the current agent turn". Guessing a
 * last-active chat would authorize turn A with chat B's grant — the exact
 * confusion this feature exists to prevent.
 *
 * @module dsh-eng-core/authorization
 */

/** The cordis service name of the upstream chat plugin. */
export const CHAT_SERVICE = 'chatInteraction'

/** The four answers a turn can get. */
export type ChatAuthorizationState = 'unrestricted' | 'authorized' | 'unauthorized' | 'no-target'

/** One resolved answer, with the sentence a log line or a refusal can quote. */
export interface ChatAuthorization {
    state: ChatAuthorizationState
    /** Why this state was chosen (never a secret; safe to log and to show). */
    reason: string
}

/**
 * Structural view of one `api.authorization()` reply — both shapes in one type:
 * the flat 0.4.0–0.4.1 reply and the 0.4.2 `ApiResult` (`value` / `code` /
 * `message`).
 */
export interface ChatAuthorizationReply {
    /** `false` = there is no chat session bound to this turn (or the call failed). */
    readonly ok?: boolean
    /** The 0.4.2 wrapper: `{ ok: true, value: { authorized, restricted } }`. */
    readonly value?: {
        readonly authorized?: boolean
        readonly restricted?: boolean
    }
    readonly authorized?: boolean
    /** `false` = this chat is not restricted at all (no authorization needed). */
    readonly restricted?: boolean
    /** 0.4.2 `fail(code, message)`: `'no-target'` is "no session", others fail open. */
    readonly code?: string
    /** 0.4.2 `fail(code, message)` human sentence (quoted in the reason). */
    readonly message?: string
    /** 0.4.0–0.4.1 optional sentence (quoted in the reason). */
    readonly reason?: string
}

/** Structural view of `ctx.get('chatInteraction')` — deliberately not an import. */
export interface ChatInteractionLike {
    readonly api?: {
        authorization?: (target?: unknown) => ChatAuthorizationReply
    }
}

/** Structural view of the runtime's service accessor (`ctx.get`). */
export interface ServiceAccessorLike {
    get?: (name: string) => unknown
}

/**
 * The only logger surface this module needs: one warning line.
 *
 * Deliberately narrower than `Logger` (and not an import of it): plugins pass
 * whatever logger they own — the suite's `Logger`, a `{ warn }` shape — and a
 * seam that required the full interface would be unusable from half of them.
 */
export interface AuthorizationLog {
    warn: (message: string) => void
}

function reasonOf(error: unknown): string {
    return error instanceof Error ? error.message : String(error)
}

function unwrap(record: object, key: string): unknown {
    return (record as Record<string, unknown>)[key]
}

/** A fail-open answer: the local surface keeps working, the reason is logged. */
function failOpen(log: AuthorizationLog | undefined, reason: string): ChatAuthorization {
    log?.warn(`chat authorization: ${reason}`)
    return { state: 'unrestricted', reason }
}

/** The callable `api.authorization`, with `this` kept on `api`; `undefined` when absent. */
function authorizationOf(api: unknown): (() => unknown) | undefined {
    if (typeof api !== 'object' || api === null) return undefined
    let candidate: unknown
    try {
        candidate = unwrap(api, 'authorization')
    } catch {
        return undefined
    }
    if (typeof candidate !== 'function') return undefined
    const call = candidate as (target?: unknown) => unknown
    return () => call.call(api)
}

/** One field of a nested (possibly absent) reply object; `undefined` when absent. */
function fieldOf(record: unknown, key: string): unknown {
    return typeof record === 'object' && record !== null ? unwrap(record, key) : undefined
}

/** Turn one reply into a state, with `ok:false` handled before the success flags. */
function interpret(reply: unknown, log: AuthorizationLog | undefined): ChatAuthorization {
    if (typeof reply !== 'object' || reply === null) {
        return failOpen(log, `authorization() 的回复不是对象（收到 ${typeof reply}）`)
    }
    // Property reads may be accessors: a throwing getter is a failed read, not a deny.
    let ok: unknown
    let restricted: unknown
    let authorized: unknown
    let stated: unknown
    let code: unknown
    let message: unknown
    try {
        ok = unwrap(reply, 'ok')
        code = unwrap(reply, 'code')
        message = unwrap(reply, 'message')
        stated = unwrap(reply, 'reason')
        // 0.4.2 wraps its answer in `value`; a missing field there falls back to
        // the flat 0.4.0–0.4.1 top-level shape. Never default a missing field to
        // a grant: `restricted === false` / `authorized === true` only match an
        // explicitly readable value, so a reply with neither stays `unauthorized`.
        const nested = unwrap(reply, 'value')
        const nestedRestricted = fieldOf(nested, 'restricted')
        const nestedAuthorized = fieldOf(nested, 'authorized')
        restricted = nestedRestricted !== undefined ? nestedRestricted : unwrap(reply, 'restricted')
        authorized = nestedAuthorized !== undefined ? nestedAuthorized : unwrap(reply, 'authorized')
    } catch (error) {
        return failOpen(log, `authorization() 回复的字段读取失败：${reasonOf(error)}`)
    }
    const said = typeof message === 'string' && message !== '' ? message : stated
    const detail = typeof said === 'string' && said !== '' ? `（chat-interaction：${said}）` : ''
    if (ok === false) {
        if (code === undefined || code === null || code === 'no-target') {
            // Not "denied": there is no chat session to judge. The caller is local.
            return { state: 'no-target', reason: `没有与当前回合绑定的会话记录，按本地操作员处理${detail}` }
        }
        // Any other failure code is a failed read, never a silent denial.
        return failOpen(log, `authorization() 返回失败（code=${String(code)}）${detail}`)
    }
    if (restricted === false) {
        return { state: 'unrestricted', reason: `会话未启用授权限制${detail}` }
    }
    if (authorized === true) {
        return { state: 'authorized', reason: `会话已授权${detail}` }
    }
    return { state: 'unauthorized', reason: `会话未获授权${detail}` }
}

/**
 * Resolve the authorization of the current agent turn.
 *
 * Total by construction: a missing service, a missing method, a throwing
 * accessor and an unreadable reply are all `unrestricted` (plus one log line),
 * because this seam must never be able to stop a local operator.
 *
 * @param seam - the raw `ctx.get('chatInteraction')` value (unknown on purpose).
 * @param log - plugin logger; a failed read is recorded there, never thrown.
 * @returns the four-state answer.
 */
export function resolveChatAuthorization(seam: unknown, log?: AuthorizationLog): ChatAuthorization {
    try {
        if (seam === undefined || seam === null) {
            return { state: 'unrestricted', reason: '没有 chatInteraction 服务：按本地会话处理' }
        }
        let api: unknown
        try {
            api = typeof seam === 'object' ? unwrap(seam, 'api') : undefined
        } catch (error) {
            return failOpen(log, `chatInteraction.api 读取失败：${reasonOf(error)}`)
        }
        const authorization = authorizationOf(api)
        if (authorization === undefined) {
            return { state: 'unrestricted', reason: 'chatInteraction 没有 authorization()：按本地会话处理' }
        }
        let reply: unknown
        try {
            reply = authorization()
        } catch (error) {
            return failOpen(log, `chatInteraction.api.authorization() 抛错：${reasonOf(error)}`)
        }
        return interpret(reply, log)
    } catch (error) {
        return failOpen(log, `授权解析失败：${reasonOf(error)}`)
    }
}

/**
 * Build the per-call resolver a tool wrapper asks: `() => ChatAuthorization`.
 *
 * The accessor itself is read through `ctx.get` (a throwing `get` is a failed
 * read too), and `this` stays on the runtime object — a destructured `get`
 * loses its receiver in some hosts and would make every call look unauthorized.
 *
 * @param ctx - the plugin context (only `get` is used).
 * @param log - plugin logger for the failed-read line.
 * @returns the resolver; safe to call any number of times.
 */
export function authorizationResolver(ctx: ServiceAccessorLike | undefined, log?: AuthorizationLog): () => ChatAuthorization {
    return () => {
        const get = ctx?.get
        if (ctx === undefined || typeof get !== 'function') {
            return { state: 'unrestricted', reason: '运行时没有服务访问器（ctx.get）：按本地会话处理' }
        }
        let seam: unknown
        try {
            seam = get.call(ctx, CHAT_SERVICE)
        } catch (error) {
            return failOpen(log, `读取服务 ctx.get("${CHAT_SERVICE}") 抛错：${reasonOf(error)}`)
        }
        return resolveChatAuthorization(seam, log)
    }
}

/**
 * The answer for a surface that must not probe the chat service at all.
 *
 * `dsh-interaction-gate` owns exactly one such invariant: with
 * `im.channel=off` it must not touch `chatInteraction` even once (0 lookups,
 * 0 property reads) — pinned by its own tests. The authorization question
 * therefore cannot be asked, and the honest answer is the same one a TUI gets:
 * this plugin is a local-only surface, not an unauthorized one. Its four tools
 * can only ask/notify the local operator; every gate, write and deploy tool
 * lives in another package and is still guarded.
 *
 * @returns `unrestricted`, with a reason that says why no read happened.
 */
export function localOnlyAuthorization(): ChatAuthorization {
    return { state: 'unrestricted', reason: '本插件不探测 chatInteraction（配置关闭），按本地对话处理' }
}
