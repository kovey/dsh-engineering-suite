/**
 * What a rejection reason came from — a person, a follow-up question, or the submitter.
 *
 * A rejection has up to three candidate texts, and they are NOT interchangeable:
 *
 *  - `card`: what the human typed into the review card (`decision.note`);
 *  - `asked`: the answer to the follow-up question after the rejection;
 *  - `submitter`: the `note` the AGENT passed to `spec_approve`, i.e. why it
 *    believed the specification was ready.
 *
 * The submitter's note used to be handed to the rejection handler as if it were
 * the human's reason: a rejection whose card note never came back (the nvim-tui
 * path queues typed input as a chat message) recorded the agent's own words as
 * `人工意见` and, because a note "already existed", never asked the person.
 * The priority is therefore FIXED (card → asked → submitter) and only the card
 * note may skip the question; the submitter's note is a labelled fallback.
 *
 * An nvim-tui host is the one place where the question is not asked AT ALL
 * (2026-12-03): its review card and a question float share a single float slot,
 * so the follow-up is torn down by the approval path's own cleanup and `ask`
 * waits forever. There the reason is {@link cardRejectionNote} — the card's
 * note or nothing. "Nothing" is deliberate: the agent's own "this is ready" is
 * not the human's opinion, so it does not become the rejection reason.
 *
 * @module dsh-spec-gate/rejection-note
 */

import type { MissionApproval } from 'dsh-eng-core'

/** Where a recorded rejection reason came from. */
export type RejectionNoteSource = 'card' | 'asked' | 'submitter'

/** A rejection reason plus its provenance. */
export interface RejectionNote {
    text: string
    source: RejectionNoteSource
}

/**
 * The approval record this plugin writes: `MissionApproval` plus the note's origin.
 *
 * `noteSource` is additive and optional: records written before it existed stay
 * readable (their origin is simply unknown), and a reader that does not know the
 * field ignores it. It is declared here rather than in `dsh-eng-core` because the
 * specification's file boundary is this package — the field rides along in the
 * same JSON object `recordApproval` stores.
 */
export type ApprovalWithNoteSource = MissionApproval & { noteSource?: RejectionNoteSource }

/** What the printed line says about each origin. */
const ORIGIN: Record<RejectionNoteSource, string> = {
    card: '审批卡片输入',
    asked: '打回后的追问回答',
    submitter: '送审时的说明，不是人工意见',
}

/** The heading for each origin: only two of the three are a human opinion. */
function heading(source: RejectionNoteSource): string {
    return source === 'submitter' ? '送审说明' : '人工意见'
}

/** One printable line: the reason, then where it came from (never a bare `人工意见`). */
export function renderRejectionNote(note: RejectionNote): string {
    return `${heading(note.source)}：${note.text}（来源：${ORIGIN[note.source]}）`
}

/** A trimmed, non-empty note text (whitespace is not an answer). */
function cleanNote(value: string | undefined): string | undefined {
    if (value === undefined) return undefined
    const trimmed = value.trim()
    return trimmed === '' ? undefined : trimmed
}

/**
 * The reason a host that cannot ask records: the review card's note, or nothing.
 *
 * Used where the follow-up question is impossible (an nvim-tui host has ONE
 * float slot, so the question float is closed by the review card's own cleanup
 * and `ask` waits forever). No submitter fallback on purpose: a rejection with
 * no human reason must record NO reason rather than the agent's own words.
 * @param cardNote - what the human typed into the review card (`decision.note`).
 * @returns the card note with its origin, or `undefined` when there is none.
 */
export function cardRejectionNote(cardNote: string | undefined): RejectionNote | undefined {
    const card = cleanNote(cardNote)
    return card === undefined ? undefined : { text: card, source: 'card' }
}

/** Input for {@link resolveRejectionNote}. */
export interface RejectionNoteInput {
    /** What the human typed into the review card (`decision.note`). */
    cardNote?: string
    /** The agent's `spec_approve` note — a fallback, never the human's reason. */
    submitNote?: string
    /** The follow-up question; a throw or an unavailable channel is "no answer". */
    ask: () => Promise<string | undefined>
}

/**
 * Pick the rejection reason: card → follow-up answer → submitter's note.
 *
 * The submitter's note must NOT short-circuit the question: it exists on almost
 * every submission, so treating it as an answer is how the person was never
 * asked. Only a card note skips the question. A follow-up that is unavailable,
 * empty or throws counts as "no answer" — a question channel must never block
 * the rejection itself.
 * @param input - the candidate notes and the follow-up to try.
 * @returns the chosen note with its origin, or `undefined` when there is none.
 */
export async function resolveRejectionNote(input: RejectionNoteInput): Promise<RejectionNote | undefined> {
    const card = cardRejectionNote(input.cardNote)
    if (card !== undefined) return card
    let asked: string | undefined
    try {
        asked = cleanNote(await input.ask())
    } catch {
        asked = undefined
    }
    if (asked !== undefined) return { text: asked, source: 'asked' }
    const submit = cleanNote(input.submitNote)
    return submit === undefined ? undefined : { text: submit, source: 'submitter' }
}

/** The origin recorded with an approval, when a known one was stored. */
function noteSourceOf(approval: MissionApproval | undefined): RejectionNoteSource | undefined {
    const raw = (approval as { noteSource?: unknown } | undefined)?.noteSource
    return raw === 'card' || raw === 'asked' || raw === 'submitter' ? raw : undefined
}

/**
 * The `；…` suffix `spec_status` appends to an approval line.
 *
 * A legacy record has a note but no origin: it is rendered exactly as before
 * (`；人工意见：…`) instead of inventing a source — an unrecorded origin is not
 * evidence that the note came from a person.
 * @param approval - the last recorded decision, when there is one.
 */
export function approvalNoteSuffix(approval: MissionApproval | undefined): string {
    if (approval?.note === undefined) return ''
    const source = noteSourceOf(approval)
    return source === undefined ? `；人工意见：${approval.note}` : `；${renderRejectionNote({ text: approval.note, source })}`
}
