/**
 * The `problems()` entries a successful IM registration supersedes.
 *
 * `problems()` is a LIVE defect list: the doctor renders it as
 * `runtime.interaction-problems` and `interaction_status` prints it as
 * 「通道缺陷」. A line that says "this process has no IM channel" stops being
 * true the moment the channel is REGISTERED, and leaving it there is how the
 * self-check ended up contradicting the live channel report (a required
 * failure / `partial` next to `phase=registered`).
 *
 * History is not rewritten: `note()` also writes the plugin log, so the original
 * "chatInteraction 未安装" line is still readable there. Only the live list
 * forgets what is no longer true.
 *
 * @module dsh-interaction-gate/im-problems
 */

import type { InteractionRegistry } from './channels.js'

/**
 * The prefixes of the claims a successful registration supersedes: "there is no
 * IM channel" (why ever it was missing) and "this plugin could not own the
 * channel name" (a conflict that no longer exists when we do own it).
 */
export const SUPERSEDED_IM_PROBLEM_PREFIXES = ['IM 通道不可用（', 'IM 通道注册被拒绝：'] as const

/** Whether one `problems()` entry is a superseded "no IM channel" claim. */
export function isSupersededImProblem(problem: string): boolean {
    return SUPERSEDED_IM_PROBLEM_PREFIXES.some((prefix) => problem.startsWith(prefix))
}

/** What {@link forgetSupersededImProblems} needs to know. */
export interface RegistrationRecovery {
    registry: InteractionRegistry
    /**
     * The binding's per-message dedupe cache. Clearing a line must forget it
     * here too, or a failure that RECURS would be silently dropped ("already
     * recorded") while the list no longer contains it.
     */
    reported: Set<string>
    logger: { info: (message: string) => void }
    /** The `chatInteraction.api` version the channel registered with. */
    apiVersion: number
    /** Whether the previous phase was `refused` (a late arrival). */
    wasRefused: boolean
}

/**
 * Forget the superseded "no IM channel" defects, and log the recovery.
 * @param input - the registry, the dedupe cache, the logger and the transition.
 * @returns how many entries were removed.
 */
export function forgetSupersededImProblems(input: RegistrationRecovery): number {
    const removed = input.registry.clearProblems(isSupersededImProblem)
    for (const message of removed) input.reported.delete(message)
    if (input.wasRefused || removed.length > 0) {
        input.logger.info(
            `IM 通道已恢复：chatInteraction api v${input.apiVersion} 已注册` +
                `（清除 ${removed.length} 条被取代的通道缺陷；"未安装/不可用"的原始记录仍在本插件日志里）`,
        )
    }
    return removed.length
}
