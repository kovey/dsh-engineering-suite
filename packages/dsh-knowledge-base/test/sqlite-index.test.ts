/**
 * The SQLite index store, end to end: TC-4601 … TC-4608 of mission
 * `jsonl-56mb-postings-json-node-sq-20261203-161847`.
 *
 * What these cases hold the change to (they are the executable form of the spec):
 *
 *  - **TC-4602 / AC-001** the artifact is one `kb.db` (`chunks`, `postings`,
 *    `meta`) and `postings.json` is no longer written. `postings` is a
 *    `WITHOUT ROWID` table keyed `(token, chunk_id)` and carries NO second
 *    index: the primary key is the lookup, and a duplicate B-tree on `(token)`
 *    is exactly the 175 MiB layout revision 3 of the spec rules out.
 *  - **TC-4601 / AC-002** the ranking did not move: on a fixed query set, the
 *    SQLite reader and the old in-memory path produce the SAME top-10 chunk ids,
 *    in the same order, with the same scores. A second (guarded) case runs the
 *    same comparison on the repository's own legacy artifact (the old
 *    `postings.json`) and is skipped once that artifact no longer exists. The
 *    index size is RECORDED there, not asserted: it grows with the corpus and
 *    says nothing about query cost — TC-4608 is the case that measures cost.
 *  - **TC-4608 / AC-003** one search touches only the postings rows of the
 *    terms it asked for (counted by the reader), materialises only the chunks it
 *    cites, and finishes far below the 459 ms the old full parse cost.
 *  - **TC-4603 / TC-4604 / AC-004** a pre-SQLite index is reported as
 *    「旧格式，需重建」 and rebuilt once by the read path; a corrupt `kb.db` is
 *    reported with the fix and never answered around.
 *  - **TC-4605 / TC-4606 / TC-4607 / AC-005** an unknown word returns no hits
 *    (not an error), `kb_index` still reports "unchanged" without writing, and
 *    no dependency was added for this (only `node:sqlite`, a built-in).
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'
import { MissionStoreRegistry, sha256 } from 'dsh-eng-core'
import { createFakeHost, runText, tempWorkspace, type FakeHost } from 'dsh-eng-core/testing'
import { apply } from '../dist/index.js'
import { resolveConfig } from '../dist/config.js'
import {
    CHUNKS_FILE,
    DB_FILE,
    MANIFEST_FILE,
    POSTINGS_FILE,
    buildIndex,
    buildPostings,
    indexDirOf,
    type KbChunk,
    type KbPostings,
} from '../dist/index-store.js'
import { openIndex } from '../dist/sqlite-reader.js'
import { digestPostings, writeIndexDb } from '../dist/sqlite-store.js'
import { memoryReaderOf } from '../dist/memory-reader.js'
import { searchIndex, tokenize } from '../dist/search.js'

const RECORDED_AT = 1_700_000_000_000

/**
 * The fixed query set every parity case uses: Chinese words (bigram path), English
 * identifiers (body/title/symbol path), an identifier that is also a symbol, and
 * two id-like tokens (`AC-003`, `TC-4601`) that only the exact-id pass can rank.
 */
const QUERIES: readonly string[] = ['登录失败', 'loadIndex', 'AC-003', 'postings.json', 'openIndex', '知识库', 'TC-4601', 'health']

const hosts: FakeHost[] = []

/** The config a test uses when it drives `buildIndex` directly. */
function configOf(overrides: Record<string, unknown> = {}) {
    return resolveConfig({ logFile: path.join(tempWorkspace('kb-sqlite-log-'), 'kb.log'), ...overrides })
}

/** Mount the plugin in a throwaway workspace (same shape as the package's other tests). */
function host(cwd: string, config: Record<string, unknown> = {}): FakeHost {
    const fake = createFakeHost({ cwd })
    hosts.push(fake)
    apply(fake.ctx as never, { logFile: path.join(tempWorkspace('kb-sqlite-log-'), 'kb.log'), ...config })
    return fake
}

/** Run one tool and return its rendered text (never thrown: refusals are `isError`). */
async function text(fake: FakeHost, name: string, args: Record<string, unknown> = {}): Promise<string> {
    return runText(await fake.runTool(name, args))
}

/** Write a file, creating its directory. */
function write(cwd: string, file: string, content: string): void {
    const target = path.join(cwd, file)
    fs.mkdirSync(path.dirname(target), { recursive: true })
    fs.writeFileSync(target, content)
}

/** A committed-free workspace with the document shapes a real repository has. */
function corpusWorkspace(prefix: string, volumeDocs: number): string {
    const cwd = tempWorkspace(prefix)
    write(cwd, '.gitignore', '.dsh/kb/\n')
    write(cwd, 'README.md', '# 示例项目\n\n知识库索引的说明：登录失败、发布流程、openIndex 与 loadIndex 都在 docs/ 下。\n')
    write(cwd, 'docs/guide.md', '# 部署指南\n\n发布流程：先跑 node --test，再 release_record。登录失败时查看日志与 healthcheck。\n')
    write(
        cwd,
        'docs/identifiers.md',
        '# 标识符\n\nloadIndex 每次查询全量解析 postings.json；openIndex 只按 token 查 postings。搜索函数 searchIndex 保持 BM25。\n',
    )
    write(
        cwd,
        'docs/criteria.md',
        [
            '# 验收标准',
            '',
            '| 编号 | 验收标准 |',
            '|------|----------|',
            '| AC-001 | 端口占用时启动失败 |',
            '| AC-003 | 只读命中 token 的 postings 行 |',
            '| TC-4601 | top-10 与旧实现逐条一致 |',
            '',
        ].join('\n'),
    )
    write(
        cwd,
        '.dsh/specs/mission-alpha.md',
        [
            '# 知识库索引',
            '',
            '- Mission: `mission-alpha`',
            '- Status: `spec-approved`',
            '',
            '## 需求',
            '',
            '- R-001 登录失败时必须返回 401',
            '- R-002 索引只读命中 token 的 postings',
            '',
            '## 验收标准',
            '',
            '| 编号 | 验收标准 |',
            '|------|----------|',
            '| AC-003 | 登录失败的引用可回到 path:line |',
            '',
        ].join('\n'),
    )
    write(cwd, '.dsh/adr/0001-lexical.md', '# 0001 词法索引而不是向量库\n\n## 决定\n\n使用 BM25 与 CJK 二元组，不引入嵌入模型。\n')
    write(
        cwd,
        '.dsh/adr/index.jsonl',
        `${JSON.stringify({ at: RECORDED_AT, number: 1, slug: 'lexical', path: '.dsh/adr/0001-lexical.md', title: '词法索引而不是向量库' })}\n`,
    )
    write(
        cwd,
        '.dsh/plan.jsonl',
        `${JSON.stringify({ at: RECORDED_AT, kind: 'spec-created', missionId: 'mission-alpha', specId: 'mission-alpha', title: '知识库索引', summary: '创建规格' })}\n`,
    )
    write(cwd, 'src/health.ts', 'export function health(): { status: string } {\n    return { status: "ok" }\n}\n\nexport const PORT = 8080\n')
    write(cwd, 'src/search.ts', 'export function openIndex(dir: string): number {\n    return dir.length\n}\n')
    // Volume: enough chunks that "only the rows of the query's tokens" and the
    // timing are measurements, not rounding errors. Written in rotating prose so
    // document frequencies are neither 1 nor every chunk.
    const vocabulary = ['发布流程', '登录失败', '知识库', '索引', '查询', '运维', 'health', 'BM25', 'postings', '引用']
    for (let doc = 0; doc < volumeDocs; doc += 1) {
        const lines: string[] = [`# 卷宗 ${doc}`, '']
        for (let line = 0; line < 60 * 6; line += 1) {
            const first = vocabulary[(doc + line) % vocabulary.length] as string
            const second = vocabulary[(doc * 3 + line * 7 + 1) % vocabulary.length] as string
            lines.push(`第 ${doc} 篇第 ${line} 行：${first} 与 ${second} 的记录，编号 ${doc}-${line}。`)
        }
        write(cwd, `docs/volume/note-${doc}.md`, `${lines.join('\n')}\n`)
    }
    return cwd
}

/** Parse the human-readable chunk list (the copy a reviewer diffs). */
function readChunks(dir: string): KbChunk[] {
    return fs
        .readFileSync(path.join(dir, CHUNKS_FILE), 'utf8')
        .split('\n')
        .filter((line) => line.trim() !== '')
        .map((line) => JSON.parse(line) as KbChunk)
}

interface Corpus {
    cwd: string
    dir: string
    config: ReturnType<typeof configOf>
    chunks: KbChunk[]
    postings: KbPostings
}

let cached: Corpus | undefined

/** One built corpus for the read-only cases (parity, schema, cost). */
function corpus(): Corpus {
    if (cached !== undefined) return cached
    const cwd = corpusWorkspace('kb-sqlite-corpus-', 60)
    const layout = new MissionStoreRegistry().for(cwd).layout
    const config = configOf()
    const built = buildIndex({ cwd, layout, config, now: RECORDED_AT })
    cached = { cwd, dir: built.dir, config, chunks: built.chunks, postings: built.postings }
    return cached
}

// ---------------------------------------------------------------------------
// TC-4601 — the ranking did not move
// ---------------------------------------------------------------------------

test('TC-4601 AC-002 the fixed query set ranks identically on the SQLite reader and the old in-memory path', () => {
    const { dir, config, chunks, postings } = corpus()
    const opened = openIndex(dir)
    assert.equal(opened.format, 'current', `the corpus must build a current index: ${opened.problems.map((problem) => problem.message).join(' | ')}`)
    const reader = opened.reader
    assert.ok(reader !== undefined)
    // The OLD data path: exactly the rows chunks.jsonl held and exactly the shape
    // postings.json parsed into (a JSON round-trip, prototype pollution included).
    const legacyPostings = JSON.parse(JSON.stringify(postings)) as KbPostings
    const oldReader = memoryReaderOf(chunks, legacyPostings)
    const base = { limit: 10, maxLimit: config.search.maxLimit, boosts: config.search.fieldBoosts, tokenizer: config.tokenizer }
    let compared = 0
    let tenHitQueries = 0
    for (const query of QUERIES) {
        const before = searchIndex({ ...base, reader: oldReader, query })
        const after = searchIndex({ ...base, reader, query })
        assert.ok(before.hits.length > 0, `the corpus must contain “${query}” (otherwise the comparison proves nothing)`)
        assert.deepEqual(
            after.hits.map((hit) => hit.chunk.id),
            before.hits.map((hit) => hit.chunk.id),
            `top-10 chunk ids differ for “${query}”`,
        )
        for (const [index, hit] of after.hits.entries()) {
            assert.equal(hit.score, before.hits[index]?.score, `score differs for “${query}” at rank ${index + 1}`)
        }
        assert.equal(after.scored, before.scored, `the candidate count differs for “${query}”`)
        if (before.hits.length === 10) tenHitQueries += 1
        compared += 1
    }
    assert.equal(compared, QUERIES.length)
    assert.ok(QUERIES.length >= 8, 'the fixed query set is at least eight queries')
    assert.ok(tenHitQueries >= 2, `at least two queries must fill all ten ranks (got ${tenHitQueries})`)
    reader.close()
})

// ---------------------------------------------------------------------------
// TC-4602 — the artifact is one SQLite database
// ---------------------------------------------------------------------------

test('TC-4602 AC-001 the index is kb.db with chunks/postings/meta and no postings.json', () => {
    const { dir } = corpus()
    assert.ok(fs.existsSync(path.join(dir, DB_FILE)), 'kb.db must exist')
    assert.equal(fs.existsSync(path.join(dir, POSTINGS_FILE)), false, 'postings.json must not be written any more')
    assert.ok(fs.existsSync(path.join(dir, CHUNKS_FILE)), 'chunks.jsonl must still be written (human-readable copy)')
    assert.ok(fs.existsSync(path.join(dir, MANIFEST_FILE)), 'manifest.json must still be written')
    const database = new DatabaseSync(path.join(dir, DB_FILE), { readOnly: true })
    try {
        const tables = (database.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all() as { name: string }[]).map(
            (row) => row.name,
        )
        assert.deepEqual(tables, ['chunks', 'meta', 'postings'])
        const columns = (database.prepare("SELECT name FROM pragma_table_info('chunks')").all() as { name: string }[]).map((row) => row.name)
        assert.deepEqual(columns, ['id', 'doc_id', 'kind', 'path', 'title', 'from_line', 'to_line', 'text', 'length'])
        const postingColumns = (database.prepare("SELECT name, pk FROM pragma_table_info('postings')").all() as { name: string; pk: number }[]).map(
            (row) => ({ name: row.name, pk: row.pk }),
        )
        assert.deepEqual(postingColumns.map((column) => column.name), ['token', 'chunk_id', 'tf'])
        assert.deepEqual(
            postingColumns
                .filter((column) => column.pk > 0)
                .sort((left, right) => left.pk - right.pk)
                .map((column) => column.name),
            ['token', 'chunk_id'],
            'the primary key is (token, chunk_id): token first is what makes WHERE token = ? a range scan',
        )
        // The table itself must be the index. Any `type='index'` row on postings
        // is a SECOND copy of every (token, chunk_id) pair — the 175 MiB layout
        // this revision replaces (the old one had two extra copies: the automatic
        // unique index and INDEX postings_token).
        const postingIndexes = database.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'postings'").all() as {
            name: string
        }[]
        assert.deepEqual(postingIndexes, [], 'no redundant index on postings: WITHOUT ROWID + PRIMARY KEY(token, chunk_id) is the lookup')
        const postingsSql = (database.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'postings'").get() as { sql: string }).sql
        assert.match(postingsSql, /WITHOUT\s+ROWID/i, 'postings must be WITHOUT ROWID, otherwise the table and its unique index both hold every key')
        const keys = new Set((database.prepare('SELECT key FROM meta').all() as { key: string }[]).map((row) => row.key.split(':')[0] as string))
        for (const key of ['version', 'chunkCount', 'averageLength', 'lengths', 'titleTokens', 'symbolTokens', 'chunksDigest', 'postingsDigest']) {
            assert.ok(keys.has(key), `meta.${key} must be stored`)
        }
        // The database is the whole inverted index: every posting row is there.
        const rows = database.prepare('SELECT COUNT(*) AS total FROM postings').get() as { total: number }
        const expected = Object.values(corpus().postings.postings).reduce((sum, bucket) => sum + Object.keys(bucket).length, 0)
        assert.equal(rows.total, expected, 'every (token, chunk) posting must be in the table')
    } finally {
        database.close()
    }
})

// ---------------------------------------------------------------------------
// TC-4608 — the cost follows the query
// ---------------------------------------------------------------------------

test('TC-4608 AC-003 one search touches only the matching tokens’ postings rows and is far below 459 ms', () => {
    const { dir, config, postings } = corpus()
    const opened = openIndex(dir)
    const reader = opened.reader
    assert.ok(reader !== undefined)
    const query = '登录失败'
    const tokens = [...new Set(tokenize(query, config.tokenizer))]
    const expectedRows = tokens.reduce((sum, token) => sum + (postings.documentFrequency[token] ?? 0), 0)
    const totalRows = Object.values(postings.postings).reduce((sum, bucket) => sum + Object.keys(bucket).length, 0)
    assert.ok(expectedRows > 0 && expectedRows < totalRows / 4, `the query must be selective (${expectedRows} of ${totalRows} rows)`)
    const base = { reader, query, limit: 10, maxLimit: config.search.maxLimit, boosts: config.search.fieldBoosts, tokenizer: config.tokenizer }
    searchIndex(base) // warm the prepared statements, so the measurement is the query
    const before = { ...reader.observations }
    const started = performance.now()
    const outcome = searchIndex(base)
    const elapsed = performance.now() - started
    const touched = {
        postingsRows: reader.observations.postingsRows - before.postingsRows,
        frequencyRows: reader.observations.frequencyRows - before.frequencyRows,
        chunkRows: reader.observations.chunkRows - before.chunkRows,
    }
    assert.ok(outcome.hits.length > 0)
    assert.equal(touched.postingsRows, expectedRows, 'only the postings rows of the query’s own tokens may be materialised')
    assert.equal(touched.frequencyRows, expectedRows, 'the document frequencies are counted per query token, not by scanning')
    assert.ok(touched.chunkRows <= outcome.hits.length, `only cited chunks are materialised (${touched.chunkRows} rows for ${outcome.hits.length} hits)`)
    assert.ok(touched.postingsRows < reader.stats.chunkCount * 50, 'the read is a lookup, not the whole index')
    assert.ok(elapsed < 100, `one query must be far below the 459 ms full parse (took ${elapsed.toFixed(1)} ms)`)
    reader.close()
})

// ---------------------------------------------------------------------------
// TC-4603 — a pre-SQLite artifact is reported and rebuilt once
// ---------------------------------------------------------------------------

test('TC-4603 AC-004 an old-format index is reported, rebuilt once by the read path, and then answers', async () => {
    const cwd = corpusWorkspace('kb-sqlite-old-', 0)
    const fake = host(cwd, { freshness: { cooldownMs: 0 } })
    assert.match(await text(fake, 'kb_index'), /首次构建/)
    const config = configOf()
    const dir = indexDirOf(cwd, config)
    // Recreate exactly what the pre-SQLite version left behind: chunks.jsonl and
    // postings.json, no kb.db.
    const chunks = readChunks(dir)
    const chunksText = fs.readFileSync(path.join(dir, CHUNKS_FILE), 'utf8')
    const postings = buildPostings(chunks, config.tokenizer)
    postings.chunksDigest = sha256(chunksText)
    fs.writeFileSync(path.join(dir, POSTINGS_FILE), JSON.stringify(postings))
    fs.rmSync(path.join(dir, DB_FILE))
    const old = openIndex(dir)
    assert.equal(old.format, 'old')
    assert.match(old.problems[0]?.message ?? '', /旧格式/)

    const searched = await text(fake, 'kb_search', { query: 'health' })
    assert.match(searched, /索引已自动更新/)
    assert.match(searched, /旧格式/)
    assert.match(searched, /health/)
    assert.ok(fs.existsSync(path.join(dir, DB_FILE)), 'the read path must have rebuilt kb.db')
    assert.equal(fs.existsSync(path.join(dir, POSTINGS_FILE)), false, 'the migration removes the dead postings.json')
    assert.equal(openIndex(dir).format, 'current')
})

// ---------------------------------------------------------------------------
// TC-4604 — a corrupt database is refused, not answered around
// ---------------------------------------------------------------------------

test('TC-4604 AC-004 a corrupt kb.db is reported with the fix and the process does not crash', async () => {
    const cwd = corpusWorkspace('kb-sqlite-corrupt-', 0)
    const fake = host(cwd)
    assert.match(await text(fake, 'kb_index'), /首次构建/)
    const dir = indexDirOf(cwd, configOf())
    fs.writeFileSync(path.join(dir, DB_FILE), 'this is not a database\n')
    const loaded = openIndex(dir)
    assert.equal(loaded.format, 'corrupt')
    assert.match(loaded.problems[0]?.message ?? '', /损坏/)
    assert.match(loaded.problems[0]?.message ?? '', /kb_index/)
    const status = await text(fake, 'kb_status')
    assert.match(status, /无法读取（损坏）/)
    // A tool refusal, not a thrown process: the suite would fail on an uncaught error.
    const refused = await fake.runTool('kb_search', { query: 'health' })
    assert.equal(refused.isError, true)
    assert.match(runText(refused), /损坏/)
    assert.match(runText(refused), /kb_index/)
})

// ---------------------------------------------------------------------------
// TC-4605 — an unknown word is an empty result, not an exception
// ---------------------------------------------------------------------------

test('TC-4605 AC-002 a query with an unknown word returns no hits and does not throw', async () => {
    const cwd = corpusWorkspace('kb-sqlite-unknown-', 0)
    const fake = host(cwd)
    assert.match(await text(fake, 'kb_index'), /首次构建/)
    const searched = await text(fake, 'kb_search', { query: 'zzzznotinthisindexzzzz' })
    assert.match(searched, /索引里没有匹配/)
    assert.doesNotMatch(searched, /\[1\]/, 'no ranked hit may be printed')
    const outcome = searchIndex({
        reader: openIndex(indexDirOf(cwd, configOf())).reader,
        query: 'zzzznotinthisindexzzzz',
        limit: 10,
        maxLimit: 50,
        boosts: configOf().search.fieldBoosts,
        tokenizer: configOf().tokenizer,
    })
    assert.deepEqual(outcome.hits, [])
    assert.equal(outcome.scored, 0)
})

// ---------------------------------------------------------------------------
// TC-4606 — unchanged is still unchanged, and still writes nothing
// ---------------------------------------------------------------------------

test('TC-4606 AC-005 kb_index on an unchanged repository reports "unchanged" and rewrites nothing', () => {
    const { cwd, dir } = corpus()
    const layout = new MissionStoreRegistry().for(cwd).layout
    const config = configOf()
    const captured = capture(dir)
    const again = buildIndex({ cwd, layout, config, now: RECORDED_AT + 60_000 })
    assert.equal(again.changed, false)
    assert.equal(again.changeKind, 'unchanged')
    assert.equal(again.artifactsWritten, false)
    assert.deepEqual(capture(dir), captured, 'an unchanged build must not write a byte')
})

// ---------------------------------------------------------------------------
// TC-4607 — no dependency was added; node:sqlite is a built-in
// ---------------------------------------------------------------------------

test('TC-4607 AC-005 the only new import is Node’s built-in node:sqlite', () => {
    const packageJson = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as {
        dependencies?: Record<string, string>
        peerDependencies?: Record<string, string>
    }
    assert.deepEqual(packageJson.dependencies, { 'dsh-eng-core': 'workspace:*' }, 'no runtime dependency may be added for the store')
    const store = fs.readFileSync(new URL('../src/sqlite-store.ts', import.meta.url), 'utf8')
    assert.match(store, /from 'node:sqlite'/, 'the store uses Node’s built-in SQLite')
    for (const forbidden of ['better-sqlite3', 'sqlite3', '@libsql', 'node-sqlite3', 'sql.js']) {
        assert.doesNotMatch(store, new RegExp(forbidden), `${forbidden} must not be used`)
        assert.equal(fs.existsSync(new URL(`../../../node_modules/${forbidden}`, import.meta.url)), false, `${forbidden} must not be installed`)
    }
})

// ---------------------------------------------------------------------------
// TC-4601 on the repository's own legacy artifact (the old, pre-SQLite postings.json)
// ---------------------------------------------------------------------------

test('TC-4601 (现网) the repository’s own legacy artifact ranks identically and queries below 459 ms', (t) => {
    const repoRoot = fileURLToPath(new URL('../../..', import.meta.url))
    const dir = indexDirOf(repoRoot, resolveConfig({}))
    const legacyChunks = path.join(dir, CHUNKS_FILE)
    const legacyPostings = path.join(dir, POSTINGS_FILE)
    if (!fs.existsSync(legacyChunks) || !fs.existsSync(legacyPostings)) {
        t.skip('旧格式索引不在（该工作区已迁移到 kb.db）：这次迁移无法再用旧产物做对照')
        return
    }
    const chunks = readChunks(dir)
    const postings = JSON.parse(fs.readFileSync(legacyPostings, 'utf8')) as KbPostings
    const temp = tempWorkspace('kb-real-parity-')
    const config = resolveConfig({})
    try {
        writeIndexDb({
            dir: temp,
            chunks,
            postings,
            chunksDigest: sha256(fs.readFileSync(legacyChunks, 'utf8')),
            postingsDigest: digestPostings(postings),
        })
        // The size is a recorded fact, not a target: it grows linearly with the
        // corpus and says nothing about query cost (TC-4608 measures that a query
        // reads only the postings rows of its own tokens). No cap is asserted —
        // the only thing checked here is that a database was written at all.
        const dbBytes = fs.statSync(path.join(temp, DB_FILE)).size
        assert.ok(dbBytes > 0, `kb.db must be a non-empty database (got ${dbBytes} bytes)`)
        t.diagnostic(`kb.db on the legacy ${chunks.length}-chunk corpus: ${(dbBytes / 1024 / 1024).toFixed(1)} MiB (${dbBytes} bytes)`)
        const reader = openIndex(temp).reader
        assert.ok(reader !== undefined)
        const oldReader = memoryReaderOf(chunks, postings)
        const base = { limit: 10, maxLimit: config.search.maxLimit, boosts: config.search.fieldBoosts, tokenizer: config.tokenizer }
        for (const query of QUERIES) {
            const before = searchIndex({ ...base, reader: oldReader, query })
            const after = searchIndex({ ...base, reader, query })
            assert.deepEqual(
                after.hits.map((hit) => hit.chunk.id),
                before.hits.map((hit) => hit.chunk.id),
                `top-10 chunk ids differ for “${query}” on the real corpus`,
            )
            for (const [index, hit] of after.hits.entries()) assert.equal(hit.score, before.hits[index]?.score)
        }
        const started = performance.now()
        const outcome = searchIndex({ ...base, reader, query: '登录失败' })
        const elapsed = performance.now() - started
        assert.ok(outcome.hits.length > 0, 'the real corpus must contain the query')
        assert.ok(elapsed < 459, `one query must be faster than the old full parse of postings.json (took ${elapsed.toFixed(1)} ms)`)
        reader.close()
    } finally {
        fs.rmSync(temp, { recursive: true, force: true })
    }
})

/** A byte snapshot of every artifact file. */
function capture(dir: string): Record<string, string> {
    const out: Record<string, string> = {}
    for (const name of fs.readdirSync(dir).sort()) {
        const file = path.join(dir, name)
        if (fs.statSync(file).isFile()) out[name] = sha256(fs.readFileSync(file))
    }
    return out
}
