/**
 * The refusal for a mission whose receipt is already signed.
 *
 * A delivered mission is a finished fact: its receipt binds the revision, the
 * gates and the evidence that were true when it shipped. Re-opening it would
 * rewrite that fact — `spec_amend` used to reset the status to `draft`
 * unconditionally, which silently erased a delivery that a human had already
 * accepted (a real-machine defect). The only way to change a requirement is a
 * NEW mission: it earns its own approval and its own receipt.
 *
 * Kept in its own module because both write paths (`spec_amend`, `spec_create`)
 * need the same words, and because `amendMissionSpec` already sits on the
 * structural ratchet (it may not grow a line).
 *
 * @module dsh-spec-gate/delivered
 */

import type { AgentLike, MissionRecord, MissionStore } from 'dsh-eng-core'

/**
 * Why a delivered mission cannot be revised, in the words the model gets.
 * @param missionId - the delivered mission.
 */
export function deliveredMissionRefusal(missionId: string): string {
    return (
        `mission ${missionId} 已交付：回执不可改写，规格不能再改。` +
        '要改需求请用 spec_create 新建 mission（新 mission 会拿到自己的回执与审批）。'
    )
}

/**
 * The complete "nothing changed" block `spec_amend` renders for a delivered
 * mission (the tool's usual refusal layout: what was NOT changed, why, and the
 * exact next call).
 * @param missionId - the delivered mission.
 */
export function deliveredAmendRefusal(missionId: string): string {
    return [
        `## 未改动（mission ${missionId} 已交付）`,
        '',
        deliveredMissionRefusal(missionId),
        '',
        '### 下一步',
        '',
        'spec_amend 对已交付的 mission 一律拒绝：交付之后任何规格、状态、阶段记录的变化都会让回执与交付事实不一致。',
        '要改需求就新建 mission（spec_create → test_design_review → spec_approve）；新 mission 会拿到自己的门禁、回执与审批。',
    ].join('\n')
}

/**
 * The mission a `spec_create` call would rewrite, refusing a delivered one.
 *
 * BOTH routes are checked because both rewrite the same record: an explicit
 * `missionId`, and the mission bound to the caller's session (omitting the
 * argument means "revise the current one" — leaving that route open would let a
 * delivered mission be reset to `draft` without naming it). Resolving first is
 * safe: `read` and `resolveForAgent` write nothing.
 * @param store - the workspace's mission store.
 * @param agent - the calling agent (its session resolves the bound mission).
 * @param missionId - the explicit `missionId` argument, when given.
 * @throws when the id does not exist, or the resolved mission is delivered.
 */
export function specCreateTarget(
    store: MissionStore,
    agent: AgentLike | undefined,
    missionId: string | undefined,
): MissionRecord | undefined {
    if (missionId !== undefined && store.read(missionId) === undefined) {
        throw new Error(`mission "${missionId}" 不存在：改规格请传已存在的 missionId，新建请省略该参数。`)
    }
    const existing = store.resolveForAgent(agent, missionId === undefined ? {} : { explicitId: missionId })
    if (existing !== undefined && existing.status === 'delivered') throw new Error(deliveredMissionRefusal(existing.id))
    return existing
}
