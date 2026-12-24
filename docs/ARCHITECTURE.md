# 架构：八个插件如何编织成一条可审计流水线

本文说明 `docs.md` 的设计如何在代码里落地：**共享契约是什么、每个插件负责什么、它们之间
如何在不互相 import 的前提下协作**。

## 1. 分层与依赖方向

```
                       ┌──────────────────────────────┐
                       │  dsh-orchestrator（编排层）   │  阶段序列 + 能力探测 + 回退/熔断
                       └──────────────┬───────────────┘
                                      │ 只通过 mission 状态 + 工具探测协作
   ┌──────────────┬──────────────┬────┴─────────┬──────────────┬──────────────┐
   │ dsh-role-    │ dsh-spec-    │ dsh-test-    │ dsh-quality- │ dsh-evidence-│ dsh-audit-
   │ guard        │ gate         │ design-gate  │ gate         │ gate         │ trail
   └──────┬───────┴──────┬───────┴──────┬───────┴──────┬───────┴──────┬───────┴──────┬───┘
          └──────────────┴──────────────┴──────────────┴──────────────┴──────────────┘
                                      │ 全部依赖
                              ┌───────┴────────┐
                              │  dsh-eng-core  │  MissionStore / runCommand / git / markdown
                              └────────────────┘
```

依赖方向只有一个：**插件 → dsh-eng-core**。插件之间**没有任何 import**，它们通过
`.dsh/missions/<id>/mission.json` 与各自的工具名协作。因此任意子集都能单独挂载，
少挂一个插件时流水线只是少了那道门禁，而不会崩。

## 2. 共享契约：Mission

`Mission` 是一个工作单元，也是跨插件的**唯一共享状态**：

```jsonc
{
  "id": "add-health-endpoint-20260917-150543",
  "title": "Add health endpoint",
  "status": "draft | spec-approved | implementing | verified | delivered | blocked",
  "cwd": "/path/to/workspace",
  "specPath": ".dsh/specs/<id>.md",
  "specDigest": "sha256(spec.md)",
  "spec": { "acceptanceCriteria": [{ "id": "AC-001", "text": "…" }], "fileBoundaries": ["…"],
            "negativeConstraints": ["…"], "approvedAt": 1758…, "approvedBy": "approval", "revision": 2 },
  "testDesign": { "cases": [ { "id": "TC-001", "kind": "positive", "covers": ["AC-001"], … } ],
                  "uncovered": [], "passed": true, "reviewedAt": 1758… },
  "stage": "quality-verify"
}
```

- **谁写**：spec-gate 写 `spec`；test-design-gate 写 `testDesign`；quality-gate 写 `gates/*.json`
  与门禁证据；evidence-gate 签发 `receipts/*.json` 并推进 `status`；orchestrator 写 `stages/*.json`
  与 `stage`；audit-trail 只读（它记的是工具调用，不碰 mission）。
- **怎么读**：`MissionStoreRegistry#for(cwd)` 按工作区缓存 store；每次写入都是
  read-modify-write + 原子替换，所以多个插件的多个 store 实例天然一致。
- **会话归属**：`store.bindSession(sessionId, missionId)`；子 Agent 通过自己 session header 里的
  `parentSession` 继承父会话的 mission（`resolveForAgent`），这样被派发的实现者不会因为
  “没有规格”被误拒。

## 3. 每个插件的一句话契约

| 插件 | 读 | 写 | 拒绝（fail closed）的时机 |
|---|---|---|---|
| role-guard | 角色文件、mission 的 spec | 子 Agent 的 persona/模型/工具白名单 | 角色不存在、宿主没有 `ctx.subagents` |
| spec-gate | mission | `specs/<id>.md`、`mission.spec` | 写类工具在规格未审批时被拒（`tools.guard`） |
| test-design-gate | `specs/<id>.md`（磁盘为准） | `mission.testDesign`、评审报告工件 | 覆盖度/场景/可执行性任一不达标 → `passed=false`，spec-gate 随即拒绝审批 |
| quality-gate | 宿主命令配置、mission | `gates/*.json` + 门禁证据 | 必需命令失败 = `BLOCK`：收尾被 steer 打断 |
| evidence-gate | mission、证据账本、门禁记录 | `receipts/*.json`、`mission.status` | 规格未审批 / 门禁缺失或非 PASS / 必需证据缺失 / 门禁早于最新证据（陈旧） |
| audit-trail | 所有工具调用事件 | `audit/<session>.jsonl`、快照 | 不改行为，只在越界/超大/自身目录时拒绝快照 |
| orchestrator | mission、阶段结果 | `stages/*.json`、`mission.stage/status` | 阶段所需插件未挂载 / 阶段出口门禁未通过（回退或熔断） |

## 4. 钩子与事件（全部为官方契约）

| 事件 | 模式 | 使用者 | 用途 |
|---|---|---|---|
| `tools/pre-execute` | waterfall | spec-gate（策略）、audit-trail（记录/快照） | 写操作前置拦截、审计与快照 |
| `tools/post-execute` | waterfall | quality-gate | 写后 lint 反馈回路（`block` 把失败塞回模型） |
| `tools/result` | emit | audit-trail | 结果与耗时落盘 |
| `agent/turn-stopping` | serial | quality-gate | “声称完成”边界：跑门禁，`BLOCK` 时 `agent.steer()` 阻止收尾；委派子会话跳过（§5.42） |
| `agent/pre-step` | waterfall | audit-trail | 学习当前 turn 号（`ToolExecution` 里没有 turn） |
| `agent/disposed` | emit | quality-gate | 清理会话级计数 |
| `ctx.tools.guard()` | 单调拒绝 | spec-gate | 任何 listener 都无法把拒绝翻回允许 |
| `ctx.tools.get()` | 查询 | orchestrator、role-guard | 能力探测 / 白名单裁剪 |
| `ctx.systemPrompt.section()` | 提示注入 | 全部 | 把契约写到模型看得见的地方 |
| `ctx.get('approval' / 'subagents' / 'subprocess')` | 服务读取 | spec-gate / role-guard / quality-gate | 人工审批、子代理、受管进程 |

## 5. 编排：阶段、门禁、回退、熔断

`orchestrate` 是唯一的推进入口，阶段默认即 `docs.md` §5 的六段：

```
spec-clarify → test-design-review → spec-approve → implement → quality-verify → delivery
```

- **进入阶段前**：探测 `requiredPlugins` 是否真的挂载（工具/服务探测），缺失就拒绝并说明要挂哪个包。
- **离开阶段前**：检查阶段出口门禁（例如 `spec-approve` 需要 `spec.approvedAt`，`quality-verify`
  需要一条晚于本阶段进入时间的 `PASS` 门禁记录，`delivery` 需要已签发回执）。
- **门禁失败**：按 `onFail` 回退到指定阶段（默认上一个），并把这次失败记入 `stages/<id>.json`。
- **迭代熔断**：同一阶段累计尝试超过 `maxAttempts` 时不再回退，mission 置为 `blocked` 并输出
  熔断报告，交给人处理。
- **已交付即终点**：`start` / `rerun` / `resume` / `advance` 对 `delivered` mission 一律拒绝，
  且判定在 `bindSession` **之前**——拒绝不会写阶段记录、不改状态、也不改写会话绑定；
  已交付 mission 的阶段记录与状态是回执的一部分，要改需求请新建 mission。
- **断点恢复**：`mission.stage` + `stages/*.json` 就是断点，`orchestrate resume` 从那里继续。
- **条件边（路径二）**：出口策略由宿主的 `gate.verdict` 声明（`pass-only` / `pass-or-warn`），配合
  `next` / `onFail` / `maxAttempts` 就是"条件路由 + 循环 + 熔断"。
- **跨 run 经验蒸馏（§8 第四阶段）**：mission 结束自动生成复盘（返工信号 + 候选经验），
  落 `.dsh/missions/<id>/retrospective.{json,md}` 并追加到 `.dsh/retrospectives.jsonl`，
  由 agent 蒸馏成 `memory_save` 教训供下次开工召回。

## 5.1 审计后的加固（对抗式审计发现的真实漏洞与修法）

一轮"假设自己是攻击者"的审计（core/spec/role、quality/evidence、audit/orchestrator/test-design 三个方向）
找到了若干**在测试全绿的情况下依然成立**的 fail-open 路径，现已全部修掉并配了回归测试：

| 漏洞 | 影响 | 修法 |
|---|---|---|
| `.dsh/**` 写豁免 | Agent 可改写 `mission.json` 伪造 `spec.approvedAt` → 自我审批、全量放行 | 只豁免派生的 `specs/*.md`；其余台账路径一律拒绝（信任根） |
| 角色白名单清空即"无过滤" | 只读角色反而拿到父 Agent 的全部权限 | 白名单永远生效（空 = 空），并在派发前拒绝；`mode: read` 必须显式声明白名单 |
| 角色文件解析失败静默回退到内置角色 | 一个本意降权的文件变成提权 | 解析失败的角色 id 记为 broken，派发直接拒绝 |
| 验收标准表格互相串行 | 解析器把用例表当验收标准（凭空多出 AC） | `parseTable` 遇到下级标题即停；`### 测试设计` 也能识别 |
| 提交的用例行被静默丢弃 | 人工审批的工件与提交内容不一致 | `designRowCounts` 比对行数/条数，不一致直接拒绝写入 |
| 规格改版后旧评审仍可授权 | 新验收标准未经评审就放行 | `specReviewDigest` 绑定 + 改版即清空 `testDesign` |
| 门禁只跑部分命令也是 PASS | `only:['lint']` 即可交付 | `GateScope.full`；只有全量 PASS 才能交付；部分运行不清 pendingWrites |
| 证据只看"有没有" | exitCode=2 的测试行也算证据 | command/test 证据必须 exitCode=0、有命令、有输出；缺一不可 |
| 回执可跨轮复用 | 上一轮的验收给这一轮盖章 | 回执/门禁都必须晚于当前阶段进入时间；非 git 工作区显式标注"无法核对" |
| 熔断可被 resume 悄悄解除 | 反复失败后继续推进 | `blocked` 是latch：`advance`/`rerun`/`resume` 一律拒绝，只有人工 `orchestrate({action:"unblock"})` 能解除（写入 manual 证据） |
| `advance({stageId})` 可结算未进入的阶段 | 跳过阶段与其门禁 | `advance` 只能结算当前阶段；重开用 `rerun` |
| mission/session id 未校验 | `../../x` 逃逸工作区读写 | `assertSafeId` + `isInside`，逃逸即抛错 |
| 边界匹配不设仓库约束 | `**` 匹配 `../x`、`/etc/hosts` | 先判 `..`/绝对路径，再匹配边界 |
| 命令超时依赖 provider 自觉 | provider 不响应 abort 就永久挂起 | `runCommand` 自己 race 截止时间 + `terminate()`；进程组整组 kill |
| 跨会话解析到"最新 mission" | 未绑定会话能给别人的 mission 签回执 | spec/evidence/orchestrator 全部改为严格解析（显式 id → 本会话 → 委派父会话） |
| rewind 跟随符号链接 / 无条件删除 | 恢复错文件、删掉回滚点之后的新工作 | 符号链接一律跳过；创建型补偿需 digest/mtime 校验，`force` 才覆盖 |

## 5.2 配置的两层模型：profile 是上限，项目文件只能细化

一个 dsh 进程通常同时服务多个仓库（一个 Neovim、多个项目），所以"跑哪条测试命令""这个仓库要不要拦写"
必须是**按会话工作区**解析的，而不是进程级：

```
profile 的 loader 行 config           ← 宿主决策：是否启用、日志/工件路径、默认命令集
  └─ <workspace>/.dsh/<plugin-id>.json ← 仓库自己的细化（人类提交在仓库里）
```

| 插件 | 项目文件 | 可覆盖 | 不可覆盖（写了也忽略并记日志） |
|---|---|---|---|
| `dsh-quality-gate` | `.dsh/quality-gate.json` | `commands`（替换）、`limits`、`defaultTimeoutMs`、`maxOutputBytes`、`writeTools`、`turnStop`、`afterWrite` | `enabled`、`logFile`、布局 |
| `dsh-spec-gate` | `.dsh/spec-gate.json` | `enforce`、`enforceBoundaries`、`writeTools`、`shellTools`、`shellPolicy`（只能收紧）、`shellAllowlist`（只能追加）、`boundaryExemptPaths`、`requireTestDesign`、`approval` | `enabled`、`logFile`、`rootDir`/`specsDir`/`missionsDir` |
| `dsh-evidence-gate` | `.dsh/evidence-gate.json` | `requiredEvidenceKinds`、`requireGate`、`gateSource`、`requireCleanTree`、`maxGateAgeMinutes`、`maxOutputTail`、`requireStandardsGate`（三态，见 §5.7.2）、`standardsGateSource` | `enabled`、`logFile`、布局、**`allowForceOverride`**（它放松的是模型能主动传的 `force`）、`prompt` |
| `dsh-test-design-gate` | `.dsh/test-design-gate.json` | `minTextLength`、`strict`、`allowDanglingCase`、`requireAllScenarios` | `enabled`、`logFile`、布局、`prompt` |
| `dsh-audit-trail` | `.dsh/audit-trail.json` | `snapshot.*`（开关/上限）、`writeTools`、`trackTools`、`ignoreTools`、`maxArgsSummary`、`maxResultTail`、`redactArgs` | `enabled`、`logFile`、`auditDir`/`rootDir`（审计轨迹的位置是部署决策）、`prompt` |

三条不变量：

1. **上限不可突破**：项目文件不能"关掉插件"或搬走工件目录；被拒的键会 warning，不会静默生效。
2. **信任根保护**：`.dsh/**` 对写类工具关闭（只有派生的 `specs/*.md` 可写），所以模型无法用 `write`
   把自己的门禁调松；`shell` 写 `.dsh/**` 由第 3 项的 shell 目标分析兜（`shellPolicy: strict` 更硬）。
3. **失败不静默**：文件损坏 → 回退 profile 配置并记日志；`commands: []` 是显式决定 → 裁决里 WARN
   并点名文件路径；两个插件的 status 工具都会显示"配置来源"。

实现落在 `dsh-eng-core/src/project-config.ts`（按 mtime+size 缓存的读取），五个插件共用同一层；
`dsh-role-guard` / `dsh-orchestrator` 目前不需要项目级配置（角色文件与阶段流水线本身就是仓库自带的工件）。

为仓库生成配置：`bash scripts/project-config.sh --workspace <repo> --write [--spec on] [--standards on]`

`--standards on` 会按仓库实际语言写出 `.dsh/standards.json` 骨架（目标阈值 + 生成/测试代码豁免 + 禁止循环依赖）；
阈值最终仍应由人在会话里用 `standards_bootstrap` 确认后冻结。

### 5.2.1 仓库内路径的默认值：只有一个来源（布局根），且可复核

配置分层决定了"谁说了算"，路径解析决定了"东西到底在哪"。这两件事共用一个事实：
**仓库的工程台账在哪个根目录下**。

```
<workspace>/.dsh/engineering-suite/      ← 迁移后的仓库（存在即优先）
<workspace>/.dsh/                        ← 未迁移仓库（回退，行为与迁移前逐字相同）
```

`resolveLayout(cwd, options)` 是唯一实现（`dsh-eng-core/src/paths.ts`）：显式 `layout.rootDir` 优先，
其次看命名空间目录是否存在，否则回退旧根。由此得到一条硬规矩：

- **仓库内数据/配置路径的默认值必须经布局根解析**，而不是写字面量。写法只有两种：
  空串默认值 + 解析 helper（`indexDirOf` / `ledgerFileOf` / `releasesFileOf` / `outboxFileOf` /
  `planFileOf` / `adrDirOf` / `standardsFileOf` …），或直接用已解析的 `layout`（`path.join(layout.rootDir, …)`）。
  配置层里这些键的默认值是**空串**，含义就是"跟随布局根"；显式值（profile / 项目文件）永远优先。
- **仓库外（宿主侧）路径**不跟随布局根：`~/.dsh/*.log`、`~/.dsh/interaction-approvers.txt`。
  它们属于宿主机而不是仓库，把它们搬进布局根等于把宿主文件写进项目里。审批人名单尤其如此：
  它是授权数据，仓库文件绝不能提供它。
- 旧根的名字只写一次（`LEGACY_TRAIL_DIR`）。需要"以 `.dsh/` 为锚"的模式/比较时用它拼，
  不要再拼字面量。

**为什么这件事需要审计而不是测试**：两种布局都是合法的，写死的默认值不会让任何测试变红——
文件被写到读者不看的地方，报告说"未配置"，而盘上那份配置完好无损。缺陷是静默的，所以规则要写成
可执行的检查：

```
bash scripts/audit-dsh-paths.sh            # 计数 + 逐条列出
bash scripts/audit-dsh-paths.sh --quiet    # 只报计数与结论
bash scripts/audit-dsh-paths.sh --selftest # 证明分类器两个方向都认得出
```

它扫 `packages/*/src/*.ts` 与 `packages/*/cordis.patch.yml`，把剩下的 `.dsh/` 字面量分成三类：

| 类别 | 含义 | 是否允许 |
|---|---|---|
| `functional` | 代码里的路径默认值/路径常量 | **必须为 0**（否则退出码 1） |
| `host` | `~/.dsh/…`：宿主路径 | 允许，且**不得**改成布局根 |
| `text` | 注释、提示文案；其中 `scope`（`.dsh/**` 信任根排除模式——命名空间根嵌套在 `.dsh/` 之内，一个模式覆盖两种布局）与 `legacy`（`LEGACY_*` 常量，只用于报告迁移）单独标注理由 | 允许 |

patch 文件（`cordis.patch.yml`）也在这条规矩里：patch 传的是**显式配置**，而显式值永远优先于代码默认值，
所以一个钉死路径的 patch 键会让布局根解析对那个插件彻底失效——路径键不应出现在 patch 里。

#### 创建 vs 读取：写新配置默认进命名空间，只有读才回退旧根

`resolveLayout(cwd).configDir` 回答的是"**这个仓库的配置在哪**"（读）：对空仓库它会回退到 `.dsh/`。
把同一个值当写入目标，等于让"读的回退"变成"写的位置"——用户实测就撞上了：空仓库里
`/suite init --apply` 把十份配置写进了 `<repo>/.dsh/` 根下，而报告与 `show` 都还能读到它们
（同一份读逻辑也回退），所以没有任何一条测试会红。这类缺陷是静默的。

所以"写新配置"有自己的一次判定：`scaffoldConfigDir(cwd, options)`
（`dsh-eng-core/src/scaffold.ts`，以子路径 `dsh-eng-core/scaffold` 导出，避免主入口导出面再长）：

| 顺序 | 条件 | 写入目录 | `layout` | 报告里的理由 |
|---|---|---|---|---|
| 1 | 宿主显式 `layout.rootDir` | 该值 | `explicit` | 按宿主配置写，不做自动迁移 |
| 2 | `<repo>/.dsh/engineering-suite/` 已存在 | 命名空间 | `namespace` | 已迁移：继续写命名空间 |
| 3 | `.dsh/` 下已有套件配置（任一 `*-gate.json`、`standards.json`、`standards-baseline.json`、`suite-doctor.json`，再加上调用方目录清单里的名字） | `.dsh/` | `legacy` | 检测到遗留配置：**沿用遗留位置，避免数据分裂** |
| 4 | 都没有（空仓库） | 命名空间（写入时创建） | `namespace` | 空仓库：默认创建命名空间，配置住这里 |

- **不做自动迁移**：判定为 `legacy` 的仓库不会被一个 init "顺手"搬进命名空间——一次 init 只写配置，
  搬家是人的决定（读方两种布局都认）。
- **判定是纯函数**：只读盘、不建目录。dry-run 必须让工作区逐字节不变，所以目录创建留给写者
  （`planSuiteInit` 写每个文件前 `mkdir -p`）。
- **一个判定，两个入口**：`/suite init` 与 `suite_init` 都走 `planSuiteInit`，报告里打印
  `布局根：<相对路径>（<layout>）` 与 `布局判定：<reason>`；`/suite show`、`/suite doctor` 与各插件
  仍然只走 `resolveLayout`。空仓库与已迁移两条分支选中的正是 `resolveLayout` 优先的那个目录，
  所以"init 写 A、插件读 B"不会再出现；只有 `legacy` 分支是刻意的例外，并且报告点名"沿用遗留位置"。

#### 遗留布局迁移：`scripts/migrate-layout.sh`

`resolveLayout` 是"存在即优先"：仓库里一旦有 `<repo>/.dsh/engineering-suite/`，rootDir 就指向它；
没有就继续读 `.dsh/`。所以"迁移"只做一件事——把**套件归属条目**搬进命名空间，让两种布局不再同时
有数据。工具是 `scripts/migrate-layout.sh`，**默认 dry-run**：

```bash
# dry-run：只打印清单，零写盘
bash scripts/migrate-layout.sh --repo ~/workspace/deepseek/dsh-memory \
                               --repo ~/workspace/deepseek/dsh-chat-interaction
# 确认后执行
bash scripts/migrate-layout.sh --repo ~/workspace/deepseek/dsh-memory \
                               --repo ~/workspace/deepseek/dsh-chat-interaction --apply
# 回退（同样默认 dry-run，加 --apply 才搬）
bash scripts/migrate-layout.sh --repo <repo> --rollback [--apply]
```

`--repo` 可以重复且**必填**：脚本不默认当前目录（那等于给"把工具自己的仓库搬了"留一个入口）。
输出按仓库分段，固定三行清单 `将迁移 N 项` / `保持不动 M 项` / `冲突 K 项`，并打印目标路径。

**白名单与依据**。列表写在脚本里（`SUITE_FILES` / `SUITE_DIRS`），每一条都能在代码里指到出处：

| 类别 | 条目 | 依据 |
|---|---|---|
| 项目级配置 | 9 个 `*-gate.json`、`standards.json`、`standards-baseline.json`、`secret-allow.json`、`budgets.json`、`flaky-quarantine.json` | 各插件 `config.ts` 的布局根默认值（`relativeRootFile(cwd, '<name>')`）；`budgets.json` 见 `quality-gate/src/budget.ts`，`flaky-quarantine.json` 见 `impact-gate/src/flaky.ts` |
| 台账 | `plan.jsonl`（spec-gate）、`releases.jsonl` + `releases/`（evidence-gate）、`deployments.jsonl`（deploy-gate） | `plan-ledger.ts`、`evidence-gate/src/config.ts`、`deploy-gate/src/config.ts` |
| 状态目录 | `specs/` `missions/` `audit/` `state/` `roles/` `adr/` `gates/` `kb/` `releases/` `interaction/` | `dsh-eng-core/src/writers.ts` 的 `WRITERS` / `KNOWN_STATE_DIRS`，以及 `paths.ts` 的布局 |

**不搬什么，以及为什么**。`.dsh/` 是**共享目录**：`memory/` 是 dsh-memory 的运行时数据，
`chat-interaction/`、`probe-*`、`feishu-*.json` 属于 dsh-chat-interaction 或正在跑的会话。
把它们搬进命名空间不只是"别的插件找不到文件"，还会让本套件的信任根重新把它们的运行时状态当成
策略（§5.2 开头那个"一条消息让所有 mandate 过期"的缺陷）。所以未在白名单里的条目一律原地保留，
并在"保持不动"清单里逐条列出。`writers.ts` 的 `KNOWN_STATE_DIRS` 还列了
`deploy/ media/ archive/ bootstrap/`，orchestrator 还写 `retrospectives.jsonl`
（`retrospective.ts:245`）：它们确实是本套件的其它产物，但不在本次白名单（规格逐项枚举）里，
因此同样原地保留——要把它们纳入迁移，先改规格，再改脚本，而不是让脚本"顺手多搬一点"。

**安全性质**（脚本的行为，不是承诺）：

- **默认 dry-run**：零写盘，连命名空间目录都不创建。
- **冲突逐条拒绝**：目标已有同名条目 → 该条记为冲突、跳过；不覆盖、不合并、不删任何一边。
  其余不冲突的条目照常搬；`--apply` 结束时只要还有冲突或失败就退出码 1 并逐条列出。
- **跨设备退化**：先试 rename（同文件系统原子）；失败（EXDEV 等）才 copy+校验+删除。校验比较
  "条目数 / 普通文件总字节 / 符号链接数"——用逻辑字节而不是 `du` 的块数（不同文件系统块大小不同
  会误报）。**副本校验通过之前绝不删源**；校验失败会删掉未完成的副本、保留源并报失败。
- **空命名空间清理**：迁移方向一项都没搬成时删掉自己建的**空**命名空间（`rmdir`，不递归），否则
  `resolveLayout` 会认为"已迁移"而数据还在 `.dsh/` 根；`--rollback` 搬空后同样 `rmdir`，让
  `resolveLayout` 真正回到 `.dsh/`。
- **退出码**：`0` = 无需迁移 / 全部成功；`1` = 有冲突或失败（dry-run 时也表示"还有待办"）；
  `2` = 用法错误。`--rollback` 与迁移使用同一套冲突规则，把命名空间里的白名单条目搬回 `.dsh/` 根。
- **读不到源目录时不猜**：`find` 失败（权限、I/O）按失败处理，绝不报"没有要迁移的条目"。

**迁移之后怎么确认布局真的换了**（`dsh-eng-core` 的 dist 直接问，不用起会话）：

```bash
node -e 'const {resolveLayout}=require("./packages/dsh-eng-core/dist/paths.js");
         const l=resolveLayout(process.argv[1]); console.log(l.rootDir); console.log(l.specsDir); console.log(l.missionsDir)' <repo>
```

迁移前打印 `<repo>/.dsh`、`<repo>/.dsh/specs`、`<repo>/.dsh/missions`；迁移后打印
`<repo>/.dsh/engineering-suite` 与它下面的 `specs/`、`missions/`。没有 `.dsh` 的仓库（例如
`dsh-nvim-tui`）脚本报"无可迁移"并 exit 0。

**已知边界**（诚实记录，不要在迁移报告里略过）：

- 脚本**只搬条目，不改写文件内容**。`mission.json` 里的 `specPath`（例如 `.dsh/specs/<id>.md`）是
  相对 `cwd` 的历史路径，迁移后不会自动改；规格工具自己的读取走布局根（`MissionStore.readSpec`
  用 `specFile(layout, id)`），但评审卡里的"打开规格文件"仍会指向旧位置。下一次
  `spec_create` / `spec_amend` / `spec_approve` 写规格时会刷新它；也可以手工把前缀改成
  `.dsh/engineering-suite/specs/`。**不要在迁移中顺手批量改写 mission.json**：那是改数据内容，
  需要单独的规格与评审。
- 迁移对**正在运行的会话**没有协调能力：先停掉使用这些仓库的会话，或至少确认没有门禁在写台账
  （`plan.jsonl`、`missions/`），再 `--apply`。
- 脚本只处理本地文件，不涉及 git；迁移后的删除/新增会出现在 `git status` 里，由人决定怎么提交。

**验证**：`scripts/selftest-ops.sh` 的 C19 用临时夹具钉住以上行为——dry-run 零写盘与分类计数、
冲突条目不覆盖不合并且其余照搬、无 `.dsh` 报"无可迁移"并 exit 0、回滚复原并移除空命名空间、
rename 失败走 copy+校验+删除，以及伪造"什么都不拷"的 `cp` 时**源仍在**（不得删除未成功迁移的数据）。

## 5.3 一个进程服务多个仓库：所有"会认错项目"的地方都要按会话解析

配置分层只是第一层。把整套东西盘一遍后，**必须按会话工作区解析**的有四类（否则会认错项目）：

| 类别 | 之前的状态 | 现在 |
|---|---|---|
| **配置** | profile 全局 | `<repo>/.dsh/<plugin-id>.json` 覆盖层（§5.2，四个插件） |
| **提示词段** | `text: () => sectionText(profileConfig)` 写死 profile | 按装配时的 `AssembleContext.scope`（= 调用方 agent）取 `header.cwd` → 渲染该仓库的生效值；取不到就回退 profile 文案，且绝不抛错 |
| **工具解析的工作区** | `header.cwd ?? process.cwd()` —— 未声明时会落到 harness 自己的目录 | 未声明 `header.cwd` 时**拒绝执行**并给出可执行提示（审计快照/证据/规格/门禁工具一致） |
| **计数与观测** | spec-gate 拦截计数进程级；status 里只能标注"进程级" | 计数按工作区记录，status 同时给出"本工作区 N 次 / 进程合计 M 次" |

仍然**故意全局**的东西（不属于"该按项目分"）：

- **日志文件**：默认写 `~/.dsh/<plugin>.log`（单文件，**行内带 `[项目目录名]`**，可 grep），
  宿主可用 host-only 的 `logFileTemplate` 改成**按项目分文件**：

  | 占位符 | 结果（`~/workspace/deepseek/dsh-project`） | 特点 |
  |---|---|---|
  | `{projectPath}` | `workspace-deepseek-dsh-project` | **完全可读**、无哈希、唯一（`$HOME` 以下路径用 `-` 连接；家目录外用全路径） |
  | `{project}` | `deepseek-dsh-project-44002d` | 更短：末两段 + 6 位短哈希，同名目录不会互串 |
  | `{basename}` | `dsh-project` | 只取目录名（同名目录会共用文件） |

  另有 `{tag}`/`{home}`。未绑定工作区的行（装配、探针等）仍写进 `logFile`，所以永远不会丢日志。
  项目文件**不能**改这两个键——否则一个仓库可以把自己的日志藏起来。
- **会话级内存态**（gate 计数、turn 归属、自动推进记账）：一个会话只属于一个工作区，按 session 键就是对的。
- **存储缓存**（`MissionStoreRegistry` 按 `rootDir`、项目配置按文件路径）：键已经是工作区粒度。
- **`role-guard` / `orchestrator`**：角色文件（`.dsh/roles/*.md`）与阶段工件（`.dsh/missions/*/stages/`）
  本身就是仓库自带的工件，天然按项目；按用户决定本轮不动它们。
- **profile 里显式写了绝对 `rootDir`/`auditDir`**：宿主主动把所有仓库的台账放到一处，这是部署选择
  （项目文件不能改布局）。

## 5.4 存量项目接入：智能在模型侧，确定性在插件侧

存量项目（代码在、规格无）进不了门禁。补法有一条容易走错的路和一条对的路：

| | 错的做法 | 现在的做法 |
|---|---|---|
| 谁读代码 | 插件用正则把仓库嚼成"证据摘要"，再一次问答交给模型 | **模型自己读**：当前 agent（`brief`）或用只读工具过滤派出的**子代理**（`draft`）拿 `read`/`grep`/`glob` 真读源码、测试、构建文件、文档 |
| 插件负责什么 | 试图"理解"代码 | **契约**（写什么、什么算可验证、用例必须有操作步骤/预期结果）、**校验**（解析、覆盖、步骤长度、占位符）、**边界**（只读子代理 + 超时 + 索引上限） |
| 失败时 | 用脚手架凑一份"看起来像规格"的东西 | **如实报错并附原始输出**，不写文件、不降级——草稿必须由读代码得出 |

```
spec_bootstrap({action:"brief"})   契约 + 只读索引（从哪看起）+ 已知缺口 → 当前 agent 自己读、自己写
spec_bootstrap({action:"draft"})   同一任务派给只读子代理（allow: read/grep/glob，无 write/edit/bash）
                                   → 父侧用与手写草稿相同的规则解析、校验、落盘
spec_bootstrap({action:"check"})   提交前自查：未覆盖的 AC、过短的步骤、未清的占位、行数与用例数不一致
        ↓
.dsh/bootstrap/<stamp>/spec-draft.md   草稿：无 digest、不建 mission、不进任何门禁、零审批效力
        ↓
spec_create → test_design_review → spec_approve    照常走门禁链
```

三条不变量：

1. **草稿不等于审批**：草稿文件不写 `mission.json`、不产生 mission、不签发任何门禁记录；
2. **只读是结构性的**：子代理的工具过滤里没有写类工具（不是靠提示词请求它别写），它也拿不到 mission，写守卫同样会拒绝；
3. **不做无根据的补全**：没有需求文档时，从代码推断的条目要标 `[推断]`，证据不足标 `[待确认]`；
   子代理回答不合格时宁可失败，也不产出"看起来完整"的假草稿。

扫描器（`dsh-eng-core/src/scan.ts`）只用来做**索引与缺口报告**（默认 4000 文件 / 单文件 256 KiB / 不跟随符号链接），
它不再充当草稿的"证据来源"。

## 5.5 按难度路由模型：声明在阶段，落实在派发

一个流水线里各步难度差别很大（澄清需求 vs 写代码），用同一个模型要么浪费要么不够。做法是**分层声明、单点落实**：

```
阶段（orchestrator）        difficulty: cheap | standard | deep，或显式 model: "provider/model"
        ↓ 解析（优先级：阶段显式 > 难度经 routing 映射 > 无）
宿主配置 routing             cheap/standard/deep → { provider, model, reasoningEffort, maxTokens }
                          例：cheap/standard → deepseek-official/deepseek-v4-flash；deep → deepseek-official/deepseek-v4-pro
        ↓ 记录 + 广播
阶段工件 route{...,source}   事后可审计"这步跑在哪个模型上"
        ↓ 阶段报告里给出确切调用（例：deepseek-official/deepseek-v4-pro）
team_delegate(role, model)  role-guard 按调用覆盖（逐字段：只换 effort 不会丢角色的模型）
        ↓
子代理 agentOptions         { provider, model, reasoningEffort, maxTokens } → 宿主 provider
```

三条边界：

1. **orchestrator 不改变会话模型**：它只能声明与广播，不能替宿主切换当前会话的模型——所以阶段报告里写的是
   应调用的确切形式，而不是"已切换"；
2. **类型错误与语义错误分开处理**：参数类型错误由工具 schema 在 `execute` 之前直接拒绝（模型立刻知道要传字符串），
   类型正确但无法成路由的值（空串、裸模型 id 但全局无 provider、非正数上限）才回落到角色路由并在结果里报告；
3. **成本可控**：宿主可 `allowModelOverride: false` 禁掉按调用覆盖，此时阶段难度只作为提示，派发沿用角色路由。
4. **模型类引用是可选覆盖，拼错才算错**：角色文件的 `model: @planner` / `@worker` 与 `models.json` 的
   `planner`/`worker` 段遵守同一条规则——**段存在但没写 `model` → 回退宿主默认**（派发请求不带
   `model`/`provider`，`team_delegate` 返回、`role_list` 与日志给出「模型类 <class> 未配置，使用宿主
   默认」的 note）；**类名本身写错**（`@bogus` / `@planer` / 空 `@`）仍然**明确报错并列出可用类
   `planner / worker`** 后拒绝派发。只豁免"类没配 model"这一种情况：把拼写错误当成"未配置"放过，
   等于让静默降级从另一扇门回来。

## 5.6 自主派发：进入阶段就把活交出去

默认的编排是"声明式"的：orchestrator 说清阶段任务、门禁与角色，具体谁做由模型决定（自己写或 `team_delegate`）。
`autoDispatch` 打开后变成"执行式"：**进入阶段的那一刻，orchestrator 自己派子代理**。

```
orchestrate(start|advance|rerun|resume)
        ↓ 记录阶段进入（stage artifact: state=entered）
autoDispatch 判定      阶段 autoDispatch:true/false 优先；否则看配置的 stages 列表
        ↓
权限与路由            阶段有 role 且 role-guard 提供 service → 角色的 persona/工具白名单/模型路由
        ↓             否则退回落配置 toolFilter + routing（并说明"角色服务不可用"）
startActivation(...)  prompt = 阶段任务 + mission 上下文 + 规则（只做本阶段、不要调 orchestrate、如实汇报）
        ↓             阶段的 persona/工具限制经 `orchestrator:<role>` preset 在子作用域强制（见下方 0.2.2-rc.1 的接法）
        ↓ 等待（受 timeoutMs 约束，失败/超时都只记录）
产物 + 报告            .dsh/missions/<id>/stages/<stage>-dispatch.md；工具结果里给出运行 id/stopReason/权限来源
```

> **0.2.2-rc.1 的接法（2026-11 修正）**：上面那行旧写法 `subagents.start(provider, request)` **已经不存在**，
> 而且 `SubagentStartRequest` 删掉了 `persona` 与 `toolFilter` 两个字段——**persona / 工具白名单不再随启动
> 请求传递**。现在的接法是 `startActivation({ provider, label, request: { prompt, parent, signal, agentOptions, agentPreset }, signal, delivery: 'caller' })`
> 加一个 **Agent Preset**：`dsh-role-guard` 为每个角色注册 `id: role:<roleId>`（`presets.ts`），`dsh-orchestrator`
> 为每个被派发的阶段角色注册 `id: orchestrator:<role>`（`presets.ts`），`dsh-impact-gate` 为它那次可选的复核子会话注册
> `id: impact-gate:review`（`review.ts`）。三者的行**都挂同一个插件**
> `dsh-eng-core/scope`；插件**运行在子作用域**，在那里 `ctx.tools.restrict({allow, deny})` 并写入
> `role-guard:persona` section。工具白名单因此仍是**宿主强制**（白名单外的工具对子代理不可见，而不是"被提示词劝阻"），
> 并且限制先于 persona 应用：`restrict` 被拒绝时子代理**启动失败**，绝不吞掉错误让它带着父 Agent 的全部工具跑起来。
> 旧宿主（只有 `start(provider, request)`）仍走旧路径，工具输出会如实写明"旧宿主 / persona、toolFilter 随启动请求传递"。
> 四个前提（`startActivation`、`agentPresets` 服务、本插件注册的角色 preset、已注册的 provider）任一不成立都 **fail closed**，
> 报错点名缺什么、该挂哪个包。**`agentPreset` 必须随请求传**：不传时子代理加入父 Agent 的 composition，角色的 preset
> 根本不会挂载（"看起来派发了，其实没强制"）。
>
> **委派只有一份实现**：`planDelegation` / `startDelegation` / `registerDelegationPreset` 都在
> `packages/dsh-eng-core/src/delegation.ts`，五个调用点（曾各自手写一份，现已收敛）只提供自己的**领域**输入（哪个 preset、什么 persona/过滤、
> 旧宿主请求里带什么）。这不是"为了少写几行"：同一个接缝被手写过**五次**（role-guard、orchestrator、impact-gate、spec-gate 的草稿子代理、
> standards-gate 的结构评审子代理），其中三处在 0.2.2-rc.1
> 上直接起不来，而它们的限制在新宿主没有任何字段可放——复制一份的代价是**每一份都能各自漂移，而测试只覆盖迁走的那一份**。
> `packages/dsh-eng-core/test/delegation-seam.test.ts` 因此扫 `packages/*/src/**`：除该模块外再出现
> `subagents.start(` 调用即失败（注释除外；`startActivation(` 不算）。
>
> **scope 插件为什么上移到 eng-core（而不是各留一份）**：这个插件是"子作用域里到底强制了什么"的唯一实现点。
> 五处用法（`role:` / `orchestrator:` / `impact-gate:` / `standards-gate:` / `spec-gate:bootstrap:<allow 指纹>`）需要的语义完全相同——
> 先 `restrict` 再 persona、缺能力只告警、空白名单直接拒绝挂载。复制一份的代价不是几十行代码，而是**两处可以各自漂移**：
> 一边修好了拒绝空白名单、另一边没有，就会有一个子代理带着父 Agent 的全部工具在跑，而测试只覆盖了修好的那一边。
> 放在 eng-core 还有一个结构上的好处：eng-core **不依赖任何插件**，所以共享它不会让任何一个插件依赖另一个插件；
> preset 行里的名字是从实现里 `import` 的常量（`dsh-eng-core/scope`），而不是手写字符串——改名不会留下"指向旧名字的行"
> （那样的行加载失败，子代理就没有限制）。

四条不变量：

1. **派发不是结算**：子代理完成不写 gateState、不推进阶段；阶段门禁与 `autoAdvance` 完全不受影响；
2. **权限只来自角色**：用与 `team_delegate` 同一个解析器；未知角色 **拒绝派发**，不会退化成更宽权限；
   配置里的 `toolFilter` 只是"没有 role-guard 的部署"的兜底；
3. **失败可见且不阻断**：子代理报错/超时 → 阶段仍是 `entered`，报告写明原因，模型可自行完成该阶段；
4. **默认关闭**：`autoDispatch.enabled: false` 是默认值——唯一会自主消耗 token 的功能必须显式开启；
5. **子代理不可重入流水线**：派发时**强制从工具过滤里去掉 `orchestrate`** 并传 `maxDepth=1`。
   真机事故（2026-09-20）：子代理继承了 `orchestrate`，自己调 `orchestrate start` → 再次触发自动派发 →
   递归到深度上限，**一次阶段进入产生 ~800 个子会话**。提示词约束不算权限模型，必须结构性禁止；
6. **重复调用不放大工作量**：同一会话重复 `start` 对"正在进行的阶段"是幂等的；`resume` 按进入记录
   （`enteredAt`）判重，不会为同一次进入再派一个子代理；每次派发的产物名带 `attempt` 与 run id，不覆盖历史。

## 5.7 代码规范门禁（`dsh-standards-gate`）：把"可维护"变成可门禁的

其他六个门禁回答"能不能跑 / 做的对不对 / 能不能证明"，第八个回答**"还可维护吗"**。它只做**可机械判定**的部分：

```
<repo>/.dsh/standards.json            阈值 + 分层依赖规则 + 豁免（仓库所有，模型改不了：在 spec-gate 信任根内）
<repo>/.dsh/standards-baseline.json   已接受的存量违规（棘轮；放宽需人工批准）
        ↓ measureWorkspace（dsh-eng-core，确定性、有上限、不跟随符号链接）
违规清单（文件/函数行数、嵌套、if 块、参数、导出面、分层、循环依赖）
        ↓ 与基线比对
added → 门禁失败；known → 不失败；fixed → 报告"已消除"（重构的进度）
        ↓
GateRecord(source: dsh-standards-gate) → 交付侧在仓库声明了 standards.json 时自动要求"最新一条 PASS 且不早于最新 command/test 证据"（三态见 §5.7.2）
```

四条不变量：

1. **阈值归仓库**：插件不猜阈值；缺 `standards.json` 时报"去 bootstrap"而不是"默认放行"；
2. **棘轮只紧不松**：存量违规进基线后不挡门禁，**新增**违规才挡；放宽基线走人工审批
   （`.dsh/**` 在信任根内，模型写不了）；
3. **目标阈值而非 p90**：真机实测（`golang/im` 113 个 Go 文件）p90 文件长度是 588 行——
   拿它当上限等于没有门禁。推荐**用目标值（文件 400 / 函数 80 / 嵌套 4 / if 块 20 / 参数 5）**
   + 把当前违规冻结进基线，让数字随重构下降；
4. **机械层是下限，判断层是上限**：内聚、命名、抽象是否多余判不出来 —— 由 `standards_review` 派**只读子代理**
   （`allow: [read, glob, grep]`、剔除 `orchestrate`、`maxDepth: 1`）按 rubric 评审，结论标注为"意见"，
   不写任何门禁状态；`role-guard` 的 `reviewer` 角色指向同一份 rubric。

接入路径与 `spec_bootstrap` 对称：`standards_bootstrap({ action: "measure" })` 看分布与"按目标阈值现在有多少违规"，
`freeze` 经人工批准写入规范文件，第一次 `standards_check({ accept: true, note: "存量债务" })` 冻结基线。
生成代码（`*.pb.go`、`*.gen.go`、`mocks/`）与测试文件默认豁免：对生成代码执行人类阈值只会教人忽略门禁。

### 5.7.1 同一条规范，两种入口：`standards_check` 工具与 `scripts/standards-check.sh`

`standards_check` 是给会话里的 agent 用的；质量门禁需要的是**一条命令 + 一个退出码**。两者如果各写一套
规则，迟早会给出不同结论——所以脚本不重新实现规则（也不重新实现"读规范 / 读基线 / 比较 / 计数"），
而是调用插件自己导出的同一批函数：

```
bash scripts/standards-check.sh [--quiet]
   ↓ standardsFileOf / baselineFileOf（命名空间优先）+ resolveEffectiveConfig（profile 是上限）
   ↓ loadStandards（dsh-standards-gate/dist/tools.js，与 standards_check 同一个函数）
       <布局根>/standards.json：阈值归一化 + rules 模式的合法性告警都在这里
   ↓ measureWorkspace（dsh-eng-core/dist/metrics.js）
   ↓ readBaseline / compareViolations（棘轮：added + worsened 才失败）
   ↓ applyRuleModes / enforcingViolations（observe 只测量，不计入裁决）
无新增/恶化 → 摘要一行，exit 0
有新增/恶化 → 逐条列出（最多 40 条 + "另有 N 条"），exit 1
```

脚本自己只剩"把结论变成人读的输出 + 退出码"这一件事。**不允许有第二份判定**：脚本里再拼一个
`standards` 对象、再定义一次违规键、再数一次 bucket，都是在给未来的分叉留位置。

四条刻意写死的边界：

1. **配置缺失不静默**：没有 `standards.json` 时明确指向 `standards_bootstrap`，exit 1；没有（或无法解析）
   基线时把全部违规按新增计并明说，exit 1——"无法检查"和"没有违规"必须是两个结论，缺棘轮时静默通过
   等于把仓库里所有违规合法化；
2. **`enforce: warn|off` 不作用于这条命令**：仓库自己的文件不能把质量门禁里 `required` 的命令改成
   "只报告"；要"先测量再收紧"用规则级 `observe`（见 §5.20），那条通路只报不阻断，且不会移动棘轮；
3. **只读**：脚本不写阈值、不写基线，`.dsh/**` 仍是信任根（放宽走人工审批）；
4. **判定只有一份实现**：`scripts/selftest-ops.sh` 的 C17b 用一份夹具同时跑"脚本路径"与"插件函数路径"
   （`loadStandards → measureWorkspace → readBaseline → compareViolations`，同一份 `dist`），
   断言三种计数（已接受 / 新增 / 恶化）**逐项相等**；任何一边单独改动，自检直接红并把两个值都点出来。

#### 一次真实的分叉：574 vs 568（2026-11-11）

会话里的 `standards_check` 报"基线已接受 **574**，0 新增"，同一条命令报"接受 **568**，新增 5 / 恶化 2"。
根因不是比较逻辑写错，而是**两边跑的不是同一份引擎构建**：

- 长驻的宿主进程在启动时（13:59）把 `packages/dsh-eng-core/dist/metrics.js` 读进内存；此后
  `bash scripts/verify.sh` 在 16:29 重建了 `dist`（含 `c0d9789` 的"函数区间到配对花括号"修复），
  但**插件的内存副本不会跟着变**。脚本每次是新进程，读到的就是新构建。
- 证据：用 `c0d9789` 之前的构建（`2099d7f`）重测本仓库，得到 **574** 条违规，与插件当时记录的度量
  **逐条一致**（key / actual / limit / detail 全部相同）；用 HEAD 的构建则是 **575** 条
  （新增 5 / 恶化 2 / 4 条已消除）。因此那个 574 的基线是用旧度量冻结的，它把 `askHuman` 接受成
  1803 行（到文件末尾）之类的假值也冻了进去。

由此得到两条运维规则（比代码更常被忽略）：

1. **比较两边的数字之前，先确认引擎构建相同**。插件在会话进行中被重建的 `dist` 不会热加载——
   怀疑分叉时先重启宿主，再比对；
2. **基线必须由"和当前构建一致"的进程冻结**。用旧构建 `standards_check({ accept: true })` 冻结出来的
   基线，换成新构建就会冒出成批的"新增"——那些不是新债，是旧度量看不见的债。

脚手架（`scripts/project-config.sh`）只在目标仓库根存在**可执行**的 `scripts/standards-check.sh` 时，把

```json
{ "id": "standards", "name": "结构规范（棘轮）", "command": "bash scripts/standards-check.sh --quiet", "phase": "gate", "required": true }
```

追加进该仓库的 quality-gate 配置（`id=standards` 已存在时不重复）：一条指向不存在脚本的 `required` 命令，
会让每次交付 BLOCK 在一个跑不起来的东西上，比不配置更糟。

**本仓库自己的状态**：`.dsh/engineering-suite/quality-gate.json` 属于信任根，模型写不了；本仓库已（由人）
把这条命令加进 `commands`，因此它现在真的决定交付。当前它是 exit 1（新增 5 / 恶化 2）——原因是上面的
旧构建基线还没刷新，顺序是"**先重启宿主**（让插件加载修好的引擎）→ `standards_check({ accept: true, note })`
经人工批准重冻基线（574 → 575）→ 脚本与插件同时回到 575 / 0"，而不是去改脚本或改基线绕开它。

### 5.7.2 交付侧（`dsh-evidence-gate`）：`requireStandardsGate` 三态——声明了 `standards.json` 就不能绕过

**为什么默认自动要求（真机 gateway 案例）**：`golang/gateway`（真机项目）的
`.dsh/engineering-suite/standards.json` 存在（`maxFileLines: 400` 等），`internal/server/server.go` 1446 行且
**没有任何基线**（所有违规都算新增）；但它的 `quality-gate.json` 只有 `go test ./...` 与 `go vet ./...`，
`requireStandardsGate` 从未配置——旧实现的布尔默认是 `false`，于是交付流水线**从未调用 `standards_check`**，
`mission_complete` 也不要求 standards 门禁，结构规范被整个绕过。仓库自己已经声明了规范，就不该再靠宿主
「记得打开」这个开关：**没写这个键 = 有声明就自动要求**；要跳过必须由人显式写 `false`（并留下豁免痕迹）。

三态规则（判定落点 `packages/dsh-evidence-gate/src/standards.ts`：`decideStandards`）：

| `requireStandardsGate` 生效值 | 仓库有 standards 声明 | 交付时要求 |
|---|---|---|
| 显式 `true` | 有 / 无 | 要求本轮 standards 门禁 `PASS` |
| 显式 `false` | 有 / 无 | 不要求；但这是**人工豁免**：写成一条 `manual` 证据、回执绑定它、交付报告写明"规范门禁人工豁免已留痕"（不得静默跳过） |
| 未写（`undefined`） | 有 | **自动要求**本轮 standards 门禁 `PASS` |
| 未写（`undefined`） | 无 | 不要求（保持现状；不新增检查项） |

`standards.json` 的定位**复用 standards-gate 的解析规则**，不另写第二套路径规则：
`dsh-eng-core` 的 `projectArtifactOf(layout, <repo>/.dsh/standards-gate.json 的 value, 'standardsFile', 'standards.json')`——
仓库显式 `standardsFile` 优先，否则就是**布局根**下的 `standards.json`（未迁移仓库是 `.dsh/standards.json`，
迁移后是 `.dsh/engineering-suite/standards.json`）。这与 `doctor` / `conformance` / `suite-doctor` 读的是同一个
helper；已知边界：宿主若只在 profile 里给 `dsh-standards-gate` 配了非默认 `standardsFile` 而仓库没有项目级
`.dsh/standards-gate.json`，跨插件看不到那份 profile，此时按布局根默认位置探测（需要时由人在仓库项目配置里
写同样的 `standardsFile`，或显式 `requireStandardsGate: true`）。

**自检同步（`dsh-eng-core` 的 `doctor`）**：`checkWorkspace` 的 `deliver.standards-consistency` 检查
（判定在 `packages/dsh-eng-core/src/standards-consistency.ts`，`suite_status` 消费的同一份报告）按**同一条
三态规则**报告，并同样复用 `loadProjectConfig` / `projectArtifactOf` 定位 `standardsFile`（不另写路径规则）：
未配置 + 有声明 → `ok`，detail 写明
"未显式配置，但仓库声明了结构规范：交付会自动要求最新一条 standards 门禁 PASS"；未配置 + 无声明 → `ok`
（"仓库未声明结构规范，不要求规范门禁"）；显式 `true` → 维持现状（无声明则 `missing` + fix）；显式 `false`
→ `partial`（`recommended`），detail 写明"已显式豁免：交付时不会要求 standards 门禁，但会留下一条例外证据
（manual 豁免留痕）"——不再用旧的中性 `ok`"未要求规范门禁"掩盖豁免行为；`.dsh/evidence-gate.json` 读不出来
时是 `unknown`（§5.13 约束 1：读不到就不说 ok）。自检与交付侧读同一份声明、同一套三态，避免"自检说未要求、
交付却自动要求"的误导。

被要求时沿用既有三条（与质量门禁同一套 fail-closed 标准）：

1. 最新一条 `source: dsh-standards-gate` 的裁决是 `PASS`；
2. **晚于**最新 `command`/`test` 证据（同毫秒算陈旧，`kind=gate` 台账行不算证据，否则每条门禁都会被自己判旧）；
3. 台账里有对应的 `kind=gate` 且 `data.gateId` 匹配的证据行（防伪造：手写 `gates/GATE-*.json` 拒绝）。

缺任一条 → `mission_complete` 拒绝，清单里点名 `standards` 并给出下一步：运行 `standards_check`，
然后重跑 `quality_gate_run` → `mission_complete`。

**插件未挂载**（`tools.get('standards_check')` 探测不到）而仓库有 `standards.json` → 拒绝交付，文案给出两条路：
挂载 `dsh-standards-gate`（然后运行 `standards_check`），或由人在项目配置 `.dsh/evidence-gate.json` 里显式写
`"requireStandardsGate": false` 豁免（会记录为人工豁免）。不得把"没跑 standards 门禁"当作通过。

### 5.8 需求的增/改/删：编号是地址，修订即回到规格阶段

需求不是写一次就固定的：补一条、改措辞、砍范围都要发生，而且必须和初稿走同一条链路。区别只在于
"改一条"不该被实现成"整篇重写"——重写会顺手毁掉两样东西：

- **编号**：测试用例引用的是 `AC-003`。早期实现每次重写都从 1 重新编号，于是中间插入一条，
  后面所有引用**静默指向了另一条要求**（看起来覆盖齐全，实际什么都没验）；
- **历史**：谁在什么时候把哪条要求改成了什么，是审批人要看的核心信息。

现在的规则：

| 操作 | 工具 | 不变量 |
|---|---|---|
| 增 | `spec_amend({part, action:"add", text})` | 分配新编号（`max(现存 ∪ 已作废)+1`），不打乱已有编号 |
| 改 | `spec_amend({part, action:"update", target, text})` | 编号不变（编号是地址，文本是内容） |
| 删 | `spec_amend({part, action:"remove", target})` | 编号进入 `retired`，**永不复用**；被用例引用则拒绝，除非 `cascade: true`（连同用例移除并要求重新评审） |
| 整篇重写 | `spec_create` | 按**文本**保留未变条目的编号；`retired`/`changes` 一并继承 |

任何一条路径都会 **revision + 1 且清空审批**：人批准的是上一版文档。审批文档里会渲染"变更历史"
（时间 + 类型 + 编号 + 改动前后 + 理由）与"已作废编号"，`spec_status` 也显示最近改动。
于是流程自动回到 `test_design_review` → `spec_approve`，`spec-approved` 阶段门禁重新生效——
这就是"按标准流程"在代码里的含义。

**已交付的 mission 不再接受规格改写**：`spec_amend`（含预算整组重声明）与 `spec_create`（显式
`missionId` 与会话绑定的 mission 两条路径都算）在入口处就拒绝 `status === 'delivered'` 的 mission，
不改任何字段、不重渲染规格文件——回执绑定了交付时的修订、门禁与证据，把它打回 `draft`
就是**静默抹掉交付事实**（2026-12-11 真机踩到的破坏性缺陷）。要改需求请新建 mission：
新 mission 会走完整的 `spec_create` → `test_design_review` → `spec_approve`，并拿到自己的回执与审批。

### 5.9 变更影响分析（`dsh-impact-gate`）：把"改这里会影响谁"变成事实

模型读代码猜影响面，是不可复核的。改成从**导入图**算：

```
git diff -U0（或显式 paths）→ 变更文件 + 新增行范围
      ↓ 反向传递闭包（Go 的包目录 import、TS 相对路径、Python 包）
受影响文件（按距离，带"经由谁"）+ 测试选择（changed > imports-changed > same-package > name-match）
      ↓ 风险分级（扇入 ≥8 / 影响面 ≥25 / 导出面 ≥15 → high；无测试覆盖 → high）
artifact + 证据行（kind=artifact）
```

真机校准（`golang/im`）：改 `internal/storage/mysql/repos.go` → 1522 条导入边、影响面 9 个文件、
选中 8 个测试文件（`mysql_test.go`/`config_test.go`/`test/e2e/*`/parity 测试），与 `grep` 对账一致
（grep 反而会误命中架构测试里的字符串规则表）。**它会明确写出自己看不见什么**：接口分派、依赖注入、
反射、字符串查表都不是静态可判的——最小回归集是"必要"不是"充分"。

### 5.10 测试有效性（`dsh-coverage-gate`）：覆盖率、增量覆盖率与 flaky

其他门禁问"测试过了吗"，它问"测试有用吗"：解析 lcov / cobertura / go-cover / istanbul-json，
按阈值判总分与**本次新增行**的覆盖（真机：`golang/spider` 的 `go test -coverprofile` → 205 语句 / 157 命中 = 76.6%，
增量判定把 45 行新增里的 41 行纳入判定、列出 4 行"未插桩不可判"），以及重复执行检测 flaky
（按用例名归因，runner 不报名字时如实降级为"运行级"，并按策略 BLOCK/WARN/仅报告）。
**不判**：报告没插桩的行（单独列出，绝不算 0% 或 100%）、非 git 工作区里的"增量阈值"（直接 BLOCK）、
把覆盖率当正确性。

### 5.11 供应链与密钥（`dsh-supply-chain-gate`）：能不能上生产的硬门槛

默认只扫**本次改动新增的行**（"这次改动有没有引入"），11 条规则 + 熵检测 + 仓库自有 allowlist；
清单 diff 找出新增依赖并要求**人工批准**（拒绝/无通道 → BLOCK）；宿主配置的审计命令按 argv 执行、
按 severity 阻断；孤儿锁文件变更（锁文件动了而声明没动）也 BLOCK。
严重度分级是**真机逼出来的**：初版"任何命中即阻断"在 `golang/im` 上产生 461 条命中（几乎全是文档里的 base64），
这种门禁会被立刻关掉——现在只有已知凭据形状阻断，熵检测按上下文降为建议级（复测：阻断级 0 命中）。

### 5.12 审批接缝：同一个接口，任何通道都能回答

套件里所有"需要人点头"的动作——规格审批、交付审核、规范阈值/基线放宽、新增依赖——都走**同一个接缝**
`ctx.get('approval').request(...)`。这带来一个直接结论：**接 IM 不需要改各个插件**，只需要一个应答者。

接缝的返回**在套件侧**被扩展成"旧字符串 + 可选的溯源对象"：

```
'allowed-once' | 'rejected' | 'cancelled' | 'unavailable'          ← 唯一的线上形态（见下）
{ decision, by?, messageId?, at?, source? }                          ← 我们的容忍形态，不是线上契约
```

**实测（0.1.7-rc.1）**：harness 的 `dsh-user-approval` 声明的 `ApprovalOutcome` 就是那四个字符串，
且它的实现是 `OUTCOMES.includes(outcome) ? outcome : 'unavailable'`——应答者返回对象会被**规范化成 `unavailable`（拒绝）**。
所以：规范化函数保留对象形态只为**向前兼容**（宿主将来放宽时不用改插件），
**不能把它当成能拿到身份的通路**；`by`/`messageId` 这类溯源今天的正确落点是**通道自己的台账**
（例如 IM 插件写 `.dsh/<channel>-approvals.jsonl`），套件侧记录的是"经 approval 接缝批准"这一事实。

- **一个规范化函数**（`normalizeApprovalReply`）处理两种形态：任何无法识别的返回值一律判为 `unavailable`（fail closed）——
  从不"猜一个决定"，否则"没人回答"就会变成"已批准"；
- **溯源落在被批准的那份工件上**：规格审批写 `spec.approvedBy/approvedSource/approvalMessageId`，
  交付审批进**回执**（`receipt.approval`，且在摘要内——回执不能换个人重新签发）。`mission.approval` 保持它原本的语义
  （最后一次人工决定，含打回），不被批准记录干扰；
- **卡片字段随理由一起传**：理由里嵌一段 ```approval-context``` JSON（kind/missionId/revision/artifacts/facts/channelHints）。
  通道层可以解析成字段渲染成卡片，纯文本应答者只看 prose（`proseOf` 剥掉机器块）；
- **人工审批在确定性检查之后**：`mission_complete` 的 `requireDeliveryApproval`（默认关）只在清单全绿后才问人——
  人能批准门禁接受过的交付，不能批准门禁已经拒绝的交付；
- 没有装配审批通道而宿主又要求人工审批 → **直接失败**（fails closed），不是静默放行。

IM 侧的职责（不在本仓库）：卡片按钮不可伪造且一次性、点击者要在项目级审批人名单里、
超时返回 `cancelled` 而不是落到别的应答者、每个决定写一条含 `messageId` 的台账。

### 5.13 六阶段视图与自检入口：一个工具回答"我们在哪、缺什么"

套件按**六个阶段**组织：**规划 → 实现 → 测试 → 交互 → 交付 → 部署**。这是给人的导航，
不是新的运行时抽象——每个阶段由已有插件承担，缺口也按阶段暴露：

| 阶段 | 承担者 | 产物 | 门禁 |
|---|---|---|---|
| 规划 | spec-gate（需求/AC/边界/负面约束/增改删/**非功能预算**/里程碑/ADR）、test-design-gate、impact-gate | `specs/<id>.md`、`mission.json`、`plan.jsonl` | `spec-approved`、`test-design` |
| 实现 | role-guard（权限/模型/派发）、standards-gate、quality-gate（写后 lint）、supply-chain-gate、audit-trail | 代码、审计 JSONL、门禁记录 | `standards-pass`（可选） |
| 测试 | quality-gate（跑命令）、coverage-gate、impact-gate（最小回归集）、test-design-gate | 覆盖率/flaky 工件、证据行 | `quality-pass` |
| 交互 | interaction-gate（ask/notify/progress + 通道注册）、宿主的 approval 接缝 | 决定台账 `interaction.jsonl` | 无（它是横切的） |
| 交付 | evidence-gate、audit-trail、orchestrator（receipt 门禁） | `receipts/`、`gates/`、`evidence.jsonl` | `receipt` |
| 部署 | deploy-gate | `deploy/*-plan.json`、部署台账 | `deploy-go`、`deploy-verified` |

**自检**是这套视图的入口：`dsh-eng-core` 的 `checkWorkspace()` 产出一份报告（配置是否就绪、
缺什么、下一步的确切命令、台账规模），三种消费方式共用同一份判定——

- `scripts/doctor.sh [--json] [<workspace>]`：人/CI 入口，必需项缺失时退出码 1；
- 插件 `suite_status`：在会话里补上**运行时事实**（哪些插件挂载、当前阶段、待审批、通道能力）；
- `checkWorkspace` 直接给测试用（12 条用例覆盖每条判定与每个"说不清"的分支）。

四条设计约束：

1. **读不到就不说 ok**：配置解析失败是 `unknown`（附解析器的原话），不是通过；离线看不到的事实
   （通道可用性、当前阶段）一律 `unknown`，由插件在运行时补齐。
2. **每条发现都要给下一步**：没有确切命令的发现是抱怨，不是诊断。
3. **粒度正确**：运行时台账必须被 git 忽略（否则 `requireCleanTree` 会把"每次门禁都改动工作区"
   报成两个不同的 diff 摘要），而配置类文件（`.dsh/*.json`、`roles/`）**不能**被忽略——它们属于信任根，
   应当提交评审。目录型忽略规则要用尾斜杠查询才能匹配，文件则不能带尾斜杠（两个 bug 都是在真实仓库上抓到的）。
4. **自检不改任何东西**：无门禁记录、无文件写入、无 mission 变更——它只报告。

### 5.14 部署也是门禁（`dsh-deploy-gate`）：`deploy-go` / `deploy-verified`

交付回执回答"这套改动可以交付"，部署门禁回答"这次交付真的上去了，并且验证通过"。两个门禁种类
读同一个来源 `dsh-deploy-gate` 的记录，规则与规范门禁一致：**最新一条必须是 PASS**，且**不早于阶段进入时间**
（上一轮的部署证明不了这一轮）。同一个来源承载运行与验证两种记录，是因为"最新一条"在部署阶段就是运行记录、
在验证阶段就是验证记录——不需要第二个来源 id 去同步。

部署阶段**不进默认流水线**：多数 mission 不部署，让每次交付都被部署阶段卡住是错的；宿主按需声明阶段
（示例见插件 README 与 §5.13 的表）。

### 5.15 测试有效性进阶：变异、预算、契约、flaky 隔离

覆盖率回答"这行跑过没有"，不回答"断言会不会发现它变坏"。四个新能力各补一个盲区，且都遵守同一条纪律：
**预算与阈值由仓库自己声明，插件的职责是把"变坏"变成一次可复现的裁决。**

- **变异测试**（`coverage-gate` 的 `mutation_check`）：16 个词法操作符（关系/布尔/算术/字面量边界），
  逐个改动源码、跑一次测试命令、**无论如何都按字节还原**（含 BOM/CRLF；还原校验不过就不给裁决）。
  分类只有三种：killed（测试失败）、survived（测试通过）、**run-error**（跑不起来/超时/取消）。
  run-error **绝不算 killed**，也不进分母——得分公式 `killed ÷ (killed + survived)` 与两个数字一起打印。
  词法而非解析器，所以"语法被改坏导致构建失败"会被算成 killed：分数是套件弱点的**下界**，不是质量分。
- **指标预算**（`quality-gate` 的 `budget_check`）：测量命令耗时，或用正则从输出里取一个数（取不到 = 拒绝，绝不按 0 计），
  支持绝对上下限与 `maxRegressionPercent`（对比**历史最好值**，消息里点名那个值和它的时间）。
  第一次运行只是**记录基线**并如实说"还没有数据"——没有测量就不是通过。
  **预算有两个来源**：宿主配置（部署上限）与**规格声明**（非功能需求，随规格审批、带 `requirementIds` 追溯）。
  同 id 时宿主生效，但两个值都会被写进报告与裁决 reason（绝不静默取其一）；`requireSpecBudgets: true`（宿主键，默认关）
  让"规格声明了、这次却没验证"的预算直接拒绝交付。
- **契约冒烟**（`quality-gate` 的 `contract_check`）：按声明跑命令并逐条断言（退出码/stdout 包含与不包含/JSON 路径的
  值与类型），每条期望一行结果；**路径不存在就是失败**（点名路径），不是"跳过"。
- **flaky 隔离计划**（`impact-gate` 的 `flaky_plan`/`flaky_status`）：把不稳定测试分类为 quarantine/investigate/
  suspect-instrumentation，并且**隔离是一笔有期限的借款**——必须写 owner 与到期时间，过期即升级为"要么修、要么删"；
  隔离后长期没再出现的测试会被单独指出（那等于静默丢覆盖）。

**怎么门禁一次数据库迁移**（目标里的"迁移等预算"，用已有原语表达，不另造门禁）：

```jsonc
// .dsh/quality-gate.json
{
  "contracts": [
    { "id": "migrate-up",   "name": "迁移可执行",   "kind": "command",
      "command": "npm run migrate -- up",   "expect": { "exitCode": 0 } },
    { "id": "migrate-down", "name": "迁移可回滚",   "kind": "command",
      "command": "npm run migrate -- down", "expect": { "exitCode": 0 } },   // 回滚没验证过 = 没回滚
    { "id": "old-client",   "name": "旧客户端仍可用", "kind": "command",
      "command": "node scripts/smoke-old-client.mjs",
      "expect": { "exitCode": 0, "stdoutNotContains": ["column does not exist"] } }   // 向后兼容
  ],
  "budgets": [
    { "id": "migrate-time", "name": "迁移耗时", "metric": "durationMs",
      "command": "npm run migrate -- up", "max": 2000 }
  ]
}
```

三条约束缺一不可：**可执行**（up 退出码 0）、**可回滚**（down 退出码 0，否则"回滚"只是口号）、
**向后兼容**（旧客户端/旧数据仍能跑）。部署侧再叠一层：`deploy-gate` 的环境**没有声明
`rollbackCommands` 就不判 go**（见 §5.14），所以"迁移回滚"必须作为环境的回滚步骤被声明出来，
而不是留在某人的记忆里。

**信任模型上的一条硬约束**（P4 实现时发现并固化）：辅助裁决（预算/契约）记录门禁时用
`scope.full = false`、不清 `pendingWrites`、reason 带前缀。否则"source 撞车 + full=true"就能在没有跑过宿主命令集的情况下
授权交付——见 `KNOWN-LIMITS` 附一之十四。

### 5.16 官方能力 vs 自研：采纳边界与守卫机制

0.2.0 带来了几个与"工程治理"相邻的官方能力。评估的结论不是"用哪个"，而是**按性质分层**：

| 官方能力 | 性质 | 判定 | 理由 |
|---|---|---|---|
| `dsh-agent-team`（`agentTeams` 服务：`isEnabled`/`setEnabled`/`createTask`/`getTask`/`listTasks`/`updateTask`，外加 `dsh-tool-agent-team` 的模型面工具） | **协作面**（Team 开关 + 共享任务 DAG + 持久邮箱） | 互补，但**服务不是派发通道**（实测） | 服务的六个方法没有一个是"创建 teammate"：要么读写团队状态，要么要求一个已经活着的 `Agent` 作为调用方；teammate 由**模型面工具**创建，而那些工具的参数里没有 persona / 工具白名单 / 模型路由 / 深度上限（缺口在宿主这一层：0.2.2-rc.1 的 `startActivation` 只接受 `agentPreset` 这一个策略入口，persona 与工具白名单必须由 preset 的行插件在子作用域里强制，模型面工具连 preset id 都没有）；每个可加载角色又都必须有 persona ⇒ 任何角色的策略都表达不了。因此 `role-guard` **说明它不是派发通道并回落**到自研 `subagents` 路径，把宿主工具创建出的 teammate 记为 **ungoverned**（不是"已阻止"：创建走的是模型面工具，teammate 本身没有角色绑定——声称阻止就是假保证） |
| `dsh-experimental-auto-review`（按工具调用的 LLM 授权判断） | **概率判断**，挂在 `tools/pre-execute` **瀑布**上 | **不接管授权**（但它只收紧） | 代码级核实：它只返回 `deny` / `ask` / `cancel`，**从不返回 `allow`**——因此它能加限制、能把调用升级成"问人"，却不能放行任何东西 |
| `dsh-workspace-changes`（`workspaceChanges` 服务） | **事实源**（宿主视角的变更） | **已采纳**（`impact-gate` 的 `changeSource`，默认 `auto`） | 语义是**按轮**：turn 起止快照、靠 `workspace/changes` 事件的 `seq` 定位、无变更的轮不产生事件、记录随会话消失。采纳后处处标注来源（`workspaceChanges（会话 … 第 N 轮）` / `git` / `git（回退：<原因>）`），不可用一律回退 git 并说明原因；与 `git diff <base>` 不一致时打印 ⚠️ 交叉核对（**报告，不作为裁决**） |
| `dsh-plugin-manager` / `dsh-config-editor` | 安装与编辑 | 各司其职 | 它们负责"装上"；**"装上之后真的工作吗"**由本套件的自检与验证脚本回答 |
| `dsh-workflow-ptc` / `dsh-ptc-runtime`（`run_code`） | **新的调用来源** | 已核实守卫语义（见下） | 模型写代码调工具，必须证明它不绕过我们的拦截 |

**守卫机制是这一切成立的前提。** harness 提供两种拦截点，语义完全不同：

- `ctx.on('tools/pre-execute')` 是**瀑布**：后注册的监听者可以返回自己的决定，也就是**可以覆盖**前面的；
- `ctx.tools.guard(fn)` 是**单调守卫**：在瀑布之后运行，官方注释写明"任何守卫都可以拒绝，**但没有任何守卫能强制放行**另一个守卫拒绝的调用"。

因此本套件所有**强制性**拦截都用单调守卫：`dsh-spec-gate`（写操作前置拦截）与 `dsh-role-guard`（工具白名单）注册的是 guard；
`dsh-audit-trail` 虽然挂在瀑布上，但**原样返回 `next()` 的决定**，只旁听不改变结论。

两个直接推论：

1. **任何插件都无法放行我们拒绝的操作**：我们的强制拦截是单调守卫，官方契约原文（`dsh-tools` 的 `contracts.d.ts`）写的是
   "Because guards have no allow result, listener ordering cannot turn a denial back into permission"——
   `0.2.2-rc.1` 起措辞与实现都有变动（方法 `guardReason` 更名为 `checkGuards`），但**语义未变**：瀑布决定 allow/ask/deny，
   随后 `checkGuards` 只能加拒绝，不能把拒绝翻回许可；
2. **自动评审也只会收紧**：`dsh-experimental-auto-review` 的返回值只有 `deny` / `ask` / `cancel`（代码级核实，**从不 `allow`**），
   所以挂上它的后果是"更严 + 更多问人 + 更多 LLM 调用"，而不是"绕过门禁"。它仍然不能成为**授权依据**：一个概率判断
   可以作为附加限制，不能作为放行的理由。

**PTC（`run_code`）的守卫语义——读码 + 真机双重核实**：`0.2.2-rc.1` 起 PTC 由**工具执行器**提供（`dsh-tool-executor-ptc`），
不再是 `dsh-tools` 的一个"呈现模式"。子调用仍走同一条受守卫的管线：执行器调用 `executor.prepare(input)`，管线是
`ToolExecutionPipeline.prepare/dispatch/complete`（`dsh-tool-executor-ptc` 内 `new ToolExecutionPipeline(...)` 后
`executeToolBatch`），也就是**先过 `waterfall('tools/pre-execute')`，再过只能加拒绝的 `checkGuards`**。
（`0.2.1` 及更早的实现叫 `prepareScheduledExecution` → `prepareExecution`；那段命名已不存在，结论不变。）

真机实验（0.2.0-rc.1 + 本套件 14 个插件，隔离 `DSH_HOME`）：PTC 程序里执行 `await tools.write({ path: 'src/ptc-before-approval.mjs', … })`，
审计台账如实记下**子调用自己的两行**（`write` 的 `pre`/`result`），结果是 spec-gate 的拒绝原文：
`Error: spec-gate: 该会话没有已登记的规格（mission），写操作被拒绝。… 下一步：调用 spec_create …`，文件**未被创建**，
拒绝作为程序错误传回 PTC 程序（无法装作写成功）。

两个工程结论：

1. **不存在绕过通道**，且审计覆盖延伸到 PTC 程序内部的每一次子调用；
2. **代价是调用量**：一次 `run_code` + 一个子调用产生 4 行审计（`run_code` 与子调用各 pre/result）——治理类插件按调用计数的
   预算、门禁计数与 turn 预算都要预期这个放大系数。

**启用方式（不要误解）**：`0.2.2-rc.1` 起 `dsh-tools` 的 `mode` 配置被**删除**（`z.never()`，写它就是一个硬配置错误：
"Removed. Mount a native or PTC tool executor instead."）。要用 PTC 就**挂执行器**：`dsh-base` 的 patch 里已有
`tool-executor-ptc` 这一行，但默认 `disabled: true`，需要显式启用；`run_code` 是否可见由所挂执行器决定，而不是某个 mode 开关。

### 5.17 项目知识库（`dsh-knowledge-base`）：让"回答项目问题"有据可查

需求是"把项目的需求、实现等整理成知识库，在 dsh 里让模型回答项目相关问题"。这类需求最常见的两种失败方式是：
把答案交给模型的印象（没有依据、无法核对），或者引入一个需要网络/嵌入模型的黑盒（不可复现、不可审计）。
本套件的做法是把问题**拆成两半**：检索必须是确定性的、可引用的；回答由模型来做，但**每个论断都要带引用**。

**索引什么**（六类来源，全部来自仓库自己的文件与台账）：

| 来源 | 内容 |
|---|---|
| `spec` | `.dsh/specs/*.md`：需求、验收标准、测试设计（按写入时的原文索引） |
| `adr` | `.dsh/adr/*.md` 与索引行：决策与备选方案 |
| `trail` | 每个 mission **一条摘要**（状态/阶段/规格审批/各来源最新门禁/回执）与每条发布记录——读 store，不手解 `mission.json` |
| `plan` | `.dsh/plan.jsonl`（需求 → mission/里程碑）与 `.dsh/releases.jsonl` |
| `docs` | 仓库自己的 markdown（`README.md`、`docs/**`、根级 `*.md`） |
| `code` | 源码：**门禁测量的十一种语言**（ts/tsx/js/mjs/cjs/go/py/rb/php/rs/java/kt/kts/cs/swift）。go/ts/js/python 有**符号表**（名称/种类/行号，来自既有提取器）+ 分块正文；其余七种**只做文本索引**，报告写「无符号提取器（文本索引）：<语言> × N」——如实标注，不谎称有符号，也不把它们算成"跳过"（文本确实进了索引） |

**存储：一个 `node:sqlite` 库，不是每次查询解析 56 MB 的 JSON**。索引目录里是三份文件：
`manifest.json`（它是什么、覆盖了什么、漏了什么）、`chunks.jsonl`（人类可读副本：评审可以 diff、可以 `grep`）、
`kb.db`（**读路径**：`chunks` / `postings` / `meta` 三张表；`postings` 是
`WITHOUT ROWID` 且主键就是 `(token, chunk_id)`，**没有**额外索引）。
**不用 FTS5**：分词器已经产出查询要用的确切词（CJK bigram、折叠大小写的标识符、按字面查的 id），
`WHERE token = ?` 既充分又稳定；FTS5 会重新分词，并用它自己的排序公式替掉本包的 BM25（`k1=1.2`、`b=0.75`、
字段加权折进 tf）——排序语义一行都不用改，也不该改。
**主键即索引，不重复存**：最初那版用 rowid 表 + `PRIMARY KEY(token, chunk_id)` + `INDEX postings(token)`，
同一批 key 在库里存了三遍（行、主键自动索引、token 索引），5,593 块语料实测 **175 MiB**——比它
取代的 72 MiB JSON 产物还大，不可接受。`WITHOUT ROWID` 把 `(token, chunk_id)` 直接做成表的主 B 树、
`tf` 放在叶子行里：一份 key，`WHERE token = ?` 仍是范围扫描、不需要额外索引，当前 5,658 块语料
实测 **93.0 MiB**（`PRAGMA page_count × page_size`：23,798 页 × 4,096 B）。**体积只记录、不设上限**：
它随语料线性增长，与查询快慢无关——查询只读命中 token 的 postings 行（见 §5.17.1），不扫全表。
`postings.json` 不再写（旧版本留下的那份会在重建时删除），但它承载的判断没有丢：`meta.postingsDigest`
仍然回答"块列表没动、倒排索引变了"这个 `kb_index` 的既有事实。

**怎么保证确定性**：分块 id 是内容寻址（`kind:path:from-to`），**不含时间戳**——仓库不变时重建，
`chunks.jsonl` 与 `kb.db` 逐字节相同，只有 `manifest.json` 的 `builtAt` 会变（测试就是这么断言的）。
写盘走"临时文件 + rename"：`kb.db` 先在 `kb.db.tmp` 里用一个事务写完、关闭、再 `rename`；
`chunks.jsonl` 同样；且 **manifest 最后写**：崩溃不可能留下"与自身 postings 不匹配的分块清单"，
`kb.db.tmp` 也不会被当成索引（读取只认 `kb.db`）。

**怎么检索**：ASCII 词（case-fold + 最小长度）+ CJK **重叠 bigram**（`登录失败` → 登录/录失/失败）；
打分为 **BM25**（`k1 = 1.2`、`b = 0.75`、`IDF = ln(1 + (N - df + 0.5)/(df + 0.5))`），
字段加权折进词频（BM25F 风格：`tf = 3·标题 + 2·符号 + 1·正文`），另有**精确 ID 加成**，让点名
`AC-003`/`R-7`/`M-…`/`ADR-0002`/`TC-001`/`GATE-…`/`RCP-…` 的查询即使上下文措辞不同也能命中。
每条结果给出 `路径:起-止`、片段、得分，以及**命中原因**（哪些词命中了哪些字段）——审计看的不是"一个分数"。

**fail-closed 与"缺口有名字"**：索引缺失时 `kb_search` 拒绝并点名 `kb_index`；索引相对当前 git 指纹**陈旧**时
检索路径先自愈一次再排序（见下），自愈失败则**照样用旧索引回答、但首行显著标注"索引过期且自动重建失败"**——
不静默作答；跳过的文件（二进制/超大/不可读/索引目录自身）逐个**列名并给原因**，不是"不存在"。
索引是运行时产物（`.dsh/kb/`），因此**必须被 git 忽略**——医生与脚手架都已覆盖这个目录
（否则每次重建索引都会弄脏工作区，交付时的 `requireCleanTree` 就会报指纹不一致）。

**索引是产物，也就是会过期的产物——所以"谁负责重建"必须写清楚**：知识库的写操作仍然**只发生在明确的构建路径**上，
但"检索发现过期"本身就构成一条受控路径（否则编辑期的检索永远看不到刚写的文件）。三条路径：

- **检索期自愈**：`kb_search` 与 IM `/kb` 在检索前用同一枚 git 指纹判断是否过期，过期就调用与 `mission_complete`
  相同的 `reindex`（`buildIndex` 增量、原子写、内容寻址），然后才排序。成功时结果**首行**写「索引已自动更新（N 块）」；
  失败时**照常返回旧索引的结果**、**首行**写「索引过期且自动重建失败：<原因>；结果可能缺少最近改动」并 `logger.warn`；
  **绝不静默**。两条约束防止"每次读都变成一次写"：同一工作区在 `freshness.cooldownMs`（默认 10 s，项目级只能调大）
  内只重建一次，且**任何**真实构建（显式 `kb_index`、`/kb index`、交付后 `reindex`、自动重建本身）都会重置窗口；
  同一工作区同时只允许一个自动重建（先占位再构建），配合 `buildIndex` 的原子写，并发检索不会写出半份索引或第二份。
  `kb_status` 不参与自愈（只读入口），它报告陈旧并说明检索路径会在冷却允许时自动重建。
- **交付后 best-effort 重建**：`dsh-evidence-gate` 的 `mission_complete` 在**签发回执之后**通过
  `ctx.get('knowledge-base')` 调一次 `reindex(cwd)`。顺序是刻意的——回执与 `delivered` 状态先定稿，重建才发生，
  所以重建的异常、超时（30 s）、甚至服务不存在都不可能改变交付结论；结果只作为输出末尾一行附注
  （`索引已更新（N 块）` / `索引未变` / `内容未变（仅刷新指纹）` / `更新失败：<原因>`）+ 一条日志。
  服务本身是**可选服务**（`ctx.provide('knowledge-base', …)`）：宿主没挂这个插件时调用方拿到 `undefined`，照常交付。
- **IM 里的 `/kb`**：同一份检索通过 `dsh-chat-interaction` 的**命令注册表**进入聊天窗口（不唤醒模型、不花 token）。
  默认**关闭**，而"哪个会话可以问"只有**一个来源**：`dsh-interaction-gate` 从宿主配置解析出的 IM 目标
  （`im.approvalChatId` / `im.p2pOnly`），通过它注册表上的只读访问器 `ctx.get('interaction').imTarget()`
  发布（返回 `{ channel, chatId, p2pOnly }`，未配置时为 `undefined`）。知识库**没有**自己的会话白名单：
  早先那套 `im.chatIds` / `im.p2pOnly` 已删除——同一件事两份配置必然漂移（改了审批会话，第二份还在回答旧会话）。
  没有目标（或没有 `interaction` 服务）时命令**不注册**；每次调用再重读一次目标，`ctx.chatId` 不等于
  `imTarget().chatId` 就拒绝，拒绝文案指向 interaction-gate 的 `im.approvalChatId`，`p2pOnly` 为真而会话不是
  p2p 时指向 `im.p2pOnly`。IM 的 handler 没有 agent 可读 `session.cwd`，所以 `im.workspace` 必须由宿主显式指定——
  "哪个仓库"不能猜。回复里的引用格式与 `kb_search` 完全一致（同一个 `SearchOutcome`），超出 `maxChars`
  按行截断并指向 TUI；搜索失败返回 `搜索失败：<原因>` 而不是抛异常。索引过期时它和 `kb_search` 走**同一条**
  自愈路径（首行同样写"索引已自动更新"/"自动重建失败"），因为 IM 调用的正是服务的 `search`。

**它不是什么**：不是嵌入检索（词法召回会漏掉同义改写）、不是聊天机器人（回答由模型基于引用组织）、
不是 git 历史（只索引上述明确的来源）、更不是决策依据——决策的依据仍是门禁记录与回执。

#### 5.17.1 查询只读命中词的 postings，而不是整份倒排表

旧实现把 `postings.json`（56 MB、92 万条记录）在每次查询时 `readText` + `JSON.parse` 一遍：实测一次检索约
**459 ms**（其中 JSON 解析 ~292 ms、读文件 ~89 ms），RSS 峰值 ~150 MB，而真正用到的只是查询里那几个词的
倒排桶。现在的读路径分三步，代价与命中词数成正比：

1. `SELECT chunk_id, tf FROM postings WHERE token = ?` —— 每个查询词一次范围扫描（`postings` 的
   `WITHOUT ROWID` 主键 `(token, chunk_id)`，没有第二个索引）；词频 `df` 用 `SELECT COUNT(*) … WHERE token = ?`
   现取（不再需要把六万条 df 整份读进来）。
2. 候选集合 = 这些 postings 的 chunk ∪ 标题/符号 token 命中的 chunk ∪ 字面包含 id 的 chunk（`AC-003`
   必须能按 id 找到，即使分词会把它拆成 `ac` + `003`）。打分公式与字段权重**没有改动**，只是要考虑的
   chunk 少了——候选集合变小不会改变任何一条命中式的分数。
3. 只有要引用的那几条命中才 `SELECT … FROM chunks WHERE id = ?` 取正文（片段需要原文；BM25 只需要长度
   与词频，二者分别在 `chunks.length`、postings 与 `meta.lengths` 里）。

**排序不变是可验证的，不是承诺**：`packages/dsh-knowledge-base/test/sqlite-index.test.ts` 用固定查询集
（中文词、英文标识符、`AC-003` / `TC-4601` 这类 id）比较"旧路径（`chunks.jsonl` + `postings.json` 的内存形态）"
与"SQLite reader"的 top-10 chunk id 序列与分数，逐条相等；其中一条用例在仓库**自己的旧 `postings.json`
产物**上跑同一组对照（对照物不存在时该用例自行跳过）。另有一条用例统计一次检索真正触达的 postings
行数，并断言它等于查询词 df 之和、耗时远低于 459 ms——"没有读整份索引"是数字，不是形容词。

**体积是要记录的事实，不是目标**：紧凑布局的 `kb.db` 在当前 5,658 块语料上实测 **93.0 MiB**
（`PRAGMA page_count × page_size` 同值：23,798 页 × 4,096 B）；三份 key 的 rowid 布局在 5,593 块时是
**175 MiB**——`dbstat` 拆开（5,593 块时）是 `postings` 70.2 MiB、`chunks` 19.7 MiB、`meta` 1.5 MiB、
其余索引 <1 MiB；剩下的体积主要是每条 posting 都要重复的块 id（约 52 MB 原文，`kind:path:from-to`
内容寻址，省不掉）。**体积随语料线性增长，与查询速度无关**：查询只读命中 token 的 postings 行，
不会因为库变大就变成全表扫描——所以这里不设体积上限，只记录实测值。建这份库约 1.1 s；查询侧
open + search 中位 **14.1 ms**，而把 chunks / postings 整份物化一遍（`loadIndex` 今天的等价代价）
中位 1037 ms；单次检索触达 31–2,194 行 postings（全表 93 万行左右）。

**旧格式自动重建一次**：没有 `kb.db`（只有旧的 `chunks.jsonl` + `postings.json`），或 `kb.db` 的
`meta.version` 不是本版本认识的，`kb_search` 会明确报告「索引为旧格式，需重建」，然后走与 `kb_index`
完全相同的构建路径重建**一次**（受同一个冷却窗口与互斥约束），重建后正常作答并删除死掉的
`postings.json`；`kb_status` 只报告、不改盘。**损坏的 `kb.db` 不自动重建**：它被报告为"无法读取（索引损坏）"，
检索拒绝作答并点名 `kb_index`——静默重写一份可能正被人检查的产物，比说"它坏了"更糟。

`loadIndex(dir)` 保留为 **deprecated 兼容层**：`scripts/kb.mjs`（在包外、且不在本次改动的文件边界内）仍然
按旧形状调用它，所以它打开同一个 `kb.db`、在被访问时按需物化 `chunks` / `postings`。只有那条 CLI 入口付
这份代价；插件自己的 `kb_index` / `kb_search` / `kb_status` / IM `/kb` / 服务都不再经过它。

### 5.18 把 IM 交互嵌进流程（可选通道，未配置即不启用）

套件里"要人拍板"的地方（规格送审、部署 go/no-go、上线后验证）都通过本套件的 `interaction` 注册表提问。
`dsh-chat-interaction` v0.3.0 提供了面向其他插件的稳定契约：`ctx.get('chatInteraction').api`
（`apiVersion >= 1`；发消息 / 阻塞问答 / 通知+按钮 / 命令注册 / 入站观察，一次性 token 防重放、能力降级显式、
文件仅限工作区）。于是集成方式是**在注册表里多挂一个通道**，而不是给每个门禁写一套 IM 代码：

- 挂载条件：`api.apiVersion >= 1`。服务缺席、版本过旧、对象不完整或访问抛错，一律等于"没有 IM 通道"，`apply` 照常完成；
- `im.channel`（宿主键）三档：`auto`（默认，有则用、无则本地）、`off`（**永不触碰**该服务，逐字节等于旧行为）、
  `required`（要求必须存在，缺席则在 apply 时明确拒绝并给出安装/配置指引）——"没配就不走 IM" 是 `auto` 的默认结果，
  而不是靠调用方记得关掉；
- 通道只做路由：连接、去重、卡片、等待、按钮一次性 token 都由官方插件负责；本套件保持**自己的问题身份**（`q-<128bit>` 台账 token），
  并把 IM 的答案映射回同一个 token——**一次回答只能消费一次**，重放的点击/重复回答得到 `unknown-token`；
- **失败关闭**：`timeout` / `aborted` / `send-failed` / `channel-unsupported` / `internal` 全部映射为本套件的
  `timeout`/`cancelled`/`refused:<原因>` 并写入台账；超时**不是同意**，任何门禁都读不到"允许"；
- **`problems()` 是实时清单，不是历史**：它同时被 `interaction_status` 的「通道缺陷」和 `suite_status` 的
  `runtime.interaction-problems` 读取，所以通道**注册成功**时必须清掉已被取代的"IM 通道不可用…"记录（典型场景：
  本插件先 apply、`chatInteraction` 之后才 provide，启动时那一条"未安装"会永远留着）——否则同一进程里
  "IM 通道不可用"与 `phase=registered` 并存，`suite_status` 把一条已经不成立的缺陷报成 `partial`。
  时间线不丢：`note()` 同时写插件日志，日志里那条"未安装"仍在；清除时一并忘掉去重缓存，**再次发生**的同一故障
  会被重新记录（否则第二次故障会被"已经记过了"吞掉，问题清单反而漏报）；
- 出站文本仍走既有脱敏（与宿主规则取并集）。

**审批目标必须显式，`p2pChat` 绝不能当审批目标（P0）**：不传 `chatId` 时 IM 插件用 `p2pChat || activeChat` 解析目标，
而 `p2pChat` 只是"最后一条给 bot 发消息的会话"——**任何人私聊 bot 都能把审批卡改投到自己那里**，如果落账只认"按钮被按了"，
这就是一条完整的越权链。所以审批路径上目标必须是**宿主的决定**（`im.approvalChatId`），并有三层校验：

1. **目标 + 白名单**：`api.ask({ chatId: im.approvalChatId, from: 宿主审批人名单 })`。上游对不在 `from` 里的回复
   **直接忽略并继续等待**（`dist/api.js:262`），所以"谁可以回答"不是我们事后挑，而是发送时就限定；
2. **落账前校验来源**：`answer.chatId` 必须等于配置目标，`im.p2pOnly` 时 `answer.chatKind` 必须是 `p2p`——
   **缺失按"未证明"处理**（fail closed），因为"平台没报会话类型"与"这是私聊"是两件事，而群聊是审批人控制不了的房间；
3. **既有的 `approveCheck`**：名单校验照旧运行（纵深防御：卡片出现在正确会话里，也不等于回答者在名单里）。

任一层不成立都写 `refused:*`（`wrong-chat` / `not-p2p` / `approvers-missing` / `bad-target` / `no-target`）且**不算决定**：
不写决定行、不把一次性令牌换成放行。目标已配置而名单为空时**连卡片都不发**（fail closed，而不是"先发了再看谁答"）。
未配置 `im.approvalChatId` 时行为与之前逐字一致（不传 `chatId`/`from`，也不做来源校验）——"没配就不走收紧路径"是默认结果，
唯一的例外是显式开了 `im.p2pOnly` 却没有目标：那是一个无从执行的要求，直接拒绝而不是看起来收紧了。

**这个设计的要点**：IM 是**通道**，不是授权来源。授权仍然由台账 + 门禁记录 + 回执构成；换个通道改变的是"人在哪里被问"，
不改变"什么算允许"。

**宿主的审批接缝也走这条路（P1，`im.approvalVia`）**：`@deepseek-ai/dsh-user-approval` 把每一次"可以吗"派发成
`approval/request` 瀑布（`ctx.waterfall`，`lib/index.js:201`）：监听器按注册顺序执行、**返回一个值就短路**、调用 `next()`
则交给下一个，最后一个落到宿主自己的 `() => 'unavailable'`；返回值被归一化成四词 `allowed-once / rejected / cancelled /
unavailable`。所以本插件在 `approvalVia != off` 时用 **`{ prepend: true }`** 注册 `approval/request`，把一次审批请求
变成**同一条提问路径**（一次性令牌、ask outbox、决策台账、P0 的 `from` 白名单与来源校验一个不落）——
这条路径本来就是 `interaction_ask` 用的那个实现，不是第二个副本。

- **`off`（默认）**：一个监听器都不注册、不碰通道、不写台账。宿主原有的应答者（终端）照旧，逐字节等于今天。
  不可用的值（拼错等）**报告并按 `off` 处理**，绝不升格：这个键决定"谁能放行一次权限"，打字错误不该把接缝打开。
- **`fallback`**：问不了就 `next()` 交还原通道。判定标准是**"一张卡片是否可能已经发出去了"**（`AskRefusal.cardAttempted`），
  不是猜原因列表：没发过卡片（没有可用通道 / 没有审批目标 / 名单为空 / 写不进 outbox）才落回；卡片发出之后一律
  `unavailable`——**同一道问题绝不能问两遍**（先发卡再落回，就是双问）。
- **`only`**：问不了一律 `unavailable`，**不调 `next()`**。说了"只走 IM"的部署，不该在一个写这条策略的人不看的终端里被回答。
- **四词映射**：回答 `allowed-once` → `allowed-once`；回答 `rejected` → `rejected`；请求信号 abort → `cancelled`；
  其余（没有通道、超时、回答者不在名单、来源不符、会话类型未证明）→ **`unavailable`**。
  **"没有人决定"绝不会被写成 `rejected`**——那是替人说"不"，和替人说"是"一样是伪造。
- **审批比普通提问更严，不会更宽**：审批路径额外要求 `requireAllowlist`（即使宿主没把名单设为强制），
  因为审批授出的是一次权限；名单为空时**连卡片都不发**（`refused:approvers-missing`）。
- **落账可区分**：由 IM 回答的审批写 `source: "approval-request"`，并带 `userId`（谁答的）、`chatId`（答案来自哪个会话，
  即被校验过的那个）、`messageId`（哪条消息）。`interaction_status` 单独一行计数——"门禁自己的提问被回答了"和
  "模型问了句话"是两件事。
- **诚实的边界**：瀑布里**表达不出**"先问终端、终端拒绝再问 IM"——最先返回的那个监听器就赢了，所以 `prepend` 的真实含义是
  "我们先问 IM"，而不是"IM 只是兜底"。`only` 则是明确拒绝这种兜底。一个部署若需要"终端优先"，就不该开 `approvalVia`。

**可运维性（P2）：这个问题属于自检，不属于"跑到一半才发现"**：`im.approvalVia` 非 `off` 而缺少 `im.approvalChatId`、
或审批人名单为空时，**每一次**审批都会在发卡之前被拒绝（`refused:no-target` / `refused:approvers-missing`）——
这个部署看起来"审批上手机了"，实际一次决定也做不出来，而人只会在需要放行的那一刻才发现。
所以 `suite_status` 的交互段有一项 `runtime.im-approval`（必需项）：它读宿主通过 `im()` 报告的**生效**配置
（`im.approvalVia` / `im.approvalChatId` / `im.p2pOnly` 都是宿主键，仓库文件里看不到，只有插件自己知道它要做什么）
与审批人名单（P2 当时是项目级 `approversFile`；**P3.1 起改成宿主的 `im.approvers` / `im.approversFile`**，见下），把修复的两条路一起写出来：补配置，或把 `im.approvalVia` 设回 `off`。
`off`（以及根本没有 interaction 服务的默认部署）只给一行 `ok`——默认部署不该被自己的自检唠叨。
`im.p2pOnly=true` 与"上游是否在答案里报告 `chatKind`"只能是**建议**（`runtime.im-approval-p2p`，`recommended`）：
没有任何 API 声明这项上游能力，写一个探测器就等于发明事实，所以报告只写后果（每个 IM 答案都会被按"未证明"拒绝）
与两种处置（`im.p2pOnly: false`，或留在 `off`）。同一组事实在 `interaction_status` 的「IM 审批」段一处看完：
模式、目标会话（说"已配置/未配置"，不隐藏缺席）、名单人数、被忽略的回答——其中"无法观测"（没有钩子可挂）与
"没有发生"（已挂钩、0 次）用不同的词，因为混用会让"看不到"读成"没人试过"。

**白名单必须宿主所有，减法才是仓库的杠杆（P3.1）**：P1 把"审批是权限"写进了 `approveCheck`，但名单**从哪来**
那一半没被看住——`approversFile` 是项目级可覆盖键，且默认解析成仓库里的 `.dsh/interaction-approvers.txt`。
于是完整的越权链是：仓库提交一个名单文件 → 名单里写上自己的人 → 审批卡片发出去时 `from` 白名单就是他 →
落账前的 `approveCheck` 也认他。**一条提交就能给自己发权限**，而所有校验都"通过"。

所以权威被收到宿主，并且是**结构性**的，不靠约定：

- `im.approvers`（内联数组）与 `im.approversFile`（宿主侧路径，默认 `~/.dsh/interaction-approvers.txt`）在
  `im` 块里，而 `im` 整个是宿主键——项目文件写 `im` 会被拒（既有机制）。工作区相对路径也被拒：`approversFile`
  若按仓库解析，洞就原地长回来，所以"不可用"（fail closed）比"猜一个路径"正确。
- **有效名单 = (内联 ∪ 文件) − denyApprovers**，大小写不敏感去重。这里的不变量是**单调**：仓库只能从集合里
  减元素。写一个"项目名单与宿主名单取并集"的实现看起来更灵活，但并集允许加人——那正是漏洞；交集又会把
  宿主新增的人挡在外面。减法是唯一既保留仓库自治、又不改变"谁能审批"的方向。
- 因此 deny 与宿主的 deny **取并集而非替换**：替换会让项目把宿主 deny 掉的 id 放回来，等价于加人。
- 空名单在**发卡之前**就拒绝（`refused:approvers-missing`），绝不回落到仓库文件——回退会让"fail closed"变成
  "fail open 到仓库"，而这正是被修的那条链。
- **迁移必须可见**：语义静默改变是比漏洞更糟的失败模式（旧仓库会以为名单还在生效，实际每次都拒绝）。
  所以 `interaction_status` 打一条 `⚠️ 迁移` 行、`suite_status` 多一项 `runtime.im-approval-legacy-list`，
  两边都说"这个文件不再影响审批""宿主侧名单在哪""这些 id 该怎么搬"。自检读宿主名单的方式是 `im()` 报告的
  `approvers` 字段（宿主键的投影），**不是**去读仓库文件——读仓库文件会在"宿主名单为空 + 仓库还有旧名单"这个
  最危险的组合上报告一个过时的真相。

一句话概括这条边界：**允许的是宿主写下的，仓库只能划掉。** 这与 §5.20 的影子模式、各处"项目只能收紧"的规则同源，
区别在于这里收紧的对象是"谁能放行一次权限"本身。

**按工作区分配审批会话（P3.2）**：P1/P3.1 给宿主**一个**审批会话与**一份**名单，那对一个只服务一个仓库的宿主是对的，
对一个服务多个仓库的宿主就是错的——A 仓库的卡片落进为 B 配置的会话，B 的人被要求批准 A 的工作。`im.approvals` 把
"这次审批发到哪个会话、由谁回答"变成**按工作区**的宿主决定。

- **为什么仍然是宿主键**：会话决定"这张卡片出现在谁的手机上"，名单决定"谁能回答"。让仓库自己选会话，就是让它选
  自己受审的房间；让它自己选审批人，就是让它给自己发权限（P3.1 的洞）。所以两个新键（`im.approvals`、
  `im.unmappedWorkspace`）都在 `im` 块里，项目文件写 `im` 一律被拒并记一条说明危害的问题；仓库唯一的杠杆仍是
  `denyApprovers` 这个减法——**映射项尤其不能取消它**：命中项声明了 `approvers` 时，有效名单 =
  该条名单 − denyApprovers，项目划掉的人不会因为换了会话又回来。
- **解析必须用 realpath**：会话可以从符号链接启动（`~/work/app` → `/Volumes/src/app`），而映射按真实路径写。
  拿原始字符串比较会得到"同一个仓库两个名字、两条都不匹配"——这正是本阶段要消灭的失败模式。所以先把**调用工作区**
  解析成真实路径（普通绝对路径条目也一并 realpath，链接写在条目侧同样能命中），再比较；解析不出来的工作区
  **匹配不到任何条目，并把这件事说出来**（"未解析的路径不参与匹配"），绝不用未解析的字符串凑一个匹配。
- **最具体者胜，怎么算具体**：普通路径按**路径边界**做前缀匹配（`/a` 命中 `/a` 与 `/a/b`，不命中 `/ab`）；
  条目可以用 `*`（恰好一段）与 `**`（任意深度，含零段），其余字符一律按字面处理（路径里合法出现 `?`/`[`，
  把它们当通配符是个更坏的意外）。排序键是**两段**：先比**字面前缀**（第一个通配符之前的字面文本，去掉尾斜杠；
  越长越具体），再比**通配符个数**（越少越具体；`**` 记两个，因为它比 `*` 更宽）。于是
  `/a/b` > `/a/**`（前缀更长）、`/a/*` > `/a/**`（通配更少）、`/w` > `/w/*`（前缀相同、通配更少——
  所以"给某个子目录单独分会话"要写那个子目录的**完整路径**，而不是靠 `*` 比通配数）。
- **同分就是拒绝，不是随机挑**：两条条目具体度完全相同却又都命中时，"这次审批属于哪个会话"没有答案。
  系统拒绝（`refused:ambiguous-workspace-mapping`）并**点名两条**（`im.approvals[i]` + 工作区键 + 掩码会话）：
  随机挑一条等于把卡片发到别人的会话里，而且没人会知道发生过。这条规则与"门禁不猜、不默认放行"同源。
- **未命中按策略，且策略必须写下来**：`im.unmappedWorkspace` 默认 `refuse`——未映射的工作区在**发卡之前**就被拒绝
  （`refused:no-workspace-mapping`），信息里给出工作区（原样 + realpath）、已声明条目数与一条可以直接抄的
  `{ workspace, chatId }`；`host-default` 则是宿主明确写下的"未映射就用 `im.approvalChatId` + 宿主名单"，
  状态行会说"这是策略允许的回落，不是映射命中的结果"。默认值必须是 `refuse`：漏加一条映射的代价是一次能自己
  开口的拒绝，而发错人的审批收不回来。
- **"没声明映射"不等于"工作区未映射"**：`im.approvals` 为空（默认）时功能未启用，行为与 P1 逐字一致；
  只有"声明了映射"（`declared > 0`，**包含被校验刷掉的坏条目**）才进入上面这条判定链。区别很重要：
  前者是默认值，前者不能拒绝任何东西；后者是一个拼错的条目**不该**悄悄退化成"等于没配"。
- **可见性**：`interaction_status` 的「工作区映射（im.approvals）」一行显示命中的是哪条（工作区键、会话掩码、
  审批人数、是否回落到宿主名单）或"未命中 + 策略 + 后果"或"歧义 + 两条候选"；「IM 审批目标」一行改为显示**生效**目标
  （来自映射时注明来源）。`im()` 报告新增按工作区解析的 `workspaceMapping`，于是 `suite_status` 能在**必需项**
  `runtime.im-approval-workspace` 上说"这个工作区有没有审批会话"：映射在用 + 未命中 + `refuse` ⇒ 必需失败
  （点名 `im.approvals`、一条具体条目、以及另外两条出路：`host-default` 或 `approvalVia: off`）；歧义同为必需失败；
  `host-default` 是**建议项**（写下来的策略不是遗漏）。映射未启用、`approvalVia=off`、或服务不报告映射时
  **不产出该项**：默认部署不该被唠叨，"读不到"也不能被写成某个状态。
- **doctor 的策略解析必须与运行时同源，未知值必须显式记录**：`suite_status` 的必需项
  `runtime.im-approval-workspace` 读的是服务报告的 `workspaceMapping.policy`，它的合法值必须与
  `im.unmappedWorkspace` 的**运行时**表逐字一致（`refuse` / `host-default` / `local`）。doctor 只按结构读服务、
  不能 import 运行时（老版本服务的兼容要求），所以这张表在 `packages/dsh-suite-doctor/src/workspace-mapping-probe.ts`
  里是一份**镜像**（`probe.ts` 只负责把服务报告交给它）——镜像漏一个值就是一次无声的误判，真机发生过：`local` 被解析成 `undefined`，
  `im-approval-workspace.ts` 的 `mapping.policy ?? 'refuse'` 于是把一个"根本不发 IM 卡片"的工作区报成
  **必需失败**（"每次审批都会被拒"），与同一进程里 `interaction_status` 的"这个工作区不走 IM，审批交给宿主接缝"
  自相矛盾。规则因此有两条：① 合法策略值只能按运行时的表来，新增策略必须同时改这两处（用例钉住三种值）；
  ② **读不懂的值不许静默丢弃**：未知值按"缺失"处理（未命中的工作区仍按 `refuse` 判定，fail closed），同时
  必须记进映射配置问题并出现在检查文案里——否则"doctor 落后于运行时"会退化成一次没人看见的误判。
  缺 `policy` 字段（更老的服务）与未知值是两种事实：前者按文档默认值判定、不记问题；后者必须留痕。
- **诚实的边界**：映射的粒度是**工作区目录**，表达不了"同一个仓库的两个分支用不同会话"（分支不是目录）——
  那需要项目侧配置，而项目侧配置正是这里拒绝的（见 `docs/KNOWN-LIMITS.md`）。另外 `**` 不做 realpath：
  模式没有真实路径，符号链接写在**模式前缀**里不会被解析（写在普通路径条目里会）。

### 5.19 授权前史：Mandate v2（准入记录 + 策略版本 + 恢复前重校验）

在此之前，套件只能证明"这次交付被允许"，不能证明"这项工作从一开始就被允许、依据的是哪一版规则"。
`spec_approve` 只写了 `approvedBy`/`approvedAt`。Mandate v2 补的正是这段**授权前史**，其语义来自
`deepseek-ai/dsh-superagent-prototype` 的 Gate + Mandate + Revalidation（研究原型，仅借语义，不引入其运行时）。

**记录**（`spec_approve` 写入，不可变）：

```json
{ "version": 1, "strength": "explicit|inferred|legacy", "basis": "spec-approved",
  "scope": { "phases": [], "paths": ["src/**"] },
  "policyVersion": "<.dsh 信任根的 sha256>", "approvedBy": "…", "at": 0 }
```

外加 write-once 的 `missions/<id>/policy-fingerprint.json`（批准时刻的信任根逐文件摘要），用于事后回答"当时是什么规则"。

**信任根里什么算策略**：指纹只覆盖**策略文件**（`.json` 与 `roles/**`；`*.jsonl` 一律不参与）。`missions/`、`audit/`、
`state/`、`kb/`、`media/`、`interaction/`、`deploy/` 与 **`worktrees/`** 虽然在信任根之内，但都是**运行时目录**，
不参与指纹——它们按运行/派发写入，不是人可以评审的规则。`worktrees/` 是拆分派发器（`createTaskWorktree`）为每个
子任务建的 git 检出（`<布局根>/worktrees/<mission>/<task>`）：它是带着已提交 `.dsh/*.json` 的完整工作副本，曾被当成
策略——建一个 worktree 就让指纹多出 `worktrees/<mission>/<task>/.dsh/quality-gate.json`，在飞 mission 的 mandate
立刻陈旧、worker 的写操作被拒（真机故障："worker 写不进去 / 没有产生提交"）。"建/删 worktree"与"改
`quality-gate.json`"必须被区分：前者是运行时状态，后者才是策略变化；反证用例见
`packages/dsh-eng-core/test/trust-root-worktrees.test.ts`（建/删不变 + 改配置仍变）。

**四条硬规则**（每条都在补一个真实的洞）：

1. **不可变**：再次批准不覆盖旧 mandate；**要更宽的范围就开新 mission**（拒绝并说明）。否则"批准"会变成一个可以被悄悄放宽的字段。
2. **强度是算出来的，不是声称的**：子代理会话一律 `inferred`（即使在白名单里）；配了白名单 ⇒ 只有名单内的 `approvedBy` 才 `explicit`
   （IM 途径同样适用）；没配白名单 ⇒ 仅"本地/终端这类来源且非子代理"算 `explicit`，未知来源一律按远端处理；
   自动批准（`by: "auto"`，或历史记录里的 `automatic` 标记）**永远不是** `explicit`——一个配置开关不是人。
   这个取值本身已被移除（见 §5.29）：新配置写 `approval: "auto"` 会在加载期被拒绝，而历史 mandate 里的
   `by: "auto"` 仍可读取，强度规则对它们逐字不变（依旧永不 `explicit`）。
3. **只有人的 stop 才能撤销**：新增 `orchestrate({ action: 'stop' })` 记录 `withdrawn:{at,by,reason}`；
   `mission_complete`（交付完成）**不**撤销任何东西——交付是"做完"，不是"收回授权"。
4. **恢复前重校验**：`orchestrate({ action: 'unblock' })` 先校验 policyVersion、批准人是否仍在名单、是否已撤销、mandate 是否损坏；
   不通过就**失败关闭**（mission 仍 blocked，写一条 `result:"refused"` 的台账行并给出具体下一步）。
   因为 mandate 不可变，**策略漂移无法用"重新批准同一个 mission"来修**——拒绝信息与医生的修复建议都指向"新建 mission 并重新送审"。

**`inferred` 今天是失败关闭的**：它会被记录并在报告里点名，但**不满足**强制门禁——需要"已批准规格"的写操作仍被拒绝，
且拒绝理由点名 `inferred` 而不是"没有规格"。（"先影子观察再收紧"的 observe 模式属于下一阶段，尚未实现。）

**可见性**：医生新增 `mandate.policy` 检查——有在飞 mission 的 mandate 版本与当前不符时是**必需级缺口**
（列出 ≤5 个 mission id 与改动的信任根文件，修复命令是"新建 mission 重新送审"）；全都一致为 ok；无可判断时为 unknown 并说明原因。
`legacy`（本机制引入前批准的 mission）在报告里**永远作为事实陈述**，不是缺陷，且按 `explicit` 兼容处理。

### 5.20 影子模式：先测量，再收紧（`observe`）

门禁规则此前只有两种状态：通过、拦下。于是"如果我把这条规则打开会发生什么"无法回答——只能直接打开，
用真实交付去试错。`observe` 补的正是这一步，语义取法参考设计（`dsh-superagent-prototype` 的 observe 接受模式）：
**评估照做、结论照记，但不计入裁决**。

- 规则可带 `mode: 'observe' | 'enforce'`，**默认 `enforce`**（既有行为逐字节不变：没有 observe 规则时**不写** `observations` 字段，
  旧记录照常渲染）。未知取值是**配置问题**：保持 `enforce` 并报出可接受取值，绝不静默当成 observe。
- `observe` 规则**仍然恰好判定一次**（命中与否都记录），它的 `would` 写进
  `gates/*.json` 的 `observations: [{rule, mode:'observe', would, reason}]`（**按规则 id 排序**，确定性），
  但**不参与**门禁的有效裁决——会 BLOCK 的影子规则不能让门禁失败。
- **影子不能掩盖也不削弱强制裁决**：一个强制 BLOCK + 一个影子通过 = BLOCK，且报告只点名那个强制规则；
  报告里影子行渲染为 `[影子 would=…]`，永远不会显示成 PASS/FAIL/BLOCK。
- 报告有专段：`影子（observe）：本会拦下 N 条（M 条 observe 规则只记录，不计入本次 <STATE> 裁决）` + 每规则一行 + 切换前的下一步。
- **医生 `gate.observe`**（建议级、永不是阻塞项）：读最近 20 个 mission 的门禁记录，汇总"本会拦下"总数、按规则分组与连续零差异次数，
  修复建议是"同一规则连续 5 次零差异后再切 `enforce`"。
- 一个跨包细节值得记下：**影子预算行不写进 `results`**——`spec-gate` 的 plan ledger 从 `gate.state` + 按 id 的结果推导"预算已验证"，
  一条没被执行的预算**不能**读成已验证；它的测量结果只留在报告与 `observations` 里。
- **刻意不做**：`contract_check` 暂无 `mode`；**规格里声明的预算不能自带 `mode`**（规格是模型可写的，observe 会变成自我豁免）；
  无法测量的 observe 预算仍然**拒绝**（observe 降级的是裁决，不是"测量前提"）。

**推广到 `standards-gate`（并带来的那条硬规矩）**：规则级 `mode` 放在仓库自己的 `.dsh/standards.json` 的 `rules` 映射里
（与阈值同文件、同信任根，规则与模式不会各自漂移；缺省 `enforce`）。这里有一个**质量门禁没有的坑**：
规范门禁有**只收紧的基线（棘轮）**。因此：

> **影子测量永远不得写入基线。** 两条写入路径都必须只吃 enforce 规则——
> `accept` 冻结基线、自动收紧（按 `rule|path|label` 修剪已修复项）；并且**影子的"新增"和"恶化"都要排除**。
> 否则"观察一天"就会改变明天的裁决，与 observe 的目的正好相反。影子测量只保留在
> `observations` 与度量明细工件里，而门禁从不回读自己的测量，因此它不可能移动棘轮。

**`impact-gate` 不适用，且这是结论而不是遗漏**：它不写任何 `GateRecord`，输出是风险分类（low/medium/high/unknown）与选中的测试命令，
阈值是 core 里的代码常量，也没有门禁消费 `risk`——给它造一个 `mode` 等于凭空发明一条规则条目。
这一判断用两条"decision record"测试与 README 段落钉住。

### 5.21 提问必须落地：ask outbox（持久化 + 重放 + 保序 + 丢弃留证）

此前"要人拍板"是**内联发送并等待**：进程死掉、宿主重启、渠道抖动发生在"决定要问"与"卡片离开进程"之间时，
问题会**无声消失**，而门禁那边只看到"没有答案"。参考设计（`dsh-superagent-prototype` 的 Outbox/Effects）给的答案是
**先把意图落盘，再动手**。我们的做法（`.dsh/interaction/outbox.jsonl`，运行时目录）：

- **先落 `intent`，再碰网络**；之后每一次状态变化都是**追加一行**（`sent`/`answered`/`timeout`/`send-failed`/`deferred`/`dropped`），
  读取时"同 id 最后一行胜出"。**撕裂的末行被容忍并计数**——"0 行"与"读不出来的文件"绝不能长得一样。
- **内容寻址的 id**（`channel + chatId + questionId` 的哈希）：**重放同一个问题得到同一个 id**，因此重放绝不会凭空多问一次——id 是问题的身份，不是计数器。
- **一个会话同时只有一个未决问题**：同一 `(channel, chatId)` 上，后一条要等前一条落定或**连续失败到上限**（否则一个坏问题会把那个会话永久堵死，
  它转而在医生里成为系统问题）；不同会话之间互不等待。
- **"推迟"不是"失败"**：无可用槽位/宿主暂停/渠道临时不可用记成独立的 `deferred` 行，**不增加 `attempts`**；
  只有真实发送失败才增加并设置 `nextAttemptAt`（5s 起，翻倍至 300s）。
- **永久失败 = `dropped` + 原因，只记一次，永不再入队**（渠道消失/不存在/不支持该载荷，或问题在投递前过期）；报告读起来是 dropped，不是 sent。
- **重放是机会式的，不是定时器**：插件装配时、以及每次新提问之前。**空闲会话不会自己重试**——这是本设计的边界，写出来而不是藏起来。
- **outbox 行永远不是答案**：`intent`/`sent`/`send-failed`/`deferred`/`dropped` 都等于"人还没决定"；
  台账与一次性 token 仍是"人决定了什么"的唯一记录，重放一个 token 已过期/已消费的提问只会记 `timeout`/`dropped`，**既不重问也不放行**。

### 5.22 注意力是一等对象（Attention）与"暂停只顺延、不烧掉"

"要人拍板"此前只是台账里一条未决记录。它没有**为什么**、没有**是否还成立**，而 `suite_status` 是诊断清单而不是"现在要我做什么"。
参考设计把 **Attention** 做成一等概念（"等一个人回答的问题"），并规定面板只在**真的需要人、仍然有效、未被取代**时才请人；
同时明确 **暂停不使评估过期**（截止时间按暂停时长顺延）。

- **注意力是派生的，不是第三个真值源**：一个问题 = 台账里已有 `ask` 行且该 token 还没有决定行。
  只有**无法派生**的东西才落盘（`.dsh/interaction/attention.jsonl`）：`why`（为什么问你）、`superseded`/`withdrawn`、暂停区间。
  **回答仍然只来自一次性 token + 台账**——派生层永远不能放行任何东西。
- **`whyYou` 只有两个取值**：`decision-required`（门禁走不下去）与 `result-usable`（有结果可以用）。未知时默认前者，**绝不造第三个值**（造了就会被拒绝）。
- **`stale` 读时计算并给理由**：mandate 的策略版本不再匹配 / 等得太久（默认 24h，可配）/ mission 已结束。
  **陈旧的注意力仍然列出**（打标记），绝不静默隐藏——"看起来没有"是最危险的假象。
- **取代与撤回**：mission 交付完成或授权被撤回时，为它所有未决问题写**恰好一条** `superseded`（带原因与 mission id）；
  已回答的永不取代。**迟到答案一律拒绝**（`refused:superseded` / `refused:withdrawn`），**不写任何决定**——这一条是安全关键：
  否则一个"当时问的问题"可以在几小时后被点成批准。`withdrawn` 是问题级的，同样只记一次。
- **暂停只顺延**：等待期间若 mission 处于 blocked，`deadlineAt = askedAt + window + pausedMs`（精确相等，有测试）；
  等待**重新武装**而不是过期，超时文案写明"等待被延长 Nms"；恢复后从顺延后的截止时间继续。显式对应物是
  `interaction.pauseMission/resumeMission/supersedeMission/withdrawQuestion`。
- **操作者视图（`suite_status`）按顺序回答四个问题**：`## 1 现在需要我做什么？`（队列，最老在前，≤10 条，
  每条 mission/question id + `whyYou` + 年龄 + 陈旧徽章与原因；截断时写"另有 N 条（共 M 条）"；**读不出来就写"未知（读取失败，不是没有）"**）→
  `## 2 系统是否健康？`（既有检查不变，健康时只有一行）→ `## 3 历史`（一行指针，不重复已有页面）。
  断言的不变量：**计数等于它指向的列表长度**；健康时只有一行；截断必须说明隐藏了多少条；一次探测失败不产生任何阻塞/建议。

### 5.23 硬规矩：上下文不是授权

参考设计把这条写成了一句话——订阅到的消息"**bypasses the gate and grants no new authority**"：它是上下文，不是权限。
我们把它提升为套件的**全局硬规矩**，因为它同时约束四个方向：

| 上下文 | 可以影响 | **永远不能** |
|---|---|---|
| 知识库检索片段（`kb_search`） | 你对问题的理解、建议的写法 | 提升任何门禁结论、替代门禁记录 |
| IM 消息、卡片点击 | 让"问题"送达人、携带人的**决定**（经一次性 token） | 绕过 token 直接成为决定；重放旧卡片成为新决定 |
| 引用的文档/评论/引用文本 | 作为决策**输入**被阅读 | 改变规则、阈值、白名单（它们是信任根，见下） |
| 子代理/teammate 的产出 | 作为证据材料被检查 | 让工作开始（它的批准只能是 `inferred`）、自己批准自己 |

**这条规矩今天靠什么机制成立**（不是靠自觉）：

1. **授权强度**：Mandate 的 `explicit` 只给"白名单上的人 / 本地非子代理来源"；子代理、名单外的人、机器人一律 `inferred`，
   而 `inferred` **不满足**强制门禁（§5.19）。
2. **证据完整性**：交付要求 `scope.full === true` 且来源匹配（`DEFAULT_GATE_SOURCE`），一条 KB 片段不会进到证据链里。
3. **一次性 token**：回答只能由它携带的那个问题消费一次；重放/转发/别人的卡片都得到 `unknown-token`（§5.18、§5.22）。
4. **信任根封闭**：`.dsh/**` 的规则、阈值、白名单只能由人（或人运行的脚手架）改；写类工具被拦截。
5. **撤销与取代**：mission 结束或授权撤回后，旧问题的迟到答案被拒绝（`refused:superseded`）——上下文可以过时，授权必须失效。

**仍然是"提示级"的部分**（诚实标注）：提示词里"回答必须带引用""索引里没有就说没有"这类要求是**建议**，
机械保证只有"命中必带 `path:from-to`、没有就不返回"。也就是说：**引用是否准确仍要人核对**，
我们能保证的是"不会因为检索到某段文字而放行"。

### 5.24 单一写者纪律（每类状态只有一个写者）与它的可检查部分

套件的事实一直遵循"每类状态只有一个写者、其余人只能读或请求写者"，但**此前既没有写成条文，也没有检查**。
现在它是一张**代码里的表**（`dsh-eng-core/src/writers.ts` 的 `WRITERS`，并由 `renderWriterTable()` 渲染进 README——
文档漂移即测试失败）加一条医生检查：

| 状态 | 写者 |
|---|---|
| `missions/<id>/mission.json`（身份、状态、规格、mandate、撤回） | `MissionStore`（经 spec-gate / orchestrator / evidence-gate 的工具） |
| `missions/<id>/stages/*.json` | `dsh-orchestrator` |
| `missions/<id>/gates/*.json`（含 `observations`） | 产出它的那个门禁（`source` 必须是该门禁 id） |
| `missions/<id>/receipts/*.json` | 只有 `dsh-evidence-gate`（`issuedBy`） |
| `missions/<id>/evidence.jsonl` | 记录该证据的插件（`recordedBy`），只追加 |
| `missions/<id>/impact/*.json` | `dsh-impact-gate` |
| `missions/<id>/policy-fingerprint.json` | `dsh-spec-gate`（write-once） |
| `plan.jsonl` / `releases.jsonl` / `deployments.jsonl` | spec-gate / evidence-gate / deploy-gate |
| `interaction/{outbox,attention}.jsonl` | `dsh-interaction-gate` |
| `kb/**` | `dsh-knowledge-base` |
| `.dsh/*.json` 与 `roles/**` | **只有人**（信任根；写类工具被拒） |

**医生 `ledger.writers`** 只查**只读扫描能看见的**违规：门禁记录的 `source` 是否为已知门禁、
回执的 `issuedBy` 是否为 evidence-gate、证据行是否有 `recordedBy`（三者 `required`）；
`mission.json` 是否出现文档外顶层键、是否把 `mandate` 复制进了 `gates/`（`required`）、
`policy-fingerprint.json` 是否比 mandate 还新、是否存在未知的 `.dsh/` 子目录（`recommended`）。
**它明确承认自己抓不到"谁写的"**：形状合法但由别人写下的记录（"合法的谎"）只读不可见——
这正是那些字段存在的原因，`ok` 只等于"没有明显的第二个写入者"。另外 `stages/plan/releases/deployments/interaction/kb/信任根`
没有可判定字段（表里逐行注明 `checkable: false` 与原因，不假装查了它）。

### 5.25 一致性总览（Conformance）：回答"这一项离规则允许的范围有多远"

三个面各答一件事之后，还缺第三件：`doctor` 说"装置配好了吗"、`metrics` 说"交付在变好还是变坏"，
**没有一个输出能横向比较两个 mission 的整体状态**。设计见 `docs/CONFORMANCE.md`，实现是
`dsh-eng-core/src/conformance.ts` 的五个维度 + 一个头行状态：

| 维度 | 从哪算 |
|---|---|
| 授权 | mandate 的强度/范围/策略版本是否仍成立、是否撤回、`legacy`/缺失 |
| 证据 | 最新回执 → 它引用的门禁：来源是否必需、`scope.full`、结果非空且 PASS、证据 id 是否覆盖必填种类 |
| 门禁 | 每个来源的最新记录（BLOCK > WARN）；`observations`（影子）**在明细里可见但不计入裁决** |
| 新鲜度 | 策略版本、门禁指纹 vs 当前工作区指纹（排除 `.dsh`）、基线，以及**知识库索引**：按 manifest 声明的 `algorithm` + `excludes` 复算（见 §5.26） |
| 一致性 | `evidence.jsonl` 可解析、回执/证据引用的工件存在、`mandate.at` 与 `spec.approvedAt` 一致、部署门禁 ↔ `deployments.jsonl` |

**头行状态 = 最差维度**，且 **`unknown` 与 `partial` 同档**（`unknown` + `conformant` ⇒ `partial`，只有五维全未知才是 `unknown`）——
这是"未知不是好消息"这条纪律的又一次落地。**零权力**：`suite_status` 与 `metrics` 读它，
**任何门禁都不读**，`mission_complete` 仍然直接读门禁记录与回执；有一个测试用 grep 保证没有任何门禁包引用它。
**它是只读、派生、可复现的**：不写任何文件，同一棵台账两次运行输出逐字节相同；**不做加权分数**（分数会掩盖"哪个维度坏了"，
也会诱导优化分数本身），比较用同一组维度的分布，趋势用已有的 `metrics`。

### 5.26 让产物声明"怎么比较它"：知识库索引新鲜度的可复现化

一致性总览最初把"知识库索引是否陈旧"列为**盲区**，原因有两层：计算函数在 `dsh-knowledge-base`（`eng-core` 不能依赖它，会成环），
而更本质的一层是——索引指纹是在**排除了 `.dsh/kb`** 之后算的，这个"排除集"只存在于写者的代码里。读者若用自己的排除集
（例如排除整个 `.dsh`）去比，**永远不会相等**，结果是**永久假 stale**，比"不知道"更糟。

修法不是加依赖，而是**让产物声明它自己是怎么被比较的**：

- `dsh-eng-core/src/fingerprint.ts`（新增、纯加法，`gitFingerprint` 一字未改）：
  `fingerprintWithExcludes(cwd, { paths })` 用 git 的 pathspec 表达排除（`:(top,exclude,literal)<p>`，且 `-uall` 载重——
  否则未跟踪目录被折叠成一行 `?? .dsh/`，产物又通过父目录溜回来），`sameFingerprint(a, b)` 只比那六个字段；
  另有 `changedPathsWithExcludes()` 用来**点名**到底是哪些文件变了。
- 知识库的 manifest 现在写清楚：`fingerprint: { …六个字段, algorithm: 'git-status-v1', excludes: ['.dsh/kb'] }`。
  `indexFingerprint` 与 `stalenessOf` 仍从 `dist/index-store.js` 导出（`scripts/kb.mjs` 与包内测试都从那里取），
  但它们**只是 core 实现的薄转发**——全仓只有**一份**比较逻辑。
- 一致性总览据此复算：声明齐全 → `fresh` 或 `stale`（**并列出改动的文件**）；缺 `algorithm`/`excludes`（旧版本写的索引）
  → **`unknown` + 盲区行"旧索引未声明算法与排除集，无法复算"**，**绝不输出 `fresh`**；算法未知、排除集不可用、非 git 仓库同样 `unknown`。

有一条测试专门钉住这件事：**把 manifest 的 `excludes` 手改成 `[]`，结论必须随之改变**——它证明读者真的按产物声明在算，
而不是偷偷用自己的排除集（这正是在这之前会产生的"永久假 stale"）。另有测试断言 `kb_status`、`scripts/kb.mjs`、
一致性总览三处对同一状态给出一致结论，防止三个界面各说各话。

### 5.27 审批与提问的"面"（surfaces）：IM / TUI / desktop / web TUI

官方把**审批**与**自由文本提问**拆成两个接缝：`approval/request`（waterfall，四词结果
`allowed-once | rejected | cancelled | unavailable`）与 `user-questions/request`（绑定官方
`ask_user_question` 工具调用的 `callId`）。`dsh-api-remotes` 把**两者都**暴露给客户端，因此
**desktop 与 web TUI 本身就能回答审批**；`dsh-client-ui-approval` / `dsh-client-ui-user-questions`
是客户端的渲染侧；`dsh-sdk-jsonrpc-server`、`dsh-acp` 是另外两个应答者，都先判归属
（`ownsAgent` / `ownedRecord`）。

本套件在这张图里的位置：

- **审批**：`dsh-interaction-gate` 以 `{prepend:true}` 注册应答者，但**只在工作区被路由到 IM 时接管**
  （命中 `im.approvals`，或根本没有声明映射 = P1 行为）；未命中时一律 `next()`，把审批交还原生面。
  这是一切的前提：一个对**所有**请求 `prepend` 的插件会抢走 desktop / web TUI / 终端的 UI。
  `im.approvalVia=only` 是例外——它承诺"IM 或无人决定"，所以未命中时返回 `unavailable` 而不回落。
- **自由文本提问**：`interaction_ask` 走本套件自己的通道注册表（`chat-interaction` = IM，本地通道 = TUI）。
  我们**不**占用 `user-questions`：它的 `callId` 必须对应一次真实的 `ask_user_question` 调用，
  拿它承载插件自己的提问等于伪造一次从未发生的工具调用。有一条源码扫描用例钉住"零引用"。
- **新增一个面**：为它写一个通道适配器并加进 `im.channels` 顺序，调用方不用改。当前具名的面：
  `im`（chat-interaction 通道）与 `host-approval`（原生审批面：终端 / desktop / web TUI）。

### 5.28 门禁授权内核：一个入口 + 两种面 + 五个互不混淆的结果

5.27 说的是"审批的问答可以从哪些面进来"；这一节说的是**门禁怎么用它**。此前每个门禁各写一遍，
于是同一个"这里必须由人决定"在三处有不同语义：`spec_approve` 有自己的富审阅卡片并在最后回落到
宿主接缝；`standards_check` 与 `deploy_run` 直接问宿主接缝。这带来两个实际故障：

1. 宿主会话策略 `policy=never` 时，`dsh-user-approval` **在派发之前**就返回 `rejected`——只认接缝的
   门禁于是"静默拒绝"了一件根本没人被问到的事；
2. 拒绝 / 取消 / 无人应答被合并成一句"人工审批未通过（拒绝/取消/无审批通道）"，事后无法区分。

所以授权语义收敛到 `dsh-eng-core` 的 `requestGateApproval()`（`gate-approval/`：`decide.ts` 是唯一入口，
`types.ts` / `words.ts` / `policy.ts` / `text.ts` / `verdict.ts` 分别承载词表、策略读取、文案与裁决），两种呈现面：

- **`rich`**（富审阅）：需要看到甚至修改材料才能决定的场景（`spec_approve`）。面适配器由**调用方**提供：
  nvim-tui 扩展卡片（`via: 'tui-card'`）或 `userQuestions` 的 `plan-review`（`via: 'tui-approval'`）。
  内核**不会**把富审阅降级成只能点允许/拒绝的浮窗——那等于"盲批"，这正是 ADR 0001 否决的方案。
- **`binary`**（二元裁决）：只需要允许/拒绝的场景（基线放宽、部署、依赖批准）。先问**套件通道**
  （IM 卡片，`via: 'im'`），只有在"连问都问不了"（卡片没发出去）时才退回**宿主接缝**
  （`via: 'host-seam'`）。卡片已发出后超时 = 无人决定，绝不再问第二个面。

四条硬语义：

- **永不自动通过**：内核里没有 `auto` 分支；没有可用面就是 `no-answerer`，不可读的回复、
  抛错的适配器、未知的决定词一律 fail closed。`policy=never` 不阻止内核请人（它只影响宿主接缝哪一步）。
- **五个结果互不混淆**：`allowed-once` / `rejected` / `cancelled` / `no-answerer` /
  `rejected-by-host-policy`，每个都有一句独立文案（`describeGateApproval()`），调用方**不得**再合并。
  `rejected-by-host-policy` 只在"接缝返回 rejected **且**读到了 `policy=never`"时出现——读不到策略时
  仍是普通 `rejected`（不猜）。
- **批准绑定材料版本**：富审阅请求必须带被展示材料的 `digest`；批准时重读不一致 → `rejected` +
  `digest-mismatch`（"重新送审"）。`spec_approve` 把该摘要写进 mandate（`specDigest`）。
- **授权来源可审计**：结果带 `by` / `via` / `hostPolicy`；`spec-gate` 的 mandate 记录 `via`（哪张面）与
  `hostPolicy`（批准时的宿主策略，只记录、不参与判定），并把 `via` 映射回 `approvalStrength` 认识的
  强度词（`tui-card→tui`、`tui-approval→questions`、`host-seam→seam`、`im→im`），因此强度规则不变。

IM 面如何被发现：`dsh-interaction-gate` 导出 `imApprovalSurface(ctx, cwd) → { available, chatId?, reason }`，
只读 `interaction` 服务的 IM 报告与通道列表（通道必须 `canAsk`，即实现了 `wait()`）。
它**不影响** `im.approvalVia=off|fallback|only`：那三个值决定的仍然只是"本插件是否接管宿主的
`approval/request` 瀑布"，与"IM 卡片能不能承载一次门禁批准"是两件事。各门禁不 import 别的插件，
而是按结构读 `ctx.get('interaction')`（与 doctor 一样）。

### 5.29 移除 `approval: "auto"`：门禁批准不能由配置自动放行

`approval` 以前有两个取值：`seam`（走审批接缝问人）与 `auto`（**不问任何人**，直接返回
`allowed-once`，并把 `by: "auto"` 写进 mandate）。后者是一个授权洞，而且它不在 5.28 的内核里：
内核始终没有 `auto` 分支，这个短路分支长在 `spec_approve` 的调用方，绕过了整个 `requestGateApproval()`。
门禁批准是"谁、依据哪一版规则、允许这项工作开展"的授权记录，`auto` 却把**一个配置开关**写成了批准人——
谁改了 `.dsh/spec-gate.json`，谁就能让模型批准自己的规格，"批准人"一栏写的是 `auto` 而不是人。

改动（都在 `dsh-spec-gate`）：

- **只有一个取值**：`ApprovalMode` 只剩 `'seam'`；`approvalModeOf()` 是唯一的解析点，`resolveConfig()` 与
  项目级覆盖都走它。配置里写 `"auto"` 时**加载期抛错**并说明原因（改成 `seam`、确保有审批通道、
  历史记录仍可读），不再静默批准，也不再静默忽略——静默忽略会让人以为配置生效了。
- **没有自动批准路径**：`requestApproval()` 里的 `approval === 'auto'` 短路删除。拿到 `allowed-once` 只有
  一条路：经 `requestGateApproval()` 的某个面（nvim-tui 卡片 / `userQuestions` / 宿主接缝 / 套件 IM 卡片）
  真的得到答复，且决定绑定**被展示材料**的摘要（`digest`）。
- **历史记录照读**：`approvalStrength({ automatic })` 那条规则保留的是历史语义——旧 mandate 里的
  `by: "auto"`（或 `automatic: true`）仍然按"永不 `explicit`"计算，一个都不会因为这次移除而变成 `explicit`。
  `automatic` 现在恒为 `false`，因为它没有能产生 `true` 的来源了。

**迁移**：把 `approval: "auto"` 改成 `approval: "seam"`（或删掉该键，`seam` 是默认值），并确认部署里有一条
能回答的审批面：宿主接缝（`ctx.approval`）、nvim-tui 扩展卡片、`userQuestions` 接缝，或套件 IM 通道。
一个面都没有时的结果是 `no-answerer`（失败关闭，点明"没有人被问到"），**不是**自动通过。

**测试面**：原先依赖 `auto` 的用例改为 `seam` + 脚本化应答者（夹具的 `host({ approvalOutcome: 'allowed-once' })`），
断言语义与用例数量不变；`dsh-evidence-gate` 测试里那些 `approval: 'auto'` 本就不是它的配置键（被忽略的多余键），
直接删掉即可——断言未动。

### 5.30 一键初始化与 `/suite`：把"配好没有"变成可执行的一步（`dsh-suite-doctor`）

接入一个仓库原本要手工翻 `.dsh/*.json`：质量命令、规范阈值、覆盖率来源、证据检查表各写一份，写错一个键名
（插件不读它）不会有任何报错，只会让门禁看起来"配了"而实际跑默认值。5.13 的 `suite_status` 回答的是
"**运行时**健康吗"，但它**不能替你把配置写出来**，也不检查"项目文件里的键到底会不会生效"。这个版本补上三件事，
并让它们共用同一批函数（人敲的 `/suite` 与模型调的工具不会给出两份结论）：

| 入口 | 类型 | 回答 |
|---|---|---|
| `suite_init({ apply?, force?, only? })` | **工具层**唯一会写文件的入口 | 十份配置**应该**长什么样（默认只打印计划） |
| `suite_config({ plugin? })` | 只读 | 每份配置的**生效来源**（repo / profile / default）与"文件 + 键"级问题 |
| `/suite init\|show\|doctor` | 只读或按 `--apply` 写 | 同上面两个工具 + 配置级体检（文件在不在、规范/基线/关键路径） |
| `/suite set\|unset\|edit` | **人**的改动入口（模型没有对应工具） | 改/删一个顶层键（校验键 → 逐键 diff → 原子写），或在当前 UI 打开配置文件 |

**安全性质是设计出来的，不是提示词约束**：

- **默认 dry-run**：`planSuiteInit` 同时负责"算计划"和"写"——计划与实际写入走同一条遍历，所以 dry-run 打印的
  就是 `apply: true` 会做的事，不存在第二份会分叉的计划逻辑。
- **默认不覆盖**：已存在的文件是 `skip`（报告里带它现有的字节数）。这些 `.json` 属于信任根，一次脚手架运行
  撤销已评审的阈值是最坏的失败方式；`force: true` 是唯一的覆盖路径，且报告里写明 `overwrite`。
- **幂等**：生成内容只取决于描述符与检测到的生态，第二次 apply 全部 `skip`，布局根逐字节不变（用整棵
  `.dsh` 树的内容哈希钉住，而不只是检查计划列出的文件）。
- **`only` 失败关闭**：未知 id / 空数组在写任何文件之前抛错。`only: ["qualty"]` 静默地什么都不做、看起来
  却像"已经处理过"，比报错危险得多。

**十份里为什么有 `standards.json`**：它不是插件配置，而是仓库自己的结构规范。没有它 `standards_check` 会
拒绝运行（插件不替仓库猜阈值），所以只写九份插件配置的脚手架会得到一个"什么都不能门禁"的套件。
`deploy-gate.environments` 则**故意留空**：部署命令只有仓库自己知道，编一个不存在的命令只会让门禁在第一次
运行时失败。`supply-chain-gate.deps.auditCommands` 不同：它按检测到的生态填入**有既定 CLI** 的审计命令（见
5.30.1 的审计表）；java/kotlin/swift 没有这样的 CLI，于是留空并在报告里写明"该生态无标准审计器，需人工补充"——
留空的目的是不编造，不是不说。默认值因此是"保守且可评审的起点"，不是断言。

**为什么模型不能自己写 `.dsh/**`**：`.dsh/` 在信任根里，`dsh-spec-gate` 的写守卫把 `write`/`edit` 关在外面——
否则一个模型可以通过改阈值让自己通过门禁。`suite_init` 是**插件自己的写入口**（工具或命令），它的 dry-run、
不覆盖、幂等与 `only` 校验就是这条边界上的约束；`suite_config` 只读，连缓存都不信任（`loadProjectConfig` 以
`cache: false` 读取），因为"报告昨天的文件"比"什么都不报"更糟。

**来源三分是诚实的，不是装饰**：`repo` = 仓库文件至少有一个允许的键生效；`profile` = 文件存在但没有任何键生效
（JSON 坏了，或全部键被拒绝——profile 的值仍在生效）；`default` = 根本没有仓库文件。插件看不到别的插件的 profile
行，所以它不假装知道"具体是 profile 还是内置默认"——这两者在报告里被明确合并为同一个来源，而不是猜一个。

**跨端命令注册**：`/suite` 通过 `ctx.get('commands')` 拿宿主命令注册表（**可选服务**，不是 `inject`），
`register({ name, description, input: { hint }, handler })`，卸载时用返回的 disposer 注销。它不碰 nvim-tui 的
ExtApi——那是 TUI 专属面；命令注册表是 TUI / desktop / web 共用的宿主契约。宿主没挂载注册表时**不注册、
也不报错**（只是记一条日志），与 `/kb` 的取舍相同：一个最小宿主不应该因为缺一个可选插件而加载失败。

**命令层的人写入口（`/suite set|unset|edit`）**：写操作只由人敲命令发起。`suite_init` / `suite_config` 两个工具
不引用任何写模块（测试里逐字符串钉住），所以模型拿不到"直接改门禁配置"的能力；`set`/`unset` 只挂在命令注册面上。
键判定复用 `inspect.ts` 的 `classifyKey`（与 `suite_config` 报告同一份契约知识，不存在第二份白名单）：未知顶层键
默认拒绝，`--allow-unknown` 才按字面键名写入并给出警告；`enabled`、`askTimeoutMs` 这类宿主键**一律拒绝**
（`--allow-unknown` 不放行）——放宽项目级上限不是拼写问题。值是完整 JSON 片段，按原始文本解析（不做 token 重拼，
字符串里的空格不会被吞掉）；写前逐键打印 `- 旧值` / `+ 新值`，`--dry-run` 只预览、不加锁也不落盘。写盘是
"`<file>.tmp-<random>` + `renameSync`"的原子替换：任一步失败都删除临时文件、原文件字节不变（半写的门禁配置比不改更糟）；
文件本身不是合法 JSON 时**拒绝改写**而不是尽力合并。`edit` 把"当前 UI"当可选能力：有 `nvim-tui` 服务时用它的公开
入口 `require("dsh_tui").open_file_tab(<绝对路径>)`（`/settings edit` 与 `gF` 用的同一个；只暴露 `luaExt.call` 的宿主
走那条），没有（desktop / web / headless）或打开失败时打印绝对路径 + "在你的编辑器里打开它"，**命令仍算成功**：
配置内容没有被改动，界面能不能开标签页不该决定这条命令的成败。

**报告的呈现：浮窗优先，文本兜底（`render-report.ts`）**。宿主把命令结果交给 nvim-tui 的 `app.notice()`，
而 `Feed.appendNotice` 会 `replace(/\s+/g, ' ')` 把它压成一行——体检的十几项检查、配置差异、脚手架计划到了
feed 里只剩一条长行。修法不是再写一份短报告，而是把**同一份**报告布局一次，交给能显示它的那个面：

- **为什么是 `ui.float` 而不是 `ui.card`**：card 渲染进 feed（聊天区）且只保留前 4 个动作，长报告在那里同样会被裁；
  float 是编辑器里的独立缓冲区，多行、可滚动、可复制，正好是"让人读一遍"的场景。
- **一份报告，两个面**：`layoutReport(text)` 产出 `{ title, lines, summary, folded }`，浮窗正文、首行摘要与文本回落
  全部读它，不存在第二份会分叉的文案。首行摘要是"标题 + 报告自己的关键数字"（doctor 的 ok/partial/missing/unknown、
  show 的份数与问题条数、init 的写入/覆盖/跳过、set/unset 的变更键数），由正文**投影**而来。
- **硬指标**：每行 ≤100 个字符（按码点算，emoji 记一个；超长按词换行，无空格的 CJK 长串硬切并缩进续行）、
  段落之间空行（状态行/明细/汇总/下一步各自成段）、正文 ≤24 行；超出折叠为 `…另有 N 行（完整文本见 feed）`，
  此时 feed 里摘要之后附上完整文本——否则这句话就是假的。`help` 固定纯文本：用法是照着敲的，弹窗反而是障碍。
- **命令永不因 UI 失败**：没有 `ctx.get('nvim-tui')`（**可选服务，不 `inject`**）、`capabilities().headless === true`、
  服务没有 `ui.float`/`ui.floatClose`、或 `float()` 抛错，都回落为**原始的完整多行文本**，结果仍是 `success`。
  下一次 `/suite` 先 `floatClose` 上一次的浮窗，避免叠罗汉；关闭失败不算命令失败。
- **诚实的边界**：TUI 的 feed 仍经 `app.notice()`，宿主会把命令结果压成一行，所以"完整文本见 feed"在 TUI 里是
  一条被压平的长行（desktop/web 等保留多行的端才能原样看到）；浮窗是否真的可见由 nvim-tui 决定，本插件能确认的
  只是 `ui.float()` resolve 了。

**诚实的边界**：

- 默认命令是**生态约定**（`go test ./...`、`node --test`、`python -m pytest -q`），不是本仓库的事实；
  脚手架不探测"这个仓库实际怎么跑测试"，所以报告里明确要求复核。
- `/suite doctor` 是**配置级**检查：文件在不在、键会不会生效、规范/基线/关键路径是否就绪。插件是否真的挂载、
  mission 走到哪一步、通道能不能问到人，仍然只有 `suite_status` 能回答。
- 脚手架**不冻结基线**：`standards-baseline.json` 需要人工批准（`standards_check({ accept: true })`），
  所以刚初始化完的仓库在这一项上诚实地是 `partial`，不是 `ok`。
- `suite_init` 只写十份配置，**不写** `.gitignore`、角色文件、approver 名单等宿主工件；那些各有自己的写者
  与批准路径（见 5.24 的单一写者纪律）。

#### 5.30.1 支持的生态与检测优先级（11 种）

`suite_init` 的默认命令、`standards.json` 的阈值、`supply-chain-gate` 的 manifest 清单，都按**检测到的生态**生成。
检测回答两个问题，二者共用同一张规则表与同一个匹配函数（`scaffold-detect.ts` 的 `matchesRule()`；单语言答案与
多生态列表各抄一份迟早会分叉，报告就会引用生成内容没有用到的依据）：

1. **主生态**——按下面这张**固定顺序**查仓库根目录的 manifest，**第一个命中**的胜出。它决定 `quality-gate`、
   `coverage-gate`、`impact-gate`、`standards` 这九份**单生态**文档：一个仓库只有一种跑测试的方式，合并出来的
   命令表描述的是一个不存在的仓库。
2. **仓库里实际有哪些生态**——同一顺序下**全部命中**、去重保序。它们共同决定 `supply-chain-gate` 的 manifests
   并集与审计命令。

两个答案都把"命中哪个文件"作为检测依据打印出来（`suite_init` 的 `语言判定：检测依据：命中 Cargo.toml`）——
"检测为 rust"没有依据，就是一句无法核对的断言，而多生态仓库正是静默选错的地方。

| 优先级 | 生态（`SuiteLanguage`） | 命中依据（根目录） | 覆盖率报告格式 | shell 脚手架：`kind` / `test` / `lint`（`scripts/project-config.sh`） |
|---|---|---|---|---|
| 1 | `ts` | `tsconfig.json`、`tsconfig.base.json` | lcov | **无 `tsconfig` 分支** → 通常命中 `package.json` → `node` |
| 2 | `go` | `go.mod` | go-cover | `go` / `go test ./...` / `go vet ./...` |
| 3 | `rust` | `Cargo.toml` | lcov | `rust` / `cargo test` / `cargo clippy -- -D warnings` |
| 4 | `java` | `pom.xml`、`build.gradle` | **不支持（jacoco）→ 留空** | `jvm` / `mvn test`（pom）或 `./gradlew test`（gradle） / `mvn -q -DskipTests verify` 或 `./gradlew detekt` |
| 5 | `kotlin` | `build.gradle.kts` | **不支持（jacoco/kover）→ 留空** | `jvm` / `./gradlew test` / `./gradlew detekt` |
| 6 | `csharp` | `*.sln`、`*.csproj` | cobertura | `dotnet` / `dotnet test` / `dotnet format --verify-no-changes` |
| 7 | `php` | `composer.json` | **不支持（clover）→ 留空** | `php` / `vendor/bin/phpunit` / `vendor/bin/phpcs` |
| 8 | `ruby` | `Gemfile`、`*.gemspec` | lcov（`simplecov-lcov`） | `ruby` / `bundle exec rspec` / `bundle exec rubocop` |
| 9 | `swift` | `Package.swift` | lcov（`llvm-cov export`） | `swift` / `swift test` / `swiftlint` |
| 10 | `py` | `pyproject.toml`、`setup.py`、`requirements.txt` | lcov | `python` / `pytest -q` / `ruff check .`（**仅** `pyproject.toml` 含 ruff，否则无） |
| 11 | `js` | `package.json` | lcov | `node` / `npm test` / `npm run lint`（`pnpm-lock.yaml`→`pnpm`、`yarn.lock`→`yarn test` 无 lint） |
| — | `ts`（默认） | 都没有命中 | lcov | `unknown` / **空**（`--print` 以 exit 3 报告"未识别"） / 空 |

顺序是规格的一部分，不是实现细节：`tsconfig.json` 与 `go.mod` 并存必须得到 `ts`；`Cargo.toml` 与 `package.json`
并存必须得到 `rust`；`pom.xml` 与 `build.gradle.kts` 并存得到 `java`（Java 在 Kotlin 之前），只带
`build.gradle.kts` 才是 Kotlin。`*.sln`/`*.csproj`/`*.gemspec` 用扩展名匹配（目录项按名字排序，两次运行同一答案），
目录同名的不算命中。全部没有命中时返回 `ts`，并明确写"没有找到任何已知 manifest，按约定默认 ts"——默认值不等于检测结果。
`detectLanguageInfo()` 因此返回三样东西：`language`（主生态，语义与多生态支持之前一致）、`languages`（全部命中，
去重保序；**一个都没命中时是空数组**——默认值是默认值，不是检测证据）、`matches`（每个命中的生态及其 manifest）。

**供应链门禁按全部生态生成（`scaffold-audit.ts` + `scaffold-content.ts` 的 `supplyChainDeps()`）**：
`supply-chain-gate.json` 的 `deps.manifests` 是**已检测全部生态**的 manifest 并集（按上表顺序、按名字去重；
单生态仓库因此与改动前逐字一致），`deps.auditCommands` 是各生态**既定**的审计 CLI（同一字符串只写一次，
`ts`+`js` 共用 `npm audit --json`）。`suite_init` 的 dry-run 与 apply 输出都带一段 `语言与供应链：`，逐条列出
检测到的生态（含命中文件与它贡献的 manifests）、manifests 并集、生成的审计命令（标注由哪个生态贡献）以及被
跳过的生态与原因——**不静默省略**：

| 生态 | 生成的 `deps.auditCommands` | 说明 |
|---|---|---|
| `ts` / `js` | `npm audit --json` | 两个生态共用，一条命令只写一次 |
| `go` | `govulncheck ./...` | |
| `py` | `pip-audit -f json` | |
| `rust` | `cargo audit --json` | |
| `ruby` | `bundler-audit check` | |
| `php` | `composer audit --format=json` | |
| `csharp` | `dotnet list package --vulnerable --include-transitive` | |
| `java` / `kotlin` / `swift` | **不生成** | 没有既定审计 CLI：报告写明"该生态无标准审计器，需人工补充"，由人按仓库实际工具填 `deps.auditCommands` |

**不为不存在的 CLI 编造命令**与覆盖率格式是同一条规则：空着并说明理由，比写一条第一次运行就必然失败的命令好
（空列表在供应链门禁里意味着依赖漏洞最多 WARN，所以报告必须让人看见并知道怎么补——这是"不编造"和"不说"的区别）。
审计命令是**生态约定的调用方式**，不是本仓库的事实：与其余默认值一样，装好工具、按仓库实际情况复核后再当门禁用。
一组固定的期望值（11 种生态各自的 manifests/命令、`go`+`py` 与 `ts`+`rust` 的并集、`ts`+`js` 的去重、空仓库的
默认、java/kotlin/swift 的跳过原因）由 `packages/dsh-suite-doctor/test/suite-init-supply-chain.test.ts` 逐字钉住。

**shell 脚手架（`scripts/project-config.sh --print`）是第二份清单，优先级与上表不同**：它按 `composer.json` →
`Gemfile` → `mix.exs` → `Package.swift` → `build.gradle(.kts)` → `pom.xml` → `Cargo.toml` → `go.mod` →
`pyproject.toml`/`pytest.ini`/`tox.ini`/`tests/` → `pnpm-lock.yaml` → `yarn.lock` → `package.json` → `CMakeLists.txt` →
`*.csproj`/`*.sln` → `Makefile`（有 `test:` 目标）查文件，**没有 `tsconfig.json` 分支**（TS 仓库通常因 `package.json`
命中 `node`）。它的 kind 比 `SuiteLanguage` 多三种（`elixir`、`cpp`、`make`）：上表回答"用哪套语言阈值与默认命令"，
shell 的 kind 回答"该跑什么命令"，两者服务于不同的问题，不强行对齐。`detect_lint()` 跟着**同一个** `$KIND` 分支
（不再自己重查一遍文件，否则"是什么生态"与"lint 是什么"迟早各说各话），规则是"有约定 linter 才给"：`cpp`（C/C++
的 clang-tidy 要项目自己配）与 `make` 明确留空、报告显示 `(无)`；`--lint` 显式给出时永远优先。没有约定却编一条命令，
只会让每次生成的门禁都挂着一个必然失败的 lint。

**两张表由测试钉住，而不是靠注释**：`dsh-eng-core` 的 `suggestCommands()` 是同一张清单的 TypeScript 副本
（`scanWorkspace` 用它给"建议命令"，可原样写进 `.dsh/quality-gate.json`）。`packages/dsh-eng-core/test/test-commands.test.ts`
对每个 `detect()` 分支各建一个 fixture，两侧各跑一遍并断言 **kind 相同 / lint 文本逐字相同 / test 命令被识别成同一个
runner**，不一致时错误信息里点出 manifest 名；同一个测试还钉住 `tsconfig.json` 两侧都"未识别"（shell `--print` exit 3）、
`cpp` 不产出 lint 项，以及 `*.gemspec`/`*.sln` 这类后缀 manifest 落到哪个生态。

**默认命令（每种生态的起点，需要人复核）**：

| 生态 | `test`（必填） | `lint`（不阻断） | `impact` 模板 | 覆盖率命令 → 报告 |
|---|---|---|---|---|
| ts | `node --test` | `npx tsc --noEmit` | `node --test {files}` | `npx c8 --reporter=lcov npm test` → `coverage/lcov.info` |
| js | `npm test` | `npm run lint` | `node --test {files}` | 同上 |
| go | `go test ./...` | `go vet ./...` | `go test {files}` | `go test ./... -coverprofile=coverage/cover.out` → `coverage/cover.out`（go-cover） |
| py | `python -m pytest -q` | `python -m ruff check .` | `python -m pytest {files}` | `python -m pytest -q --cov --cov-report=lcov:coverage/lcov.info` → lcov |
| rust | `cargo test` | `cargo clippy -- -D warnings` | `cargo test {files}` | `cargo llvm-cov --lcov --output-path coverage/lcov.info` → lcov |
| java | `mvn -q test` | `mvn -q -DskipTests verify` | `mvn -q -Dtest={files} test` | **留空** |
| kotlin | `gradle test` | `gradle detekt` | `gradle test --tests {files}` | **留空** |
| csharp | `dotnet test` | `dotnet format --verify-no-changes` | `dotnet test --filter {files}` | `dotnet test --collect:"XPlat Code Coverage"` → `coverage/coverage.cobertura.xml`（cobertura） |
| php | `vendor/bin/phpunit` | `vendor/bin/phpcs` | `vendor/bin/phpunit {files}` | **留空** |
| ruby | `bundle exec rspec` | `bundle exec rubocop` | `bundle exec rspec {files}` | `bundle exec rspec` + `simplecov-lcov` → `coverage/lcov.info` |
| swift | `swift test` | `swiftlint` | `swift test --filter {files}` | `swift test --enable-code-coverage` + `llvm-cov export` → lcov |

**覆盖率格式的硬限制**：覆盖率门禁只解析 `lcov`、`cobertura`、`go-cover`、`istanbul-json`。Java/Kotlin 的 jacoco
（XML/CSV）与 PHP 的 clover 不在其中，所以这三种生态的 `coverageCommand` 与 `reportFile` **写成空字符串**：
空值在覆盖率门禁里就是"未配置"（拒绝执行），而指向一份解析不了的文件只会让门禁看起来"配了"却什么都门禁不了。
`thresholds.total: 70` 仍然写进文件（期望值本身是有意义的），`suite_init` 的输出里逐条打印原因，并说明出路：
先接入能产出 lcov/cobertura 的工具（例如 jacoco → cobertura 转换器、PHPUnit 的 cobertura 报告），再把两个键填上。
Ruby 的覆盖率命令就是"跑测试"：报告由 `simplecov-lcov` 在 `spec_helper` 里产出，仓库需要自己启用它。

**生态代码 ↔ 结构度量的语言码**：`standards.json` 的 `languages` 键用的是 `dsh-eng-core` 在
`FileMetrics.language` 里报告的代码（`python` 而不是 `py`，`csharp` 而不是 `c#`）。键写错不会报错——度量只是
找不到该语言的阈值，于是"规则写了却什么都不门禁"。脚手架按上表的代码生成（Python 的键因此是 `python`），
阈值分组与 `docs/ARCHITECTURE.md` §5.7 的度量实现一致：花括号类沿用 ts 的 300/60，Ruby/Python 参照 py 的 400/60。

**测量侧的对应能力**（`dsh-eng-core`）：`.rs`/`.java`/`.kt`/`.kts`/`.cs`/`.php`/`.swift` 走既有的花括号词法，
`.rb` 走 `end` 关键字匹配（`def/class/module/if/unless/while/until/case/begin/do` 计数、`end` 收尾、修饰符形式
`x if y` 不开块、`do |x|` 同行算一次开、Ruby 3 的 `def f = expr` 不占 `end`）。Rust 的 `'a` 生命周期不会被当成
字符串开头（否则参数表会被当成字符串吞掉，函数直接消失）。`scanWorkspace` 对这批新语言只统计"有多少文件"，
**不**用 TS 的正则去猜符号——数量是诚实的证据，猜出来的符号不是。

### 5.31 写保护的两道防线：命令建模 + 信任根运行时兜底

`spec-gate` 的 shell 分析器原来只按**操作数位置**判断写入（`cp` 的最后一个参数、`chmod` 的除第一个之外），
于是七类"操作数不是一个位置参数"的命令能直接穿过去：`tar -x -C .dsh/engineering-suite -f a.tar`（解包进信任根）、
`xargs -I{} cp {} .dsh/…`（写谁由下游命令决定）、`git apply`（写谁在补丁里）、`rsync`（目标是最后一个操作数）、
`unzip -d DIR`、`mv -t DIR`、`install -t DIR`。等价的 `cat >> .dsh/…` 一直会被拒绝，这就是一个"写法决定门禁"的洞。

**第一道：命令建模（`src/shell-tools.ts` / `src/shell-git.ts`）**。建模命中后返回 `handled`，调用方**不再**猜
操作数（否则 `mv -t DIR src` 会只看见 source）。每类命令都产出与既有结构一致的 `targets`；解析不了就是
`undecidable`（fail closed），不是"没有目标 = 安全"：

| 命令 | 目标 | 不可判定（失败关闭）的情形 |
|---|---|---|
| `tar` | `-x`/`--extract` → `-C DIR`（缺省 `.`）；`-c/-r/-u` → `-f FILE` | 模式无法识别；创建/追加却没有 `-f` |
| `xargs` | 把下游命令**递归**再分析一遍（`-I/-n/-P/...` 的值会被跳过） | 下游命令位置是变量/展开（`$CMD`、`sh -c "$RUN"`）；占位符落在写入目标上（`cp a {}`）；嵌套过深 |
| `git apply` | 补丁里 `+++`/`---` 的路径；`--directory DIR` 或全局 `git -C DIR` 会加前缀 | 补丁内容不可见（来自文件/网络）且没有 `--directory`/`-C` |
| `rsync` | 最后一个非选项操作数（跳过 `-e/--exclude/...` 的值） | 目标是远端（`host:path`、`rsync://`）；操作数不足 |
| `unzip` | `-d DIR`（缺省 `.`） | `-d` 缺少目录参数 |
| `mv` | 目标目录 / 目标名，以及每个 source（移动会移除它） | 源/目标数量不足 |
| `install` | `-t DIR`、`-d` 的目录、或最后一个操作数 | 源/目标数量不足；`-d` 没有目录 |

顺带修掉一个同类洞：`git -C dir checkout` 以前被读成子命令 `-C`（不在写子命令集合里）而放行，现在全局选项会被
跳过，子命令才参与判定。`tar`/`xargs` 等建模还需要**保留引号**：分段从原始命令文本切片，而不是把 token 重新
用空格拼回去（否则 `xargs sh -c "cp …"` 的载荷会在建模前就被拆散）。

**第二道：信任根运行时兜底（`src/trust-root-watch.ts`）**。静态分析永远是网不是证明——命令可以拼成分析器不认识的
形状，插件不知道的工具也能写 `.dsh/**`。兜底不依赖命令写法：**信任根只能通过套件自己的工具变化**。实现直接复用
`dsh-eng-core` 的 `policyFingerprint`（与 mission mandate 的 `policyVersion` 同一个函数、同一组排除规则：运行时目录与
`*.jsonl` 不参与），因此"门禁的信任根视图"和"兜底的视图"不可能分叉。

- 事件：`ctx.on('tools/result')`（同时注册 `tool/result` 拼写；宿主没有该事件时不注册、不报错）。
- 纯函数：`fingerprint(cwd)`、`classifyTool(name)`（未知工具一律算 foreign——漏列会**大声**报违规，反方向会静默放行）、
  `evaluate(before, after, toolName)` → `none` / `refresh` / `violation`。
- 套件工具（`spec_*` / `quality_gate_run` / `evidence_record` / `adr_record` / `standards_check` / `suite_init` /
  `suite_config` 等）造成的合法变化：刷新基线，不告警。
- 非套件工具造成的变化：向 `<布局根>/state/trust-root-violations.jsonl` 追加一行（运行时目录，可写），通过
  `ctx.get('interaction')` 发一条 warn 通知（可选服务，缺失时只记日志），并置**粘性** `breached`；之后 `guard()` 对
  写类操作返回"信任根在套件之外被修改，需重新审批 mission"——读操作不受影响。
- 解除：进程重启，或**新 mission 审批成功**（`spec_approve` 的结果里出现"规格已审批"）。基线在每次工具完成的
  观察点刷新，所以一次违规不会让后续变化变成永久盲区；违规的"before"由 guard 在每次调用前种子化（`ensureBaseline`），
  第一个外来写入也有真实的比较基准。

**诚实的边界**：指纹只覆盖策略文件（`.json` 与 `roles/**`），不是 `.dsh/**` 的每个字节——mission 状态、审计、
`*.jsonl` 台账、拆分派发的任务检出 `worktrees/` 是运行时数据，按设计不参与（清单见 §5.19）；静态建模覆盖的是
这七类命令的常见形态，其它形态仍是 `undecidable`（在
`strict` 策略下拒绝、`targets` 策略下是已文档化的盲区）；兜底依赖"套件工具名单"完整，新增套件工具必须加进
`SUITE_TOOLS`（或通过 `suiteTools` 配置补充），否则它的合法写入会被当成越权。

### 5.32 shell 正列表模式（`shellPolicy: 'allowlist'`）：从"看到写就拦"到"只放行点名的"

`targets`/`strict` 都在回答"这条命令写了什么"：前者把看不清的放过去（已文档化的盲区），后者把看不清的拒掉。
`allowlist` 换一个方向提问——"这条命令是不是我们评审过的入口"：**不在名单上就一律不执行**，与它可能写什么无关。
这样，分析器没建模过的命令形状（拼接、包装脚本、未来才出现的工具）不再是绕过路径，而是默认被拒。

**语义**（`src/shell-allowlist.ts`）：

- 逐段解析：按分析器同一组分隔符（`|`、`||`、`&&`、`;`、换行）切分，**任意一段**不命中即拒绝——
  `git status && rsync …` 里前半段合法不能救后半段。
- 首个程序按 **basename** 比较（`/bin/ls` 与 `ls` 等价）；条目可以带更多 token 做**按位置的前缀**匹配：
  `git status` 命中 `git status --porcelain`，`bash scripts/*.sh` 的最后一个 token 是 glob
  （`*` 不跨路径段、`**` 跨），`bash scripts/` 这种以 `/` 结尾的条目按路径前缀匹配。条目永远不消费参数里
  的引号：`tokenize` 复用 `shell-lex.ts`，analyzer 与 allowlist 不会对"什么是一个 token"有两种看法。
- **命令替换逃不掉**：`$(…)`、反引号与进程替换（`<(…)`/`>(…)`）里的命令不在 token 序列里，命中条目也不放行，
  理由写明"无法静态确认实际运行什么"（fail closed）。找不到命令参数的 shell 调用沿用既有的 fail-closed 拒绝。
- 命中之后**既有的目标/边界/信任根检查照常执行**：`echo x > .dsh/…` 即使 `echo` 被追加进名单，
  仍会被信任根拦下；`touch outside.ts` 仍会被文件边界拦下。
- 拒绝文案（`src/guard-messages.ts`）给出：哪一段、首个程序、**最接近的条目**（只按前缀，接近≠命中）、
  如何在项目级追加 `shellAllowlist`、以及"改用 write/read/grep 等工具而不是 shell"的建议。

**默认值与权限边界**：默认策略仍然是 `targets`（新取值不改变既有行为）；默认名单是一组只读命令加已评审的
脚本入口（`ls`/`cat`/`head`/`tail`/`wc`/`rg`/`grep`/`find`/`git status`/`git diff`/`git log`/`git show`/
`node --test`/`tsc`/`bash scripts/*.sh`）。**如何开启**：在 profile 的 `dsh-spec-gate` 配置里写
`{ "shellPolicy": "allowlist" }`（需要更多入口时同时给 `shellAllowlist`）；仓库只能在自己的
`.dsh/spec-gate.json` 里**追加**条目，不能切模式。**`shellPolicy` 由宿主决定**：项目级只能在不放宽宿主值的前提下取
`targets`/`strict`，不能自行切到 `allowlist`，也不能设成 `off` 把检查关掉；**`shellAllowlist` 可以项目级追加**
（宿主条目 ∪ 项目条目，项目删不掉宿主的条目）。

**风险**：追加条目 = 扩大可执行面。命中条目的命令不再经过正列表这道闸，所以一条过宽的条目
（`bash`、`node`、`python3`）等于把该程序的所有用法都放行，只剩目标/边界检查兜底。默认名单里的 `find`
（`-delete`/`-exec`）与 `node --test`（测试会写产物）同理——它们在名单里是**已评审的决定**，不是"只读命令"的同义词。

### 5.33 阶段角色从"声明"变"约束"：委派记录 + 写守卫 + advance 门禁

`implement` 阶段声明 `role: developer`，但在这一版之前那只是**声明**：orchestrator 把它写进
`stages/implement.json` 和阶段提示词，`dsh-role-guard` 负责 `team_delegate` 时按角色给工具白名单，
而**没有任何门禁检查"这段实现到底是不是由 developer 子会话做的"**。结果是主会话可以直接改实现，
所有门禁照样全绿——职责分离形同虚设（真实发生过多次）。这一版把三处缺口补成同一条事实链：

```
team_delegate 成功（role-guard）────────────┐
autoDispatch → service.bind()（role-guard）─┴→ <布局根>/state/delegations.jsonl 追加一行（去重）
                                                 ↑ 读
spec-gate 写守卫（implement 阶段） ──────────────┘ 只有该 mission/stage/role 的子会话可写；主会话被拒
orchestrator advance（离开 implement）──────────┘ 没有该记录就不结算阶段（默认拒绝，可配 warn）
```

**委派记录**（`dsh-eng-core/delegations.ts`，`state/delegations.jsonl`）：append-only JSONL，一行是
`{ missionId, role, childSessionId, stage, at }`。`missionId`/`stage` 取调用方会话绑定的 mission 与
`mission.stage`，`childSessionId` 是 `team_delegate` 拿到的子会话 id。写入发生在**子代理结果被 await
之前**，所以子代理开始写文件时记录已在盘上。坏尾行（崩溃截断）读取时跳过；下一次追加会先补换行，
不会把新行粘到垃圾行上（`appendJsonl` 的既有语义）。**记录失败不阻断委派**：宿主已经授权的派发不该
因为磁盘问题失败，工具结果里会出现 `warning: 未能写入委派记录…`，同时记日志——"这个阶段没有委派
记录"这个事实仍然可见（下一次写守卫/advance 会据此拒绝）。

**两条派发路径、一个写者**：`team_delegate` 是模型面对的路径；`autoDispatch`（§5.6，默认关闭）不走
工具，而是由 orchestrator 调 role-guard service 的 `bind()` 把子代理直接创建出来。`bind()` 在**成功
写入角色绑定之后**追加委派记录：mission 从传入 `agent` 的绑定 mission 解析（`resolveForAgent`），
stage 取 `mission.stage`，`role` 与 `childSessionId` 用入参 —— 与 `team_delegate` 完全相同的一行。
解析不到 mission → **不写行、不报错**（没有可比对的对象）；写失败 → **只告警，不阻断派发**
（`bind()` 仍返回绑定，技能白名单照常生效；日志里留下"该阶段没有委派记录"）。两条路径共用
`appendDelegationOnce`：同一 `missionId + stage + role + childSessionId` 已存在时不追加（`at` 不是
去重键 —— 它描述写入时刻，不描述是哪次委派），因此重复 bind / 重复 `team_delegate` 不会在台账里
留下噪声行。orchestrator 侧的派发顺序（先起子代理、再 `bind` 写记录、最后子代理工作）没有改变。

**去重是跨进程原子的**（`packages/dsh-eng-core/src/file-lock.ts` + `delegations.ts`）：上一版承认"读台账 →
判重 → 追加"不是原子的（两个进程同时进入就会各写一行）。现在这三步整段跑在 `<ledger>.lock` **目录锁**里：

- **锁是目录**：`mkdir` 成功即持有，`EEXIST` 即被占用——创建与"已存在"是同一个原子操作。锁文件需要
  `O_EXCL` 加一次写入，两个东西会对不上；一个目录不会。锁目录与台账同目录（`delegationLockDir`），布局
  移动不会出现"锁一个目录、写另一个文件"。
- **获取**：固定上限 40 次、总预算 1.5s，10ms 起每次 ×1.5、100ms 封顶的退避。临界区只有"读一次 + 追加
  一行"，等得更久只可能是持有者已经死了，不是慢。
- **过期接管**：锁目录 mtime 超过 10s（`DIR_LOCK_STALE_MS`）视为**过期锁**——**先告警、再尝试 `rmdir`**。
  删不掉就**放弃接管**（绝不递归删除一个可能是活着的持有者的锁），继续等到预算用尽。这不是礼貌问题：
  强行删掉一个活锁会让两个写者同时进入临界区。
- **读在锁内**：判重读台账发生在拿到锁之后。锁外读到的台账，可能在追加之前已经被另一个写者改过——那样
  "读-判重-追加"就只是把竞态窗口挪了个位置，没有消除。
- **释放**：`finally` 里的 `rmdir`，失败只 `logger.warn`（写已经完成；此时抛错会把一次成功的追加报成失败）。
  异常路径不残留锁是硬约束，测试用"台账路径是个目录"让追加必然抛 `EISDIR` 来验证。
- **降级**：拿不到锁（活着的持有者占满预算，或过期锁不可删除）→ **不加锁直接追加**，返回值是
  `{ file, appended: true, deduped: false, warning }` 并同时 `logger.warn`（`team_delegate` 把它作为
  `warning:` 行带回工具结果）。判据是"重复对每个读者都是同一次委派，丢一行却是角色门禁看不见的一次
  派发"：**宁可重复，不可缺失**。`appendDelegation`（总是追加的版本）语义不变，两条路径共用同一次
  `appendFileSync` 与补换行（`appendJsonl`），所以降级也不会把行粘到崩溃截断的尾行上。

测试：`packages/dsh-eng-core/test/delegations.test.ts` 新增 6 条——10 个**真子进程**（`spawn`，各报 pid）
并发写同一元组只留 1 行（TC-1571）、10 个并发写不同元组不丢行（TC-1572）、锁被占用时降级追加且返回值与
日志都告警（TC-1573）、过期锁被接管并释放（TC-1574）、追加抛错仍释放锁（TC-1575）、过期但**删不掉**的锁
（非空目录 → `ENOTEMPTY`）不被强删、放弃接管并降级（AC-001 的"仍失败则放弃接管"）。TC-1571 是**非空测试**：
把 `dist/file-lock.js` 的锁获取改成恒失败（变异）后它从 1 行变成 10 行并失败。

**写守卫**（`packages/dsh-spec-gate/src/stage-roles.ts`）：在"mission 存在、规格已审批、mandate 成立"
之后、文件边界之前判定，且**不受 `enforceBoundaries: false` 影响**（"目标在我自己的边界里"不是主会话
自己动手的理由）：

- 只看 `mission.stage` 对应阶段工件里的 `role`（`stageRoleOf`）；没声明角色的阶段行为完全不变；
- 只有 `delegations.jsonl` 里存在 `missionId + stage + role + childSessionId(= 调用的 session id)`
  的调用者才放行；其它一律拒绝，文案给出当前阶段、需要的角色、`team_delegate({ role: '<role>', … })`
  的完整调用形状、以及委派记录的位置；
- **读操作从不经过这里**（守卫只对 write-class / 可归属写入的 shell 调用生效）；
- 没有绑定 mission、或 ledger 读不到 → 前者行为不变，后者按"没有委派"处理（fail closed；同一句
  拒绝文案，评审者可用同一事实复核）。

**advance 门禁**（`packages/dsh-orchestrator/src/stage-role.ts`）：`advance` 在**阶段门禁通过、
后继阶段可进入之后、写 settled 工件之前**检查"该 mission/stage/role 是否有一条委派记录"。缺失时：

- 默认 `stageRoleDelegation: 'reject'`：返回拒绝，**不写 settled 工件、mission.stage 不动**，重试免费；
- `stageRoleDelegation: 'warn'`：照常推进，但结果里以 `⚠️` 段落写明"按 warn 放行"与下一次该怎么做；
- 未知取值回落 `'reject'` 并把问题写进配置 `issues`（未知值不放宽门禁）；
- 门禁失败回退（`onFail`）**不**受这条规则约束：失败回退不是"结算成功"，不应被委派要求拦住。

**失败的文案**是给模型看的（模型是唯一能修的人）：拒绝文本固定包含 `team_delegate({ role: '<role>',
… })`、当前阶段、允许的角色与记录文件路径。测试（`packages/dsh-*/test/`）覆盖：记录落盘（TC-1550）、
已委派子会话可写（TC-1551）、主会话被拒且文案含 `team_delegate`（TC-1553）、非角色阶段不受影响
（TC-1556）、advance 缺记录被拒（TC-1554）、`warn` 仅告警（TC-1555）；service `bind()` 侧另覆盖
写入（TC-1561）、重复 bind/两条路径去重（TC-1563）、无绑定 mission 不写（TC-1564）、台账不可写只告警
（TC-1565），以及**装配真实 role-guard 的 autoDispatch 端到端用例**（TC-1562：进入角色阶段后 `advance`
直接通过，测试里没有手工补记录）。既有 orchestrator 测试里经过 `implement` 的用例各自**制造一条委派
记录**来满足前置条件（规则没有为测试放宽）。

**已知边界（诚实说明）**：① 委派记录由 role-guard 统一写入：`team_delegate` 与 `autoDispatch`
（orchestrator → service `bind()`）都会追加，同一子会话在同一阶段只有一行（`appendDelegationOnce`
在目录锁内去重；锁不可用时它降级为"可能重复一行"并告警，**不会**丢行——见上面的降级语义）；
「自动派发会被角色门禁拦住」这条旧边界已消除。② 记录是运行时状态，不是授权：它只回答"这个
阶段派过谁"，不改变任何角色的工具白名单。③ 手工调用 `subagent`/官方 teammate 派发不会被记录，因此
也不能满足角色阶段——这是"必须用 `team_delegate`"这条规则的落点，不是遗漏。
④ 这条规则只在"阶段声明了角色"时说话：审批后 mission 还停在 `spec-clarify` 的情况由 §5.37 的
写守卫阶段规则兜住（它不依赖角色），两处合起来才是"代码只在实现阶段被写"。

### 5.34 flaky 的判定顺序：先抓名字，再分单独/并发，再修

间歇失败最难的不是"修"，而是**下一次失败什么都不留下**：2026-11-12 的全量 verify 有 3 次
偶发非零，前两次能修是因为失败输出里带着用例名（interaction-gate 的 40ms 超时预算、
orchestrator metrics 的只读用例整树快照），第三次在 v0.8.8 发版前失败，输出里连 `✖` 都没有
——没有包名、没有用例名，等于没有证据，只剩"再跑一次"这种安慰。所以顺序是固定的三步，
任何一步缺失都不能往下走：

1. **先抓名字**（`scripts/flaky-hunt.sh`）：重复运行验收命令，把每次运行的完整输出落到
   `$TMPDIR/flaky-hunt-<stamp>/run-<i>.log`（**不进仓库**，日志目录落在仓库内会被拒绝），
   失败时提取失败包 `==> <pkg> (exit N)`（`test-all.sh --quiet` 的形状）与失败用例
   `✖ <用例名>`（node:test；没有时回落到 TAP 的 `not ok`），失败阶段行也一并记下。
   日志里两者都没有时，脚本打印日志开头并明说"没有可识别的失败包/用例名"——**不猜**。
2. **再分单独/并发**：对每个失败包单独 `node --test packages/<pkg>/test/*.test.ts` 再跑 3 次。
   - **0/3 失败 → 单独不复现**：失败只发生在"全量一起跑"时，指向并发/资源竞争（共享状态、
     实时钟、异步窗口、全局进程搜索、端口或临时目录竞争）。修法是消除共享，不是把超时调大。
   - **≥1/3 失败 → 单独复现**：这是稳定失败（或至少与并发无关），先按普通 bug 修。
3. **再修**：只改失败用例或被它污染的模块；修完该包连跑 3 次、全量 verify 连跑 2 次全绿
   才算收敛（规格 AC-003）。不能当场修的，给出可执行方案与判据，不静默留坑。

**"未复现"是采样结论，不是存在性结论**：3 次全绿时脚本写"未复现 + 采样次数"，并明确
"采样次数不足以排除低频失败"。把"未复现"读成"没有 flake"，就会在下一次失败时重新回到
"什么都没有留下"的状态。

**默认命令的边界**：`verify.sh --quiet` 在失败时只回显 test-all 转录的前 8 KiB；如果日志里
连包名都找不到，用 `--command 'bash scripts/test-all.sh --quiet'` 拿完整转录（`✖` 行更可能
在切片之外）。脚本的日志目录**默认保留**并打印路径，`--keep` 只是把"保留"写成显式——删除
失败日志的决定不该由一个"取证"脚本替人做。退出码：全绿 0、任一次失败 1、参数错误 2
（`--runs 0` 属于参数错误：0 次采样不是通过）。

### 5.35 适配 dsh 0.2.2-rc.2：两个真实接缝、一处新能力、以及"确实没变"的清单

2026-11-12 把 `@deepseek-ai/dsh-{tools,user-questions,user-approval,subagent,agent,commands}@0.2.2-rc.2`
从 npm 拉进仓库内临时目录解包（`docs/rc2-probe/`，**比对完即删除**：临时解包物不进仓库），与本机安装的
`0.2.2-rc.1` 逐文件 diff。**证据是包内 `.d.ts` / 构建产物的原文**，不是猜测；下表的顺序就是
"新增 → 变更 → 未变"。

| 接缝 | rc.1 | rc.2 | 结论 |
|---|---|---|---|
| `tools.guard` | `ToolGuard` 返回 `string`（拒绝理由）或 `undefined`；`checkGuards()` 同 | 返回值放宽为 `string`、`ToolGuardDenial { reason, info?: ToolErrorInfo }` 或 `undefined`；`checkGuards()` 同步放宽 | **新增（向后兼容）**：返回值被放宽。我们所有守卫返回 `string`，仍合法 → 无需改动 |
| tool 失败结果的 `ToolErrorInfo` | 无 | error result 增加可选 `info?: ToolErrorInfo`（"structured error identity"） | **新增（可选）**：本套件不消费该字段（`grep ToolErrorInfo` = 0）→ 无影响 |
| `approval/request`（`dsh-user-approval`） | — | `lib/**` 与 rc.1 的 diff **只有 `.map` 文件** | **经核对无影响**：公开接缝逐字未变，审批接缝仍可被子会话调用（A 的回落面依靠这一点） |
| `user-questions/request` | `assertLiveRoot`：`if (!agents.roots().includes(agent)) throw … 'DELEGATED_CALLER'`（运行时"被别的 live agent 拥有"） | `if (agent.session.header.origin === 'subagent') throw … 'DELEGATED_CALLER'`（持久化的 origin） | **变更（语义）**：被委派子会话在 rc.2 上**确定**问不到人 → A 适配 |
| `subagents`（`SubagentActivationSpec`） | `{ provider, label, request: Omit<SubagentStartRequest, …>, signal, delivery }`（**嵌套**，Omit 掉 `label`/`signal`） | `interface SubagentActivationSpec extends Omit<SubagentStartRequest, …>`（**平铺**，另有 `name?`/`childId?`） | **变更（形状）**：rc.1 只读 `spec.request`、rc.2 只读顶层字段 → C 适配（一个对象同时携带两种形状） |
| `subagents` 其余类型 | `ActivationObserver`（`observer`）、`pool`、`ownedChildren`、`announced` | `ActivationObserver` 移除；`pool` 移到树根；新增 `SubagentRunId`、`runId/name/root/ancestors/path`，`announced → accepted` | **经核对无影响**：`grep ActivationObserver\|SubagentRunId\|ownedChildren\|namesOf` = 0 命中（`startActivation` 的签名本身未变） |
| `dsh-agent` 运行时所有权 | `enter(agent, owner)`、`isOwnedBy(id, owner)` | `enter(agent)`；`isOwnedBy` 移除；其余 diff 是注释 | **经核对无影响**：`grep isOwnedBy\|enter(` = 0 命中。这正是 user-questions 改用 `origin` 的原因（运行时所有权被删了） |
| `commands` | — | 只有 `typert.*`/`.map` 差异 | **经核对无影响**：命令注册的公开面未变 |
| `session.append`（数组形式"双载"） | 数组逐条提交/发布 | 数组**全部提交后**按序发布 | **经核对无影响**：本套件不写 session 事件（`session.append` = 0 命中） |
| `interrupt_agent` 默认关闭、`BundleInfo.update` | — | 二者都是 0.2.2 的既有项，rc.2 调了默认值/形状 | **经核对无影响**：`grep interrupt_agent\|BundleInfo` = 0 命中 |

**A. 被委派子会话的 `spec_approve`：跳过注定被拒的 user-questions**（`packages/dsh-spec-gate/src/review-questions.ts`）。
rc.1 的拒绝依据是运行时所有权（`agents.roots()`），rc.2 换成持久化的 `session.header.origin === 'subagent'`：
对"被 `team_delegate` 派出去的子会话"两版都会拒（`DELEGATED_CALLER`），但 rc.2 是**确定**拒绝，且拒绝
发生在 `ask()` 里——面板从未渲染，日志只剩一句"通道不可用"，读起来像宿主坏了。所以发问前先用**我们自己的
委派台账**（`<layout>/state/delegations.jsonl`，`dsh-role-guard` 在 `team_delegate`/autodispatch 成功后写）
判断"当前会话是不是这个 mission 派出的子会话"：命中就**不发卡**，改走 nvim-tui 卡片 → 宿主 `approval/request`
（这两个面都没有子会话限制）；若一个面都没有，落回门禁内核的 `no-answerer`，并在错误里点名"被委派子会话
+ rc.2 的 `DELEGATED_CALLER`"。`reviewChannel=questions` 是"只走这条路"的配置，跳过时不静默降级，而是
明确拒绝（`no-answerer` 措辞 + 改法）。台账之外还看 `origin`：role-guard 写台账失败只告警不阻断派发，
那时"行缺失"不代表"没委派"。用户可见文案（节选）：

> 规格审批未进行（no-answerer）：…… 是被委派的子会话：0.2.2-rc.2 的 user-questions 对这类调用直接抛
> DELEGATED_CALLER（子会话没有人类应答者），问出去只会是一张没人看得到的卡片。reviewChannel=questions
> 要求走这条通道，本套件不会静默降级。下一步（任选其一）：把 spec-gate 的 reviewChannel 改回 auto……

打回理由的追问（`askWhatToChange`）走同一条规则：同一张注定被拒的卡不发。日志行
`questions 通道跳过：委派台账里 mission X 的子会话 Y（developer@implement）……` 是该路径的可复核证据。

**B. 采用新能力：`ToolContextUnavailableError`**（`packages/dsh-eng-core/src/context-error.ts`，子路径
`dsh-eng-core/context-error`）。rc.2 用 `ToolContextUnavailableError`（`extends HarnessError`，
`code = 'TOOL_CONTEXT_UNAVAILABLE'`）表示"工具调用缺少上下文"——**不是模型能靠改参数修正的错误**；分类走
`code`/`name`，不解析消息。选择理由：本套件恰好有一批"缺少工作区/调用方/服务"的拒绝点，它们此前一律抛
普通 `Error`，宿主只能当成参数错误；改用这个类之后，rc.2 能正确归类，而 rc.1 行为不变。回落策略：
`probeToolContextUnavailableErrorHost()` 用动态 `import('@deepseek-ai/dsh-tools')` 取宿主导出的类（模块
被 import 时启动一次、不阻塞、失败不抛）；取不到（rc.1 没有该导出，或独立安装下 peer 不可解析）就构造
同名同 `code` 的 `Error`。**不静态 import 的理由**：eng-core 的入口对 `@deepseek-ai/*` 零运行时依赖，这是
"换一个兼容 harness 构建也能加载"的前提；动态 import 让它保持"可选增强"。已改用的三处：
`dsh-spec-gate`/`dsh-suite-doctor` 的 `declaredCwdOf`（缺 `session.header.cwd`）、`dsh-evidence-gate` 的
`noWorkspaceError()`；消息逐字保留，另有测试断言 `name === 'ToolContextUnavailableError'` 与
`code === 'TOOL_CONTEXT_UNAVAILABLE'`（`dsh-suite-doctor`/`dsh-evidence-gate` 直接调用导出的拒绝构造器，
`dsh-spec-gate` 通过端到端用例断言消息）。

**C. 同一处形状变更的第二个受害者：`startActivation` 的 spec**（`packages/dsh-eng-core/src/delegation.ts`）。
这一条**容易漏掉**：`subagents` 的类型 diff 看着只是内部重排（`ActivationObserver` 移除、`pool` 移到树根），
但 `SubagentActivationSpec` 本身也变了——rc.1 的 `startActivation` 只读
`spec.request.parent/prompt/agentPreset`（`assertSubagentMaxDepth(spec.request.maxDepth)`），rc.2 的同一行
代码读的是 `spec.parent.id` / `spec.prompt` / `spec.agentPreset` / `spec.maxDepth`。只发嵌套形状时 rc.2 会
在 `spec.parent.id` 上抛 TypeError，**所有**派发（role-guard 的角色、orchestrator 的阶段自动派发、
impact 的复核子会话、spec_bootstrap 的草稿子代理）都会挂。修法是一个对象同时携带两种形状：
`request: { …request, agentPreset }` + 顶层 `…request, agentPreset`——两版各读自己认识的键、忽略另一个，
不需要运行时版本探测。测试里有一个"只读顶层字段、读不到就断言失败"的 rc.2 假宿主钉住这条。

**诚实边界**：按规格的负面约束，不升级/不改动本机安装的宿主，因此**没有在真 rc.2 上跑过全量 verify**。
rc.2 的三条路径由两类证据支撑：① 上面表格里的包内原文；② 在 rc.1 上模拟 rc.2 读取规则的测试（扁平 spec 的
假宿主、`origin=subagent` 的子会话、`hostClass` 注入的 loader seam）。真机验证应作为升级 rc.2 的第一步，
届时重点看：`team_delegate` 的派发行、被委派子会话调用 `spec_approve` 的日志/结果、以及三处拒绝点在宿主
结果面板里的分类。

### 5.36 入站附件：由 chat-interaction 落地，套件只消费路径

上游 `dsh-chat-interaction` **0.3.8**（2026-11-17）修掉了"入站消息只有文本"：观察者
（`onInbound`）与 agent 提示词拿到的是**已经落地成本地文件**的同一个 `InboundMessage`：

| 字段 | 含义 |
|------|------|
| `imagePaths?: string[]` | 图片的本地绝对路径（用 `read_image` 读），语义未变 |
| `imageErrors?: string[]` | 单张图片下载失败的原因，消息照常投递 |
| `files?: InboundFile[]` | 非图片附件（PDF / 文档 / 压缩包 / 语音…），每项 `{ path, name?, mime?, size?, kind? }` |
| `fileErrors?: string[]` | 文件下载失败原因；**失败不会让消息丢失** |

落盘位置：`<cwd>/.dsh/chat-interaction/<channel>-media/`（本仓库已加进 `.gitignore`，二进制附件
不进版本库、也不产生未跟踪噪音）。提示词里对应 `文件: <本地路径>` 与 `文件名:` 两行。

**这对套件意味着什么**：`dsh-interaction-gate` 的 IM 适配层**不订阅入站**（它只发送卡片、等待
`onAnswer`/`onAnswerIgnored`），所以附件链路不在套件里——套件要做的只有两件：① 消费方（agent）
用 `read_image`/`read` 读 `imagePaths`/`files[].path`；② 别把媒体目录当成信任根噪音（已忽略）。

**已作废的绕行做法**：0.3.8 之前入站附件不会自动下发，只能拿 `message_id` 去调
`GET /open-apis/im/v1/messages/{id}` + `/resources/{file_key}` 自取。**该做法不再需要**；
只有在 `fileErrors` 出现（例如机器人缺 `im:resource` 权限）时才需要回到 API 层排查。

**实测边界**：附件落地**不会**让 `policyVersion` 变化（`.dsh/chat-interaction/**` 不参与信任根
指纹），所以收到附件不会把在飞 mission 的 mandate 判定为过期。

### 5.37 审批之后必须真的进入 implement：服务推进 + 写守卫的阶段规则

§5.33 让"阶段角色"变成了约束，但那条约束只在 mission **正处于声明了角色的阶段**时才生效。
兄弟项目 che-card-repo 上真实发生过：agent 审批完规格后直接改代码——`spec_approve` 只记录审批、
**不推进阶段**，mission 还停在 `spec-clarify`，于是角色规则"按设计"不管，门禁全绿。这一节把
"审批完就能写代码"这条路堵死，分两半：

**A. `dsh-orchestrator` 提供可选服务 `orchestrator.enterImplement(missionId, cwd?)`**

- 注册方式：`ctx.provide('orchestrator', service)`（**provide 而非 inject**：没有消费者、或运行时
  没有 `provide` 都不算错误；插件卸载时同时撤掉服务）。
- 推进方式：**复用 `orchestrate` 的 `advance` 代码路径**（`runOrchestrate({ action: 'advance' })`），
  不在这里重写阶段机——入口门禁、插件探测、尝试预算、角色委派检查全部是既有的那一套。
- 循环：每次只结算 **一个** 阶段，然后重读 mission 记录；下一轮再检查新进入阶段的入口门禁。
  默认流水线从 `spec-clarify` 到 `implement` 需要 3 次结算，硬上限 4 步（多了只报错，不跳级）。
- 停下条件与文案：当前阶段的入口门禁不满足 → `{ ok: false, stage: '<当前阶段>', message: '<缺什么 + 修复>' }`；
  推进被其它原因拒绝（插件未挂载 / 熔断 / 尝试上限）→ 把 `advance` 报告的第一段作为原因；
  mission 没有 stage（从未进入流水线）→ 明确说"先 orchestrate start"，**不猜**一个阶段去结算。
- **不派发**：服务不接 `dispatch`（`autoDispatch` 只在普通 `advance` 时生效）。到达 implement 后由
  调用方用 `team_delegate` 派发；否则"审批成功"会顺手花掉一次子代理预算。
- 失败是结果不是异常：服务内部 try/catch 把任何错误变成 `ok: false`（`spec_approve` 侧还会再兜一层）。

**B. `spec_approve` 成功后 best-effort 调用**

顺序是：审批写入 → 渲染规格工件 → 调用 `ctx.get('orchestrator')?.enterImplement(mission.id, mission.cwd)`
→ 在返回文本里追加一句。成功：`已进入 implement：请用 team_delegate({ role: 'developer', … }) 派发实现`；
没推进：`停在 <stage>：<原因>`。**服务不存在、形状不对、抛错都只记日志**——审批早在调用之前就
已经生效，不能让一个可选服务把"已批准"变成"报错"。（`cwd` 作为第二个参数传入是因为可选服务的
调用方是另一个插件、没有自己的会话可读；省略时服务回落到 `process.cwd()`，与 `orchestrate` 工具一致。）

**C. 写守卫新增一条独立于角色的规则**（`packages/dsh-spec-gate/src/code-writes.ts`）

在"mission 存在、规格已审批、mandate 成立"之后、角色规则与文件边界之前判定，且**不受
`enforceBoundaries: false` 影响**：mission 已审批、实现阶段还没开始、而写入目标是**代码路径** → 拒绝。
文案含当前阶段、目标路径、`先 orchestrate advance 到 implement`、`team_delegate({ role: 'developer' })`。

| 路径 | 判定 | 原因 |
|------|------|------|
| `.dsh/**`、`docs/**`、`*.md`、`CHANGELOG*`、`LICENSE*`、`README*` | 文档/台账 | 不受此规则影响（否则小改动无法交付） |
| `*.json`/`*.yml`/`*.toml`/`*.ini`/`*.txt`/`*.lock`… | 配置 | 同上；`packages/**` 下的 `package.json` 也是配置 |
| `*.ts`/`*.tsx`/`*.js`/`*.mjs`/`*.cjs`/`*.go`/`*.py`/`*.rs`/`*.java`/`*.kt`/`*.cs`/`*.php`/`*.rb`/`*.swift` | 代码 | 源码扩展名 |
| 路径段含 `packages`/`src`/`app`/`lib`/`tests` | 代码 | 源码目录 |
| 其它 | 不判定 | 交给既有规则 |

"实现阶段已经开始"只认**durable facts**（orchestrator 写入 mission 记录的事实）：阶段是 `implement`
或标准流水线中 `implement` 之后的阶段（`quality-verify`/`delivery`）；或 `mission.status` 已经是
`implementing`/`verified`/`delivered`；或 mission 已用过 `developer` 角色（自定义流水线的等价阶段）。
后两条是为了不把**改名/自定义的流水线**推进死循环（否则每次写代码都被要求 advance 到一个不存在的阶段）。

两条刻意的兼容边界，都是既有契约的落点：① `mission.stage` 缺失（纯 `dsh-spec-gate` 部署、或
mission 从未进入流水线）→ 这条规则不判定，"已审批"就足以放行（`spec-gate.test.ts` 的既有断言）；
② `implement` 之后的标准阶段不受影响（`stage-role-guard.test.ts` TC-1556：非角色阶段的代码写入照常
按文件边界判定）。未审批 mission 的"尚未审批"拒绝**先于**这条规则（文案不变）。

**D. 测试与可复核证据**

- `packages/dsh-orchestrator/test/enter-implement.test.ts`：服务形状（provide/dispose）、入口门禁满足 →
  逐级到 implement（4 个阶段工件、`mission.stage=implement`、状态 `implementing`）、测试设计缺失 →
  停在 `test-design-review` 且说明缺 `testDesign`、规格未审批 → 停在 `spec-approve`、从未进入流水线 →
  提示 `orchestrate start`、未知 mission → 结果而非异常。
- `packages/dsh-spec-gate/test/approval-advance.test.ts`：审批后调用服务（missionId + mission.cwd）、
  服务抛错不影响审批成功、服务返回不可推进时文本含 `停在 <stage>：<原因>`、`spec-clarify` 写 `src/a.ts`
  被拒且文案含 `orchestrate advance`/`team_delegate`、写 `docs/a.md`/`CHANGELOG.md`/`package.json`/
  `packages/x/package.json` 放行、`implement` 阶段有委派记录时写代码放行、未审批时保持"尚未审批"文案。
- 两包 `node --test test/*.test.ts` 全绿（spec-gate 202、orchestrator 113），`tsc --noEmit` 通过，
  `bash scripts/standards-check.sh --quiet` 无新增/恶化违规。

### 5.38 拆分真的会派发：`runSplitPlan` 的顺序、写入模型与"部分 scope 不是交付依据"

§5.37 之后 P1 的所有零件都在（`models.json`、三道校验、门槛、人工审核、worktree 库、返工率、导入器），
但**没有生产调用点**：`grep` 一遍 `saveSplitPlan|createTaskWorktree|importTaskEvidence|computeRework`
在 `packages/*/src` 里一处调用都没有，全在测试里。这一节补的是最后一块——把"已审核的 plan"变成工作，
以及由此产生的三条写入/证据规则。

**A. 流水线与接线**

```
spec-clarify → test-design-review → spec-approve → split → split-review → implement → quality-verify → delivery
                                                    ↑         ↑            ↑
                                        planner 落 plan   人工审核      runner 派发（本节）
```

`implement` 阶段入口（`gate.kind === 'split-reviewed'`）在**派发**环节调用 `runSplitPlan`。三个前提缺一
不可：本仓库的拆分开关**生效**（项目 `models.json` 的 `split.enabled` 决定，profile 只作缺省，见 §5.38.5）、
磁盘上有 plan、且该 plan 的摘要**仍等于**人工审核记录的摘要。`not-worth-splitting`
与 `too-large` 走原 plain implement（不建 worktree、不派 worker）；未审核/摘要不一致/依赖有环**拒绝派发**
并写入 `split/run.json`（state=`refused`）。三条刻意的选择：

- **不依赖 `autoDispatch.enabled`**：`split.enabled` 本身就是"这个仓库要派 worker"的决定；再叠一道默认关闭的
  开关，会让整个 P1 在默认配置下永远不派发（"接好了但从来不会跑"）。普通阶段的自动派发语义不变。
- **派发不结算**：`implement` 仍是 `entered`，退出仍要过它自己的门禁；`dispatchLines` 的"派发不结算本阶段"
  一行对拆分派发同样成立。
- **失败是结果不是异常**：没有 `ctx.subagents`、没有 role-guard、provider 不支持 preset，都在
  **建 worktree 之前**被拒绝（`state=refused`），不会留下半个任务。

**B. 顺序与并发：`parallelGroups` 是上限，不是日程表**

| 规则 | 实现 | 为什么 |
|------|------|--------|
| `dependsOn` 拓扑排序 | 组级 Kahn（任务级环单独检测并点名） | plan 里组的书写顺序可能与依赖相反；按书写顺序跑会启动一个依赖未完成的子任务 |
| 组间串行 | `for (group of ordered)` | 组是"这一批可以同时跑"的声明，跨组并行会把上限变成建议 |
| 组内并行受 `maxParallel` 限制 | 按 `maxParallel` 切块，块内 `Promise.all`、块间串行 | 上限来自 `models.json`（`split.maxParallel`），调用方可再调低；`1` = 退化串行 |
| 依赖未完成不得启动 | **每次派发前**再断言一次（`unmetDeps`） | 调度器正确不等于派发正确：断言放在真正启动前，测试能钉住"依赖失败后后续任务零启动" |
| 依赖失败/阻塞 | 后续子任务记 `blocked`，不启动 | 让"没做完"可见，而不是靠超时或空 commit 混过去 |

**C. 每个子任务：一个 worktree、一个 worker、一个带前缀的 commit**

1. `createTaskWorktree` 在 `<root>/worktrees/<missionId>/<taskId>` 建分支 `split/<missionId>/<taskId>`
   （该目录已 gitignore；命令只会出现在主树的 `git worktree list` 里）。
2. worker 用 **`worker` 角色**派发（`packages/dsh-role-guard/roles/worker.md`：可写、无门禁工具、
   `skills: []`），preset id `orchestrator:worker`，`orchestrate` 从子作用域结构性剔除（与阶段派发共用
   `withoutOrchestrate`）。
3. **`cwd` 落在 worktree 上**：派发接缝新增 `SubagentStartRequest.cwd`（rc.1 读 `spec.request`、rc.2 读顶层）。
   不传 `cwd` 时 worker 继承父会话目录，它的本地 `.dsh/…/evidence.jsonl` 会直接写进**主 mission 的台账**——
   这正是 AC-007 说的"污染主树"，而且是很自然的一步错。测试同时断言两种形状都有 `cwd`。
4. **模型类是可选覆盖**（`models.json` 的 `worker`/`planner` 段，不靠角色文件里的字面量）：配了就用，
   **没配就省略 `model`/`provider` 走宿主默认**——任务照常派发，`run.json` 的 `tasks[].modelNote` 与
   run 级 `modelNotes` 记一句「worker 模型未配置，使用宿主默认」，缺模型**不计入返工率**（返工率只由真
   失败/冲突/超时产生）。正常用 `worker` 段；返工率（需要重做的子任务 ÷ 已开始子任务）超过
   `quality.maxReworkRatio` 后，**后续**子任务改走 `planner` 段并告警（AC-011，不中止）；`planner` 未配时
   降级到已配置的 `worker`（否则宿主默认），`split/rework.json` 的 `route.note` 与告警行写明
   「无法升级到 planner：未配置，继续使用 …」。
5. commit 标题必须以 `<taskId>:` 开头；runner 在合并/记录前校验的是**本任务新增的提交**（`base..HEAD` 的差集，
   见本节 G），基线提交的标题不参与判定；不符则记 `acceptance-failed`，并把新提交的标题原样写进
   `problems`（"fail closed，不尽力而为"）。

**D. 写入模型：worker 只写自己 worktree 里的台账，主 mission 只由导入器写**

```
worktree/.dsh/missions/<id>/evidence.jsonl     ← worker 写（本地、worktree 内）
        │  merge（runner，--no-ff；失败 → git merge --abort + merge-conflict）
        ▼
main/.dsh/missions/<id>/evidence.jsonl         ← importTaskEvidence 写（唯一写者）
main/.dsh/missions/<id>/evidence-sources.jsonl ← 来源映射 taskId/worktree/branch/commit
main/.dsh/missions/<id>/split/run.json         ← runner 写（每个任务 state/commit/imported/cleanedUp）
main/.dsh/missions/<id>/split/rework.json      ← 返工率与阈值（AC-011）
```

- **必须先合并再导入**：导入器用 `git merge-base --is-ancestor` 逐条核验，未合并的 commit 一律拒绝。所以
  runner 在导入前把每个已完成任务的**分支**合并进主树（`--no-ff`，合并提交本身就是"这一支落地"的记录）。
  失败时 `git merge --abort` 收尾并把该任务记 `merge-conflict`——把冲突标记和 `MERGE_HEAD` 留在主树里，
  会毒化之后每一次合并与每一次"干净树"检查。
- **导入先于清理**：`cleanupTaskWorktree` 自己会先扫"还有没有未导入的本地 evidence"，有就**拒绝并打印待
  导入清单**（AC-009）。没有待导入时 `git worktree remove` 失败也不会退化成删目录。
- **runner 不写的东西**：mission.json、`gates/*.json`、回执。它只写 `split/run.json`、`split/rework.json`
  与一条 `manual` 证据（返工率告警，AC-011 要求写进拆分报告）。
- **导入的拒绝是一批全拒**：任一行的 shape/归属/合并状态不合格，整批不写并在 `problems` 里点名——
  部分落地会让"这批证据过没过"无法从台账重建。

**E. 交付权威：部分 scope 的门禁永不构成交付依据（AC-010）**

worker 在自己的 worktree 里跑的门禁是**部分 scope**：它只看到那一个分支，没看到合并后的主树。
所以 `run.json` 的 `ok` 只说明"子任务都完成且证据都导入了"，**不是**交付。交付仍是：
合并后的主树完整跑一次质量门禁 → 回执由 lead 在整体通过后签发。runner 的返回值与报告文案都不含
"已交付"字样，`run.json` 里也没有任何回执/gate 记录字段——这是结构性的，不靠措辞。

**F. 测试与可复核证据**

- `packages/dsh-orchestrator/test/split-runner.test.ts`（12 例，真实 git 夹具 + 可控假 `subagents`）：
  同组两 worker 在第一个完成前都已 `startActivation`；`maxParallel=1` 只启动一个；plan 把依赖组的顺序写反
  仍先跑依赖；依赖失败后**后续任务零启动**且记 `blocked`；返工率 0.5 时第二个任务收到
  `deepseek-reasoner`（`rework.json` 同时记录 0.5 / 0.3）；缺 `<taskId>:` 前缀被点名；未审核 / 有环 /
  自依赖 / 摘要不一致四种拒绝且 `worktrees/` 目录都没被创建；成功流程 `imported=2`、两个 worktree 都被清理、
  `run.json` 每个任务 `state/commit` 齐全。
- `packages/dsh-orchestrator/test/split-dispatch.test.ts`（2 例，真实 `orchestrate advance`）：从
  `split-review` 批准后进入 `implement`，两个 `startActivation` 收到两个 worktree 路径与 `deepseek-chat`，
  `orchestrator:worker` preset 已注册，假的子代理不产 commit → 两个任务记 `failed`，mission 仍停在
  `implement`（派发不结算）；不值得拆的 plan 一个 worker 都不派、也不写 `run.json`。
- `packages/dsh-eng-core/test/delegation.test.ts` 补 1 例：`cwd` 在 rc.1/rc.2 两种形状都在，不传时不存在。

**诚实边界**

- 本节的测试用**假 `subagents`**（真的 worktree、真的 git、真的导入器，假的是 agent 进程）：它证明的是
  调度、模型路由、commit 契约与写入模型，不证明"真 worker 会写出合格的 commit"。
- 合并是 runner 做的（AC-008 要求"合并后导入"），但**主树完整门禁与回执仍是 lead 的**；本节的接线
  只覆盖到"派发 + 收尾记录"。
- 子任务失败在**这一节交付时**不会自动重试：`attempts` 记 1，下一轮从 `split` 重新拆分/审核（返工率会把它
  记进去）。§5.38.2 的 P3 把它改成**有界重试**（`split.maxAttempts`，用尽记 `needs-resplit`）。
- plan.json 的生产写入路径在本轮之前只有"调用方把 planner 的 JSON 落盘"（`saveSplitPlan` 只有测试在用）；
  §5.38.1 的 `split_plan` 补上了这个缺口，runner/门禁/导入器仍只按**磁盘上的 plan 与摘要**工作。

### 5.38.1 P2：plan 入口、prepare、超时、status、report（把 P1 的库变成可用的一步）

P1 交付后 `grep` 仍能看到三个"只有测试在调"的缺口：没有任何工具写 plan、worktree 建好却装不上依赖、
派发超时不可配也没有可读的运行报告。P2 补的正是这五件，且每一件都不改变既有的判定权威。

**A. `split_plan`：校验收口的唯一写入口（AC-001）**

`packages/dsh-orchestrator/src/split-plan-tool.ts` 把"写 plan"从库调用变成工具：

```
读当前 mission 的 spec（AC 是判据）→ validateSplitPlan 三道 → 不合格：拒绝写入并列出 problems
                                                          → 合格：saveSplitPlan 写 split/plan.json 并返回摘要
```

- **三道校验不可绕过**：工具内部调用的就是 `split-plan` 的 `validateSplitPlan`（每任务映射真实 AC /
  同组路径不相交 / AC 全覆盖），没有第二份实现；写入用 `saveSplitPlan`，摘要就是审核记录要引用的那个。
- **摘要变化需 `force`**：已有 plan 且新内容摘要不同时拒绝，并把"改动需要重新审核、审核记录会失效"说清楚。
  审核记录**不被工具改写**（它是历史），失效由"摘要不匹配"在 `split-review` 与 runner 两处确定性判定。
- **默认不并行**：省略 `parallelGroups` 时按任务顺序一组一个（串行），因为"planner 忘了写并行组"不该被理解成
  "这些任务可以同时改同一批文件"。`coverage` 由任务的 `acceptance` 派生，plan 自描述。
- 工具在插件装配时与 `orchestrate` 注册到同一个 sink（一行日志、一次 dispose 同时撤掉两个工具）。

**B. worktree 的依赖与检查范围（AC-002）**

- `prepareTaskWorktree`（`worktree-prepare.ts`，从 `worktree.ts` 再导出）：worktree 里已有 `node_modules`
  就跳过（幂等）；否则先探主树的 `pnpm store path` 并 `pnpm install --prefer-offline --store-dir …`，
  探测失败时用主树 `node_modules/.pnpm-store`，两者都没有就**不带 store 参数**并在 notes 里说明。
  **失败保留目录**：失败的 worktree 可能是这个子任务唯一的证据副本，绝不"清理干净"。
- `runTaskChecks`（`worktree-check.ts`）：把改动路径映射到 `packages/<name>`，取**依赖闭包**并按构建顺序
  调 `scripts/test-all.sh --quiet <pkgs>` 与 `scripts/typecheck-all.sh <pkgs>`；工具链/根配置改动无法收窄时
  才跑全部包并说明原因。**不调** `verify.sh`（含跨包测试与工具自检）与 `standards-check.sh`（全仓扫描）——
  这两条都是仓库级契约，用它们就等于把"只跑受影响包"变成一句假话。

**C. `split.taskTimeoutMs` 与超时的语义（AC-003）**

- 优先级：`models.json` 的 `split.taskTimeoutMs` → 宿主 `autoDispatch.timeoutMs` → 600000。`models.ts` 里该
  字段**没有内建默认值**（否则会钉死超时、切断"跟随宿主"这条链）；非法值点名后忽略。
- 超时不是"失败"的一种模糊说法：`DeadlineError` 与 worker 自己的失败可区分，超时记 `signals: ['timeout']`
  （`rework.ts` 的一等信号），并**保留 worktree 与本地台账**——收尾阶段跳过该任务的 cleanup，日志写明
  "供后续导入/清理"。`withDeadline` 不再把 1ms 抬到 1000ms：超时是部署决定，改它会让"超时真的生效"不可证。

**D. `orchestrate status` 的只读拆分段（AC-004）**

`split-status.ts` 渲染 `## 拆分`：plan 摘要前 12 位、审核状态（approved/rejected/缺失/stale）、
每任务 `id/state/commit 前 8 位/导入条数/cleanedUp`、返工率与是否升级、待导入条数与是否可清理。
两条硬性质：**没有 plan 时整段不出现**（旧输出逐字节不变），且状态视图**没有任何写路径**——测试用
`.dsh` 前后快照断言（连 gates/ 目录都不会出现）。

**E. `split/report.json`：只读的每任务成本与质量报表（AC-005）**

与 `run.json` 同时写、来自同一个 book：每任务 `{id, modelClass, model, durationMs, attempts,
reworkReasons[], imported}`，整体 `{rework:{ratio,threshold,escalate}, parallelism:{maxParallel, groups}}`。
`parallelism.groups` 是**调度器实际使用的分组顺序**（不是 plan 文本）；`durationMs` 用 run 自己的时钟
（测试冻结它 → 两次运行字节相同）。报表不被任何门禁、导入器或回执读取——它是投影，不是证据。

**F. 冒烟命令与它的诚实边界（AC-006）**

`scripts/split-smoke.sh` 在 `mktemp -d` 的仓库里跑：写 plan（走 `split_plan` 的校验路径）→ 审核 →
派发 → 导入 → 清理。派发需要真实子代理通道：默认分支**实测拒绝**（`runSplitPlan` 无 `ctx.subagents` 时
`state=refused`）并打印 `SKIP: 没有可用的真实子代理通道` 与"未验证派发"，退出码 0；
`DSH_SMOKE_REAL=1` 时才用真实 `dsh --profile` 会话派发，并以 `split/run.json` 的 `state=ran` 作为
"派发真的发生"的判据（不看 dsh 退出码）。导入/清理在两种分支下都真实执行：默认分支由脚本造一个
"simulated worker"（worktree + commit + 本地 evidence + 合并），走真实导入器与清理器，并在输出里标明。
`scripts/selftest-ops.sh` C22 钉住四条：SKIP 句与"未验证派发"、要求真派发却没有 `dsh` → 非 0、
假 `dsh` 退出 0 但没留下 run.json → 非 0、不认识的开关 → 非 0（拼写错误不能变成跳过）。

**G. 测试**

- `split-plan-tool.test.ts`（13 例）：合格写入与摘要返回、三道校验各自失败（写入文件不存在）、摘要变化拒绝
  （磁盘摘要与目标未变）、`force` 放行并声明旧审核失效、相同内容无需 force、无 mission/无 spec 拒绝、
  默认并行组、注册存在。
- `split-status.test.ts`（10 例）：无 plan 时旧输出不变、完整渲染（摘要/审核/每任务/返工率/待导入）、
  rejected、stale、可清理（剩余未导入 0）、待导入阻止清理、升级标记、**只读快照**、report.json 不被读取。
- `split-runner.test.ts` 追加 5 例：1ms 超时 → 两任务 `failed` + `signals:['timeout']` + worktree 与本地
  文件仍在、worker 自己报"超时"不算 timeout、report 字段与真实并行度/耗时、升级后的 modelClass、
  refused 运行也写 report。
- `split-dispatch.test.ts` 追加 2 例：`models.json` 的 `taskTimeoutMs` 进入派发报告、优先级链与非法回退。
- `worktree-prepare.test.ts`（8 例，真实 git + 假 pnpm）：store 复用、幂等、store 探测失败的两条兜底、
  install 失败保留目录、缺 worktree、无 manifest、清理后不可 prepare。
- `worktree-check.test.ts`（7 例，假脚本）：只含受影响包 + 依赖闭包与顺序、文档改动零命令、工具链改动全包、
  失败透传、缺脚本是问题、缺 worktree 拒绝、纯函数映射。
- `split-workflow.test.ts` 补 `taskTimeoutMs` 的解析/非法值/缺省三态；`rework.test.ts` 补 `timeout` 是已知信号。

**诚实边界（P2）**

- `split_plan` 只做结构与映射校验："这个拆分好不好"仍是审核者的判断。
- `prepareTaskWorktree` 证明的是 pnpm 的调用形状（store/幂等/失败保留），不证明真实 registry 的安装一定成功。
- `report.json` 是投影：删掉它不影响任何判定；反过来，它也不能用来证明"子任务做对了"。
- 冒烟的 `simulated worker` 证明了导入器/清理器的真实行为，但**不证明真 worker 会写出合格 commit**；
  真派发分支需要本机 `dsh` + 在**项目** `models.json` 里打开 `split.enabled` 的仓库，本仓库的验收跑只覆盖 SKIP 与反证。

### 5.38.2 P3：让拆分**可运营**：值不值得、重试有界、崩溃可恢复

P2 之后派发链是完整的，但运营者仍回答不了三个问题：**并行到底划不划算**（`report.json` 有耗时，
没有判定）、**失败能不能有限重试**（P1 的答案是"不重试，下一轮重新拆分"，而"下一轮"没有任何触发点）、
**崩溃后留下的 worktree 谁来收**（`cleanupTaskWorktree` 只在 runner 收尾时被调用，进程死掉就没有调用点）。
这一节补四件：`economics`（含 `tokens=unavailable`）、`split.maxAttempts` + `needs-resplit`、
只读 doctor + 显式的 `split clean --orphans`、以及真机接入文档（`docs/SPLIT-RUNBOOK.md`）。
四件都**不改变交付判定**：不写门禁、不被 `mission_complete` 读取、不放宽任何既有断言。

**A. `economics`：把"划不划算"写成可复核的判定（AC-001）**

`split/report.json` 新增一段（**只在这一段**，P2 的 `tasks[]` 形状逐字段不变——它的 `deepEqual` 断言仍
是钉住 P2 投影的证据）：

```json
"economics": {
  "tasks": [{ "id": "T-001", "durationMs": 100, "prepareMs": 40, "attempts": 1 }],
  "serialEstimateMs": 200, "wallClockMs": 100, "speedup": 2,
  "verdict": "worth-parallel", "reasons": ["墙钟 100ms < 串行估算 200ms 的 90%（180ms）：并行值得", "…"],
  "tokens": { "state": "unavailable", "reason": "宿主 subagent 接缝不暴露 usage" }
}
```

- **`serialEstimateMs` = Σ 各任务 `durationMs`**（含每个任务一次性的 worktree `prepareMs`：串行执行也要付
  这份准备）；**`wallClockMs` = run 开始 → 收尾（合并/导入/清理）结束**。收尾开销只进墙钟、不进估算，
  这正是"并行被开销吃掉"能被看见的原因。
- **判定规则写在一处代码注释里**（`split-run-report.ts` 的 `verdictOf`）：`wall < 0.9×serial` →
  `worth-parallel`；`wall > 1.1×serial` → `slower-than-serial`；其余 → `unknown`。实际执行 < 2 个任务、
  0 个任务、`serial` 为 0、`wall` 为 0 都判 `unknown` 并**在 `reasons` 里写依据**；`speedup` 在没有墙钟时
  是 `null`，不是 0。
- **`tokens` 是固定句，不是数字**：宿主 `dsh-subagent` 的派发结果没有 `usage`/token 字段，所以
  `{ state: 'unavailable', reason: '宿主 subagent 接缝不暴露 usage' }`。从 session 日志猜、按耗时插值、
  写 0，三者都是"没人能核对的数字"，测试直接断言该字段**不含任何数字**。
- `prepareMs` 在 runner 里围绕 `create` 计时（首次也是唯一一次：**重试复用同一个 worktree**，不再计
  prepare）。`finishedAt` 由收尾步骤写入 book，`report.json` 的墙钟因此包含收尾开销。

**B. 有界重试与 `needs-resplit`（AC-002）**

`models.json` 的 `split` 段新增 `maxAttempts`（缺省 1、允许 1..3、非法值**点名**后回退 1）。
没有内建默认值（与 `taskTimeoutMs` 同一理由）：`DEFAULT_MODELS_CONFIG` 里放一个 1，会让每个只声明了
`split` 的项目都多一条"字段回退默认"的噪音行，而行为没变；生效值由 `splitMaxAttempts()` 在使用点解析，
并把手工构造的配置也**夹到上限**（"有界"是安全属性，fail closed 的方向是天花板）。

attempt 循环（`split-run-attempt.ts`）：

| 事实 | 行为 |
|------|------|
| 失败且 `attempts < maxAttempts` | 同一个 worktree 重新派发；`attempts++`；失败的尝试记 `signals`（`acceptance-failed` / `timeout`）→ 计入返工率，即使后来成功 |
| 用尽仍失败 | `state: needs-resplit`；`run.json` 的 run-level `problems` 写出**最后一次尝试**的原因，以及"后继 T-002 一律 blocked" |
| `dependsOn` 后继 | 由调度器的既有断言记 `blocked`，原因里点名"依赖 T-001（需要重新拆分）未完成"——不是"仍在跑" |
| 不可重试的失败 | `worktree` 建不出来 → 仍是 `failed`：重新拆一次不会修好环境错误（模型类没配 `model` **不在此列**，见 B′） |

两条不变式：① **重试从不删除任何东西**——清理仍只在收尾的"导入之后"发生，未导入的行会让清理拒绝
（AC-009 的纪律对重试后的 worktree 一字不改）；② **重试不是"无限跑"**——尝试次数由配置的 1..3 夹住，
测试钉住 `maxAttempts=2` 时同一任务**只有两次** `startActivation`。

**B′. 模型类与审批都不是硬依赖（P4 更正）**

P3 之前的写法把两件"可选覆盖"说成了前提（"任一段没配 `model` 就不派发"、"没有审批通道就 BLOCK"），
读起来像"要跑拆分必须先配模型 + 先接审批"。三条事实：

- **模型 = 可选覆盖，默认宿主默认**：`worker`/`planner` 段没写 `model` 时，派发请求**省略**
  `model`/`provider`（`agentOptionsOf` 本来就是这样），由宿主默认模型执行；`split/run.json` 的
  `tasks[].modelNote`、run 级 `modelNotes`、`split/report.json` 的 `modelNotes` 与派发摘要记同一句
  「worker 模型未配置，使用宿主默认」。缺模型**不再**让任务失败、**不**记 `failed`/`needs-resplit`、
  **不**计入返工率。需要升级而 `planner` 未配时：降级到已配置的 `worker`（否则宿主默认），继续派发，
  `split/rework.json` 的 `route.note` 与告警行写「无法升级到 planner：未配置，继续使用 …」。
- **审批 = 宿主同一条接缝，无额外配置**：`split-review` 通过 `ctx.get('approval')` 问人，与
  `spec_approve` 是**同一条**宿主接缝——跟随当前运行界面（tui / web / desktop），配置了 IM 即走 IM。
  宿主根本没有这个接缝时按名字拒绝（「宿主没有 approval 接缝」），不会自动通过（fail closed）。
- **审批策略 `never` 不是"人工打回"**：宿主审批服务在 `request()` 内部先看本会话策略——`never` 时不派发
  任何提示面，直接返回 `rejected`。那个 `rejected` 与"人按了打回"逐字相同；记进 `reviews.jsonl` 会白耗
  一轮 `maxReworkRounds`，两轮就足以让一份合格计划在**一张卡都没弹过**的情况下降级为 plain implement。
  所以 `split-review` 在提问**之前**用 `approval.effectivePolicy(agent.session)` 读策略（结构性读取，
  该方法在宿主类型里是 private，运行时存在）：`never` → 直接 BLOCK 并说明"提示被禁用、本轮未记录成
  '人工打回'、不计入拆分审核轮数、切到 ask 后重新 advance"（`reviews.jsonl` 一行不写）；读不到
  （服务不暴露 `effectivePolicy` / 无 `agent.session` / 调用抛错 / 返回非字符串）→ 照原逻辑提问，
  只记一条日志——**读不到策略不是拒绝工作的理由**。这是宿主策略，不是套件故障。
- **只有 `split.enabled` 是真开关**：它决定"这个仓库要不要派 worker"（项目 `models.json` 优先，profile 只作缺省）；
  模型、审批通道、`autoDispatch` 都不是拆分能否运行的前提。

**C. 只读 doctor + 显式 clean（AC-003）**

`packages/dsh-eng-core/src/worktree-doctor.ts` 的 `findOrphanWorktrees({ mainTree, missionId })` 把
`worktrees/<missionId>/` 下的**每个目录**对三份事实分类：

| 分类 | 判定 | 含义 |
|------|------|------|
| `needs-import` | 该任务还有未导入主 mission 的本地 evidence | **唯一不能删的一类**：目录是那些行的唯一副本 |
| `safe-to-clean` | `run.json` 记 `done` 且没有待导入 | 证据已落地，只剩目录 |
| `orphan` | `run.json` 无此行，或状态不是 `done`，且没有待导入 | 没有产物解释这个目录（崩溃/未写记录） |

三条性质：**纯读**（没有写路径，测试用 `.dsh` 前后逐字节快照）；**不猜**（`run.json` 缺失或解析失败
→ 全部按 `orphan` 列出 + `problems` 点名文件，绝不把"读不出来"当成"任务完成"）；**不自动删**（doctor 只
给分类与命令）。`orchestrate status` 的 `## 拆分` 段末尾追加一行计数 + 前 5 个目录 + 清理命令，仍是纯读。

`scripts/split-clean.sh --orphans --mission <id>` 是唯一的删除入口，两条硬规则：

1. **默认 dry-run**：打印候选与将要执行的删除，一个目录都不动；`--apply` 才是显式确认（未知参数 exit 2，
   `--mission` 必填——不猜"最近一个 mission"，删错不可撤销）；
2. **"先导入再删"由删除代码本身执行**：只要本 mission 还有任何未导入的本地 evidence，**整批中止**并列出
   待导入清单；逐个删除都走 `cleanupTaskWorktree`（`git worktree remove`，**不带 `--force`**），任一拒绝
   立即中止整批。删目录**不删分支**：commit 仍在 `split/<missionId>/<taskId>` 上。

**D. 度量与恢复为什么结构性不参与交付（AC-005）**

- `report.json`/economics 不被任何门禁、导入器或回执读取（P2 就如此，P3 只加字段）；doctor 与 status 的
  拆分段没有写路径。测试断言：调用 doctor/status 前后 `.dsh` 逐字节不变、`gates/` 目录不出现、
  `report.json` 被手写篡改也不改变 status 的渲染。
- 反过来也成立：**它们也不能用来证明"子任务做对了"**。交付仍是"合并后的主树完整门禁 + lead 的回执"。

**E. 真机接入文档（AC-004）**

`docs/SPLIT-RUNBOOK.md`：项目 `models.json` 的开关样例（A 项目开 / B 项目关两份）、profile 只作缺省的
配置样例、项目 `models.json` 样例（含 `maxAttempts`）、`DSH_SMOKE_REAL=1` 的步骤与判据（**`split/run.json`
的 `state=ran`**，不看 `dsh` 退出码）、无 `dsh` 时 SKIP 的边界与四条反证、以及三条运维命令
（status / `split-clean --orphans` / 看 `report.json`）。本仓库**不代改任何 profile**。

**F. 测试**

- `split-runner.test.ts` 追加 8 例：并行两任务 → `worth-parallel` + `speedup 2.00`；`prepareMs` 按任务计时
  （`[40,40]`，durations `[180,140]`、`speedup 1.78`）；串行 + 合并开销 → `slower-than-serial`（
  `serial 200 / wall 320 / speedup 0.63`）；单任务 → `unknown` 且无并行收益；`tokens` 固定句且**无数字**、
  且不写 gate；`maxAttempts=2` 首次失败第二次成功（同一 worktree、`attempts=2`、计入返工）；两次都失败 →
  恰好两次派发 + `needs-resplit`；重试后的未导入行仍让清理拒绝（worktree 保留）。
- 因 AC-002 重新定义"用尽尝试"，**4 处既有断言**从 `failed` 改为 `needs-resplit`（依赖失败、commit 前缀、
  超时、dispatch 的假子代理不产 commit）：这是行为定义变更，不是放宽——新断言仍然精确相等，并额外断言
  后继 `blocked` 与点名。
- `worktree-doctor.test.ts`（7 例，真 git + 真 worktree）：无 `run.json` 行 → `orphan`（列目录/分支/命令，
  不删除）；有未导入行 → `needs-import`（clean 拒绝并保留目录）；`done` 且无待导入 → `safe-to-clean`
  （真删除成功）；非 worktree 目录 → 删除失败且**目录与文件都在**；纯读快照；`run.json` 损坏 → 点名 + 全
  孤儿；渲染有上限。
- `split-status.test.ts` 追加 1 例（`needs-import` + `orphan` 一起渲染，含清理命令，两个目录都原样保留），
  并把只读快照用例的夹具加上孤儿目录（医生输出也被覆盖）。
- `split-workflow.test.ts` 追加 1 例：`maxAttempts` 的 1..3 / 非法值点名 / 缺省 1 / 上限夹取。
- `scripts/selftest-ops.sh` **C23** 驱动 `split-clean.sh`：dry-run 列候选且一个不删、缺 `--mission` 与
  `--aply` 拼错都 exit 2、`--apply` 真删两个目录、有未导入证据时 dry-run 与 `--apply` 都 exit 1 且目录保留。

**G. 任务提交 = `base..HEAD` 的差集，不是裸 `HEAD`**

真实故障（golang/im 的 `mission-20261120-154004`）：4 个子任务只跑了 T-001 就以 `ok:false` 结束，problem 写
「commit b6d93db78821 的标题 "dsh-memory: project memory: session end" 不带前缀 "T-001:"」。根因不是 worker 写错
了标题，而是 worker **没有产生任何提交**：worktree 的 HEAD 还停在**基线**上，而基线恰好是 dsh-memory 的
session-end 自动提交。旧实现把裸 `head()` 当"任务提交"去校验前缀，于是另一个插件的提交被当成任务证据拒掉，
任务判 `needs-resplit`，T-002/003/004 全 `blocked`。

修的是"这个事实从哪来"，四处一起改：

| 事实 | 旧 | 新 |
|------|----|----|
| 一个任务"做了什么提交" | worktree 的裸 `HEAD`（可能仍是基线） | `git rev-list --count base..HEAD` 的**差集** |
| base 从哪来 | 没有记录 | 建 worktree **之前**读主树 HEAD，写进 `run.json` 的 `tasks[].base`（短哈希），并**显式**作为 `git worktree add` 的起点 |
| `0` 个新提交 | 读 HEAD 标题 → 报"前缀不符" | 直接报「worker 没有产生提交（HEAD 仍是基线 `<base8>`）：无法证明这次任务做过任何事」，**标题一字不读** |
| `≥1` 个新提交 | 只看 HEAD 一个标题 | `git log --format=%s base..HEAD` 逐个看：任一标题以 `<taskId>:` 开头（容忍全角 `：`）即通过；都不匹配才报「本次 N 个新提交里没有一个带 `"<taskId>:"` 前缀（base `<base8>` → HEAD `<head8>`）」并列出前 3 个标题 |

两条不变式：① **基线提交的标题不参与任何判定**——不管它看起来像工具提交（`dsh-memory: …`）还是像任务提交
（`T-001: …`）：`0` 个新提交就是 `0`，用例把这两种形状分别钉住；② **门槛没有放宽**——无提交仍然失败
（`acceptance-failed` → `needs-resplit`），变的只是失败原因那句文案，它现在说的是实际发生的事。base 取自
建 worktree **之前**并显式传给 `git worktree add`，所以判定用的差集有确定起点，主树之后移动也不影响它；
`record.commit` 也只在 `count ≥ 1` 时才写（旧实现会把基线 commit 记成"任务的 commit"）。

测试（`split-runner.test.ts`，真临时 git 仓 + 假 worker）：base 是 `dsh-memory: project memory: session end`
且 worker 未提交 → 报"没有产生提交"且标题一字不出现；base 标题是 `T-001: …`（**看起来像任务提交**）且 worker
未提交 → 仍然报"没有产生提交"（任何读 HEAD 标题的实现都会在这里误判为通过）；有提交且前缀正确 → `done` 且
`run.json` 每任务带 base 短哈希；有提交但无前缀 → 新文案（base → HEAD + 标题列表）精确相等；两个新提交只有
其一有前缀 → 通过。既有"缺前缀"用例的 2 条断言按新语义更新（旧的"commit `<sha12>`…不带前缀"文案不再存在），
**不放宽不删**。

**H. worker 必须提交，runner 只在它忘了时补一次（AC-001/AC-002/AC-003）**

真实故障：golang/im 的 `mission-20261120-165139`，T-001 的 `base=13be61ce`、`commit` 为空，报
「worker 没有产生提交」，T-002..T-005 全 `blocked`。G 修的是**判定**（不再把基线当任务提交），但根因在
**派发**：worker 的 prompt 从未要求它提交——它改了文件、写了本地 evidence，然后就结束了；runner 只看
`base..HEAD`，于是"改了但没提交"与"什么都没做"在产物上无法区分，一个本可以完成的 plan 被判死。

两块一起补，语义相反且都必须留痕：

- **prompt 写死（AC-001）**：`split-worker.ts` 的 `workerPrompt` 第 3 条从"完成时产出一个 commit"改成硬要求：
  在 worktree 里执行 `git add -A && git commit -m "<taskId>: <摘要>"`，并写明**不提交视为未完成**、
  runner 只认 worker 产生的提交、不会替它证明做过事。这一段由测试钉在**派发请求**上
  （`request.prompt[0].text` 同时含 `git add -A && git commit -m "<taskId>:"`、"不提交视为未完成"），
  不是钉在源码字符串上。
- **runner 兜底（AC-002/AC-003）**：`base..HEAD` 为 0 时不再立刻失败，先读 worktree 的
  `git status --porcelain`（`SplitWorktrees.status`）：
  - **有改动** → 以 `<taskId>: <goal>（run 由 runner 代提交）` 提交（`SplitWorktrees.autocommit` =
    `git add -A` + `git commit`，`-c commit.gpgsign=false`，与合并同一口径），**再按新的差集判定**；
    `run.json` 该任务记 `autocommit: true`，同一句话写进它的 `problems` 与 run 级 `warnings`：
    「runner 代提交：…（run.json 的 tasks[].autocommit=true）」。它**不进 `signals`**：返工率仍然回答
    "这个任务被做了几次"，不是"谁补的提交"。
  - **没改动** → 原句不变：「worker 没有产生提交（HEAD 仍是基线 `<base8>`）：无法证明这次任务做过任何事」，
    仍是 `needs-resplit`。兜底**不掩盖**"什么都没做"——这是本轮的负面约束，用**完全相等**的整句断言钉住。
  - **代提交失败**（身份未配置、hook 拒绝、`git` 不在）→ 原样报出 git 的 stderr 并让该任务失败，
    不静默改判，也不伪造一个 commit id。
- **判定与文本都搬进一个模块**：`split-run-autocommit.ts` 持有 `base..HEAD` 判定、前缀规则、三句失败文案、
  代提交 message/note 与 `verifyTaskCommit()`；`split-run-attempt.ts` 只把 verdict 翻译成 attempt 的结果。
  这么做有两个具体原因：`split-run-attempt.ts` 已接近 300 行上限，而 `split-run-types.ts` 的导出面已到 14/15
  （新增类型无法再加）——所以 `status`/`autocommit` 的返回形状在接缝上内联声明，模块依赖保持单向
  （`autocommit → types`、`git → autocommit`），`forbidCycles` 仍是 0。
- **测试（AC-004）**：`split-runner.test.ts` 新增 3 例（真临时 git 仓 + 假 worker）：prompt 三句 + worker
  自提交 → `done` 且 `autocommit` 缺省（TC-2901）；改了不提交 → 兜底提交 `done`，`run.json`
  `autocommit: true`，problems/warnings 同句，提交标题为 `T-001: 做 T-001（run 由 runner 代提交）`，
  主树合并后可读到那个文件（TC-2902/TC-2904）；什么都没改 → 原句精确相等、无 `autocommit`、无新提交
  （主树只多了 T-002 的提交与合并提交）（TC-2903）。既有用例的断言**一条没改**（G 的 4 例与"缺前缀"用例
  仍全部通过），只把测试夹具的 `runRecord()` 类型补上 `autocommit`/`problems` 两个只读字段。
  另：`split-run-autocommit.ts` 里"缺前缀"路径仍然记录 `record.commit`（wrong prefix 是"提交了但标题不合规"，
  `run.json` 必须能点名它），这是 G 的既有断言，重构中一并保持。

**诚实边界（P3）**

- `worth-parallel` 是"这一次运行的墙钟 vs 耗时之和"，不是"下次也划算"的预测；时钟冻结或运行过快时它给
  `unknown`，不是给一个好看的数字。
- `needs-resplit` 只说明"这个 plan 的子任务失败了"；重新拆得好不好仍由审核者判断。
- doctor 只能按产物分类，看不到"没写任何 evidence 的半成品文件"；这一层安全性由 `git worktree remove`
  （无 `--force`）自己提供，而它拒绝时**不会**退化成删目录。
- `split-clean` 不会代替你导入证据；本套件没有独立导入 CLI，待导入目录需要走 runner 收尾或既有导入路径。

审核体验（可读的 `split/plan.md` + 与需求审批同一份只读预览 + TUI 菜单）见 §5.38.3。


### 5.38.3 P5：拆分审核与需求审批同体验（菜单 + 只读预览）

P3 之后"能不能派 worker"是硬门禁，但审核体验与 `spec_approve` 差一截：需求审批在 nvim-tui 里给
`ui.picker` 菜单 + 打开文档的**只读预览**（viewer → panel → float 逐级降级），而拆分审核只有一张宿主
approval 文字卡——计划里有什么、三道校验过没过，审核的人只能从文字里读，也打不开那个被审核的文档。
这一轮把两者拉平，并把预览实现收敛成一份（P5 不改变任何交付判定：不写门禁、不被 `mission_complete`
读取、不放宽既有断言）。

**A. `split/plan.md`：计划的人类可读版本（AC-001）**

`saveSplitPlan`（`dsh-eng-core/src/split-plan-write.ts`）现在一次写两份：

| 文件 | 内容 | 谁读 |
|------|------|------|
| `split/plan.json` | 计划本体；摘要 = 审核绑定的身份 | 门禁、runner、导入器 |
| `split/plan.md` | 标题、摘要、任务表（id/目标/路径/覆盖 AC/依赖）、并行组、自动校验结果（§5.38.4 起为四道）、写入时的审核状态 | 人（TUI 预览打开的就是它） |

- **同一写入点**：不是"再跑一个命令生成文档"。任何写 `plan.json` 的路径都会重写 md；`split_plan` 工具把
  它刚跑的自动校验一并写进去，所以编辑过计划就不可能留下旧文档。
- **审核状态是写入快照**：`review.json` / `reviews.jsonl` 仍是权威，md 明说"审核决定本身不重写本文件，
  下一次写 plan.json 时才重写"。实现上先写 JSON、**再**读审核状态渲染，因此"plan 改了 → 摘要变了 →
  旧审核失效"会如实出现在文档里（`必须重新审核`），不会重复一个已经不适用的批准。
- **没跑校验就如实说**：直接调用库写入（不经 `split_plan`）的 md 写"本次写入未附校验结果"，不伪造通过；
  校验未通过（只有库路径可能）会标 ❌ 并逐条列出问题。

**B. 预览只保留一份：`dsh-eng-core/preview`（AC-003）**

`previewArtifact`、面板/浮窗降级、`q` 关闭的只读 viewer 原本只存在于 `dsh-spec-gate/src/review.ts`。
拆分审核也要"打开计划看"——复制第二份必然分叉（一个修了 panel 降级、另一个没修），因此抽进 eng-core 的
新子路径 `dsh-eng-core/preview`（`preview-open.ts` 放类型与文件级原语、`preview-surface.ts` 放展示与状态），
**spec-gate 与 orchestrator 都从这里引入**，仓库里不存在第二份实现：

| 导出 | 作用 |
|------|------|
| `previewArtifact(api, target, label, { slot })` | 打开只读预览，返回落点（`viewer`/`panel`/`float`/`tab`/`failed`） |
| `waitForPreview(api, placement, deadline, signal)` | viewer 占屏时等 `q` 关闭（关掉/超时都返回，不无限阻塞） |
| `releasePreview(api)` | 释放当前预览面（判决定下来时调用） |
| `describePreview(target, placement)` | 同一套人类可读提示（两个插件用同一句话） |
| `readPreviewLines` / `openPath` / 类型 | 有界读文件、标签页打开的三条路由、宿主结构化类型 |

- **降级顺序不变**：TUI 自带 `show_lines_float` 只读 viewer → `ui.panel` → `ui.float` → 新标签页 → `failed`
  （并给出 notice）。这与 P4 前的 spec 预览逐级一致，只是搬了家。
- **一个进程一个预览面**：模块记住自己开了什么，第二次预览先释放第一个（屏幕只有一个；两个插件同时展示
  两份文档正是人看不见的状态）。
- **面板 slot 由调用方给**：spec 用 `dsh-spec-gate:review`（与其原实现一致），拆分用
  `dsh-orchestrator:split-review`；缺省是通用的 `dsh-review:preview`。

**C. 拆分审核的 TUI 路径（AC-002）**

宿主提供 `ctx.get('nvim-tui')` 且它暴露 `picker` 时，`split-review` 用与 `spec_approve` 同形的菜单
（`dsh-orchestrator/src/split-review-tui.ts`）：

| 菜单项 | 行为 |
|--------|------|
| 查看拆分计划（只读预览，q 关闭） — `<相对路径 plan.md>` | 用 `dsh-eng-core/preview` 打开 `split/plan.md`；`q` 关掉后菜单回来，**不写任何记录** |
| ✅ 批准并派发 | 写 `approved`（绑定菜单标题里那个摘要）并进入 `implement` |
| 🛑 打回重写 | 第二个 picker 问原因（含"其它，我直接在对话里说明"；Esc 返回菜单，绝不当成"无理由打回"），写 `rejected` 并回退 `split` |
| 取消 | 不写记录，阶段保持 `entered` |

- 菜单标题带 mission、摘要前 12 位、子任务数/并行组数——审核的人不用打开文档也知道在审什么；
- 循环最多 20 步、有 15 分钟截止时间、跟随 turn 的 `signal`（与 spec 审核同构）；
- 记录里 `source: "tui"`；`approver` 仍是 `approval`（TUI 不提供人类身份，与 `spec_approve` 的记录一致）；
- 决策映射与记录写入在 `split-approval-decide.ts`，TUI 与 approval 两条路径共用，`source` 是唯一区别。

**D. 无 TUI 与 `never`（AC-004）**

- 宿主没有 nvim-tui（desktop / web / headless / IM）→ 仍走 `ctx.get('approval')`：reason 是同一份审阅材料，
  `artifacts` 指向 **`split/plan.md`**（可读版本，不是 JSON），facts 带 `子任务` / `并行组` / `审核轮次`。
- TUI 在但 `picker` 不可用 → 一条日志后交给 approval 接缝，不是"审核失败"（与 spec 审核的"路由不能回答就
  交给下一个"同一条规则）。
- **`never` 在两条路径之前读**：即使宿主有 TUI，策略 `never` 也直接 BLOCK（零记录、不涨
  `maxReworkRounds`、文案不变）——TUI 菜单不是绕过"别问我"的通道。
- 四条决策（`allowed-once` / `rejected` / `cancelled` / `unavailable`）的映射与既有语义一字未改；
  `cancelled`/`unavailable` 仍是"没有决定 = 不放行"，阶段保持 `entered`。

**E. 测试**

- `dsh-eng-core/test/split-plan-md.test.ts`（5 例）：一次写入产出两份、任务表/并行组/自动校验（§5.38.4
  起为四道）/审核状态齐全；改计划**重写**而不是追加；没跑校验如实标注、校验失败逐条列出；写入后再读审核
  状态（批准可见、重拆变 stale）；split 目录只有 `plan.json` + `plan.md` 且不写门禁。
- `dsh-orchestrator/test/split-review-tui.test.ts`（10 例）：菜单四项（含值）与标题里的摘要/计数；查看 →
  预览打开 `plan.md`（内容含任务表与校验）→ 菜单回来且零记录；批准 → `approved` + `source=tui` + 进
  `implement`；打回 → 第二个 picker 问原因 → `rejected` + 回退；原因 popup Esc → 回菜单；无 TUI → seam 的
  reason 含 `split/plan.md` / 摘要 / 子任务 / 并行组；只有 TUI 没有 seam 也能审；TUI 无 picker → 交给 seam；
  `never` 两条路径都 BLOCK 且零记录；TUI 下改过的计划重审并批准**新**摘要。
- `dsh-orchestrator/test/split-plan-tool.test.ts` 追加 1 例：`split_plan` 写入后 `plan.md` 存在、含任务表与
  "四道校验全部通过"，工具的汇报里点名可读版本。
- `dsh-spec-gate` 既有 202 例全通过（预览抽取后行为不变；面板/浮窗降级与 `q` 关闭的用例仍是原来的断言）。

**诚实边界（P5）**

- `plan.md` 是**投影**：门禁与交付只认 `plan.json` 的摘要与 `review.json`，改 md 不改变任何裁决。
- 审核决定不会立刻重写 `plan.md`（写入快照）；想看到最新状态看 `review.json`/`reviews.jsonl`，或在下一次
  重拆时让文档刷新。这是刻意的：让"审核"这一步不产生额外写盘。
- 预览是"尽力展示"：宿主没有 viewer/panel/float 时退到标签页，再不行只给 notice；它不证明人真的读了。
- 未演练的真实 nvim-tui：本仓库的用例用结构化假宿主（viewer/panel/float 三条路都覆盖），真机观感仍需人工看一眼。

### 5.38.4 每个子任务最多三条 AC：把"拆分粒度"变成硬预算

§5.38.1 的 `split_plan` 让校验成为写入口，§5.38.2 的门槛回答"值不值得拆"，但两者都**不限制一个
子任务能装多少验收标准**。真实后果：连续 5 个 mission 的 plan 都是**单任务**（覆盖 11~13 条 AC、
19~32 个路径），于是先撞上 `tasks < 2 → not-worth-splitting`，流水线从未要求拆分——"拆成子任务"在
纸面上存在，在数据上从未发生。

这一节加一条**硬预算**（AC-001）：`models.json` 的 `split.maxAcceptancePerTask`（缺省 3，允许 1..10）。

**A. 配置与解析**

| 字段 | 含义 | 缺省 / 边界 |
|------|------|-------------|
| `split.maxAcceptancePerTask` | 一个子任务**最多**映射几条验收标准 | 缺省 3；允许 1..10；非法值点名后回退 3 |

- 它在 `DEFAULT_MODELS_CONFIG.split` 里有一个**真实**的缺省值（与 `maxAttempts` 不同）：回退到 3 会
  改变判定（原本能过的 plan 可能被拒），所以 `mergeSection` 会像 `maxTasks` 一样把"未配置 → 回退默认 3"
  写进 `problems`，而不是静默生效。
- 解析用与 `maxAttempts` 同一个 `boundedInt`：`0` / `11` / `2.5` / `"3"` 都被点名、忽略，由缺省 3 兜底；
  使用点再用 `splitMaxAcceptancePerTask` 收口一次（手写 `ModelsConfig` 的嵌入方也拿不到越界预算）。

**B. 校验落点：第四道，与前三道同级**

`validateSplitPlan(plan, spec, { maxAcceptancePerTask })` 新增一条**硬校验**：任一任务
`acceptance.length > 预算` → `problems` 里 `code: 'ac-over-budget'`，原文：

> 任务 `<id>` 映射了 N 条验收标准（上限 M）：请按 AC 边界拆小

它与"每个子任务映射真实 AC（且至少一条）/ 同组路径不相交 / AC 全覆盖"**同级**：`ok=false`，
`split_plan` 不写盘、`split` 阶段 BLOCK（AC-002）。没有任何"警告后继续"的分支。

预算的传递链只有一条：`models.json`（项目）> `config.split.models`（profile）> 内建 3 →
`loadModelsConfig` 解析 → `split_plan` 工具、`split-plan` 门禁、`plan.md` 渲染各取同一份
`config.split.maxAcceptancePerTask`；工具与门禁都不会退回各自的"默认 3"。

**C. "单任务 → 不值得拆"不再吞掉粗计划（AC-003）**

`decideSplit` 的判定没变（任务数 <2 / 路径完全相同 → `not-worth-splitting`），改变的是**顺序**：
`split` 阶段先跑四道校验，再问门槛。所以单任务 plan 只有在它的 AC 数 ≤ 预算时才可能拿到
`not-worth-splitting`；13 条 AC 的单任务先被第四道校验拒掉（"必须按 AC 边界拆小"），
**至少 5 个任务**（⌈13/3⌉）才可能通过。

`implement` 入口（`split-reviewed`）也复算这条预算：那是一份**磁盘上的** plan，可能是手写/旧版本
留下的。只跑门槛的话，一个 12 条 AC 的单任务仍会拿到 `not-worth-splitting` 并被当成 plain
implement——正是要关掉的静默路径。

**D. `plan.md` 的四道校验**

人审核打开的那份文档里，"自动校验"表从三行变四行，预算与它是否通过都写进去：

```
## 四道自动校验

整体结论：✅ 四道校验全部通过

| 校验 | 结果 | 说明 |
|------|------|------|
| 1. 每个子任务映射真实验收标准 | ✅ 通过 | 子任务 2 个；映射的标准都在规格里 |
| 2. 每个子任务最多映射 3 条验收标准 | ✅ 通过 | 上限来自 models.json 的 split.maxAcceptancePerTask（缺省 3；这里是本次校验实际使用的值） |
| 3. 并行组内路径不重叠 | ✅ 通过 | 并行组 1 个；组内两两比较路径 |
| 4. 每个验收标准都被覆盖 | ✅ 通过 | 覆盖：AC-001、AC-002 |
```

超预算时第 2 行标 ❌ 并给出条数；具体是哪个任务、几条 AC 写在门禁/工具的 refusal 报告里
（`plan.md` 是投影，不重复裁决）。

**E. 测试**

- `dsh-eng-core/test/split-workflow.test.ts`：等于预算（3 条）通过、12 条被拒且 problems 原文点名、
  `maxAcceptancePerTask=2` 时 3 条被拒（配置真的生效）、1..10 边界与非法值回退、
  13 条 AC 时 2/3/4 个任务都被拒而 5 个任务通过（并断言 `decideSplit` 单独会把单任务读成
  "不值得拆"——这正是校验必须先跑的理由）。
- `dsh-eng-core/test/split-plan-md.test.ts`：失败的第 2 行标 ❌、上限写进说明。
- `dsh-orchestrator/test/split-plan-tool.test.ts`：单任务 12 条 AC 被 `split_plan` 拒绝，`plan.json`
  未写入。
- `dsh-orchestrator/test/split-stages.test.ts`：同样的 plan 让 `split` 阶段 BLOCK 且**不**出现
  "不值得拆分"；`implement` 入口拒绝超预算的单任务 plan（不是 "not worth splitting"）。

**诚实边界（§5.38.4）**

- 预算是**每任务上限**，不是平均值：它不阻止 `maxTasks` 个任务各自 3 条 AC 的宽计划，也不判断
  "这样切好不好"——那是审核人的问题。
- `plan.md` 里的上限是**本次校验实际使用的值**（`SplitValidation.maxAcceptancePerTask`），不是重新
  读配置得来的；没有校验结果的库写入不渲染这张表。
- 门槛（`decideSplit`）本身**没有**预算概念：绕过 `validateSplitPlan` 直接调用它的地方，看到的仍是
  旧的"单任务不值得拆"结论。门禁与工具的组合顺序才是权威。

### 5.38.5 派单也不能绕过拆分：`team_delegate` 的准入检查

§5.38 让"已审核的 plan"真的会派发，但对**派单这个动作本身**没有任何检查：`team_delegate` 接受任何阶段
的调用，于是一句工具调用就能把 `developer` 直接启动在 `spec-approve` 或 `split` 阶段——`split` 与
`split-review` 一次都没跑，而下游每个门禁仍然报绿。这一节补的是**准入**（admission）：开启拆分的仓库里，
"先拆、再审核、最后派单"是流程而不是建议。

**A. 检查落点与配置来源（单一来源：项目文件决定，profile 只作缺省）**

| 事实 | 来源 | 位置 |
|------|------|------|
| 本仓库是否跑拆分 | **生效**的拆分开关：`orchestrator` 服务的 `effectiveSplit(cwd)`；优先级 **项目 `<布局根>/models.json` 的 `split.enabled`（显式）> profile 的 `orchestrator.config.split.enabled`（缺省）> `false`**，返回值带 `source`（`project` / `profile` / `default`） | `packages/dsh-orchestrator/src/effective-split.ts`（解析）、`packages/dsh-role-guard/src/split-gate.ts`（读取） |
| 同一份生效值也决定流水线 | `split` / `split-review` 两个阶段**按工作区**插在 `spec-approve` 与 `implement` 之间；`orchestrate({ action: "stages" })` 与 `advance` 用的是同一个 `effectiveSplit` | `packages/dsh-orchestrator/src/effective-split.ts` |
| 当前阶段 / 当前 mission | mission store（`resolveForAgent`，与写守卫、`advance` 同一规则） | `packages/dsh-role-guard/src/split-gate.ts` |
| 拆分计划的摘要与审核状态 | `split/plan.json` + `split/review.json`（`readSplitPlan` / `splitReviewStatus`） | 同上 |
| 调用点 | `team_delegate` 的 `execute`，在**任何子会话存在之前** | `packages/dsh-role-guard/src/tools.ts` |

`split.enabled` 是 `SplitSettings` 的可选字段（没有内建缺省）：不写 = 该项目不跑拆分 = 检查完全不做，既有
行为一字不变；写成非布尔值（`"true"`）由解析器**点名**并按未开启处理——"也许他想开"不是一种安全的读法。

**一处开关，两种读法**：`dsh-role-guard` **优先读 orchestrator 服务**（`ctx.get('orchestrator').effectiveSplit(layout.cwd)`），
因此两个插件永远按同一份生效值判断，"profile 开、项目没写"或"项目开、profile 没写"都不会再出现两个结论。
未挂载该服务（旧宿主 / 单插件安装）、服务没有 `effectiveSplit`、或它返回不可用结果时，回退到**自读项目
`models.json`**（AC-003）：回退会往 `role-guard` 日志写一行原因，且**仍按项目文件拦截**——回退是降级读取，
不是"跳过拆分"。

**B. 三种结果（只有第三种是新行为）**

| 条件 | 结果 |
|------|------|
| 生效值不是 `true`（缺省 / `false` / 读不到） | 不检查、不拦截；读不到时结果里带 `warning:` 一行 |
| 生效值是 `true`、调用方**没有绑定 mission** | 不拦截（非 mission 的派发没有 split 阶段可跳），日志留一句 |
| 生效值是 `true`、绑定还在但 mission 记录读不出来（损坏/丢失） | **拒绝**（fail closed）：读不到不等于没开拆分 |
| 生效值是 `true`、绑定了可读的 mission | 见 C 的两道判断 |

**C. 两道判断：阶段，然后审核**

1. `mission.stage !== 'implement'` → **拒绝**。文案含当前阶段、当前 plan 摘要（若有）、缺哪一步，并明确
   写出合法路径不止一条：「拆分被判定"不值得拆"/轮数超限降级 plain implement 也是合法路径，但必须先经过
   split 阶段的判定，不能跳过」——跳过的正是这里要拒绝的。
2. `stage === 'implement'` 且磁盘上**有** `split/plan.json` → 要求 `split/review.json` 为 `approved`
   且 `planDigest` 等于当前 plan 摘要；`missing-review` / `stale`（plan 改过）/ `rejected` 一律拒绝，
   文案给出两个短摘要（当前 plan 与审核记录引用的那个）并要求重审。
3. `stage === 'implement'` 且磁盘上**没有** plan → 放行。这是 `not-worth-splitting` 与返工预算用尽的
   降级路径：两者都由 `split` 阶段判定并记录，所以"没有 plan"本身就是一个**已经过判定**的结果。

**D. 拒绝是拒绝，不是警告**

`team_delegate` 在拒绝路径上 `throw`：没有 `StartActivation`、没有 `run.run.result`、没有委派台账行、
没有角色绑定。用例断言 `activationSpecs.length === 0`——"文案说拒绝但其实启动了子会话"是实现缺陷，不是
配置问题。唯一的 `warning:` 行属于"降级但放行"（回退路径下读不到 `models.json`、`split.enabled` 写错类型、
无 mission 时的日志），与"开启拆分后直接派发"无关。

**E. 三句拒绝文案（原文）**

阶段不对（`stage !== 'implement'`）：

```
team_delegate 拒绝：本仓库的拆分已开启（项目 models.json 的 split.enabled 决定，profile 只作缺省），派发前必须先经过 split 的拆分与 split-review 的审核；当前阶段 spec-approve 不允许派单。
- 当前阶段：spec-approve（mission <id>）—— 只有 implement 阶段才允许派单
- 当前 plan 摘要：(还没有 split/plan.json)
- 缺少的步骤：先走 split 阶段产出 split/plan.json（planner 拆分 + 四道自动校验），需要审核时再由人完成 split-review，然后才能进入 implement
- 下一步：开启拆分后必须先 advance 到 split 完成拆分与审核（orchestrate({ action: "advance" }) 按流水线推进），再重试本次 team_delegate
- 合法路径：拆分被判定"不值得拆"/轮数超限降级 plain implement 也是合法路径，但必须先经过 split 阶段的判定，不能跳过——跳过 split 直接派单就是这里拒绝的行为
```

审核缺失 / 过期 / 被拒（`stage === 'implement'` 且有 plan）：

```
team_delegate 拒绝：split/plan.json 还没有通过审核（stale），未审核的计划不能派发。
- 当前阶段：implement（mission <id>）
- 当前 plan 摘要：3f9c0a1b2c3d（split/plan.json；审核记录引用的是 51ad2f6c7e90）
- 缺少的步骤：split/review.json 必须 decision=approved 且 planDigest 等于当前 plan 摘要；当前：审核针对的是 plan 摘要 51ad2f6c7e90，当前 plan 摘要 3f9c0a1b2c3d：plan 已改动，必须重新审核
- 下一步：把当前 plan 重新送审（进入 split-review 完成人工审核，或重新拆一次），让审核记录引用摘要 3f9c0a1b2c3d，再重试本次派发
- 合法路径：拆分被判定"不值得拆"/轮数超限降级 plain implement 也是合法路径，但必须先经过 split 阶段的判定（并由 split-review 记录），不能跳过；带着未审核或已过期的 plan 派单同样被拒绝
```

读不出 mission（fail closed；`<id>` 是会话仍绑定的那个 mission）：

```
team_delegate 拒绝：本仓库的拆分已开启（项目 models.json 的 split.enabled 决定，profile 只作缺省），但会话绑定的 mission <id> 读不出来，无法证明这次派发经过了 split 与 split-review。
- 问题：<布局根>/state/sessions/ 的绑定指向了一个读不出的 mission 记录（mission.json 缺失或损坏）
- 下一步：修好 <布局根>/missions/ 下该 mission 的记录（或解绑会话）后重试；读不到不等于没开拆分。
```

（`mission store` 读取抛错时是同一类拒绝，`- 问题：` 后面是异常原文。）

**F. 测试**

`packages/dsh-role-guard/test/split-gate.test.ts`（15 例）：`spec-approve` / `split` / `split-review` 三个
代表阶段拒绝（其中 `spec-approve` 与 `split` 断言 `activationSpecs.length === 0` 且文案含"先走 split"、
当前阶段、缺少的步骤、"不值得拆…但必须先经过 split 阶段"）；`implement` + 无 plan 放行；`implement` +
approved 且摘要一致放行（且不含拒绝文案）；plan 改动后 `stale` 拒绝（文案含两个短摘要与"重新送审"）；
生效值未开启时任何阶段都照常派发（结果不含"拆分"字样）；无 mission 不阻断但日志留痕；绑定的
mission 记录损坏时 fail closed（零子会话）；`split.enabled: "true"` 按未开启处理并在结果里报 `warning:`；
**读服务路径**（服务给 `enabled: true`、项目文件故意不写 → 拒绝且零子会话、日志无回退行）、**服务的生效值
优先于项目文件**（项目 `false` + 服务 `true` → 拒绝；项目 `true` + 服务 `false` → 放行）、**回退路径**
（服务不可用 → 按项目文件拒绝且日志含回退原因）、**真实装配**（orchestrator 提供的 `effectiveSplit`
被 `team_delegate` 读到）。

`packages/dsh-orchestrator/test/split-effective.test.ts`（8 例）：三种优先级组合
（项目 `true` + profile 未配 → 开；项目 `false` + profile `true` → 关；项目未配 + profile `true` → 开）、
两者都没开 → 六阶段现状、`advance` 真的进入 `split` / 直接进入 `implement`、`effectiveSplit()` 的形状
（`enabled` + `maxTasks` / `maxParallel` / `maxAcceptancePerTask` / `maxAttempts` / `maxReworkRatio` + `source`）。

**诚实边界（§5.38.5）**

- **开关只有一个来源，但 profile 仍是缺省**：项目 `<布局根>/models.json` 的 `split.enabled` 决定
  "这个仓库走不走拆分"；profile 的 `orchestrator.config.split.enabled` 只在项目**没写**时兜底
  （`effectiveSplit()` 返回的 `source` 说明是 `project` / `profile` / `default` 哪一层）。同一仓库换
  profile 启动，结果一致；两个插件也不再各读一处（`docs/SPLIT-RUNBOOK.md` §1、§2 给 A 开 / B 关两份样例）。
- **回退是降级读取，不是通过**：没有 orchestrator 服务时 `dsh-role-guard` 自读项目 `models.json` 并在
  日志写原因；它仍按项目文件拦截（`split.enabled: false` / 未写才放行）。旧宿主上"只开 profile 的一半"
  属于这一层的已知边界：回退读不到 profile，只会看到项目文件。
- **系统提示里的流水线是宿主级投影**：`dsh-orchestrator` 的 prompt section 渲染的是**宿主进程 cwd** 的
  生效流水线（`text()` 拿不到会话工作区）。工具与服务（`orchestrate`、`advance`、`enterImplement`、
  `effectiveSplit`）都按**会话工作区**解析——以它们为准；多项目宿主里 prompt 只是提示，不是判定依据。
- **没有 plan 就放行**：`not-worth-splitting` 与"降级 plain implement"是合法结果，而它们的产物就是
  "没有可用 plan"。所以删掉 `split/plan.json` 在准入层面等价于这两个结果；被拦住的仍然是"跳过整个
  split 阶段"。真正的防篡改在别处：`plan.md` 是投影，派发与导入只认摘要。
- **只回答"能不能开始派发"**：它不是写守卫（`dsh-spec-gate` 的阶段规则）也不是 `advance` 的委派门禁；
  三者读同一批事实，但各管一段，不能互相替代。
- **不证明子代理做了拆分**：检查证明的是"这次派发之前 split 与 split-review 的状态成立"，不是"子代理
  按 plan 干活"。后者由 plan 的摘要绑定与 `split/run.json` 回答。
- **读不到 `models.json` 时按未开启处理**并留 `warning:`：信任根（`.dsh/**`）由人维护，磁盘异常导致的
  读失败不阻断派发；但这也意味着"把文件弄坏"不会触发拦截。

### 5.39 打回理由的三个来源：卡片 > 追问 > 送审说明（`dsh-spec-gate`）

一次打回最多有三个候选理由，它们**不能互换**：审阅卡片里人输入的文字（`decision.note`，来源 `card`）、
打回之后"要改什么"的追问回答（`asked`）、以及**模型**在 `spec_approve` 里写的送审说明（`submitter`）。
旧实现把 `decision.note ?? 送审说明` 合成一个 note 传给打回处理，而打回处理按"有 note 就不再追问"取值：
送审说明几乎每一轮都存在，于是追问被跳过；当卡片输入没有随决定回来时（本机 nvim-tui 把卡片输入框的文字
当普通消息排队），记录里留下的是模型自己的"可以批了"，人的理由却丢了（2026-12-02 的一次真实打回）。

规则与落点：优先级与来源标记收在一个小模块 `packages/dsh-spec-gate/src/rejection-note.ts`
（`resolveRejectionNote` / `cardRejectionNote` / `renderRejectionNote` / `approvalNoteSuffix`），`tools.ts` 的
`handleRejection` 只消费它。`refusalForDecision` 现在分别传 `decision.note`（卡片）与 `spec_approve` 的 note
（送审说明），不再把它们合并成一个值；`cardRejectionNote` 是"这个宿主问不了"时用的那条：卡片理由或什么都没有。

| 情形 | 记录 note | `noteSource` | 是否追问 | 文案 |
|------|-----------|--------------|----------|------|
| 卡片里人写了理由 | 卡片文字 | `card` | **否** | `人工意见：…（来源：审批卡片输入）` |
| 卡片没有，追问有回答 | 回答 | `asked` | 是（本次就是它） | `人工意见：…（来源：打回后的追问回答）` |
| 追问空/抛错/无通道，送审带 note | 送审说明 | `submitter` | 是（问了但没有答案） | `送审说明：…（来源：送审时的说明，不是人工意见）` |
| 三者都没有 | 不写 | 不写 | 是 | 不打印理由行 |

#### nvim-tui 宿主：打回后**不再追问**（2026-12-03 真机故障）

上面那张表说的是有独立提问面的宿主（IM / desktop / web）。nvim-tui 不一样：它的**审阅浮窗与
`userQuestions` 的提问浮窗共用同一个 float 槽**——`popup_core.lua` 只有一个 `S.float`，`open_float`
会顶掉当前浮窗，而审批侧收尾的 `approval_close_silent` 又会关掉刚打开的那个提问浮窗。于是在这台
TUI 上，打回之后的追问浮窗一闪而过，`ask` 永远等不到回答：整个 turn 挂住，用户输入全部排队，只能 C-c。
这不是"提问通道坏了"，是**第二个阻塞浮窗在这个宿主上根本无处安放**。

判定落点：`tools.ts` 的 `refusalForDecision` 在调 `handleRejection` 之前读一次 `deps.nvimTui()`
（`ctx.get('nvim-tui')`），把结果作为 `tuiHost` 传下去；`handleRejection` 在这条路径上**根本不调用
`askWhatToChange`**（`userQuestions.ask` 的调用次数是 0，不是"很快失败"）。理由只取 `decision.note`，
没有就记录为空——**也不回退送审说明**：模型自己写的"可以批了"不是人的意见，这条路径宁可没有理由。

| nvim-tui 宿主 | 记录 note | `noteSource` | `ask` 次数 | 文案 |
|---------------|-----------|--------------|-----------|------|
| 卡片里选了理由 | 卡片选项 | `card` | **0** | `人工意见：…（来源：审批卡片输入）` |
| 卡片选「其它」/没有理由 | **不写**（不含送审说明） | **不写** | **0** | 增加一行「如需说明要改什么，直接发一条消息即可（打回已生效，不会再弹提问）。」 |
| 送审带 note 但卡片没有理由 | **不写**（不回退 `submitter`） | **不写** | **0** | 同上 |

三条与它绑定的边界：

- **不给追问加超时**（用户明确否决）：超时会在人忙的时候把"还没回答"变成"没有理由"，甚至变成一个新
  的失败面；这条路径的修法是"不问"，不是"问得短一点"。
- **只影响有 nvim-tui 扩展面的宿主**：IM / desktop / web 的 `userQuestions` 追问、`asked` 来源、
  `cancelled` 与 `submitter` 回退逐字不变（TC-4203 / TC-4204 钉住）。
- **补充说明走普通消息**：卡片选「其它」仍然把输入框预填 `打回原因：`（`review.ts` 的
  `askRejectionReason`），但标签改为「其它（打回后直接在对话里发消息说明）」——打回**立即生效**，
  随后那条普通消息就是理由，不再暗示会弹第二个提问。

三条不变量：

- **只有卡片 note 能短路追问**：送审说明不是回答。追问的任何失败（通道不存在、空选择、显式抛错）都按
  "没有回答"处理，并**绝不能让打回本身失败**——打回是人的决定，追问只是补充信息。nvim-tui 宿主上
  干脆不问（见上一节），这也是"打回不依赖追问"的极端情形。
- **理由与来源同时写、同源渲染**：`recordApproval` 把 `noteSource` 写在同一条 approval 记录里；
  `spec_approve` 的返回文案与 `spec_status` 的 `审批记录` 行都走 `renderRejectionNote()`，不会出现"工具说一套、
  状态说另一套"。有 note 但没有来源的旧记录照旧渲染 `；人工意见：…`，不替它猜来源（未记录 ≠ 人工输入）。
- **`submitter` 不是人工意见**：它的标题是 `送审说明`，来源句子直接写"不是人工意见"。这条由 TC-3903 钉住
  （文案里不得出现 `人工意见：<送审说明>`），不是靠模型自觉。

`noteSource` 是本插件在 approval 记录上追加的**可选**字段：`dsh-eng-core` 的 `MissionApproval` 未声明它
（本刀的规格文件边界只有 `packages/dsh-spec-gate/**`），它随同一条 JSON 记录落盘，旧读者忽略未知字段，
新读者在缺失或取值未知时视为"来源未记录"——一个坏值不会被渲染成一个已知来源。测试面：
`packages/dsh-spec-gate/test/spec-gate.test.ts` 的 TC-3901..TC-3905（卡片优先且不追问 / 追问回答优先于
送审说明 / 空回答、抛错、无通道三种回退 / 三者皆无 / 抛错不阻断打回）与 TC-4201..TC-4205
（nvim-tui 宿主：卡片理由且 `ask` 0 次 / 「其它」立即返回、无 note 无 `noteSource`、文案含非阻塞补充方式 /
该宿主上没有 `userQuestions` 时记录仍为空、不回退送审说明 / 非 TUI 通道仍追问并记 `asked` /
非 TUI 且无通道时回退 `submitter`）。

### 5.40 授权会话与只读模式：未授权会话只能查知识库（`dsh-eng-core` + 全部插件）

工具面第一次对 IM 用户打开时，套件里没有任何一处问过"这个回合是从哪个会话来的、那个会话被授权了吗"：
终端操作员、SDK 嵌入方、以及手机上的聊天用户，在插件看来是同一种调用者。上游
`dsh-chat-interaction` 0.4.0 补上了这个事实（`api.authorization()`），本节把套件接到它上面。
落点只有两个新文件，加上每个注册点的两处替换（**0 行净增**，见下文为什么）：

**A. 四态解析（`dsh-eng-core/src/authorization.ts`）。** 结构性类型，不新增依赖、不 import 上游包：
`ctx.get('chatInteraction')?.api.authorization()`（**无参数** = 当前 agent 回合的会话；不猜
"最近活跃的会话"——那等于用会话 B 的授权放行会话 A 的回合）。

| 状态 | 触发条件 | 工具面行为 |
|------|----------|------------|
| `unrestricted` | 没有 `chatInteraction` 服务 / 没有 `authorization()` / `restricted:false` | **照常执行**（本地 TUI、SDK、CLI 都属于这一类） |
| `authorized` | `authorized:true` | 照常执行 |
| `unauthorized` | `restricted:true` 且 `authorized` 不是 `true` | **未授权会话 = 只读知识库**：只放行 `kb_search` / `kb_status` |
| `no-target` | `ok:false` 且 `code:'no-target'`（0.4.2 的 `fail()`）或没有 `code`（0.4.0–0.4.1）：这个回合没有绑定的会话记录 | **照常执行**（调用者就是本地操作员，与 TUI 同义） |

**两种回复形状都要认（0.4.2 真机缺陷的修复）**：`dsh-chat-interaction` 0.4.0–0.4.1 的
`authorization()` 返回平铺的 `{ ok:true, authorized, restricted }`；0.4.2 改成了 `ApiResult`：
成功是 `{ ok:true, value:{ authorized, restricted } }`，失败是 `{ ok:false, code, message }`
（`dist/api.js` 的 `ok(value)` / `fail(code, message)`）。`interpret()` 先读 `value`（是对象时）里的
`authorized` / `restricted`，**缺字段时回退顶层**（兼容平铺形状），也读 `fail()` 的 `code` 与 `message`。
本次修复前它只读顶层 `reply.restricted` / `reply.authorized`，在 0.4.2 下这两个字段永远是 `undefined`，
于是**所有会话都被判成 `unauthorized`**（授权闸门把所有人拦在知识库里）——这是那条真机缺陷的根因。
判定优先级不变：`ok:false` 先判（`code === 'no-target'` 或没有 `code` → `no-target`，`reason` 里带上
`message`；**其它 `code` 按失败读取处理**：记一行日志 + `unrestricted`，不误判成拒绝），然后
`restricted === false`，再 `authorized === true`，其余一律 `unauthorized`——**默认拒绝**：一个读不懂
（字段全缺或类型不对）的回复不会变成放行，但也不会变成阻断。

**B. 包装器（`dsh-eng-core/src/tool-guard.ts`）。** 每个插件注册工具时先包一层。解析器**在注册时构造一次**、
**在调用时解析**（一个进程同时服务多个会话，注册时不知道是谁在调用）：

```ts
import { defineTool } from '@deepseek-ai/dsh-tools'; import { authorizationResolver, guardTool, type ToolRegistrationContext } from 'dsh-eng-core/tool-guard'
// …
const register = (definition: unknown, name: string): void => {
    disposers.push(ctx.tools.register(guardTool(definition, { name, authorization: authorizationResolver(ctx, deps.logger) }) as never))
}
```

两个细节不是风格选择，是仓库的棘轮逼出来的：① 包装器走**子路径导出**（`dsh-eng-core/tool-guard`，与
`dsh-eng-core/split`、`dsh-eng-core/preview` 同一约定）——主入口 `index.ts` 的导出面已经超预算
（27 个 `export *`，上限 15），再加两行只会让存量债务更大；② 这行 import 挂在**已有的** `@deepseek-ai/dsh-tools`
import 行上（一行两条语句），因为 17 个注册点所在的文件全都已经超过 `maxFileLines`，
`standards-check.sh` 的棘轮不允许它们再变长——本次接线在每个文件里都是 **0 行净增**。

`guardTool` 在调用时解析授权：`unauthorized` 且工具不在
`CHAT_READONLY_TOOLS`（**只有** `kb_search`、`kb_status`，集中维护在 eng-core，插件侧不持有任何白名单）
→ **不调用原 `execute`**，直接返回一句拒绝文本；其余三态**原样**调用原 `execute`（同一个返回值、同一个同步
抛出、同一个 `this`）。"先拒绝再执行"不算拒绝：门禁工具如果先读到配置、写了台账再返回"不允许"，那次调用
已经发生了。测试用计数桩钉住这一点（`spec_create` / `quality_gate_run` 被拒时原 `execute` **0 次**调用）。

接线面是本节的另一半：16 个包里的 **17 个注册点**（15 个 `registerTools` + orchestrator 的 `split_plan` +
suite-doctor 的 `suite_init`/`suite_config`）全部经由 `guardTool`，由 TC-4909 的结构断言扫描
`packages/*/src` 钉住：任何一行 `ctx.tools.register(` 不在 `guardTool` 里、或任何插件自己引用了
`CHAT_READONLY_TOOLS`，测试直接失败。

**为什么 `no-target` 放行（而不是拒绝）**：它是"没有会话可以判"，不是"会话被拒绝"。把它按拒绝处理等于
**因为读不到授权而阻断本地 TUI**——这是本功能的否决项。同理，解析异常（服务访问器抛错、`authorization()`
抛错、回复不是对象）一律按 `unrestricted` 处理并记一行日志：这是一个"读不到就保持现状"的接缝，
它的失败模式不能是"所有人被锁在门外"。真正的 fail-closed 边界在**内容**上：一旦拿到明确的
`unauthorized`，门禁、审批、写操作、部署与部署验证全部拒绝，只有知识库可读。

**已知边界（诚实记录）**：`dsh-interaction-gate` 在 `im.channel=off` 下对 `chatInteraction` 是
**零触碰**的（既有硬约束：0 次查找、0 次属性访问，由 `chat-channel.test.ts` / `im-reactive.test.ts` 钉住）。
该模式下它的 4 个工具（`interaction_ask` / `interaction_notify` / `interaction_progress` /
`interaction_status`）因此用 eng-core 的 `localOnlyAuthorization()` 按本地会话处理（`unrestricted`），
而不是去读一个它承诺不读的服务；
它们只能向本地操作员提问/通知，不能跑门禁、写 mission、部署或改代码——那些工具在其它 15 个包里，
仍按本节规则拦截。要堵上这个窄口，需要先决定如何修改该插件的零触碰不变量（配置或规格变更，不是实现细节）。

测试面：`packages/dsh-eng-core/test/authorization.test.ts` 的 TC-4901..TC-4909（四态 × 白名单内/外、
`authorization()` 抛错 → `unrestricted` 且记日志、`restricted:false`、`no-target`、包装器对 `unrestricted`
透明、元数据保留、未授权时原 `execute` 0 次调用、16 个包 / 17 个注册点的结构断言）与
TC-6001..TC-6007、TC-6009（0.4.2 嵌套 `value` 成功形状、嵌套 `restricted:false` / `authorized:false`、
`ok:false+no-target` 的 `message`、`ok:false` 非 `no-target` 的 fail-open、字段全缺/类型不对仍 fail-closed；
TC-6007 是契约用例：冻结的 0.4.2 样本常驻断言，且在本机装有 `dsh-chat-interaction@0.4.2` 时直接用其
`dist/api.js` 的 `createChatApi(...).authorization()` 真实返回值做 live 断言）。

### 5.41 阶段准入（stage admission）：规格批准前不跑门禁、不登记证据、不派单、不交付（`dsh-eng-core`）

第 5.37 节把"写操作"锁在了已批准的规格上，第 5.40 节把"未授权的聊天会话"锁在了知识库里。两者之间还剩
一道真实的门：**不写仓库文件的工具没有任何"规格已批准"的前置条件**。一次真机故障（`golang/evidence` 的
mission `immudb-1-9-x-lean-20261210-161412`）把它暴露出来——规格批准于 09:31:35，而此前
08:36:27 / 08:42:51 已经跑了两次 `quality_gate_run`（PASS）、08:42:51 用 `team_delegate(role=qa)` 派了
子代理、08:50:59 用 `evidence_record(command)` 登记了证据。顺序就是问题本身：在被审批的对象还没被批准时
产出的门禁结果，不是关于那次批准的证据。

**A. 两张表（`dsh-eng-core/src/stage-admission.ts`，集中维护，插件侧不持有任何条目）。**

要求「规格已批准」的 17 个工具（按名字排序，测试逐字钉住这个集合）：

| 分类 | 工具 |
|------|------|
| 质量与测试有效性 | `quality_gate_run`、`coverage_check`、`mutation_check`、`flaky_check`、`budget_check`、`contract_check` |
| 供应链 | `secret_scan`、`dependency_audit` |
| 证据与交付 | `evidence_record`、`mission_complete`、`release_record` |
| 部署 | `deploy_plan`、`deploy_run`、`deploy_verify`、`deploy_rollback` |
| 拆分与派发 | `split_plan`、`team_delegate` |

额外要求「当前阶段 = `implement`」的只有 `team_delegate`（`IMPLEMENT_STAGE_TOOLS`）：它是唯一一个
"派出去的子代理会带着实现权写代码"的工具。其余 16 个只要求规格已批准。

**不在表里**的工具保持原样，这是本节的另一半（不是遗漏）：只读查询（`kb_*`、`*_status`、
`audit_report`、`plan_status`）、规格编写（`spec_create`、`spec_amend`、`spec_status`、
`test_design_review`）、流水线控制（`orchestrate`）、记录与提问（`plan_*`、`adr_*`、
`interaction_*`）以及 `suite_status`——它们正是"走到批准"的路径，批准前必须可用。

**B. 判定函数。** `resolveStageAdmission({ stores, toolName, agent, cwd? })` 只读 mission 记录，
按顺序回答：

1. 工具不在表里 → 放行（连 store 都不读）；
2. 会话/委派父会话没有绑定 mission → 放行（非 mission 场景：API 嵌入、聊天、`spec_create` 之前）；
3. 绑定的 mission 没有已批准的规格（`mission.spec?.approvedAt` 缺失）→ 拒绝；
4. 属于 `IMPLEMENT_STAGE_TOOLS`、mission 已进入流水线（有 stage）且 `mission.stage !== 'implement'`
   → 拒绝并点名当前阶段与要求阶段。

第 3 条是**字面语义**：只要调用方绑定了 mission 而它没有 `spec.approvedAt` 就拒绝，**裸 mission**
（直接调 `MissionStore.create()`，从未 `spec_create`）与"规格记录损坏、读不出 `approvedAt`"都在里面。
"还没提交规格"不是豁免——它正是"什么都没被批准"的状态，门禁、证据与派单都不能在这个状态下发生。
（上一版把第 3 条限定为"`mission.spec` 已存在但未批准"，于是裸 mission 仍能跑门禁、派单、登记证据；
那个口子已经在同一未发布版本内堵上。）第 4 条只要求"已进入流水线"：没有 stage 的 mission 没有
"推进到 implement"这一步可指（与 spec-gate 的阶段写守卫同一约定），但它的第 3 条照样生效。

第 4 条还决定了与 §5.38.5 的**先后**：`team_delegate` 由 `guardTool` 包装，阶段准入先判定，
所以非 `implement` 阶段根本到不了 role-guard 的拆分准入；拆分准入负责的是"已进入 implement 之后
plan 是否经过审核"，以及拆分开关生效值的读取。role-guard 的用例据此分成两类（见第 F 段）。

**C. 接入：仍然只有 `guardTool` 一个包装器。** `dsh-eng-core/src/tool-guard.ts` 的 `guardTool` 在调用原
`execute` 前多做一次判定，拒绝时与未授权会话一样**返回文本、不调用原 `execute`**（"先执行再返回不允许"
不算拒绝：门禁已经读过配置、写过台账、派过子代理）。判定所需的 workspace 与会话绑定都从**调用时的执行
上下文**取（`execute(args, exec)` 的 `exec.agent.session.header.cwd` + 会话绑定），所以
**17 个注册点一行未改**——插件不传 stores、不声明准入，也就不可能各自放宽（负向约束由构造保证）。
如需按宿主的 `layout` 覆盖换一个 store 根，`ToolAuthorization.admission` 是可选的**追加**判定：
它在表之后求值，返回 `undefined` 不能撤销表里的拒绝。

**D. 拒绝文案（模型读到的就是这段）。**

- 未批准：`` `<tool>` 需要先有已批准的规格（mission `<id>` 当前未审批）：先 `test_design_review` → `spec_approve`，再运行门禁/登记证据/派发或交付。规格批准前只允许澄清需求、写规格、评审测试设计与查询知识库。``
- 阶段不符：`` `<tool>` 只能在 implement 阶段运行（mission `<id>` 当前阶段：`<stage>`；要求阶段：`implement`）：先推进流水线到 implement 阶段，再派发子代理。阶段准入是硬约束，子代理的人设与工具白名单由 implement 阶段绑定。``
- 读不出来（fail-closed）：`` `<tool>` 无法读取 mission 记录（<原因>），按「规格未批准」处理（fail-closed）：修复 mission.json 或重新 spec_create → test_design_review → spec_approve 后再运行。``

**E. 为什么这里 fail-closed，而 §5.40 的授权接缝 fail-open。** 两个接缝的失败模式不同：授权接缝读不到
就按本地会话处理，否则一个坏掉的聊天服务会把终端操作员锁在门外；阶段准入的默认动作是**跑门禁、签回执**，
"读不到"如果变成放行，坏掉的 `mission.json` 就是一条静默绕过。所以 `stageAdmissionRefusal` 把读取抛错
（store 抛错、绑定里的 mission id 逃出 missions 目录）转成拒绝文本，`admission` 钩子抛错同样按拒绝处理。
`resolveForAgent` 把"没有绑定"与"绑定了但记录解析不出来"都报成 `undefined`；后者不是本模块能区分的，
表里的工具自己在正文里再解析一次 mission 并拒绝（`team_delegate` 更是在 §5.38.5 的准入检查里带着
"读不出来 ≠ 没开拆分"的 fail-closed 文案）。

**F. 测试面。**

`packages/dsh-eng-core/test/stage-admission.test.ts` 的 TC-5101..TC-5107 加 TC-5203..TC-5206 与结构/边界断言——
未批准时 17 个工具逐一被拒且原 `execute` **0 次**调用、批准后放行、批准但非 implement 阶段拒绝
（`spec-clarify`/`spec-approve`/`split`/`split-review`/`quality-verify`/`delivery` 全拒，`implement` 放行）、
**裸 mission（从未 `spec_create`）被拒**（`quality_gate_run` / `team_delegate` / `evidence_record` 各一条，
原 `execute` 0 次、证据账本仍 0 行）、未绑定 mission 放行、`kb_search` / `spec_create` 等 20 个表外工具
照常执行、委派子会话继承父会话的 mission、精确集合断言（17 条，加/删一条即失败）、读取抛错时 fail-closed
（含绑定逃逸目录的真实路径）、追加钩子只能加不能减。

第 3 条收紧后，"直接 `MissionStore.create()` 一个裸 mission 就跑门禁/派单"不再是合法夹具。受影响的
7 个包在夹具层补上"写入并批准规格"这一步（走 `store.update` 写 `mission.spec.approvedAt`，与
`spec_approve` 落在记录上的形状一致）：**没有删减用例、没有放宽断言、没有改阈值**；唯一的断言改写是
下面 `dsh-role-guard` 非 implement 阶段的用例（它们要断言的那一层已经被集中阶段表接管）与
`dsh-orchestrator` 的那一条（`split_plan` 在裸 mission 上现在由第 3 条先答，见下）。

| 包 | 夹具（文件:函数） | 说明 |
|----|------------------|------|
| `dsh-quality-gate` | `test/budget.test.ts:bindMission`、`test/contract.test.ts:bindMission`、`test/observe.test.ts:bindMission`、`test/quality-gate.test.ts:bindMission` + 两处内联 `create` | 跑 `quality_gate_run` / `budget_check` / `contract_check` 的用例改为先批准规格 |
| `dsh-coverage-gate` | `test/coverage-gate.test.ts:bindMission`、`test/mutation.test.ts:bindMission` | `coverage_check` / `flaky_check` / `mutation_check` 同一处理 |
| `dsh-supply-chain-gate` | `test/supply-chain-gate.test.ts:bindMission` | `secret_scan` / `dependency_audit` 同一处理 |
| `dsh-deploy-gate` | `test/deploy-gate.test.ts:deliveredMission` | 部署面 4 个工具同一处理（"已交付"的 mission 本来就该有已批准规格） |
| `dsh-role-guard` | `test/split-gate.test.ts:missionAt`、`test/stage-delegations.test.ts:missionInImplement` | 见下 |
| `dsh-evidence-gate` | `test/evidence-gate.test.ts:seedMission`（两处内联 `create`+`bindSession` 改用它）与两条 `mission_complete` 用例 | 见下 |
| `dsh-orchestrator` | `test/split-plan-tool.test.ts`（`split_plan` 的裸 mission 用例） | 见下 |

`dsh-role-guard` 的 `split-gate.test.ts` 需要单独说明：它的用例分两类。**implement 阶段**的用例
（没有 plan 时放行、已批准 plan 放行、plan 改动后摘要过期拒绝）补上批准规格后照旧验证拆分准入，
断言一字未改。**非 implement 阶段**的用例（`spec-approve` / `split` / `split-review`）现在由第 4 条
（集中阶段表）回答——那是外层、先于插件正文的一层，所以这些用例改为断言阶段准入的拒绝文案
（`只能在 implement 阶段运行`、点名当前阶段、`isError === false`、零子会话），并明确
`先走 split` 不再出现。原有"拆分开关生效值"的 5 条用例（服务优先、服务不可用回退、项目文件回退、
真实 orchestrator 装配）改成 `implement` + 一份**未审核**的 plan：这是开关仍能在拒绝里被观察到的
唯一状态（开关开启→未审核 plan 拒绝；关闭→放行），断言主题（服务值优先于项目文件、回退留痕、
"读不到不等于没开拆分"）全部保留，只把"阶段不对"的拒绝换成"plan 未审核"的拒绝。

`dsh-evidence-gate` 的夹具要处理一个顺序问题：它的用例本来就想验证**交付清单自己的**"规格未审批"
这一项（`- ❌ 规格已审批`、`→ 下一步：spec_create → spec_approve`），而第 3 条会在这个工具正文之前
就用"规格未批准"把它拒掉。处理办法是把**调用者**与**目标**分开：会话绑定一条已批准的 mission（于是
准入放行），`mission_complete({ missionId })` 显式指向另一条未批准的 mission——断言原文一字未改，
而且目标那条的证据与门禁是**直接经 store 写入**的（工具路径正是被准入拒绝的那条），所以"其他项都在位、
只差批准"这个前提仍然成立。另外两条 standards 用例（`adopted standards gate` / `forgery`）改用同一份
`seedMission` 已批准夹具（原来内联 `create` + `bindSession`），它们验证的规范门禁轴与准入无关。

`dsh-orchestrator` 的 `split_plan` 裸 mission 用例改成断言**第 3 条的拒绝**（"需要先有已批准的规格"、
`spec_approve`、`split/` 目录未被创建），标题同步；同时新增一条直接调用导出函数 `runSplitPlanTool`
的用例，钉住正文自己的"还没有规格（spec 缺失，没有 AC oracle）"拒绝——工具路径已经到不了那个分支
（准入先答），但它是导出 API 的防御层，不能因为不可达就变成没有断言覆盖的代码。

### 5.42 委派子会话不跑收尾门禁（`dsh-quality-gate`）：子会话不白等，质量由主会话/交付把关

**问题（实测）**：宿主在 turn 结束前串行 await `agent/turn-stopping` 钩子，而 `dsh-quality-gate` 在
`pendingWrites > 0` 时会自动跑完整命令集（本仓库 `scripts/verify.sh --quiet` 约 180s）。子代理每次改完文件
都要在 `turn/end` 前白等这段时间：三个真实子会话 `step/end → turn/end` 间隔 193s / 182s / 186s，门禁日志的
`收尾门禁 PASS（触发：pendingWrites）` 时间戳与 `turn/end` 同一毫秒；两个无写操作的会话间隔 0s。

**规则**：`evaluateTurnStop` 在入口用 `parentSessionIdOf(agent)` 判定会话身份（`dsh-eng-core`，即
`session.header.parentSession` 非空）：

- **委派子会话**（parentSession 非空）→ 直接返回：不跑命令、不写 gate 记录、不动会话状态；只记一条
  info 日志「委派子会话跳过收尾门禁（由主会话负责）」，由 `GateSessions.claimChildSkipLog` 保证每会话
  只记一次（`agent/disposed` 时随会话状态一起清理）。
- **主会话**（parentSession 为空）→ 行为完全不变：`pendingWrites` 与 `fingerprint` 两个触发器、
  既有指纹基线比较（`decideTrigger`）都不改；子会话写入后，主会话下一次 turn-stopping 仍会因
  `git diff` 摘要变化命中 `fingerprint` 并跑完整命令集。

**为什么质量仍然把得住**：跳过只发生在子会话的收尾自动触发这一条路径，不改变任何质量要求——
主会话的收尾门禁照旧覆盖子会话改过的工作区（指纹触发），而交付侧 `mission_complete` 仍要求
`dsh-quality-gate` 的完整（`scope.full`）PASS 且晚于最新 command/test 证据；没跑过门禁的改动不能交付。

**测试**：`packages/dsh-quality-gate/test/quality-gate.test.ts` 的 TC-6501（主会话照常执行并记录）、
TC-6502（子会话跳过：命令执行计数 0、不写 gate、日志有跳过说明）、TC-6503（子会话写入后主会话指纹触发
命中并跑完整命令集）、TC-6505（子会话多次 turn-stopping 只记一次日志）；TC-6504 由
`dsh-evidence-gate` 既有「缺 PASS 门禁就拒绝」用例覆盖（断言未改）。

**边界**：跳过只针对收尾自动门禁；子会话的写后 lint（`tools/post-execute`，本仓库约 7s 的
`typecheck-all.sh`）不在本次范围，仍按配置执行。steer 文案抽到 `src/turn-stop.ts`，使 `hooks.ts`
文件行数与 `evaluateTurnStop` 函数行数不超过结构规范基线。

## 6. 为什么这样切分

- **一个关注点一个插件**：门禁可以单独失效（例如先只上 quality-gate），不影响其它环节。
- **确定性放在宿主**：命令、白名单、上限都在 `Config` 里；模型只能在既定轨道上行动。
- **证据优先于声明**：`mission_complete` 不读模型的“我完成了”，只读门禁记录与证据账本。
- **可回滚**：写前快照让“Agent 改坏了”变成一次 `audit_rewind`，而不是一次 git 考古。
