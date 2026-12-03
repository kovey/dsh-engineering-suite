/**
 * Tokenisation: the one definition of "what a term is", shared by the writer
 * (which builds the postings) and every query.
 *
 *  - **ASCII/Latin words** are case-folded and dropped when shorter than
 *    `minTokenLength`.
 *  - **CJK text** is indexed as **overlapping bigrams** (`登录失败` → `登录`,
 *    `录失`, `失败`) when `cjkBigrams` is on: CJK has no spaces, and a whole-run
 *    token would mean a query only matches a document that contains the
 *    identical run — `登录` would miss `登录失败`. A one-character CJK run is
 *    kept as a one-character token (otherwise a single-character keyword could
 *    never be found). With `cjkBigrams` off, a CJK run is one token.
 *  - **Id-like runs** (`AC-003`, `R-7`, `ADR-0002`, a mission id) are found by
 *    {@link idLikeTokens} and matched literally by {@link containsId} /
 *    {@link definesId}, because the tokeniser itself would split them into
 *    `ac` + `003` and the bonus must apply to the chunk that DEFINES the id.
 *
 * Nothing here touches the filesystem, a clock or a model: the same text and
 * options always produce the same tokens, which is what makes two builds of an
 * unchanged repository byte-identical.
 *
 * @module dsh-knowledge-base/tokenize
 */

/** Tokenisation options (a subset of the plugin configuration). */
export interface TokenizerOptions {
    cjkBigrams: boolean
    minTokenLength: number
}

/** Case-insensitive membership test for ASCII word characters. */
export function isWordChar(character: string): boolean {
    return (character >= 'a' && character <= 'z') || (character >= '0' && character <= '9') || character === '_'
}

/** Whether a character is a CJK ideograph or kana (BMP only). */
function isCjk(character: string): boolean {
    const code = character.codePointAt(0) ?? 0
    return (
        (code >= 0x3400 && code <= 0x4dbf) || // CJK extension A
        (code >= 0x4e00 && code <= 0x9fff) || // CJK unified ideographs
        (code >= 0xf900 && code <= 0xfaff) || // CJK compatibility ideographs
        (code >= 0x3040 && code <= 0x30ff) // hiragana + katakana
    )
}

/**
 * Tokenise text into the tokens the index stores and queries use.
 * @param text - any text (title, symbols, body, query).
 * @param options - `cjkBigrams` and `minTokenLength`.
 * @returns the tokens, in reading order (duplicates preserved: they are term frequencies).
 */
export function tokenize(text: string, options: TokenizerOptions): string[] {
    const lower = text.toLowerCase()
    const tokens: string[] = []
    let index = 0
    while (index < lower.length) {
        const character = lower[index] as string
        if (isCjk(character)) {
            let end = index
            while (end < lower.length && isCjk(lower[end] as string)) end += 1
            const run = lower.slice(index, end)
            if (options.cjkBigrams) {
                if (run.length === 1) tokens.push(run)
                else for (let offset = 0; offset + 1 < run.length; offset += 1) tokens.push(run.slice(offset, offset + 2))
            } else if (run.length >= options.minTokenLength) {
                tokens.push(run)
            }
            index = end
            continue
        }
        if (isWordChar(character)) {
            let end = index
            while (end < lower.length && isWordChar(lower[end] as string)) end += 1
            const word = lower.slice(index, end)
            if (word.length >= options.minTokenLength) tokens.push(word)
            index = end
            continue
        }
        index += 1
    }
    return tokens
}

/** Token counts of one text (the postings' shape). */
export function tokenCounts(text: string, options: TokenizerOptions): Map<string, number> {
    const counts = new Map<string, number>()
    for (const token of tokenize(text, options)) counts.set(token, (counts.get(token) ?? 0) + 1)
    return counts
}

/**
 * Id-like tokens in a query (`AC-003`, `R-7`, `ADR-0002`, `TC-001`, `GATE-…`,
 * `RCP-…`, `add-health-endpoint-20260928-153000`).
 *
 * Deliberately broader than the suite's id vocabulary: the rule is "a run that
 * looks like `letters-digits…`", because a repository's own ids (`TC-12`,
 * `BUG-9`) deserve the same deterministic lookup as the suite's, and a false
 * positive only costs a scan (the bonus still requires a literal hit).
 * @param query - the raw query text.
 * @returns lowercased id-like tokens, in reading order, de-duplicated.
 */
export function idLikeTokens(query: string): string[] {
    const matches = query.match(/[A-Za-z][A-Za-z0-9_]*-\d[A-Za-z0-9_.-]*/g) ?? []
    const seen = new Set<string>()
    const out: string[] = []
    for (const match of matches) {
        const token = match.toLowerCase()
        if (seen.has(token)) continue
        seen.add(token)
        out.push(token)
    }
    return out
}

/**
 * Whether `text` contains `literal` as a whole id (case-insensitive).
 *
 * The boundary rule is "not adjacent to an ASCII word character", so `AC-002`
 * matches `AC-002` and `AC-0021` does not, and `M-7` does not match `SEM-7`.
 */
export function containsId(text: string, literal: string): boolean {
    return occurrenceOf(text, literal) !== undefined
}

/** Id-like runs inside a line (`AC-002`, `RCP-2026…`, a mission id). */
const ID_RUN = /[A-Za-z][A-Za-z0-9_]*-\d[A-Za-z0-9_.-]*/g

/**
 * Whether one line SAYS something about the id (rather than listing it).
 *
 * `| AC-002 | 端口占用时启动失败 |` defines the criterion; `验收标准 id：
 * AC-001 AC-002` only enumerates ids. Both contain the literal, so a plain
 * "contains the id" bonus cannot tell them apart and the shorter list row would
 * win on length normalisation — which is exactly the wrong answer for "what is
 * AC-002". The rule therefore is: after the id on that line, is there prose left
 * once the other ids and separators are removed?
 * @param line - one line of a chunk.
 * @param literal - the lowercased id token.
 */
export function definesId(line: string, literal: string): boolean {
    const at = occurrenceOf(line, literal)
    if (at === undefined) return false
    const rest = line.slice(at + literal.length)
    const prose = rest.replace(ID_RUN, ' ').replace(/[^A-Za-z0-9\u3400-\u4dbf\u4e00-\u9fff\u3040-\u30ff]+/g, ' ').trim()
    return prose.length >= 2
}

/** Index of the first boundary-correct occurrence of `literal` (or `undefined`). */
function occurrenceOf(text: string, literal: string): number | undefined {
    const haystack = text.toLowerCase()
    let from = 0
    for (;;) {
        const at = haystack.indexOf(literal, from)
        if (at < 0) return undefined
        const before = at === 0 ? '' : (haystack[at - 1] as string)
        const afterIndex = at + literal.length
        const after = afterIndex >= haystack.length ? '' : (haystack[afterIndex] as string)
        if ((before === '' || !isWordChar(before)) && (after === '' || !isWordChar(after))) return at
        from = at + 1
    }
}
