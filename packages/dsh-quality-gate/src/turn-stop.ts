/**
 * The turn-stop gate's BLOCK steer: the corrective message that tells the
 * agent the turn cannot close yet and what to fix.
 *
 * Extracted from `hooks.ts`, which is at its accepted line budget; the message
 * text, its source kind and the "next step" guidance belong together.
 *
 * @module dsh-quality-gate/turn-stop
 */

import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { renderVerdict, type GateVerdict } from './gate.js'

/** Why the turn-stop gate ran (reported in the steering message). */
export type GateTrigger = 'pendingWrites' | 'fingerprint'

/** Input the turn-stop BLOCK steer is rendered from. */
export interface TurnStopSteerInput {
    trigger: GateTrigger
    coverage: string
    verdict: GateVerdict
    blocksThisTurn: number
    cap: number
}

/**
 * Build the corrective user message a BLOCK verdict steers back into the turn.
 * @param input - trigger, coverage, verdict and the turn's block budget.
 * @returns the message handed to `agent.steer()`.
 */
export function turnStopSteerMessage(input: TurnStopSteerInput): unknown {
    const { trigger, coverage, verdict, blocksThisTurn, cap } = input
    return createUserMessage({
        content: [
            {
                type: 'text',
                text: [
                    '⛔ 质量门禁未通过，本轮不能收尾。',
                    `触发：${trigger === 'pendingWrites' ? '本轮有写类工具调用' : '工作区自上次门禁后发生变化（指纹不同）'}；覆盖：${coverage}。`,
                    renderVerdict(verdict, { heading: '质量门禁', outputBytes: 3_000 }),
                    '',
                    `下一步：修复上面的失败命令后重新运行 \`quality_gate_run\`（本轮的阻断次数 ${blocksThisTurn}/${cap}）。`,
                    '不要通过删除/跳过测试或放宽断言来让门禁变绿。',
                ].join('\n'),
            },
        ],
        // Our OWN source kind — see `sources.ts`.
        source: { kind: 'dsh-quality-gate', form: 'notice', summary: `质量门禁 BLOCK：${verdict.reason}`.slice(0, 120) },
    })
}
