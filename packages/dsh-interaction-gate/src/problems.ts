/**
 * The bounded defect log behind `interaction.problems()` / `clearProblems()`.
 *
 * Split out of `channels.ts` so the registry is not the only place that knows
 * how this list behaves. It has two readers (the doctor's
 * `runtime.interaction-problems` and `interaction_status`'s 「通道缺陷」) and two
 * operations that must stay in one implementation: APPEND a defect, and FORGET
 * the ones a later fact resolved (an IM channel that failed to start and then
 * registered makes every "no IM channel" line false).
 *
 * `note()` also writes the plugin log, which is where the timeline lives: the
 * removal only applies to the LIVE list the two readers render, never to the
 * log.
 *
 * @module dsh-interaction-gate/problems
 */

/** How many defects the live list keeps (the oldest are dropped first). */
export const MAX_PROBLEMS = 20

/** The defect log: append, read, and forget what is no longer true. */
export interface ProblemLog {
    /** Record one defect (bounded, and also written to the plugin log). */
    note(message: string): void
    /** The current entries, oldest first. */
    list(): string[]
    /** Remove the entries `match` selects; returns them so a dedupe can forget them too. */
    clear(match: (problem: string) => boolean): string[]
}

/**
 * Create the log.
 * @param logger - optional sink; every `note()` is a warning there too.
 */
export function createProblemLog(logger?: { warn: (message: string) => void }): ProblemLog {
    const entries: string[] = []
    return {
        note(message: string): void {
            entries.push(message)
            if (entries.length > MAX_PROBLEMS) entries.shift()
            logger?.warn(message)
        },
        list: () => [...entries],
        clear(match: (problem: string) => boolean): string[] {
            const removed: string[] = []
            for (let index = entries.length - 1; index >= 0; index -= 1) {
                const candidate = entries[index] ?? ''
                if (!match(candidate)) continue
                entries.splice(index, 1)
                removed.unshift(candidate)
            }
            return removed
        },
    }
}
