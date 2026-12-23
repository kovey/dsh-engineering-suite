/**
 * The `deliver.standards-consistency` self-check: does the workspace's
 * standards configuration match the TRI-STATE rule delivery actually applies?
 *
 * `dsh-evidence-gate` (`standards.ts:decideStandards`) requires the standards
 * gate for explicit `true`, auto-requires it when `requireStandardsGate` is
 * omitted and the repository declares standards, records a human waiver
 * (`manual` evidence) for explicit `false`, and requires nothing when the key
 * is omitted and there is no declaration. The doctor check used to read the key
 * as `=== true`, so `suite_status` reported "未要求规范门禁" for a workspace whose
 * deliveries were actually required to pass the standards gate.
 *
 * The declaration is located with the SAME rule `dsh-standards-gate` and
 * `dsh-evidence-gate` use, through `dsh-eng-core`'s helpers: the repository's
 * `.dsh/standards-gate.json` `standardsFile` wins, otherwise
 * `<layout root>/standards.json`. No third path rule.
 *
 * @module dsh-eng-core/standards-consistency
 */

import fs from 'node:fs'
import path from 'node:path'
import type { Layout } from './paths.js'
import { loadProjectConfig, projectArtifactOf } from './project-config.js'

/** The evidence-gate project config as the doctor read it (absent or unreadable). */
export interface EvidenceGateConfigRead {
    value?: Record<string, unknown>
    problem?: string
}

/** One finding, structurally identical to `DoctorCheck` (no import: avoids a cycle). */
export interface StandardsConsistencyCheck {
    id: 'deliver.standards-consistency'
    area: 'deliver'
    state: 'ok' | 'partial' | 'missing' | 'unknown'
    severity: 'required' | 'recommended'
    label: string
    detail: string
    fix?: string
}

interface Declaration {
    exists: boolean
    relative: string
}

const FIX_MISSING =
    'bash scripts/project-config.sh --workspace <repo> --write --standards on（或把 requireStandardsGate 改回 false）'

function declarationOf(layout: Layout): Declaration {
    const project = loadProjectConfig<Record<string, unknown>>(layout, 'standards-gate', { cache: false })
    const file = projectArtifactOf(layout, project.value, 'standardsFile', 'standards.json')
    const relative = path.relative(layout.cwd, file).split(path.sep).join('/')
    return { exists: fs.existsSync(file), relative: relative === '' ? 'standards.json' : relative }
}

function finding(
    state: StandardsConsistencyCheck['state'],
    severity: StandardsConsistencyCheck['severity'],
    detail: string,
    fix?: string,
): StandardsConsistencyCheck {
    return {
        id: 'deliver.standards-consistency',
        area: 'deliver',
        state,
        severity,
        label: '交付要求规范门禁时，规范文件必须存在',
        detail,
        ...(fix === undefined ? {} : { fix }),
    }
}

/**
 * Build the `deliver.standards-consistency` finding for one workspace.
 * @param layout - workspace layout (namespace-first, legacy fallback).
 * @param evidence - the evidence-gate project config, as read by the doctor.
 * @returns the finding with the tri-state verdict and its wording.
 */
export function standardsConsistencyCheck(layout: Layout, evidence: EvidenceGateConfigRead): StandardsConsistencyCheck {
    if (evidence.problem !== undefined) return finding('unknown', 'recommended', evidence.problem)
    const declaration = declarationOf(layout)
    const raw = evidence.value?.['requireStandardsGate']
    if (raw === true) {
        return declaration.exists
            ? finding('ok', 'required', 'requireStandardsGate=true 且阈值文件存在：交付前会要求最新一条规范门禁 PASS')
            : finding(
                  'missing',
                  'required',
                  'requireStandardsGate=true 但没有 .dsh/standards.json：standards_check 会拒绝运行，交付将永远等不到那条 PASS',
                  FIX_MISSING,
              )
    }
    if (raw === false) {
        const where = declaration.exists ? `；仓库仍声明了结构规范（${declaration.relative}），豁免会写进交付报告` : ''
        return finding(
            'partial',
            'recommended',
            '已显式豁免（requireStandardsGate=false）：交付时不会要求 standards 门禁，但会留下一条例外证据（manual 豁免留痕）' + where,
        )
    }
    if (declaration.exists) {
        return finding(
            'ok',
            'recommended',
            `未显式配置，但仓库声明了结构规范：交付会自动要求最新一条 standards 门禁 PASS（${declaration.relative}）`,
        )
    }
    return finding('ok', 'recommended', '仓库未声明结构规范，不要求规范门禁')
}
