## [0.10.1] — 2026-12-24

### 性能 · 委派子会话不再白等收尾门禁（`dsh-quality-gate`）

子代理每次改完文件，turn 结束前都会串行 await `agent/turn-stopping` 钩子；`dsh-quality-gate` 在
`pendingWrites > 0` 时会自动跑完整命令集（本仓库 `verify.sh --quiet` 约 180s）。实测三个子会话
`step/end → turn/end` 间隔 193s / 182s / 186s，门禁日志的 `收尾门禁 PASS（触发：pendingWrites）`
时间戳与 `turn/end` 同一毫秒；两个无写操作的会话间隔 0s。

- **跳过委派子会话（AC-001）**：`evaluateTurnStop` 入口先看 `parentSessionIdOf(agent)`
  （`session.header.parentSession`，`dsh-eng-core`）；非空 → 直接返回：不跑命令、不写 gate 记录，
  只记一条 info 日志「委派子会话跳过收尾门禁（由主会话负责）」，`GateSessions.claimChildSkipLog`
  保证每会话只记一次。
- **主会话不变（AC-002）**：`pendingWrites` / `fingerprint` 两个触发器与既有指纹基线逻辑
  （`decideTrigger`）未改；子会话写入后，主会话下一次 turn-stopping 仍按 `fingerprint` 触发重跑完整命令集。
- **交付把门不变（AC-003）**：`mission_complete` 仍要求 `dsh-quality-gate` 的完整（`scope.full`）PASS
  且晚于最新 command/test 证据——子会话跳过自动门禁不会让没跑过门禁的改动被交付。
- **测试（AC-004）**：`packages/dsh-quality-gate/test/quality-gate.test.ts` 新增 TC-6501 / TC-6502 /
  TC-6503 / TC-6505（主会话照常执行并记录；子会话跳过且命令执行计数 0、不写 gate；子会话写入后主会话
  指纹触发命中；子会话多次 turn-stopping 日志只记一次）；既有断言零改动全过；TC-6504 由
  `dsh-evidence-gate` 既有「缺 PASS 门禁就拒绝」用例覆盖（断言未改）。
- **文档（AC-004）**：`docs/ARCHITECTURE.md` 新增 §5.42（跳过规则、约 180s 实测理由、质量由主会话/交付把关），
  §4 钩子表同步标注。
- **顺带**：`evaluateTurnStop` 的 BLOCK steer 文案抽取到 `packages/dsh-quality-gate/src/turn-stop.ts`，
  使 `hooks.ts` 文件行数与 `evaluateTurnStop` 函数行数不超过结构规范基线（未放宽任何阈值）。
- **回归（AC-004）**：`bash scripts/verify.sh --quiet` → exit 0；`bash scripts/standards-check.sh --quiet` → PASS。

### 使用者影响

- ① 委派子代理完成写操作后不再白等约 3 分钟的收尾门禁（主会话仍会在 turn 停止或显式 `quality_gate_run` 时跑完整命令集）。
- ② 结构规范基线随 `standards_check` 收敛（53 条已消除违规移出基线，棘轮更紧）。
- ③ 升级后需重启宿主。

## [0.10.0] — 2026-12-23

### 修复 · 仓库声明了结构规范（standards.json）却可以整个跳过 standards 门禁完成交付（`dsh-evidence-gate` / 真机 gateway 案例）

真机缺陷：`golang/gateway`（真机项目）有 `.dsh/engineering-suite/standards.json`
（`maxFileLines: 400` 等）与 1446 行的 `internal/server/server.go`（无基线，全部违规算新增），
但 `quality-gate.json` 只有 `go test ./...` + `go vet ./...`，且 `requireStandardsGate` 未配置。
旧实现把它解析成布尔默认 `false` → 交付流水线从未调用 `standards_check`，`mission_complete` 也不要求
standards 门禁，结构规范被整个绕过。

- **三态判定（AC-001）**：`requireStandardsGate` 改为三态（`packages/dsh-evidence-gate/src/config.ts`
  `requireStandardsGate?: boolean`；`standards.ts:decideStandards`）。显式 `true` → 要求；显式 `false` →
  不要求但**必须记录人工豁免**（`finalizeDelivery` 先写一条 `manual` 证据、回执绑定它、交付报告写明
  "规范门禁人工豁免已留痕"，不得静默）；**未写**且仓库有 standards 声明 → **自动要求**本轮 standards
  门禁 `PASS`；未写且无声明 → 不要求（现状不变）。
- **standards.json 的发现（AC-001）**：复用 `dsh-eng-core` 的 `projectArtifactOf(layout, <repo>/standards-gate.json,
  'standardsFile', 'standards.json')`——仓库显式 `standardsFile` 优先，否则布局根的
  `.dsh/standards.json` / `.dsh/engineering-suite/standards.json`（与 standards-gate、doctor、conformance、
  suite-doctor 同一条解析规则，未新写第二套路径规则）。
- **被要求时的检查（AC-002）**：沿用 PASS + 晚于最新 command/test 证据（同毫秒算陈旧）+ `kind=gate` 台账行
  防伪造；缺任一 → 拒绝清单点名 `standards`，下一步为 `standards_check` → 重跑 `quality_gate_run` →
  `mission_complete`。
- **插件未挂载（AC-003）**：`tools.get('standards_check')` 探测不到且仓库有 `standards.json` → 拒绝交付，
  文案给出两条路：挂载 `dsh-standards-gate`，或由人在项目配置显式 `requireStandardsGate=false` 豁免。
- **测试（AC-004）**：`packages/dsh-evidence-gate/test/evidence-gate.test.ts` 新增 TC-6201..TC-6205
  （无配置+有 standards.json 自动要求并拒绝 / PASS 且新鲜后通过、显式 false 记录豁免、项目级 false 豁免、
  插件未挂载两条路、显式 true 且门禁陈旧、无配置+无 standards.json 不要求）与显式 `standardsFile` 定位用例；
  既有 61 条断言零改动全过（68/68）。
- **文档（AC-004）**：`docs/ARCHITECTURE.md` 新增 §5.7.2（三态规则、为什么默认自动要求 + gateway 案例、
  fail-closed 三条、未挂载两条路），§5.2 配置表补充 `requireStandardsGate` / `standardsGateSource`；
  证据门禁提示词章节同步生效值与豁免留痕说明。
- **回归（AC-004）**：`bash scripts/verify.sh --quiet` → exit 0；`bash scripts/standards-check.sh --quiet` → PASS。
  行为变化仅限交付侧 standards 轴：`dsh-evidence-gate` 的既有用例（含原显式 `requireStandardsGate: true`
  的 adopted/forgery 用例）断言未改。

### 修复 · doctor 自检同步 standards 门禁三态语义（`dsh-eng-core`）

`suite_status` / `doctor` 的 `deliver.standards-consistency` 检查还停在旧语义
（`evidence.value?.['requireStandardsGate'] === true`），未配置时一律报"未要求规范门禁
（requireStandardsGate=false）"——与上一刀之后的真实交付行为矛盾：仓库声明了 `standards.json` 时交付会
**自动要求** standards 门禁 PASS，自检却告诉用户没要求。

- **三态判定（AC-001/AC-002）**：`deliver.standards-consistency` 改为读三态（与
  `dsh-evidence-gate/src/standards.ts:decideStandards` 对齐），判定落在新模块
  `packages/dsh-eng-core/src/standards-consistency.ts`（`doctor.ts` 只调用它：`doctor.ts` 与 `checkWorkspace`
  的长度已在规范基线里，继续堆在 `doctor.ts` 会触发 standards 门禁的"恶化"；抽出来反而让两者都回到基线内）：
  - 未配置 + 仓库有 standards 声明 → `ok`：`未显式配置，但仓库声明了结构规范：交付会自动要求最新一条 standards 门禁 PASS（<路径>）`；
  - 未配置 + 无声明 → `ok`：`仓库未声明结构规范，不要求规范门禁`；
  - 显式 `true` → 维持现状（有声明 `ok`，无声明 `missing` + `required` + fix）；
  - 显式 `false` → `partial`（`recommended`）：`已显式豁免（requireStandardsGate=false）：交付时不会要求
    standards 门禁，但会留下一条例外证据（manual 豁免留痕）`（有声明时补路径并说明豁免会写进交付报告），
    不再把人工豁免报成中性的 `ok`；
  - `.dsh/evidence-gate.json` 读不出来 → `unknown`（§5.13 约束 1：读不到就不说 ok）。
- **声明解析（AC-001）**：复用既有 helper，不新写路径规则——doctor 里 build 段已有的
  `readProjectConfig(layout, 'standards-gate')` + `projectArtifactOf(layout, value, 'standardsFile', 'standards.json')`
  （`standardsFile` 优先，否则布局根 `.dsh/standards.json` / `.dsh/engineering-suite/standards.json`），
  与 `dsh-standards-gate`、`dsh-evidence-gate`、`conformance` 读的是同一套。
- **测试（AC-003）**：`packages/dsh-eng-core/test/doctor.test.ts` 新增 TC-6301（未配置+有声明→自动要求）、
  TC-6302（显式 false→`partial` 且写明 manual 豁免留痕）、TC-6304（未配置+无声明→不要求；配置不可读→unknown）、
  TC-6305（显式 `standardsFile` 指向非默认路径存在→自动要求；指到缺失文件时默认位置不算声明）；
  既有"显式 true 无声明 → missing"用例即 TC-6303，仅加编号与 `severity`/`fix` 断言（原断言未改、未删）。
- **文档（AC-003）**：`docs/ARCHITECTURE.md` §5.7.2 补充"自检同步（`dsh-eng-core` 的 `doctor`）"一段，
  写明三态文案、同一套声明解析与 `unknown` 分支。

### 使用者影响（v0.9.9 → v0.10.0）

- **①：有 `standards.json` 的项目，交付现在必须有本轮 `standards_check` 的 PASS**——此前只需 quality 门禁；gateway 这类声明了结构规范的项目会被拦下，直到跑过 `standards_check`（且门禁晚于最新 command/test 证据）后才能交付。
- **②：要跳过必须由人显式豁免**——在项目配置 `.dsh/evidence-gate.json` 写 `requireStandardsGate: false`，并会留下一条 `manual` 豁免证据（回执绑定、交付报告可见），不会静默跳过。
- **③：`suite_status` 自检文案同步为"自动要求"**——仓库有 `standards.json` 而未显式配置时会报"交付会自动要求最新一条 standards 门禁 PASS"；显式豁免会显示 `partial` 并提示留痕。
- **④：升级后需重启宿主**——交付侧判定与 doctor 自检都在宿主进程内加载，不重启就仍按旧规则（不要求 standards 门禁）。

## [0.9.9] — 2026-12-17

### 修复 · 授权解析兼容 `dsh-chat-interaction` 0.4.2 的包装回复：真机上「所有会话被判未授权」的根因（`packages/dsh-eng-core`）

真机缺陷：`dsh-chat-interaction@0.4.2` 把 `api.authorization()` 的返回值改成了 `ApiResult`——
成功是 `{ ok:true, value:{ authorized, restricted } }`、失败是 `{ ok:false, code, message }`
（`dist/api.js` 的 `ok(value)` / `fail(code, message)`）。`packages/dsh-eng-core/src/authorization.ts`
的 `interpret()` 只读顶层 `reply.restricted` / `reply.authorized`，在这两种形状下它们永远 `undefined`，
于是每个回合都落到 `return { state: 'unauthorized' }`——授权闸门把**所有人**（本地 TUI 与已授权聊天
也一样）都判成未授权，工具面只剩知识库可读。

- **成功侧（AC-001）**：`value` 是对象时优先读它的 `authorized`/`restricted`，缺字段回退顶层；顶层平铺
  形状（0.4.0–0.4.1）照旧可读。优先级不变：`restricted === false` → `unrestricted`；`authorized === true`
  → `authorized`；其余 → `unauthorized`。
- **失败侧（AC-002）**：读 `code` 与 `message`。`code === 'no-target'`（或旧平铺形状没有 `code`）→
  `no-target`，`reason` 引用 `message`；其它 `code` 仍按失败读取 fail-open（记一行日志 + `unrestricted`），
  不误判成拒绝。
- **fail-closed（AC-003）**：字段全缺或类型不对仍 `unauthorized`；`restricted:true` + `authorized:false`
  仍 `unauthorized`。既有断言零改动。
- **测试（AC-004）**：`packages/dsh-eng-core/test/authorization.test.ts` 保留全部平铺形状旧用例，新增
  TC-6001..TC-6006 与 TC-6009（0.4.2 嵌套成功 / 嵌套 `restricted:false` / 平铺回归 / 嵌套
  `authorized:false` / `ok:false+no-target` 的 `message` / 字段缺失 fail-closed / `ok:false` 非
  `no-target` fail-open）与 TC-6007 契约用例：冻结的 0.4.2 真实样本常驻断言，并在本机装有
  `~/.dsh/profiles/tui/node_modules/dsh-chat-interaction/dist/api.js`（0.4.2）时直接调其
  `createChatApi(...).authorization()` 的真实返回值做 live 断言。
- **文档（AC-001/AC-002）**：`docs/ARCHITECTURE.md` §5.40 写明两种回复形状（平铺 0.4.0–0.4.1 / 嵌套
  `value` 0.4.2）都要认、`fail()` 的 `code`/`message` 也要读，并记录本次真机根因。

### 使用者影响（v0.9.8 → v0.9.9）

- **①：这是真机 bug 的修复**——在 `dsh-chat-interaction@0.4.2` 下，授权闸门此前会把**所有会话**判成未授权
  （只剩 `kb_search` / `kb_status` 可用），因为解析只读顶层字段而 0.4.2 把答案包在 `value` 里；升级后已授权会话恢复正常。
- **②：未授权会话仍只读知识库**——授权边界没有放宽，未授权会话能用的仍然只有 `kb_search` / `kb_status`。
- **③：升级后需重启宿主**——授权解析在每次回合发生时读取新代码，不重启就还是旧解析，所有会话仍会被判未授权。

## [0.9.8] — 2026-12-14

### 变更 · 15 个插件接受 dsh 0.3.x：40 行 peer 上界放宽到 `<0.4.0-0`，0.4 仍被拒（15 个 `package.json`、`docs/RC1-COMPAT.md`）

rc1（`@deepseek-ai/dsh@0.3.0-rc.1`）自带的 `evaluatePluginCompatibility` 会逐个校验 `@deepseek-ai/dsh*` peer 范围，
而我们 15 个插件声明的是 `">=0.2.0-rc.1 <0.2.3-0"`——不覆盖 `0.3.0-rc.1`。这不是警告：rc1 的插件管理器对未豁免的
不兼容包是**拒绝安装**（`rejected(preflight, "nothing was installed")`），已安装的是**启动时拒绝加载**
（profile 启动时对该 profile 拒绝加载，直到为这些确切版本授予豁免）。所以「代码不改」不等于「装上就能跑」，
清单必须跟上；这条改动就是那 40 行声明。

- **清单（AC-001）**：`@deepseek-ai/dsh-agent` / `-dsh-llm` / `-dsh-tools` / `-dsh-subagent` / `-dsh-subprocess`
  五个 peer 的上界从 `<0.2.3-0` 改为 `<0.4.0-0`，共 **40 行 / 15 个 `package.json`**
  （`grep -c "<0.2.3-0" packages/*/package.json` 全为 0；`<0.4.0-0` 计数 40；
  `git diff --stat` = 15 files changed, 40 insertions(+), 40 deletions(-)）。**只换字符串**：键名、行序、
  `@deepseek-ai/cordis: "^4.0.4"`、`engines`、`exports`、`dsh.bundle` 一个字符没动，源码零改动（AC-004）。
- **实测三条边界（AC-002）**：用 rc1 自己的判定器（`.tmp/rc1/install/node_modules/@deepseek-ai/dsh-app-boot`
  的 `evaluatePluginCompatibility(manifest, exemptions, runtimeVersion)`）把 16 个 `package.json` 原样喂进去、
  只换 `runtimeVersion`：`0.2.2-rc.5` **16/16 通过**、`0.3.0-rc.1` **16/16 通过**（改动前是 1/16）、
  `0.4.0-rc.1` 与 `0.4.0` 各 **15 个被拒**（唯一通过的是没有 dsh peer 的 `dsh-eng-core`）——
  上界确实把 0.4 关在门外，没有被改成无上界。
- **文档（AC-003）**：`docs/RC1-COMPAT.md` §4.1 从「必须改」改为「**已改（v0.9.8）**」，写入这次改动的
  40 行清单（文件 / 行号 / peer 名）与三条边界的实测矩阵（含 `0.3.0` / `0.4.0` 正式版），
  §0 结论摘要、§3.3 #20、§7 核对表与 §8.2 风险 1 同步为「已改」。
- **回归**：`bash scripts/verify.sh --quiet` → all green（build / type-check / per-package tests / cross-package
  integration / tooling self-test / host API audit 六段）；`bash scripts/standards-check.sh --quiet` → PASS
  （exit 0，零新增/零恶化：本次只动 `package.json` 与 Markdown，不进结构规范的源码口径）。

### 使用者影响（v0.9.7 → v0.9.8）

- **①：dsh 0.3.x 上那道「不兼容就拒绝安装 / 拒绝加载」的硬闸不再拦本套件**——rc1 的兼容性预检
  对 15 个插件由「不兼容」变为「兼容」（`0.3.0-rc.1` 16/16），安装与加载路径不再因 peer 上界被拒；
  `0.2.2-rc.5` 同时仍然通过，同一份清单继续覆盖 0.2.x。
- **②：0.4 仍会被拒，这是有意的**——上界是 `<0.4.0-0` 而不是 `*`：`0.4.0-rc.1` 与 `0.4.0` 实测 15 个包全部 REFUSED。
  dsh 0.4 发布时需要重新评估兼容并单独放宽，不会「悄悄」装上。
- **③：这条改动不解决 rc1 的 Node 下限**——rc1 要求 Node `^24.22.3 || >=26.13.1`（本机 `v24.18.0` 仍低于下限）；
  本次只解决「清单被判不兼容」，不解决运行时版本要求，升级 rc1 前仍需先升 Node。
- **④：安装 / 升级完要重启宿主**——兼容性判定发生在 profile 启动时：不重启就还是上一次的判定结果与上一次的清单，
  「拒绝安装 / 拒绝加载」不会因为换了包而自行消失；升级后重启宿主，才会按新的 `>=0.2.0-rc.1 <0.4.0-0` 重新评估。

## [0.9.7] — 2026-12-11

### 修复 · 已交付的 mission 不能被重新打开：`spec_amend` / `spec_create` / `orchestrate` 对 `delivered` 一律硬拒绝（真机踩到的破坏性缺陷）

用户真机踩到：对一条**已交付**的 mission 调 `spec_amend`，交付事实被静默抹掉。
根因是 `packages/dsh-spec-gate/src/amend.ts` 的写入**无条件**写 `status: 'draft'`——它只检查 mission
是否存在、规格是否存在，完全不看 `mission.status`；同一个洞还有三条平行入口：`spec_create` 复用同一
missionId（以及"省略 missionId、改写会话绑定的 mission"这条隐式路径）同样把 `delivered` 重置成 `draft`；
`orchestrate` 的 `start` 则**先 `bindSession` 再检查阶段**，对已交付 mission 调 `start` 会把会话重新绑定
到这份"已完成"的工作上，`rerun`/`resume`/`advance` 也会继续写阶段记录。回执绑定的是交付那一刻的修订、
门禁、证据与阶段记录，任何之一被改写，"已交付"就不再描述事实。

- **规格侧（AC-001/AC-003）**：新增 `packages/dsh-spec-gate/src/delivered.ts`，集中拒绝文案
  （`mission <id> 已交付：回执不可改写，规格不能再改。要改需求请用 spec_create 新建 mission…`）与
  `specCreateTarget()`——`spec_create` 的显式 `missionId` 与会话绑定 mission **两条路径**都在解析处拒绝
  delivered（解析只读，拒绝发生在任何写入之前）。`amend.ts` 在 `amendMissionSpec` 入口拒绝 delivered
  （连 `planAmendment` 都不跑）；`tools.ts` 的 `spec_amend` 在预算分支（`budgets` / `part: 'budget'`，
  它同样会写 `status: 'draft'`）之前也更早拒绝。
- **编排侧（AC-002/AC-003）**：`packages/dsh-orchestrator/src/advance-guards.ts` 把 `blocked` 的 latch
  扩成 `finishedMissionRefusal(mission, action)`（`delivered` 先判，`blocked` 语义不变），
  `sequence.ts` 的 `start`/`rerun`/`resume`/`advance` 复用它——判定位于各自函数入口，**早于
  `bindSession`、阶段工件写入与 `setStatus`**，拒绝路径一行不改。
- **测试（AC-003/AC-004）**：`dsh-spec-gate` 新增 5 条（TC-5503 amend 拒 delivered 且 `mission.json`
  逐字节一致；TC-5503b 预算路径同样拒绝；TC-5504 `spec_create` 显式 missionId 拒绝且 spec 未变；
  TC-5504b 省略 missionId 的会话绑定路径同样拒绝；TC-5501 未交付 mission 的 amend 行为不变）。
  `dsh-orchestrator` 新增 5 条（TC-5505 `start` 拒绝且 `state/sessions/*.json` 与会话绑定逐字节不变；
  TC-5506a/b/c `rerun`/`resume`/`advance` 均拒绝且 `mission.json` + `stages/` 逐字节一致；
  TC-5502 未交付 mission 的 `start` 照旧绑定会话）。两处"逐字节"都用整目录快照对比，
  而不是字段断言——原缺陷正是一次"字段看起来还对"的改写。
- **既有断言变更（一处，必须说明）**：`dsh-orchestrator` 的「a receipt from an earlier round cannot stamp
  the current one」原先"先完整交付一次，再 `rerun` implement 进入新一轮"；`rerun` 对 delivered 现在是拒绝，
  该设置已不可能。用例目的不变（上一轮的回执不得给本轮盖章），改为**进入 delivery 之前**签发回执再进入，
  断言仍是「这是上一轮的回执」+ delivery 阶段记为 failed；原来"交付后 `advance` 说已是最后一个阶段"的断言
  与新规则（delivered 拒绝 `advance`）直接矛盾，已随设置一起移除。其余既有用例一条未删、未放宽。
- **文档**：`docs/ARCHITECTURE.md` §5.8（规格增/改/删）与 §5（编排）各补一段/一条：已交付 mission 不可再被
  规格或编排改写，要改需求请新建 mission（新 mission 有自己的审批与回执）。
- **回归**：`bash scripts/verify.sh --quiet`、`bash scripts/standards-check.sh --quiet` 全绿
  （结构规范保持零新增/零恶化：`amend.ts` 的 `amendMissionSpec` 与 `sequence.ts` 都在基线上，改动是行数中性的）。

### 使用者影响（v0.9.6 → v0.9.7）

- **①：已交付 mission 的规格与编排操作会被拒绝**——对 `delivered` 的 mission 调 `spec_amend` / `spec_create`，
  或调 `orchestrate` 的 `start` / `rerun` / `resume` / `advance`，都会收到明确的拒绝文本（回执不可改写）；要改需求请用
  `spec_create` 新建 mission（新 mission 有自己的审批与回执）。
- **②：拒绝是逐字节无副作用的**——`mission.json`、`stages/`、`evidence` 账本与 `state/sessions/*.json` 会话绑定都不变，
  不存在"改了一半"的中间态（新增用例以整目录逐字节快照钉住）。
- **③：升级后需重启宿主**——拒绝逻辑在插件加载期生效，不重启则旧进程仍会接受对已交付 mission 的改写。

## [0.9.6] — 2026-12-11

### 修复 · doctor 误读 `im.unmappedWorkspace=local`：策略解析补第三种值、未知值显式记录；通道注册后清除陈旧的「未安装」缺陷（`dsh-suite-doctor`、`dsh-interaction-gate`）

真机上 `suite_status` 与 `interaction_status` 对同一个工作区给出了相反的答案：前者报 **required 阻塞**
`runtime.im-approval-workspace`，说 `im.unmappedWorkspace=refuse`、"每次审批都会被拒"；后者如实说"这个工作区
不走 IM，审批交给宿主接缝"。根因在解析层：`packages/dsh-suite-doctor/src/probe.ts` 里的
`parseWorkspaceMapping()` 只接受 `'refuse' | 'host-default'`，投影里真实的 `policy: 'local'`
（profile `~/.dsh/profiles/tui/cordis.patch.yml` 的 `im.unmappedWorkspace: local`）被**静默丢弃**成 `undefined`，
随后 `im-approval-workspace.ts` 的 `mapping.policy ?? 'refuse'` 就把它当成默认的 `refuse`——一次"读不懂"
变成了一个"必需失败"，而工作区的审批根本没打算发 IM 卡片。

- **策略表与运行时同源（AC-001）**：投影解析从 `probe.ts` 拆到 `packages/dsh-suite-doctor/src/workspace-mapping-probe.ts`
  （`probe.ts` 是远超结构规范上限的文件，拆分让解析规则单独可读，也让用例能直接对准它）：
  `WORKSPACE_MAPPING_POLICIES = ['refuse', 'host-default', 'local']` 是运行时的镜像，事实类型来自
  `im-approval-contract.ts` 的 `WorkspaceMappingFact['policy']`（`local` 本来就在类型里，漏的只是解析）。
  `local` 不再被丢弃；`host-default` 仍是**建议**、`refuse` 仍是必需失败。
- **未知值不再静默（AC-001/AC-002）**：`policy` 存在但不在表里（例如 `"whatever"`）时，事实里仍然**没有**
  policy（未命中的工作区照旧按 `refuse` 判定，fail closed），但会往 `problems` 里记一条
  `im.unmappedWorkspace 报告了本 doctor 不认识的值 …：按缺失处理，未映射工作区仍按 refuse 判定——doctor 与
  运行时的策略表不同步，请升级 dsh-suite-doctor`，并通过检查文案的「映射配置问题」段落可见。**缺字段**
  （更老的服务）与**未知值**是两种事实：前者按文档默认判定、不记问题。负面约束保持：`policy` 缺失不会被
  当成 `local` 放行。
- **陈旧的「chatInteraction 未安装」缺陷（AC-003）**：`im.channel=auto` 且本插件先 apply 时，启动探测会记一条
  `IM 通道不可用（…）：chat-interaction 未安装…`；服务随后 provide、通道注册成功，这条记录却**永远留着**，
  于是 `suite_status` 的 `runtime.interaction-problems` 一直是 `partial`，`interaction_status` 的「通道缺陷」
  也一边说"未安装"、一边显示 `phase=registered`。修法：**注册成功时清除**被取代的记录（`InteractionRegistry`
  新增 `clearProblems(match)`，`im-binding.ts` 的 `attach()` 在注册成功后清掉 `IM 通道不可用（` /
  `IM 通道注册被拒绝：` 两类）。选"清除"而不是"标注已恢复"的理由：这张表是**实时缺陷清单**（两个面都直接渲染它），
  一条已经不成立的话留在里面就是这次的矛盾本身；时间线不丢——插件日志里那条记录仍在。清除同时从去重缓存里
  删除被清掉的串，**再次发生**的同一故障会重新被记录（否则第二次故障会被"已经记过了"吞掉）。
  实现上把"有界缺陷清单"与"注册成功取代哪些记录"各拆成一个小文件（`src/problems.ts`、`src/im-problems.ts`）：
  `channels.ts` / `im-binding.ts` 都已经踩在结构规范的文件行数基线（棘轮）上，任何净增长都会让
  `standards-check.sh` 报恶化——拆出去同时满足了"一个文件只讲一件事"。
- **回归（AC-004）**：`dsh-suite-doctor/test/im-approval-workspace.test.ts` 新增 5 条端到端用例（TC-5301
  `local ⇒ ok`、TC-5303 `refuse ⇒ missing/required`、TC-5304 `policy 缺失 ⇒ 仍按 refuse 报 missing`、
  TC-5305 `host-default ⇒ 不是 missing`，外加一条未知值 `"whatever" ⇒ 仍按 refuse + 映射配置问题里有一条`），
  断言走的是真探针（`suite_status` → `im(workspace)` → `parseWorkspaceMapping` → 检查），而不是直接构造事实；
  `dsh-interaction-gate/test/im-reactive.test.ts` 新增 2 条序列用例（TC-5302 缺失→注册后缺陷消失、
  失败→成功→再失败仍被记录）。既有用例一条未删、断言未放宽（`chat-channel.test.ts` 里"服务始终缺失时
  problems() 必须写明原因"照旧成立——清除只发生在注册成功这一条路径上）。**反向验证**：把编译产物分别改回
  旧行为（丢弃 `local` / 不记未知值 / 不清缺陷）后，TC-5301、未知值用例与两条序列用例各自失败，改回后全绿。
- **文档**：`docs/ARCHITECTURE.md` §5.18 增加两条——「doctor 的策略解析必须与运行时同源，未知值必须显式记录」
  与「`problems()` 是实时清单，不是历史」，写明这次的失败模式与"清除 vs 标注"的选择理由。
- **验证**：`bash scripts/verify.sh --quiet`、`bash scripts/standards-check.sh --quiet` 全绿（命令与输出见交付报告）。

### 门禁 · 规格批准前不能跑门禁/登记证据/派单/交付：阶段准入表（`dsh-eng-core`）

上一刀（0.9.5）只把**写操作**锁在已批准的规格上。不写仓库文件的工具此前没有任何前置条件，于是真机出现了
这个顺序：mission `immudb-1-9-x-lean-20261210-161412` 的规格批准于 09:31:35，而 08:36:27 / 08:42:51
已经跑过两次 `quality_gate_run`（PASS）、08:42:51 用 `team_delegate(role=qa)` 派了子代理、08:50:59
用 `evidence_record(command)` 登记了证据。在被审批的对象尚未批准时产出的门禁裁决，不是关于那次批准的证据。

- **集中维护的两张表（AC-001）**：新增 `packages/dsh-eng-core/src/stage-admission.ts`。
  `SPEC_APPROVED_TOOLS` = `quality_gate_run`、`evidence_record`、`mission_complete`、`release_record`、
  `deploy_plan`、`deploy_run`、`deploy_verify`、`deploy_rollback`、`coverage_check`、`mutation_check`、
  `flaky_check`、`budget_check`、`contract_check`、`secret_scan`、`dependency_audit`、`split_plan`、
  `team_delegate`（17 个，测试逐字钉住集合）；`IMPLEMENT_STAGE_TOOLS` = 只有 `team_delegate`，它额外要求
  `mission.stage === 'implement'`。插件不持有任何条目：17 个注册点一行未改。
- **判定从 mission 记录读（AC-002）**：`resolveStageAdmission({ stores, toolName, agent })` —— 未绑定
  mission 放行（API 嵌入 / 聊天 / `spec_create` 之前的非 mission 场景）；工具不在表里放行（连 store 都不读）；
  绑定的 mission **没有已批准的规格**（`mission.spec?.approvedAt` 缺失，**裸 mission 与读不出 `approvedAt`
  的损坏记录都在内**）→ 拒绝并给出"先 `test_design_review` → `spec_approve`"；`team_delegate` 在已进入
  流水线（有 stage）但不是 `implement` 阶段 → 拒绝并点名当前阶段与要求阶段。拒绝时**不调用原工具**
  （原 `execute` 0 次调用，由 TC-5103/TC-5104/TC-5105/TC-5203/TC-5204/TC-5205 的计数桩钉住）。
- **接线仍在唯一的包装器里（AC-003）**：`guardTool` 在调用原 `execute` 前先判定阶段准入，拒绝时与未授权
  会话一样**返回文本**；workspace 与会话绑定从**调用时的执行上下文**（`exec.agent.session.header.cwd` +
  会话绑定）读取，所以插件侧零改动、也不可能各自放宽。`ToolAuthorization.admission` 是可选的**追加**判定，
  在表之后求值（返回 `undefined` 不能撤销表里的拒绝）。`kb_*`、`spec_*`、`test_design_review`、`orchestrate`、
  `plan_*`/`adr_*`、`interaction_*`、`suite_status`、`audit_report`、各 `*_status` 等 20 个表外工具
  在批准前照常可用（TC-5107 与表外工具用例逐一钉住）。
- **fail-closed，与 0.9.5 的授权接缝相反**：`stageAdmissionRefusal` 把读取抛错（store 抛错、会话绑定里的
  mission id 逃出 missions 目录）转成拒绝文本并按"规格未批准"处理——这里的默认动作是跑门禁、签回执，
  "读不到"若放行，坏掉的 `mission.json` 就是静默绕过。`resolveForAgent` 把"未绑定"与"绑定了但记录解析
  不出来"都报成 `undefined`；后者由工具正文自己的 mission 解析拒绝（`team_delegate` 另有 §5.38.5 的
  fail-closed 文案）。
- **作用面（诚实记录）**：第一版把第 3 条限定为"`mission.spec` 已存在但未批准"（为守住既有夹具：5 个包
  的用例直接 `MissionStore.create()` 一个没有 `spec_create` 的裸 mission 跑门禁/派单）。这条边界在同一个
  未发布版本内被收紧为字面语义——"还没提交规格"不是豁免，"什么都没被批准"正是门禁不能运行的状态。
  详见下一条。
- **回归与证据（AC-004）**：新增 `packages/dsh-eng-core/test/stage-admission.test.ts`
  （TC-5101..TC-5107 + TC-5203..TC-5205 + 结构/边界断言，17 条用例）；`docs/ARCHITECTURE.md` §5.41
  写明两张表、判定顺序、接入方式、三段拒绝文案与测试面。

### 门禁 · 裸 mission 不是已批准的 mission：阶段准入收紧到字面语义（`dsh-eng-core` + 5 包夹具）

上一刀留下的口子：判定条件是「`mission.spec` 已记录 **且** `approvedAt` 缺失才拒」，于是**从未
`spec_create` 的裸 mission** 仍能跑 `quality_gate_run`、派 `team_delegate`、登记 `evidence_record`、
走到部署与交付。可"还没提交规格"不等于"规格已批准"——它恰恰是"没有任何东西被批准"的状态。本刀把条件
改成字面语义，并给被它暴露出来的既有夹具补上"写入并批准规格"这一步（**没有删除/跳过任何用例、
没有改任何阈值**；唯一的断言改写是下表中 `dsh-role-guard` 非 implement 阶段的用例——它们要断言的那一层
已被集中阶段表接管，见下）。

- **判定（AC-001/AC-002）**：`resolveStageAdmission` 中"`mission.spec` 已记录"这个前置条件被删除——
  绑定 mission 且 `mission.spec?.approvedAt` 缺失 → 拒绝（裸 mission、损坏记录同样）；只有**未绑定
  mission** 放行；读取抛错仍 fail-closed。`IMPLEMENT_STAGE_TOOLS`（`team_delegate`）的
  `mission.stage === 'implement'` 要求不变，两段拒绝文案仍分别点名「规格未批准」与「当前阶段不是 implement」。
  进入判定时"已批准"蕴含"规格存在"，所以阶段规则里多余的 `spec` 前置条件一并删除（行为等价）。
- **受影响的既有夹具（AC-003）**：七处夹具改为在建 mission 后调用 `store.update` 写入
  `status: 'spec-approved'` + `spec.approvedAt`（与 `spec_approve` 落在记录上的形状一致）：

  | 包 | 夹具 | 受影响的既有用例 |
  |----|------|------------------|
  | `dsh-quality-gate` | `test/budget.test.ts:bindMission`、`test/contract.test.ts:bindMission`、`test/observe.test.ts:bindMission`、`test/quality-gate.test.ts:bindMission` + 两处内联 `create` | 20 条（`budget_check` 3、`contract_check` 3、shadow/observe 9、`quality_gate_run` 与收尾门禁 5） |
  | `dsh-coverage-gate` | `test/coverage-gate.test.ts:bindMission`、`test/mutation.test.ts:bindMission` | 16 条（`coverage_check` / `flaky_check` / `mutation_check`） |
  | `dsh-supply-chain-gate` | `test/supply-chain-gate.test.ts:bindMission` | 10 条（`secret_scan` / `dependency_audit` / 状态查询） |
  | `dsh-deploy-gate` | `test/deploy-gate.test.ts:deliveredMission` | 41 条（`deploy_plan` / `deploy_run` / `deploy_verify` / `deploy_rollback` / `deploy_status`） |
  | `dsh-role-guard` | `test/split-gate.test.ts:missionAt`、`test/stage-delegations.test.ts:missionInImplement` | 15 条（拆分准入 13、委派台账 2） |
  | `dsh-evidence-gate` | `test/evidence-gate.test.ts:seedMission`（两处内联 `create`+`bindSession` 改用它）、`mission_complete blocks without an approved specification` 与 `force can never bypass the gate, the spec or a stale gate` | 4 条（两条 standards 用例只换夹具；两条 `mission_complete` 用例改成"调用者绑定已批准 mission + 显式指向未批准 mission"） |
  | `dsh-orchestrator` | `test/split-plan-tool.test.ts`（`split_plan` 的裸 mission 用例） | 1 条（改为断言阶段准入拒绝，标题同步） |

  用例条数一处未减（改动前后逐文件 `test(` 计数一致；`dsh-eng-core` 的 `stage-admission.test.ts` 是
  14 → 17，新增的 3 条就是下面的 TC-5203..TC-5205；`dsh-orchestrator` 的 `split-plan-tool.test.ts` 是
  15 → 16，新增的那条钉住正文自己的 AC-oracle 拒绝）。
- **`dsh-role-guard` 的两类处理（AC-003 的"二选一"）**：`implement` 阶段的拆分用例补规格后**断言一字未改**
  （没有 plan 放行 / 已批准 plan 放行 / 摘要过期拒绝）。非 `implement` 阶段的用例（`spec-approve` /
  `split` / `split-review`）改为断言**阶段准入的拒绝**：`team_delegate` 由 `guardTool` 包装，集中阶段表
  先于插件正文判定，所以这些阶段到不了拆分准入（`先走 split` 文案不再出现）——这是收紧后的真实行为，
  用例改为点名"只能在 implement 阶段运行"、当前阶段与 `isError === false`（门禁拒绝是返回文本，不是抛错）、
  零子会话。拆分开关生效值的 5 条用例（服务优先 / 服务不可用回退 / 项目文件回退 / 真实装配）改成
  `implement` + 一份**未审核的 plan**：开关开启→未审核 plan 拒绝、关闭→放行，这是开关仍能在拒绝里被
  观察到的唯一状态，原有的回退留痕、"读不到不等于没开拆分"断言全部保留。
- **`dsh-evidence-gate` / `dsh-orchestrator` 的处理**：交付清单那两条用例要验证的正是"规格未批准"这一项，
  而第 3 条会在工具正文前就把它拒掉——所以把**调用者**（绑定已批准 mission，准入放行）与**目标**
  （显式指向另一条未批准 mission）分开，断言原文一字未改；目标那条的证据与门禁经 `store` 直接写入
  （工具路径正是被准入拒绝的那条），"其他项都在位、只差批准"的前提仍然成立。`dsh-orchestrator` 的裸
  mission 用例改为断言第 3 条的拒绝（`需要先有已批准的规格`、`spec_approve`、`split/` 目录未创建），
  并新增一条直接调用导出函数 `runSplitPlanTool` 的用例，保留正文自己的"还没有规格（没有 AC oracle）"分支。
- **新增用例（AC-004）**：`stage-admission.test.ts` 新增 TC-5203（裸 mission 拒 `quality_gate_run`）、
  TC-5204（拒 `team_delegate`，文案是「规格未批准」而非阶段）、TC-5205（拒 `evidence_record` 且证据账本
  仍 0 行），三条都断言原 `execute` **0 次**；TC-5206（未绑定 mission 放行）由既有 TC-5106 覆盖，未复制。
- **回归（实测）**：`bash scripts/verify.sh --quiet` → `all green.`（per-package build / type-check /
  per-package tests / cross-package integration / tooling self-test / host API audit 六段全过），
  `bash scripts/typecheck-all.sh` 与 `bash scripts/standards-check.sh --quiet` → `PASS — 无新增/恶化违规`。
  7 个受影响包的测试全绿：`dsh-evidence-gate` 61/61、`dsh-orchestrator` 16/16。

### 使用者影响

- **①：批准前跑不了门禁与派单**——规格提交后、批准前调用 `quality_gate_run` / `evidence_record` /
  `team_delegate` / 部署与交付等 17 个工具，会收到一段说明"先 `test_design_review` → `spec_approve`"的
  拒绝文本，工具不会执行。**裸 mission 同样被拒**：绑定了一个从未 `spec_create` 的 mission 的会话，
  不再能跑门禁、登记证据或派单——"还没提交规格"不是"可以先跑"。
- **②：批准后行为不变**——已批准规格的 mission、没有绑定 mission 的本地会话（API 嵌入 / 聊天 /
  `spec_create` 之前）行为与之前逐字一致；写操作仍由 spec-gate 独立拦截。
- **③：`team_delegate` 多一道阶段门**——规格已批准且 mission 已进入流水线时，只有 `implement` 阶段允许派单；
  其余阶段拒绝并点名当前阶段。

### 使用者影响（v0.9.5 → v0.9.6）

- **①：规格批准前不能跑门禁/登记证据/派单/交付**——包括**从未 `spec_create` 的裸 mission**：`quality_gate_run`、
  `evidence_record`、`team_delegate`、部署与交付类 17 个工具会**直接拒绝**（不执行），拒绝文本里给出下一步
  （`test_design_review` → `spec_approve`）。
- **②：`team_delegate` 只能在 `implement` 阶段**——规格已批准、mission 已进入流水线时，其余阶段拒绝并点名当前阶段。
- **③：`suite_status` 不再把 `im.unmappedWorkspace=local` 误报成 `refuse` 阻塞**——doctor 与运行时策略同源
  （`local` 正确解析为"不走 IM、交宿主接缝"）；`chat-interaction` 通道注册成功后，陈旧的「未安装」缺陷也会被清除。
- **④：升级后需重启宿主**——阶段准入与 doctor 的改动在插件加载期生效，不重启则旧进程仍按上一版准入规则运行。

## [0.9.5] — 2026-12-09

### 安全 · 未授权会话只能查知识库：17 个工具注册点统一走 `guardTool`（`dsh-eng-core` + 全部插件）

工具面此前不区分调用者来自哪里。IM 首次接进来之后，"手机上一个没有授权的聊天会话"和"终端操作员"
在插件看来完全一样：`spec_create`、`quality_gate_run`、`deploy_run`、写文件……谁都能调。上游
`dsh-chat-interaction` 0.4.0 提供了 `api.authorization()`，本刀把它接成一道**默认拒绝**的闸门。

- **四态解析（AC-001）**：新增 `packages/dsh-eng-core/src/authorization.ts`，结构性类型、**零新依赖**：
  读 `ctx.get('chatInteraction')?.api.authorization()`（**无参数** = 当前 agent 回合的会话，不猜"最近活跃
  的会话"）。四种答案：`unrestricted`（无服务 / 无 `authorization()` / `restricted:false`）、`authorized`、
  `unauthorized`（`restricted:true` 且未授权）、`no-target`（`ok:false`：这个回合没有绑定的会话）。
  解析失败（访问器抛错、方法抛错、回复不是对象）→ `unrestricted` + 一行日志：**读不到授权不得阻断本地面**，
  这是否决项，不是偏好。
- **包装器（AC-002）**：新增 `packages/dsh-eng-core/src/tool-guard.ts`（经子路径
  `dsh-eng-core/tool-guard` 导出：主入口 `index.ts` 的导出面已达仓库预算，与 `dsh-eng-core/split` /
  `dsh-eng-core/preview` 同一约定）。`guardTool(definition, { name, authorization })` 返回浅拷贝（`parameters` / `description` / 工具名等元数据不变，只替换 `execute`）；
  调用时先解析授权，`unauthorized` 且工具不在白名单（**只有** `kb_search`、`kb_status`，集中在 eng-core 的
  `CHAT_READONLY_TOOLS`）→ **不调用原 `execute`**，直接返回「本会话未获授权：只能查询知识库…」；
  `authorized` / `unrestricted` / `no-target` 原样执行（同一个返回值、同一个同步抛出、同一个 `this`）。
- **接线（AC-003）**：16 个包的 **17 个注册点**全部改为先 `guardTool(...)` 再 `ctx.tools.register(...)`——
  15 个插件的 `registerTools` 本地包装、orchestrator 的 `split_plan`、suite-doctor 的
  `suite_init`/`suite_config`。各工具的业务逻辑一行未改；插件侧不持有白名单（连 `CHAT_READONLY_TOOLS`
  都不引用，只从 eng-core 拿 `guardTool` / `authorizationResolver`）。**接线在 17 个文件里都是 0 行净增**
  （import 挂在已有的 `@deepseek-ai/dsh-tools` 行上、注册处的两行是原地替换）：这些文件都已超过
  `maxFileLines`，`standards-check.sh` 的棘轮不允许存量债务变大，所以本刀不去碰任何行的行数。
- **回归与证据（AC-004）**：新增 `packages/dsh-eng-core/test/authorization.test.ts` 的 TC-4901..TC-4909
  （18 条用例）：四态 × 白名单内/外、`authorization()` 抛错 → `unrestricted` 且记日志、`restricted:false`、
  `no-target`（含"不在回合内"）、包装器对 `unrestricted` 透明（返回值同一对象、同步抛出仍是同步、异步拒绝
  仍是同一个 Promise）、元数据保留、未授权调 `spec_create` / `quality_gate_run` 被拒且**原 `execute` 0 次
  调用**；TC-4909 是结构断言：扫描 `packages/*/src`，任何 `ctx.tools.register(` 不在 `guardTool` 里、
  或 eng-core 之外出现 `CHAT_READONLY_TOOLS` 都直接失败。**既有用例全部未改动**（`verify.sh` 全绿）。
- **已知边界**：`dsh-interaction-gate` 在 `im.channel=off` 下对 `chatInteraction` 仍是零触碰（既有硬约束，
  0 次查找 / 0 次属性访问），因此该模式下的 4 个 `interaction_*` 工具按本地会话处理；它们只能提问/通知，
  不能跑门禁、写 mission、部署或改代码。要堵上这个窄口需要先决定如何修改该插件的零触碰不变量。
  详见 `docs/ARCHITECTURE.md` §5.40。
- **使用者影响**：本地 TUI / SDK / 无 `chatInteraction` 的宿主行为**逐字不变**（`unrestricted`）；
  唯一的可见变化发生在**未授权的聊天会话**里：除 `kb_search` / `kb_status` 外，所有工具返回一句拒绝文本
  并说明"需要在已授权的会话里进行"，而不是执行后报错。

### 使用者影响（v0.9.4 → v0.9.5）

- **①：未授权会话只能查知识库**——`kb_search` / `kb_status` 放行，其余工具一律被拒绝并说明原因，不会执行后报错。
- **②：本地不受影响**——已授权会话、本地 TUI（`no-target`）、没有 `chat-interaction` 的部署行为不变（`unrestricted`）。
- **③：判定失败时 fail-open**——放行并只留一行 warn 日志，不会把本地卡死。
- **④：建议冒烟**——该接缝尚未在真实 `chat-interaction` 0.4.0 上冒烟，升级后建议用一个不在授权名单的会话验证一次。

## [0.9.4] — 2026-12-07

### 性能 · 知识库索引改为 `node:sqlite` 单库：查询只读命中词的 postings，不再解析 56 MB JSON（`dsh-knowledge-base`）

真实成本（本机实测，2026-12-03）：`loadIndex` 每次检索都把 `postings.json`（56 MB、92 万条记录）`readText` +
`JSON.parse` 一遍——一次检索 **~459 ms**（JSON 解析 ~292 ms、读文件 ~89 ms），RSS 峰值 ~150 MB，而查询真正用到的
只是其中几个词的倒排桶。`chunks.jsonl` 16 MB 也要整份解析。

- **单库（AC-001）**：索引目录现在写 `manifest.json` + `chunks.jsonl`（人类可读副本，照旧）+ **`kb.db`**
  （Node 24 内置 `node:sqlite` 的 `DatabaseSync`，**零新依赖**）：表 `chunks(id PK, doc_id, kind, path, title,
  from_line, to_line, text, length)`、`postings(token, chunk_id, tf, PRIMARY KEY(token, chunk_id)) WITHOUT ROWID`、
  `meta(key PK, value)`。写盘是**一个事务写进 `kb.db.tmp` → 关闭 → `rename`**，
  所以崩溃只会留下旧库或新库，不会留下半份；`manifest.json` 仍然最后写。**不再写 `postings.json`**，
  重建时会把旧版本留下的那份删掉（56 MB 死重量）。
- **紧凑的 postings（AC-001 修订 3）**：第一版把 `postings` 建成 rowid 表 + 同名列主键 + `INDEX postings(token)`，
  同一批 key 在库里存了三遍——**5,593 块语料实测 175 MiB**，比它取代的 72 MiB JSON 产物还大，不可接受。
  现在删掉冗余索引、`postings` 改为 `WITHOUT ROWID`，`PRIMARY KEY(token, chunk_id)` 本身就是按 token 查的
  B 树（`WHERE token = ?` 仍是范围扫描，`tf` 在叶子行里）：当前 5,658 块语料实测 **93.0 MiB**，
  `dbstat` 拆开（5,593 块时）`postings` 70.2 / `chunks` 19.7 / `meta` 1.5 / 其余索引 <1 MiB；建库约 1.1 s。
  **体积只记录、不设上限**（体积随语料线性增长，与查询速度无关：查询只读命中 token 的 postings 行）。查询没有变慢：
  8 条固定查询 top-10 逐条一致（id 与分数），open + search 中位 **14.1 ms**（把 chunks/postings 整份物化
  一遍中位 1037 ms），单次检索只触达 31–2,194 行 postings（全表约 92 万行）。存储版本升到 **2**：
  版本 1 的 `kb.db`（175 MiB 布局）会被当作旧格式，在首次 `kb_search` 时自动重建一次。
- **不用 FTS5（AC-002 的语义前提）**：分词器已经产出查询要用的确切词（CJK bigram、折叠大小写的标识符、按字面查的 id），
  `WHERE token = ?` 既充分又稳定；FTS5 会重新分词并用它自己的排序公式替掉本包的 BM25（`k1=1.2`、`b=0.75`、
  `tf = 3·标题 + 2·符号 + 1·正文`）。**打分公式与字段权重一行未改**。
- **查询按需读（AC-002 / AC-003）**：`loadIndex` 在插件内部被 `openIndex(dir)` 取代——每个查询词一次
  `SELECT chunk_id, tf FROM postings WHERE token = ?`，`df` 用 `COUNT(*)` 现取，`chunkCount/averageLength/
  lengths/titleTokens/symbolTokens` 从 `meta` 读；候选集是这些 postings ∪ 标题/符号命中 ∪ 字面包含 id 的 chunk，
  只有要引用的命中才取正文。旧实现是"遍历所有 chunk 打分"，现在是"先找可能命中的 chunk 再打分"：
  同一条命中式的算术完全相同，只是要算的 chunk 少了。
- **排序不变的对照（AC-002）**：新增 `packages/dsh-knowledge-base/test/sqlite-index.test.ts` 的 TC-4601：
  固定查询集（中文词、英文标识符、`AC-003` / `TC-4601` 这类 id）在"旧路径（`chunks.jsonl` + `postings.json`
  的内存形态）"与 SQLite reader 上跑同一个 `searchIndex`，**top-10 chunk id 序列与分数逐条相等**；其中一条用例在
  仓库自己的 **5,658 块**分块 + 旧 `postings.json` 上跑同一组对照（对照物不存在时该用例自行跳过）。TC-4608 统计一次检索
  真正触达的 postings 行数（等于查询词 `df` 之和）、物化的 chunk 行数（只有引用到的命中），并断言耗时远低于 459 ms。
- **旧格式自动重建一次（AC-004）**：没有 `kb.db`（旧的 `chunks.jsonl` + `postings.json`）或 `kb.db` 的
  `meta.version` 不是本版本认识的 → `kb_search` 报告「索引为旧格式，需重建」并走与 `kb_index` **同一条**构建路径
  重建一次（同一个冷却窗口与互斥约束），重建后正常作答；`kb_status` 只报告、不改盘。**损坏的 `kb.db` 不自动重建**：
  报告"无法读取（索引损坏）"，检索拒绝作答并点名 `kb_index`（TC-4603 / TC-4604）。
- **回归（AC-005）**：`kb_index` 的三种结论（`unchanged` / 覆盖变化 / 指纹刷新）语义不变；`kb.db` 在内容不变时
  逐字节相同（对照用例照旧断言字节），`postings` 变化改由 `meta.postingsDigest` 判定；新增 `format` 变更种类
  （旧格式迁移会重写倒排索引，不能被报成"未变"）。`loadIndex(dir)` 保留为 **deprecated 兼容层**（`scripts/kb.mjs`
  在包外仍用旧形状，按需物化 chunks/postings）；插件自己的工具/命令/服务全部走 `openIndex`。新增 TC-4601..TC-4608；
  两条旧用例按新读路径改写断言（"半行 `chunks.jsonl` 丢块"与"postings/chunks 不一致"在单库 + 原子 rename 后不再
  存在：前者不再影响作答，后者换成"`kb.db` 损坏被拒绝"），理由写在用例里。
- **使用者影响（升级后第一次检索）**：旧索引会在**首次 `kb_search`** 时自动重建一次（报告首行写"索引已自动更新"，
  并说明"索引为旧格式，需重建"），然后按新存储作答；也可以先手动跑一次 `kb_index`。`chunks.jsonl` 仍在，
  可以继续 diff / `grep`；`postings.json` 会被删除。
- **使用者影响（升级后必须重启宿主）**：索引格式变为 `kb.db`，**升级后必须重启宿主**——仍在运行的旧进程不认这个格式，
  会报缺少 `postings.json`；重启后加载新代码与新存储，检索恢复正常。
- **使用者影响（首次检索自动重建一次）**：首次 `kb_search` 若发现旧索引（没有 `kb.db`，或 `kb.db` 的存储版本不是当前版本），
  会自动重建一次并照常作答；也可以先手动跑一次 `kb_index`。重建之后不再重复。
- **使用者影响（查询变快、排序不变）**：查询只读命中词的 postings，中位 **~14 ms**（旧路径每次检索都有 ~459 ms 的固定加载成本）；
  BM25 公式（`k1=1.2`、`b=0.75`）与字段权重一行未改，**相关性排序与旧格式一致**。
- **使用者影响（体积）**：`kb.db` 体积与旧格式相近（当前 5,658 块语料约 **93 MiB**），**不设体积上限**——体积只记录，
  与查询速度无关（查询只读命中 token 的 postings 行）。

## [0.9.3] — 2026-12-03

### 修复 · TUI 打回不再二次追问：nvim-tui 的单浮窗槽会让提问浮窗一闪而过（`dsh-spec-gate`）

真实故障（2026-12-03，本机 nvim-tui）：`spec_approve` 被驳回后插件立刻用 `userQuestions.ask` 追问"要改什么"，
而 nvim-tui 的审阅浮窗与提问浮窗**共用同一个 float 槽**（`popup_core.lua` 的 `S.float`：`open_float` 会顶掉
当前浮窗，审批侧收尾的 `approval_close_silent` 又会关掉刚开的提问浮窗）→ 提问浮窗一闪而过，`ask` 永远等不到
回答，整个 turn 挂住、用户输入全部排队，只能 C-c。

- **TUI 不再二次提问（AC-001 / AC-002）**：`ctx.get('nvim-tui')` 可用时 `handleRejection` 不再调用
  `askWhatToChange`（`userQuestions.ask` 调用次数 0），打回立即完成；理由只取卡片选项（`noteSource=card`），
  没有就**记录为空**（不写 note、不写 `noteSource`，也不回退送审说明——模型自己的"可以批了"不是人的理由）；
  返回文案增加一行「如需说明要改什么，直接发一条消息即可（打回已生效，不会再弹提问）」，用户随后那条普通消息
  就是补充说明。判定落在 `refusalForDecision`（读一次 `deps.nvimTui()`，作为 `tuiHost` 传给 `handleRejection`），
  理由取值收在 `rejection-note.ts` 的新 `cardRejectionNote`。
- **非 TUI 不变（AC-003）**：IM / desktop / web 的 `userQuestions` 追问、`asked` 来源、`cancelled` 与
  `submitter` 回退全部保持原样；追问**没有超时**（用户明确否决："忙的时候会误伤"）。
- **卡片「其它」文案（AC-002）**：选「其它」仍预填 `打回原因：`，标签改为「其它（打回后直接在对话里发消息
  说明）」——打回立即生效，随后的普通消息就是理由，不再暗示会弹第二个提问（`review.ts`）。
- **回归（AC-004）**：新增 TC-4201..TC-4205（nvim-tui + 卡片理由 → `ask` 0 次 / nvim-tui + 「其它」→ 立即返回、
  无 note 无 `noteSource`、文案含提示 / nvim-tui + 送审说明 → 记录仍为空、不回退 `submitter` / 非 TUI → 照旧
  追问并记 `asked` / 非 TUI + 无通道 → 回退 `submitter`）；既有 TC-3901 的断言说明按新语义改写（"0 次追问"的
  原因是宿主是 nvim-tui，而不是"卡片有 note 才不问"），其余追问相关用例（TC-3902..TC-3905 均为非 TUI 通道）
  逐条核对后无需改动。`bash scripts/verify.sh --quiet` 与 `bash scripts/standards-check.sh --quiet` 全绿。

- **使用者影响（nvim-tui）**：在 nvim-tui 里打回规格会**立即返回**，不再出现第二个浮窗（不再有"要改什么"的追问），turn 也不会挂住。
- **使用者影响（想说明理由）**：选二级菜单里的常见原因即可；或选「其它」后在输入框直接发消息说明——打回已生效。
- **使用者影响（IM / desktop / web）**：追问行为保持原样，未引入超时。

## [0.9.2] — 2026-12-03

### 修复 · 打回理由是人的：卡片 > 追问 > 送审说明，且标明来源（`dsh-spec-gate`）

真实故障（2026-12-02）：一次打回的记录里写的是**送审说明**（模型写的"可以批了"），人打回时的理由丢失。
原因在 `packages/dsh-spec-gate/src/tools.ts`：`refusalForDecision` 传的是 `decision.note ?? note`，第二个 `note`
是 `spec_approve` 调用方（模型）写的送审说明，而 `handleRejection` 用 `note ?? 追问` 取值——送审说明几乎每轮
都存在，于是"已有理由"成立，追问被跳过；当卡片输入没随决定回来时（本机 nvim-tui 把输入框文字当普通消息排队），
记录里留下的就是模型自己的话，`spec_status` 还把它标成"人工意见"。

- **三源优先级（AC-001 / AC-002，新模块 `packages/dsh-spec-gate/src/rejection-note.ts`）**：`card`（审阅卡片里人
  输入的 `decision.note`）→ `asked`（打回后"要改什么"的追问回答）→ `submitter`（`spec_approve` 的 note）。**送审
  说明不再短路追问**：只有卡片 note 才跳过追问；追问通道不存在 / 返回空 / 抛错一律按"没有回答"处理，回退到送审
  说明，且**打回本身照常生效**（追问不能变成打回的前置条件）。
- **来源标记（AC-003）**：`store.recordApproval` 在同一条 approval 记录里写 `noteSource: 'card' | 'asked' | 'submitter'`
  （与 note 同时写，无 note 则不写）；`spec_approve` 的返回文案与 `spec_status` 的 `审批记录` 行都渲染来源——
  「人工意见：…（来源：审批卡片输入）」「人工意见：…（来源：打回后的追问回答）」，回退时是
  「送审说明：…（来源：送审时的说明，不是人工意见）」。没有来源的旧记录照旧渲染 `；人工意见：…`，不猜。
- **回归（AC-004）**：`packages/dsh-spec-gate/test/spec-gate.test.ts` 新增 TC-3901..TC-3905（卡片优先且不追问 /
  追问回答优先于送审说明 / 空回答、抛错、无通道三种回退 / 三者皆无 / 抛错不阻断打回）；既有用例的断言没有放宽
  或删除（只在"无 note"的回归用例上追加了"不得写 `noteSource`"的断言，两处 `人工意见：<note>` 断言按前缀匹配
  仍然成立）。`bash scripts/verify.sh --quiet` 与 `bash scripts/standards-check.sh --quiet` 全绿。

### 修复 · 让 `dsh plugin update` 一次装出 dist（`.npmignore`）

真实故障（诊断见 `docs/PLUGIN-UPDATE-DIAGNOSIS.md` §10）：`dsh plugin update` 升到新 commit 后退出码 **0**，
但 `node_modules/dsh-engineering-suite/packages/*/dist` 是 **0 个**，套件起不来。上一轮已定性：profile 的
`allowBuilds` 键是对的、`prepare` 也确实在 pnpm 的临时 checkout 里**构建成功**（日志有"构建 16 个包"），真正的
第二道坎在打包这一步——pnpm 把 prepared tree 重新打包进 CAS 前会跑 npm-packlist，包根没有 `.npmignore` 时
packlist **退回读 `.gitignore`**，而 `.gitignore` 里有 `dist/`，16 个构建产物因此被过滤掉，装进 `node_modules`
的是一个源码壳。

- **改动（AC-001）**：仓库根新增 `.npmignore`，由 `sed '/^dist\/$/d' .gitignore > .npmignore` 生成，即
  `.gitignore` **只去掉 `dist/` 那一行**（`diff <(sed '/^dist\/$/d' .gitignore) .npmignore` 为空，
  `grep dist .npmignore` 无命中）。`node_modules/`、`*.log`、`.tmp/`、`coverage/` 与 `.dsh/` 的运行时子目录
  原样保留排除；`.gitignore` 一字未改（`dist/` 仍不进 git）；profile 未改动。
- **打包验证（AC-002）**：`pnpm pack`（与 fetcher 用的是同一个 packlist）产出的 tarball 里
  `packages/*/dist/index.js` = **16**、`packages/*/dist/` 文件共 1192 个、`node_modules` 条目 **0**、`.tmp` 条目 **0**；
  tarball 4,687,632 B / 1733 条目（同一文件集去掉 dist 重打是 2,672,640 B / 541 条目）。计数要带锚点：不带锚点的
  `grep -c 'packages/[^/]*/dist/index.js'` 会把同目录 16 个 `.js.map` 一起数成 32，看起来像多了一倍。
- **文档（AC-003）**：`docs/PLUGIN-UPDATE-DIAGNOSIS.md` 新增 §10.11「仓库侧修法已实施」（生成命令、三条内容核对、
  `pnpm pack` 验证命令与读数），§10.1 结论 4 与 §10.7 标题同步改为"已实施"；`docs/RELEASE.md` 新增 §七说明
  "packlist 缺省退回 `.gitignore`"的机制、验证命令与维护约束（"git 要忽略、安装也要排除"的规则两个文件都要写）。
- **回归（AC-004）**：`bash scripts/verify.sh --quiet` 与 `bash scripts/standards-check.sh --quiet` 全绿；
  `.npmignore` 对仓库自身的构建与测试是惰性的——`scripts/`、`packages/*/src/`、`test/` 里没有任何代码读它。

### 诊断 · 为什么只有这个插件升不上去：更新命令的目标写成了**仓库路径**，不是依赖名

- **根因（`docs/PLUGIN-UPDATE-DIAGNOSIS.md`，新增 483 行）**：解算层没有问题，是升级命令传错了目标——真实 profile 的
  `.plugin-manager` 日志里，本项目相关的 5 条记录逐字相同：`pnpm update kovey/dsh-engineering-suite`（**仓库路径**而不是
  依赖名）；pnpm 对"匹配不到任何已声明依赖"的目标什么都不做（pnpm 12 下退出码 **0**、`Done in 10.5s`、lockfile 一字
  不改），同一份副本只把参数换成依赖名 `dsh-engineering-suite` 就解到 `03f295b`（v0.9.1）。
- **诊断方法与边界**：真实 profile 只读（诊断前后三个文件的 sha256 一致），复现与 A/B 解算都在 `.tmp/` 副本里做；
  §4 逐项排除其他解释，§6 说明"命令修好之后"还有第二道坎（安装期构建，由同段的 `.npmignore` 修复承载），
  §8 给出五条修复方向（首选"用依赖名，不要用仓库路径"，零改动）。
- **使用者影响**：① 升级后 `dsh plugin update` 会一次装出 dist（16 个包），不再需要手工跑 `prepare`；② 打回时若插件
  追问"要改什么"，直接在输入框回答即可，打回理由会带来源记录（`noteSource`）；③ `.npmignore` 与 `.gitignore` 要同步
  维护——"git 要忽略、安装也要排除"的规则两个文件都要写。

## [0.9.1] — 2026-11-26

### 功能 · `suite init` 读取仓库里的**每一个**生态，而不只是第一个：供应链 manifests 取并集，审计命令按生态给出

真实缺口：`detectLanguageInfo()` 只返回**第一个**命中的语言，于是 Go 仓库里同时存在的 `requirements.txt`、
TS 仓库里的 `Cargo.toml` 都不进 `supply-chain-gate.json` 的 `deps.manifests`——供应链门禁盯的是一份漏了清单的
清单；`deps.auditCommands` 又恒为 `[]`，依赖漏洞从脚手架生成的第一天起就只能是"最多 WARN"。

- **检测（AC-001，`src/scaffold-detect.ts`，规则表与命中判定从 `scaffold-catalog.ts` 拆出）**：命中判定只有一个来源
  ——`matchesRule(cwd, rule)`，单语言答案与多生态列表共用它；`detectLanguageInfo()` 按同一固定顺序收集**全部**命中，
  新增 `languages`（去重保序；一个都没命中时是 `[]`——默认值不是检测证据）与 `matches`（每个生态及其 manifest），
  原有 `language`（第一个命中，未知时 `ts`）与 `reason` 语义不变，既有调用方不受影响。
- **供应链文档（AC-002 / AC-003，`src/scaffold-content.ts` 的 `supplyChainDeps()` + 新模块 `src/scaffold-audit.ts`）**：
  `deps.manifests` 是已检测全部生态的 manifest 并集（按检测顺序、按名字去重；单生态仓库结果与改动前逐字一致）；
  `deps.auditCommands` 按 `AUDIT_COMMAND_BY_LANGUAGE` 生成：ts/js → `npm audit --json`、go → `govulncheck ./...`、
  py → `pip-audit -f json`、rust → `cargo audit --json`、ruby → `bundler-audit check`、php → `composer audit --format=json`、
  csharp → `dotnet list package --vulnerable --include-transitive`（同一条命令只写一次，ts+js 共用）。java/kotlin/swift
  **不生成命令**：`NO_STANDARD_AUDITOR` 给出"该生态无标准审计器，需人工补充"的原因文案——不编造不存在的 CLI。
- **报告（AC-004）**：`/suite init` 与 `suite_init` 的 dry-run 与 apply 输出都新增 `语言与供应链：` 段，逐条列出
  检测到的生态（含命中文件与它贡献的 manifests）、manifests 并集、生成的审计命令（标注由哪个生态贡献）、以及被
  跳过的生态与原因，不静默省略。`/suite init` 没有 `--json` 选项，因此不存在需要同步的机器输出。
- **测试（AC-005，`test/suite-init-supply-chain.test.ts`，9 例）**：11 种生态的单仓库各自断言 manifests 与命令
  （java/kotlin/swift 无命令且报告写明原因）、go+py 与 ts+rust 的并集、ts+js 的 manifest 与命令去重、空仓库按 ts、
  命中顺序/后缀匹配/目录不算命中、审计表覆盖集合，以及"写出的文件 == 报告承诺的内容，报告独有的 skipped 不落盘"。
  既有 133 例全部通过、无需改动断言（没有既有用例断言 `auditCommands: []` 或供应链 manifests）。
- **文档**：`docs/ARCHITECTURE.md` §5.30 与 §5.30.1 写明"两个答案、共用同一个匹配器"、审计命令表与跳过规则；
  `packages/dsh-suite-doctor/README.md` 同步。`bash scripts/verify.sh --quiet` 与 `bash scripts/standards-check.sh --quiet` 全绿。
- **使用者影响**：`suite init` 现在会为每个检测到的生态写出对应的审计命令——这些 CLI **不会被自动安装**，
  **需自行安装审计 CLI**（各生态对应的命令见上）；java/kotlin/swift 不生成命令，报告写明"该生态无标准审计器，
  需人工补充"。

## [0.9.0] — 2026-11-25

### 修复 · 任务 worktree 是运行时状态，不是信任根策略：建/删不再让在飞 mandate 过期

真实故障（nvim-tui 实跑）：`split` 自动派发 worker 时 worker 写不进去，最终"worker 没有产生提交"。根因是
`packages/dsh-eng-core/src/mandate.ts` 的 `TRUST_ROOT_RUNTIME_DIRS` 漏了 `worktrees`，而任务 worktree 建在
**信任根之内**（`split-plan.ts` 的 `<布局根>/worktrees/<mission>/<task>`）。worktree 是检出，里面带着已提交的
`.dsh/*.json`；于是"建一个 worktree"就让 `policyFingerprint().version` 变了，在飞 mission 的 mandate 立刻陈旧，
worker 的写操作按"策略漂移"被拒。

- **改动（AC-001）**：`TRUST_ROOT_RUNTIME_DIRS` 加入 `'worktrees'`（**只加这一个**）；`worktrees/**` 与
  `missions/`、`audit/`、`state/` 同级，创建/删除任务 worktree 不再改变 `policyFingerprint().version`。
  **升级后需重启宿主才生效**：该常量在模块加载时读入，`policyFingerprint` 用的是进程内已加载的 `dist`；
  长驻宿主进程缓存的是旧构建，不重启则旧进程仍按旧的排除清单算指纹（会继续误判 mandate 过期）。
- **反证（AC-001 / AC-002 / AC-003，`packages/dsh-eng-core/test/trust-root-worktrees.test.ts` 新增 4 例）**：真建
  `createTaskWorktree` → 指纹不变（并断言 worktree 里确实有 `.dsh/quality-gate.json` 副本）；删掉它 → 仍不变；
  同一仓库里改 `quality-gate.json` → 指纹**必须**变（`policyDifferences` 只点名这一个文件），新增
  `.dsh/*.json` 仍计入、任何 `worktrees/**` 路径都不出现在指纹文件清单里——范围只放大了 `worktrees`；真实
  场景：先建 worktree，再用审批时记录的同一 mandate 写 mission 与证据，`checkWorkspace` 的 `mandate.policy`
  为 `ok`（修复前这条路径失败）。这 4 例在修复前全红，失败信息里能直接看到
  `worktrees/m-1/t1/.dsh/quality-gate.json` 混进了指纹。
- **文档（AC-004）**：`docs/ARCHITECTURE.md` §5.19 信任根一节写明 `worktrees/` 是运行时目录（与
  `missions/`、`audit/` 并列），§5.31 的诚实边界同步；`scripts/verify.sh` 与 `scripts/standards-check.sh` 全绿。

### 功能 · 拆分开关收敛为项目级单一来源：项目 `models.json` 决定，profile 只作缺省

真实落差：上一轮的 `team_delegate` 准入检查读**项目** `models.json` 的 `split.enabled`，而 orchestrator
的流水线是否插 `split` / `split-review` 看**profile** 的 `orchestrator.config.split.enabled`。同一条规则
两处声明，于是只有"两处都开"才成立：只开 profile 时准入检查按未开启放行（跳过拆分的缺口还在），只开项目
时流水线根本没有 split 阶段。用户的要求很明确：**split 是否启用必须按项目决定，不接受两处开关。**

- **优先级（AC-001）**：新增 `packages/dsh-orchestrator/src/effective-split.ts`，唯一来源是
  **项目 `<布局根>/models.json` 的 `split.enabled`（显式）> profile 的 `orchestrator.config.split.enabled`
  （缺省）> `false`**；同一仓库换 profile 启动结果一致，显式 `false` 也能压过 profile 的 `true`。返回的
  `source`（`project` / `profile` / `default`）让报告能说清是哪一层决定的；阈值
  （`maxTasks` / `maxParallel` / `maxAcceptancePerTask` / `maxAttempts` / `maxReworkRatio`）继续走
  `dsh-eng-core/models` 的"项目文件 > profile `split.models` > 内建缺省"同一条规则。
  profile 里多写一层 `split.models.split.enabled` 不再生效（会被点名，不会静默变成第二个开关）。
- **流水线按工作区解析（AC-001）**：`resolveConfig` 不再在装配期插段（新增 `stagesDeclared`），
  `stagesFor(cwd)` / `scopedDeps(deps, cwd)` 让 `runOrchestrate`、auto-advance 钩子与 `enterImplement`
  都按**会话工作区**解析流水线；宿主自己声明 `stages` 时保持原样。prompt section 仍渲染宿主进程 cwd 的
  生效流水线（`text()` 拿不到会话工作区，已写进诚实边界）。
- **服务暴露（AC-002）**：`orchestrator` 服务在 `enterImplement` 之外新增
  `effectiveSplit(cwd) → { enabled, source, settingsSource, settings{…}, file, problems }`；
  `dsh-role-guard` 的 `split-gate.ts` **优先读这个服务**（`ctx.get('orchestrator')`），不再自己解析
  `models.json`——两个插件用同一份生效值，"两处都开"的缺口从结构上消失。
- **回退（AC-003）**：服务未挂载 / 没有 `effectiveSplit` / 返回不可用结果时，回退到自读项目 `models.json`，
  并在 `role-guard` 日志写清原因；回退**仍按项目文件拦截**（`split.enabled: true` 时照样拒绝），结果里的
  `source: service|project` 说明走的是哪条路径。
- **行为不变（AC-004）**：生效值 `false` 时检查完全不做、一切照旧；`true` 时阶段/摘要两道判断的语义与
  上一轮一致。既有断言一条没放宽。
- **测试**：`packages/dsh-orchestrator/test/split-effective.test.ts`（新增 8 例：三种优先级组合、两者都关
  的现状、`advance` 真的进入 `split` / 直接进入 `implement`、`effectiveSplit()` 的形状）；
  `packages/dsh-role-guard/test/split-gate.test.ts` 10 → 15 例（读服务路径、服务优先于项目文件、回退路径与
  日志原因、服务返回不可用结果、**真实装配两个插件**）。
- **文档**：`docs/ARCHITECTURE.md` §5.38.5 的 A/B/E/F 与诚实边界、§5.38.2、§5.38.3 的开关表述改为
  "只看项目文件，profile 只作缺省"；`docs/SPLIT-RUNBOOK.md` §1 给出 **A 项目开 / B 项目关**两份
  `models.json` 样例、§1.1/§2/§7 同步改写。

### 功能 · 开启拆分后派单不能绕过 split：`team_delegate` 的准入检查

真实落差：`split.enabled=true` 之后，`team_delegate` 仍然接受**任何阶段**的调用。一句工具调用就能把
`developer` 启动在 `spec-approve` 或 `split` 阶段——`split` 与 `split-review` 一次都没跑，下游的每个门禁
却仍然报绿。"先拆、再审核、最后派单"因此只是文档里的建议，不是流程。

- **检查落点（AC-001）**：新增 `packages/dsh-role-guard/src/split-gate.ts`，由 `team_delegate` 的
  `execute` 在**任何子会话存在之前**调用。拒绝路径直接 `throw`：不建 activation、不写角色绑定、不写委派
  台账；用例断言 `activationSpecs.length === 0`（拒绝不是警告）。
- **开关来源**：读生效 `models.json` 的 `split.enabled`（`dsh-eng-core/split` 解析，`SplitSettings` 新增
  可选 `enabled`，缺省 `false`；非布尔值点名后按未开启处理，不信猜测）。未开启时检查完全不做，既有
  `team_delegate` 行为与输出一字不变（AC-004）。
- **两道判断（AC-001/AC-002）**：`mission.stage !== 'implement'` → 拒绝（文案含当前阶段、当前 plan 摘要、
  "先走 split"缺哪一步，以及"判定不值得拆/轮数超限降级也是合法路径，但必须先经过 split 阶段"）；
  `implement` + 磁盘上有 `split/plan.json` → 要求 `split/review.json` 为 `approved` 且 `planDigest` 等于
  当前 plan 摘要，`missing-review` / `stale` / `rejected` 一律拒绝并给出两个短摘要、要求重审。**没有 plan
  则放行**：那正是"不值得拆"/降级的合法产物。
- **不阻断非 mission 场景**：开了拆分但调用方没有绑定 mission 时按"未开启拆分"处理，只记一条 `role-guard`
  日志（避免把非 mission 的派发卡死）；**绑定还在但 mission 记录读不出来**（`mission.json` 损坏/丢失、
  mission store 抛错）则 fail closed 拒绝，并点名"读不到不等于没开拆分"。
- **测试（AC-004）**：`packages/dsh-role-guard/test/split-gate.test.ts`（10 例）覆盖 `spec-approve` /
  `split` / `split-review` 三个代表阶段拒绝（含零子会话断言与文案断言）、`implement` + 无 plan 放行、
  `implement` + approved 且摘要一致放行、plan 改动后 `stale` 拒绝、split 未配置时任何阶段行为不变、
  无 mission 不阻断但日志留痕、绑定的 mission 记录损坏时 fail closed、
  `enabled: "true"` 降级为未开启并在结果里报 `warning:`。
- **文档**：`docs/ARCHITECTURE.md` 新增 §5.38.5（含三句拒绝文案原文与诚实边界），
  `docs/SPLIT-RUNBOOK.md` 新增 §1.1、在 §2 的 `models.json` 样例与字段表里补 `split.enabled`，并在 §7
  写明"项目声明 ≠ 宿主开关"的已知边界。

### 功能 · worker 必须提交；它忘了时 runner 代提交一次，并在 `run.json` 记 `autocommit`

真实故障（golang/im 的 `mission-20261120-165139`）：T-001 的 `base=13be61ce`、`commit` 为空，problem 写
「worker 没有产生提交」，T-002..T-005 全 `blocked`。判定逻辑本身已在上一轮修好（提交按 `base..HEAD` 差集判定），
根因在**派发**：worker 的 prompt 从未要求它提交——它改了文件、写了本地 evidence，然后结束了；runner 只看
`base..HEAD`，于是"改了但没提交"与"什么都没做"在产物上无法区分，一个本可以完成的 plan 被判死。

- **prompt 写死提交要求（AC-001）**：`packages/dsh-orchestrator/src/split-worker.ts` 的 `workerPrompt` 第 3 条
  从"完成时产出一个 commit"改成硬要求：在 worktree 里执行 `git add -A && git commit -m "<taskId>: <摘要>"`，
  并写明**不提交视为未完成**、runner 只认 worker 产生的提交、不会替它证明做过事。用例钉在**派发请求**上
  （`request.prompt[0].text`），不是钉在源码字符串上。
- **runner 兜底（AC-002）**：`split-run-autocommit.ts`（新模块）持有 `base..HEAD` 判定、前缀规则与兜底：
  `0` 个新提交时先读 `git status --porcelain`（接缝新增 `SplitWorktrees.status`）——
  **有改动** → `git add -A` + `git commit -m "<taskId>: <摘要>（run 由 runner 代提交）"`（`-c commit.gpgsign=false`，
  与合并同一口径），然后**按新的差集重新判定**；**没改动** → 原句不变，仍 `needs-resplit`。兜底提交失败
  （身份未配置、hook 拒绝）原样报出 git 的 stderr，不伪造 commit id。
- **代提交留痕（AC-003）**：`run.json` 该任务记 `autocommit: true`，同一句
  「runner 代提交：<taskId> 的 worker 没有提交，但 worktree 有未提交改动，已由 runner 代提交 <commit8>
  （run.json 的 tasks[].autocommit=true）」写进该任务的 `problems` 与 run 级 `warnings`。它**不进 `signals`**：
  返工率仍然回答"这个任务被做了几次"，不是"谁补的提交"。
- **重构而非放宽**：`shortCommit` / 前缀判定 / 三句失败文案与"提交验证"搬进 `split-run-autocommit.ts`
  （`split-run-attempt.ts` 已近 300 行、`split-run-types.ts` 导出面 14/15）；"缺前缀"路径仍然记录
  `record.commit`（既有断言），既有用例的断言一条没改。
- **测试（AC-004）**：`split-runner.test.ts` 新增 3 例（真临时 git 仓 + 假 worker）：prompt 写死 + worker 自提交
  → `done` 且 `autocommit` 缺省；改了不提交 → 兜底 `done`、`autocommit: true`、note 同句、提交标题
  `T-001: 做 T-001（run 由 runner 代提交）`、主树合并后可读到那个文件；什么都没改 → 原句**精确相等**、
  无 `autocommit`、主树没有多出 T-001 的提交。`docs/ARCHITECTURE.md` §5.38.2 新增 H，`docs/SPLIT-RUNBOOK.md`
  §6.4 判定表更新并新增 §6.5（含诊断命令）。

### 修复 · 子任务的提交按 `base..HEAD` 差集判定：基线提交不再被当成任务提交

真实故障（golang/im 的 `mission-20261120-154004`）：一个 4 子任务的 plan 只跑了 T-001 就 `ok:false`，problem 写
「commit b6d93db78821 的标题 "dsh-memory: project memory: session end" 不带前缀 "T-001:"」。根因不是 worker
写错标题，而是它**没有产生任何提交**：worktree 的 HEAD 还停在**基线**上，而基线恰好是 dsh-memory 的
session-end 自动提交。旧实现把裸 `HEAD` 当"任务提交"去校验前缀，于是另一个插件的提交被当成任务证据拒掉，
T-001 判 `needs-resplit`，T-002/003/004 全 `blocked`。

- **先记录 base（AC-001）**：runner 在建 worktree **之前**读主树 HEAD，写进 `run.json` 的 `tasks[].base`
  （短哈希），并显式作为 `git worktree add` 的起点。`Worktrees` 接缝新增 `commits(worktree, base)`，
  生产值 `taskCommits()` 用 `git rev-list --count` + `git log --format=%s` 取 `base..HEAD` 的提交数与标题。
- **判定顺序（AC-002）**：`0` 个新提交 → 「worker 没有产生提交（HEAD 仍是基线 `<base8>`）：无法证明这次任务
  做过任何事」，**标题一字不读**；`≥1` 个才逐个校验 `git log --format=%s base..HEAD`，任一标题以
  `<taskId>:` 开头（容忍全角 `：`）即通过，都不匹配才报「本次 N 个新提交里没有一个带 `"<taskId>:"` 前缀
  （base `<base8>` → HEAD `<head8>`）」并列出前 3 个标题。`tasks[].commit` 也只在 `count ≥ 1` 时才写：
  旧实现会把基线 commit 记成"任务的 commit"。
- **基线标题不参与任何判定（AC-003）**：`dsh-memory: project memory: session end` 与
  `T-001: 基线看起来像任务提交` 两种形状各用一条用例钉住——worker 未提交时都报"没有产生提交"，后一种形状
  正是"读 HEAD 标题的实现会误判为通过"的那条；门槛没有放宽，无提交仍然失败（`acceptance-failed` →
  `needs-resplit`）。
- **测试（AC-004）**：`split-runner.test.ts` 新增 4 例（无提交且 base 是 dsh-memory 提交、无提交且 base
  标题像任务提交、有提交且前缀正确且 `run.json` 每任务带 base 短哈希、两个新提交只有其一有前缀即通过），
  既有"缺前缀"用例的 2 条断言按新语义更新（旧文案 `commit <sha12> 的标题 … 不带前缀` 不再存在；
  新断言用**完全相等**比对整句，未放宽、未删除）。`docs/ARCHITECTURE.md` 新增 §5.38.2 G 并更正 §5.38.1
  C.5，`docs/SPLIT-RUNBOOK.md` 新增 §6.4（判定顺序表 + 诊断命令）。

### 功能 · 每任务 AC 预算：一个子任务最多三条验收标准（`split.maxAcceptancePerTask`）

真实落差：连续 5 个 mission 的 plan 都是**单任务**（覆盖 11~13 条 AC、19~32 个路径），先撞上
`tasks < 2 → not-worth-splitting`，于是流水线从未要求拆分——"拆成子任务"在纸面上存在，在数据上从未发生。
这一轮把拆分粒度变成**硬预算**：一个子任务最多映射 `split.maxAcceptancePerTask`（缺省 3，允许 1..10）
条验收标准，超出即 plan 不合格，不允许写盘、不允许送审。

- **配置（AC-001）**：`packages/dsh-eng-core/src/models-sections.ts` 的 `SplitSettings` 新增
  `maxAcceptancePerTask`，`DEFAULT_MODELS_CONFIG.split` 缺省 **3**，解析用 `boundedInt` 限定 1..10
  （`0` / `11` / `2.5` / `"3"` 点名后忽略，由缺省兜底）；使用点用新增的 `splitMaxAcceptancePerTask`
  再收口一次。与 `maxAttempts` 不同，它有一个**真实**的内建默认值：回退到 3 会改变判定，所以
  `mergeSection` 会像 `maxTasks` 一样把"未配置 → 回退默认 3"写进 `problems`，不静默生效。
- **第四道硬校验（AC-001 / AC-002）**：`validateSplitPlan(plan, spec, { maxAcceptancePerTask })` 新增
  `ac-over-budget`——任一任务 `acceptance.length > 预算` → problems 原文
  「任务 `<id>` 映射了 N 条验收标准（上限 M）：请按 AC 边界拆小」。它与既有三道同级：
  `split_plan` 拒绝写入并列出 problems，`split` 阶段 BLOCK 并要求按 AC 边界拆小；没有任何"警告后继续"。
  校验族里与路径重叠相关的纯比较抽到新模块 `split-overlap.ts`（原文件正好卡在 300 行棘轮上），
  `pathsOverlap` 仍从 `dsh-eng-core/split` 导出。
- **单任务不再静默通过（AC-003）**：`split` 阶段先校验、后问门槛，所以单任务 plan 只有在 AC 数 ≤ 预算时
  才可能 `not-worth-splitting`；13 条 AC 至少需要 5 个子任务（⌈13/3⌉）才可能通过。`implement` 入口
  （`split-reviewed`）对磁盘上的 plan 复算同一条预算，手写的"一个任务装 12 条 AC"不会绕过审核变成
  plain implement。
- **调用链与 `plan.md`（AC-001）**：`split_plan` 工具（profile 层 `config.split.models` 也参与）、
  `split` 门禁、`plan.md` 渲染都从同一份 `models.split` 拿预算；`plan.md` 的"自动校验"表从三行变
  **四行**（第 2 行「每个子任务最多映射 N 条验收标准」，上限取本次校验实际使用的值），
  `SplitValidation.maxAcceptancePerTask` 是它的来源。
- **测试（AC-004）**：`split-workflow.test.ts` 新增 5 例（等于预算通过、12 条被拒且 problems 原文点名、
  `maxAcceptancePerTask=2` 时 3 条被拒、1..10 边界与非法值回退、13 条 AC 时 2/3/4 个任务都失败而 5 个
  通过并断言 `decideSplit` 单独仍把单任务读成"不值得拆"）；`split-plan-md.test.ts` 新增 1 例（第 2 行
  ❌ 与上限文案）；`split-plan-tool.test.ts` 新增 1 例（12 条 AC 单任务被拒、`plan.json` 未写入）；
  `split-stages.test.ts` 新增 2 例（`split` BLOCK 且不出现"不值得拆分"、`implement` 入口拒绝超预算单任务）。
  既有断言按新语义更新（"三道"→"四道"、`DEFAULT_MODELS_CONFIG.split` 多一个字段、完整配置夹具补上
  新字段），**不放宽、不删除**。
- **文档**：`docs/ARCHITECTURE.md` 新增 §5.38.4（配置/校验落点/顺序/`plan.md`/测试/诚实边界）；
  `docs/SPLIT-RUNBOOK.md` §1、§2（字段表与语义）、§5.0 样例、新增 §6.0 判定速查、§7 边界；本文件。

### 功能 · 拆分审核与需求审批同体验：可读的 `plan.md` + 同一份只读预览 + TUI 菜单

真实落差：`spec_approve` 在 nvim-tui 里给 `ui.picker` 菜单 + 打开文档的**只读预览**（viewer → panel →
float 降级），而 `split-review` 只有一张宿主 approval 文字卡——被审核的是 `split/plan.json`，审核的人
既没有可读文档，也打不开它。这一轮把两者拉平，并把预览实现收敛成一份（不改变任何交付判定：不写门禁、
不被 `mission_complete` 读取）。

- **`split/plan.md`（AC-001）**：新增 `packages/dsh-eng-core/src/split-plan-md.ts` 与
  `split-plan-write.ts`，`saveSplitPlan` 一次写两份——`plan.json`（门禁/派发/导入认的摘要）与 `plan.md`
  （标题、摘要、任务表 id/目标/路径/覆盖 AC/依赖、并行组、三道校验结果、写入时的审核状态）。**同一写入点**：
  任何写 `plan.json` 的路径都会重写 md，`split_plan` 工具把它刚跑的三道校验一并写进去；先写 JSON 再读审核
  状态渲染，所以重拆后文档会写"必须重新审核"而不是重复旧批准。没跑校验的库路径如实写"本次写入未附校验
  结果"，不伪造通过。
- **预览只保留一份（AC-003）**：把 `spec-gate/src/review.ts` 里的 `previewArtifact`/面板/浮窗降级/`q` 关闭
  的 viewer 抽到新子路径 `dsh-eng-core/preview`（`preview-open.ts` 类型与文件级原语、`preview-surface.ts`
  展示与状态），`dsh-spec-gate` 与 `dsh-orchestrator` 都从 eng-core 引入，**仓库里没有第二份实现**。降级
  顺序与提示文案逐字不变；一个进程只保留一个预览面；面板 slot 由调用方给（spec 仍是 `dsh-spec-gate:review`）。
- **TUI 菜单（AC-002）**：新增 `packages/dsh-orchestrator/src/split-review-tui.ts`。宿主提供
  `ctx.get('nvim-tui')` 且暴露 `picker` 时，`split-review` 的菜单是四项——「查看拆分计划（只读预览，q 关闭）」/
  「✅ 批准并派发」/「🛑 打回重写」/「取消」；查看用 eng-core 的预览打开 `plan.md`，关闭后回到菜单（最多 20 步、
  15 分钟截止、跟随 signal），**不写任何记录**；打回用第二个 picker 问原因（Esc 回菜单，不是"无理由打回"）。
  决策映射与记录写入抽到 `split-approval-decide.ts`，两条路径共用（记录 `source: "tui"`）。
- **无 TUI 与 `never`（AC-004）**：没有 nvim-tui 时仍走宿主 approval 接缝，但 `artifacts` 改指向
  **`split/plan.md`**（可读版本），facts 带 `子任务`/`并行组`/`审核轮次`；TUI 在但 `picker` 不可用 → 一条日志后
  交给接缝。策略 `never` 仍在**两条路径之前**读：有 TUI 也直接 BLOCK、零记录、不涨 `maxReworkRounds`、文案不变。
  四条决策（allowed-once/rejected/cancelled/unavailable）映射不变。
- **测试（AC-005）**：新增 `dsh-eng-core/test/split-plan-md.test.ts`（5 例：两份文件同写、改计划重写、未跑/
  失败校验的如实标注、写入后读审核状态、split 目录边界）与 `dsh-orchestrator/test/split-review-tui.test.ts`
  （10 例：菜单四项与标题摘要、查看不写记录、批准、打回+原因、Esc 回菜单、无 TUI 的 artifacts、无 seam 的
  TUI、无 picker 交接、never 两条路径、改过的计划重审新摘要）；`split-plan-tool.test.ts` 追加 1 例
  （`split_plan` 产出 `plan.md` 且汇报点名它）。`dsh-spec-gate` 既有 **202 例全通过**（预览抽取后行为不变）。
- **文档**：`docs/ARCHITECTURE.md` 新增 §5.38.3（并在 §5.38.2 末尾交叉引用）；`docs/SPLIT-RUNBOOK.md`
  §1 改写"审批体验/plan.md/never 在菜单路径之前"，新增 §5.0 "审一次拆分"（菜单 + `plan.md` 样例），
  §7 补"没看到卡的三种原因"与"plan.md 只是投影"。
- `bash scripts/verify.sh --quiet` → exit 0；`bash scripts/standards-check.sh --quiet` → exit 0
  （抽取后新增文件均在 300 行/深度/导出面阈值内，`spec-gate/src/review.ts` 从 718 行降到 398 行）。

### 修复 · 审批策略 `never` 不再被记成"人工打回"：没弹过卡就不该耗拆分审核轮数

真实故障：一个 mission 有 5 个子任务的合格 plan，**一张审核卡都没看到**就被降级成 plain implement。
根因不在拆分逻辑，而在宿主审批策略：`dsh-user-approval` 在 `decide()` 里先看会话策略，`never` 时
**不发起任何提问**、直接返回 `rejected`；`split-approval.ts` 把它当成人工打回写进 `reviews.jsonl`
（approver 只有 `approval`、没有回答者），两行就凑满 `maxReworkRounds=2` 触发降级。

- **提问前先读策略（AC-001）**：新增 `packages/dsh-orchestrator/src/split-approval-policy.ts`，
  `split-review` 在 `approval.request(...)` **之前**用 `effectivePolicy(agent.session)`（结构性读取：
  宿主类型里是 private，运行时存在）判断本会话能否弹提示。`never` → 直接 BLOCK，文案写明
  「本会话审批策略为 never（提示被禁用）：宿主不会弹任何审批卡，而是直接返回 rejected」
  「所以这次没有记录成'人工打回'，也不计入拆分审核轮数」「把审批策略切到 ask 后重新 advance 即可审核」，
  **不写 `reviews.jsonl`**、不涨轮数、不降级。这是宿主策略，不是套件故障。
- **读不到策略照常提问（AC-002）**：服务不暴露 `effectivePolicy`（旧宿主）、调用方没有 `agent.session`、
  调用抛错、返回非字符串 → 都按原逻辑提问，只记一条日志（`split-approval.ts` 的 `log` 接缝经
  `sequence.ts` 接到插件自己的日志文件；`orchestrator` 服务路径同样接线）。**读不到策略不是拒绝工作的
  理由**；`allowed-once`/`rejected`/`cancelled`/`unavailable` 四条既有路径的判定一字未改。
- **测试**：`packages/dsh-orchestrator/test/split-review-approval.test.ts` 13 例（原 9 + 新 4）——
  `effectivePolicy → never` → BLOCK + `reviews.jsonl` 0 行 + `splitRejectionCount=0` + 连续两次 advance
  仍为 0 且不降级；`→ ask` → 照常提问一次并写 approved；接缝无 `effectivePolicy` → 照常提问；
  `effectivePolicy` 抛错 → 记日志并照常提问（断言日志含「effectivePolicy 抛错」）。
  **既有 rejected/cancelled/unavailable/no-seam 断言全部保留**。
- **文档**：`docs/ARCHITECTURE.md` §5.38.2 B′ 增加"审批策略 never 不是人工打回"；`docs/SPLIT-RUNBOOK.md`
  §1 增加同一条运维说明、§7 增加"没看到卡的两种原因"诊断顺序。`bash scripts/verify.sh --quiet` → exit 0；
  `bash scripts/standards-check.sh --quiet` → exit 0。

### 修复 · 角色文件的模型类引用统一为"未配置 → 宿主默认，拼错仍报错"；降级措辞不再与"不值得拆"混淆

P4 把 `models.json` 的 `worker`/`planner` 改成"可选覆盖"（配了用配的，没配走宿主默认），但角色文件的
`model: @planner` / `@worker` 还是 fail closed：同一件事在拆分 runner 里是回退，在角色文件里却是拒绝。
这一轮统一为一条规则，并把"审核打回用满轮数后的降级"与"阈值判定不值得拆"在文案上彻底分开。

- **统一回退（AC-001）**：`packages/dsh-role-guard/src/model-class.ts` 解析 `@<class>` 时，类名属于
  `planner` / `worker` 但该段**没有配置 `model`** → 不再报错：角色照常派发，**请求不带 `model`/`provider`**
  （宿主默认），并在 `team_delegate` 返回（`note:` 行）、`role_list`、prompt 的角色行与日志（**info** 级别，
  不是 warning）里给出 note「模型类 <class> 未配置，使用宿主默认」。`role-guard` 服务的 `plan()` 走同一条
  回退（`route` 为空 + 一条 info 日志），模型面与自主派发两条路径不会给出不同答案；角色自身声明的
  `reasoningEffort` / `maxTokens` 不受影响。
- **拼错仍报错（AC-002）**：`@bogus` / `@planer` / 空 `@` 依旧是硬错误——拒绝派发，报错点名该引用、
  **列出可用模型类 `planner / worker`**，并写明"类名写错不会被当成'未配置'放过"。只豁免"类没配 model"
  这一种情况，不吞掉拼写错误。
- **降级措辞（AC-003）**：`packages/dsh-orchestrator/src/split-gates.ts` 里"审核打回达 `maxReworkRounds`
  → 降级 plain implement"的 summary（`split` 阶段与 `implement` 入口两处）改为
  「拆分审核 N 轮未通过（maxReworkRounds=N）：按规则降级为 plain implement —— 这不等于"不值得拆分"
  （判定标准见 split-threshold：任务数 <2 / 路径完全相同才叫不值得拆）」，并保留"不建 worktree、不派
  worker"与跳过 split-review 的既有指令。`not-worth-splitting` 的判定与文案**一字未改**。
- **文档**：`packages/dsh-role-guard/README.md` 的"绝不回退宿主默认"改为"回退宿主默认 + note；类名写错
  仍报错"，服务 seam 一节同步；`docs/ARCHITECTURE.md` §5.5 增加第 4 条边界（模型类=可选覆盖，拼错才算错）。
- **测试**：`dsh-role-guard/test/split-roles.test.ts` 从 7 例变 8 例——新增「类未配 → 派发成功、请求无
  `agentOptions`、note 进返回文本与日志」与「`@bogus`/`@planer`/空 `@` 三种误写全部拒绝并列出可用类」；
  **2 处既有断言按新语义重写**（"缺类 → 拒绝派发"与"只配一个类 → 另一个报缺失"改为"回退 + note"，
  新断言仍是精确相等/精确匹配，不是放宽）。`dsh-orchestrator/test/split-review-approval.test.ts` 的降级
  summary 断言换成新文案（含"不等于'不值得拆分'"、判定标准与实际轮数），`split-stages.test.ts` 的
  "只有 1 条子任务"用例加一条断言钉住阈值原话不变。`bash scripts/verify.sh --quiet` → exit 0；
  `bash scripts/standards-check.sh --quiet` → exit 0。

### 修复 · 模型类是**可选覆盖**、审批是**同一条宿主接缝**：缺模型不再判任务失败（P4）

真实使用里最容易被读成前提的两件事——"要跑拆分得先配好模型类"和"得先接一条审批通道"——都不是前提。
`models.json` 的 `worker`/`planner` 是**可选覆盖**（配了用配的，没配走宿主默认），审批走宿主**本来就有的**
那条接缝（与 `spec_approve` 同一条，不需要为本插件额外接线）。这一轮把行为、文案、文档与测试一起改过来。

- **缺模型不再失败（AC-001）**：`split-run-attempt.ts` 的 `dispatchTask` 在 `route.model === undefined` 时
  不再 `failTask(...)`，而是照常派发——`agentOptionsOf` 本来就省略 `model`/`provider`（宿主默认）。任务
  记录写 `modelNote: 'worker 模型未配置，使用宿主默认'`，run 级 `modelNotes`、`split/report.json` 的
  `modelNotes`、派发摘要与 `orchestrate status` 的「模型：」行都带同一句。缺模型**不**产生 rework 信号：
  返工率只由真失败 / 合并冲突 / 超时产生。
- **升级降级不中止（AC-002）**：返工率超阈值但 `planner` 未配时，`routeForNextTask` 降级到已配置的
  `worker`（否则宿主默认），并给出 `route.fallback` / `route.note`；`split/rework.json` 现在记录 `route`
  （含 `note`），告警行写「无法升级到 planner：未配置，继续使用 worker 模型 / 宿主默认」。任务照常执行，
  后继任务不受影响。
- **文案纠正（AC-003）**：`routeForNextTask` 的 problem 去掉"不会回退宿主默认"，改为"未配置 → 使用宿主
  默认"；宿主没有审批接缝时 `split-approval.ts` 的拒绝文案改为点名「宿主没有 approval 接缝」，并说明
  split-review 与 `spec_approve` 使用同一条宿主接缝（跟随当前运行界面 tui/web/desktop；配置了 IM 即走
  IM），不需要任何额外配置。
- **文档**：`docs/ARCHITECTURE.md` §5.38 C.4 与 §5.38.2（新增 **B′**）删掉"模型/审批是前提"的表述，改成
  模型=可选覆盖、审批=同一条宿主接缝、只有 `split.enabled` 是真开关；`docs/SPLIT-RUNBOOK.md` §1/§2/§5
  同步（`models.json` 模型段可选、不可重试失败不再包含"没配模型"、status 的「模型：」行与
  `report.json` 的 `modelNotes`）。
- **测试**：新增 8 例——`dsh-eng-core`（3 例：worker 未配 → 宿主默认且 note 精确等于新句子；两个类都未配
  → 升级仍降级到宿主默认并点名；`route` 落盘 `split/rework.json`）；`dsh-orchestrator`（5 例：两个类都未配
  时都执行且 note 进 `run.json`/`report.json`（TC-2305）；缺模型不计入返工率（TC-2306）；`planner` 缺失时
  升级降级且告警落在 `split/rework.json`/警告行（TC-2302）；派发摘要带同一句 note；`split/rework` 的
  worker 未配 → 宿主默认）。TC-2303 由既有 allowed-once 例覆盖（标题标注），TC-2304 更新文案断言。
  **4 处既有断言按新语义更新**：`split-runner.test.ts` 的"缺 worker 模型 → 任务 failed 且拒绝派发"改为
  "照常派发 + `modelNote`"（TC-2301）；`dsh-eng-core/test/rework.test.ts` 与 `split-rework.test.ts` 的
  "planner 缺失 → problems 含'不会回退宿主默认'"改为"降级到 worker 且 note 精确等于新句子"；
  `split-review-approval.test.ts` 的无接缝文案断言。这些是**行为定义变更，不是放宽**——新断言仍是精确
  相等 / 精确匹配，并额外断言 `fallback`、`note` 与落盘记录。`bash scripts/verify.sh --quiet` → exit 0；
  `bash scripts/standards-check.sh --quiet` → exit 0。

### 新增 · P3：让拆分**可运营**——值不值得、重试有界、崩溃可恢复（economics / maxAttempts / doctor）

P2 之后派发链完整了，但三个运营问题没有答案：并行到底划不划算（`report.json` 只有耗时没有判定）、
失败能不能有限重试（P1 的答案是"不重试，而'下一轮'没有触发点"）、崩溃后留下的 worktree 谁来收
（`cleanupTaskWorktree` 只在 runner 收尾被调用）。这一轮补四件，**都不改变交付判定**：不写门禁、不被
`mission_complete` 读取、不放宽任何既有断言。

- **`economics`（`packages/dsh-orchestrator/src/split-run-report.ts`，AC-001）**：`split/report.json` 新增
  一段——每任务 `{id, durationMs, prepareMs, attempts}`，整体 `{serialEstimateMs, wallClockMs, speedup,
  verdict, reasons[]}`。判定：`wall < 0.9×serial` → `worth-parallel`；`wall > 1.1×serial` →
  `slower-than-serial`；其余 → `unknown`（实际执行 < 2 个任务 / 0 个任务 / `serial` 或 `wall` 为 0 也
  `unknown`，`reasons[]` 写依据；无墙钟时 `speedup` 为 `null`）。**`tokens` 固定为
  `{ state: 'unavailable', reason: '宿主 subagent 接缝不暴露 usage' }`**：宿主 `dsh-subagent` 没有
  `usage`/token 字段，所以不估算、不写 0（测试断言该字段不含任何数字）。`prepareMs` 在 runner 里围绕
  `create` 计时，重试复用同一 worktree 不再计入；`finishedAt` 让墙钟包含合并/导入/清理开销。P2 的
  `tasks[]` 形状逐字段不变。
- **有界重试与 `needs-resplit`（`models-sections.ts` + `split-run-attempt.ts`，AC-002）**：
  `models.json` 的 `split.maxAttempts`（缺省 1、允许 1..3、非法值点名后回退 1；无内建默认值，由
  `splitMaxAttempts()` 在使用点解析并夹到上限）。失败且未达上限 → **同一 worktree** 重新派发，每次尝试
  计入 `attempts` 与返工（`signals`）；用尽仍失败 → `state: needs-resplit`，`dependsOn` 后继一律
  `blocked` 并在原因里点名"依赖 T-001（需要重新拆分）"。**不可重试的失败仍是 `failed`**（模型没配、
  worktree 建不出来——重新拆不会修好配置）。重试不绕过"清理前必须导入"：清理仍只在导入之后，未导入的行
  会让它拒绝并保留目录。
- **孤儿 worktree 的只读 doctor（`packages/dsh-eng-core/src/worktree-doctor.ts`，AC-003）**：
  `findOrphanWorktrees({ mainTree, missionId })` 把 `worktrees/<missionId>/` 下每个目录分成
  `needs-import`（有未导入 evidence：唯一不能删的一类）/ `safe-to-clean`（`run.json` 记 `done` 且无待导入）
  / `orphan`（无记录或状态非 `done` 且无待导入），并给出分支、run 状态、是否活 worktree 与建议命令。
  纯读（无写路径）、不猜（`run.json` 缺失/损坏 → 全部按孤儿 + 点名文件）、不删除。
- **`orchestrate status` 的拆分段追加孤儿视图（`split-status.ts`）**：`孤儿：N 个 / 待导入残留：M 个 /
  可安全清理：K 个` + 前 5 个目录 + 一行清理命令；仍是纯读（`.dsh` 前后逐字节快照钉住）。
- **`scripts/split-clean.sh --orphans --mission <id> [--apply]`（AC-003）**：唯一删除入口。默认 **dry-run**
  只打印；`--apply` 才逐个走 `cleanupTaskWorktree`（`git worktree remove` 无 `--force`，删目录不删分支）。
  只要本 mission 还有未导入 evidence 就**整批中止**并列清单；任一删除被拒绝立即中止整批。未知参数
  （如 `--aply`）与缺 `--mission` 都 exit 2。`scripts/selftest-ops.sh` **C23** 钉住 dry-run 不删、apply
  真删、缺参/拼错 exit 2、待导入拒绝且目录保留。
- **测试**：`dsh-eng-core` 346→354 例（新增 `worktree-doctor` 7 例 + `maxAttempts` 1 例）；`dsh-orchestrator`
  179→188 例（economics 5 例 + 重试/needs-resplit 3 例 + status 孤儿 1 例；4 处"用尽尝试"断言按 AC-002 从
  `failed` 改为 `needs-resplit`——行为定义变更，不是放宽）。`bash scripts/verify.sh --quiet` → exit 0；
  `bash scripts/standards-check.sh --quiet` → PASS。
- **文档**：`docs/ARCHITECTURE.md` §5.38.2（economics 判定与 `tokens=unavailable`、有界重试与
  `needs-resplit`、doctor 三分类与 clean 纪律、为什么度量/恢复不参与交付）；新增 `docs/SPLIT-RUNBOOK.md`
  （profile 打开 `split.enabled` 的样例、`models.json` 样例、`DSH_SMOKE_REAL=1` 真派发步骤与判据
  `split/run.json state=ran`、无 `dsh` 时 SKIP 的边界与四条反证、三条运维命令）。**不代改任何 profile**。

### 新增 · P2：让拆分**可写、可装、可控、可读**（`split_plan` / prepare / 超时 / status / report / 冒烟）

P1 把"已审核的 plan"变成了工作，但入口仍是"调用方把 planner 的 JSON 落盘"，worktree 建好却装不上依赖，
派发超时不可配、运行结果只有一份给机器看的 `run.json`。这一轮补五个可用性缺口，**没有改变任何判定权威**：
plan 仍要过三道校验与人工审核，主树门禁仍只由 lead 跑，报表与 status 都不参与交付。

- **`split_plan` 工具**（`packages/dsh-orchestrator/src/split-plan-tool.ts`，AC-001）：读当前 mission 的 spec →
  `validateSplitPlan` 三道（每任务映射真实 AC / 同组路径不相交 / AC 全覆盖）→ 合格才写
  `missions/<id>/split/plan.json` 并返回摘要；不合格**拒绝写入**并逐条列出 problems。已有 plan 且新内容
  **摘要变化**时拒绝，提示"改动需要重新审核"（审核记录会失效）；`force: true` 才写。省略 `parallelGroups`
  时按任务顺序一组一个（默认串行）。`coverage` 由任务的 `acceptance` 派生。与 `orchestrate` 注册到同一个
  sink（一行日志、一次 dispose）。
- **worktree prepare**（`packages/dsh-eng-core/src/worktree-prepare.ts`，从 `worktree.ts` 再导出，AC-002）：
  `prepareTaskWorktree({ mainTree, missionId, taskId })` 复用主树 `pnpm store path`，在 worktree 内
  `pnpm install --prefer-offline --store-dir …`；worktree 里已有 `node_modules` 时跳过（幂等）；store 探测失败
  用主树 `node_modules/.pnpm-store`，都没有就不带 store 参数并说明；**失败保留目录**并返回 problems。
- **worktree 检查范围**（`packages/dsh-eng-core/src/worktree-check.ts`，AC-002）：`runTaskChecks({ worktree,
  changedPaths })` 把改动映射到包 + 依赖闭包（按构建顺序），只跑
  `scripts/test-all.sh --quiet <pkgs>` 与 `scripts/typecheck-all.sh <pkgs>`；**不跑** `verify.sh`（跨包 + 工具自检）
  与 `standards-check.sh`（全仓扫描）；工具链/根配置改动才扩到全部包并注明原因。
- **`split.taskTimeoutMs`**（`models.ts` + `split-dispatch.ts` + `split-worker.ts`，AC-003）：优先级
  `models.json` → `autoDispatch.timeoutMs` → 600000；`models.ts` 不给内建默认值（否则会切断"跟随宿主"），
  非法值点名后忽略。超时用可区分的 `DeadlineError` 判定，任务记 `state:'failed'`、`signals:['timeout']`
  （`rework.ts` 新增一等信号），**保留 worktree 与本地台账**（收尾跳过该任务的 cleanup 并写明），不再把
  1ms 抬到 1000ms。`signals` 进返工率，超阈值后续任务仍按 AC-011 升级 planner。
- **`orchestrate status` 的 `## 拆分`**（`packages/dsh-orchestrator/src/split-status.ts`，AC-004）：plan 摘要前
  12 位、审核状态（approved/rejected/缺失/stale）、每任务 `id/state/commit 前 8 位/导入条数/cleanedUp`、
  返工率与是否升级、待导入条数与是否可清理。没有 plan 时整段不出现（旧输出不变）；纯读，测试用 `.dsh`
  前后快照断言（连 `gates/` 都不产生）。
- **`split/report.json`**（`packages/dsh-orchestrator/src/split-run-report.ts`，与 `run.json` 同时写，AC-005）：
  每任务 `{id, modelClass, model, durationMs, attempts, reworkReasons[], imported}`，整体
  `{rework:{ratio,threshold,escalate}, parallelism:{maxParallel, groups}}`；`groups` 是调度器**实际**使用的
  分组顺序，`durationMs` 取自 run 自己的时钟。报表是投影：没有任何门禁/导入器/回执读它。
- **冒烟命令**（`scripts/split-smoke.sh`，AC-006）：`mktemp -d` 造临时 git 仓，跑"写 plan（split_plan 的
  校验路径）→ 审核 → 派发 → 导入 → 清理"。没有真实子代理通道时派发分支**实测拒绝**（`state=refused`）并打印
  `SKIP: 没有可用的真实子代理通道` 与"未验证派发"（exit 0，且绝不标记通过）；导入/清理由脚本造一个
  `simulated worker`（worktree + commit + 本地 evidence + 合并）走真实导入器与清理器。`DSH_SMOKE_REAL=1`
  时才用真实 `dsh --profile` 会话派发，并以 `split/run.json` 的 `state=ran` 为判据（不看 dsh 退出码）。
  `scripts/selftest-ops.sh` C22 钉住 SKIP 句 + 三条反证（缺 `dsh` → exit 2；假 `dsh` 无 run.json → exit 1；
  未知开关 → exit 2）。
- **测试**：`dsh-eng-core` 329→346 例（345 过 / 1 skip，宿主无 `ps` 的环境项）；`dsh-orchestrator` 149→179 例
  （新增 split_plan 13 例、split status 10 例、timeout/report 5 例、dispatch 超时 2 例）；
  `bash scripts/verify.sh --quiet` → exit 0；`bash scripts/standards-check.sh --quiet` → PASS。
- **文档**：`docs/ARCHITECTURE.md` §5.38.1（plan 入口、prepare/检查范围、超时语义、只读 status、report、
  冒烟与它的诚实边界）；`docs/PLUGIN-CONVENTIONS.md` 工具面表补 `split_plan`。

### 新增 · P1 拆分派发执行器：审核过的计划现在真的会派出 worker（`split-runner`）

上一轮把拆分的**判定**做完了（配置、三道校验、门槛、人工审核、worktree 库、返工率、导入器），
但没有任何东西把"已审核的 plan"变成工作——所有 split 库都只有测试在调。这一轮补的是那个缺口：
`implement` 阶段入口调用 `runSplitPlan`，按 `dependsOn` 拓扑排序、组内并行受 `maxParallel` 限制、
每个子任务一个 worktree 一个 worker、完成后合并→导入→清理→记录。

- **`packages/dsh-orchestrator/src/split-runner.ts`**（+ `split-run-order.ts` / `split-worker.ts` /
  `split-run-finish.ts` / `split-run-git.ts` / `split-run-types.ts`）：`runSplitPlan(deps)` 一个入口。
  五条不可协商的规则：① plan 必须仍是**被审核的那份**（磁盘摘要 = 审核记录的摘要；调用方另传的 plan
  摘要不一致同样拒绝），未审核的拆分**不建 worktree、不派 worker**；② 组间串行、组内并行受
  `maxParallel` 限制，`dependsOn` 未完成的子任务**在每次派发前断言**不启动（不是只在调度器里假设）；
  ③ worker 用 `worker` 角色（persona + 工具白名单，`orchestrate` 结构性剔除）并从 **models.json** 取模型：
  正常 `worker` 段，返工率超过 `quality.maxReworkRatio` 后改用 `planner` 段（AC-011），任一段没有
  `model` 时**拒绝该任务**而不是回退宿主默认；④ commit 标题必须以 `<taskId>:` 开头，否则记返工并在
  `problems` 里点名 commit 与标题；⑤ 不签发回执、不写门禁记录。
- **worker 真正落在自己的 worktree 里**：`dsh-eng-core` 的派发接缝新增 `cwd`（`SubagentStartRequest.cwd`，
  rc.1 走 `spec.request`、rc.2 读顶层），否则 worker 的本地 `.dsh/` 证据会写进主 mission 的台账——
  正是 AC-007 禁止的污染。
- **收尾顺序是契约**：merge（AC-008 的导入前提，`--no-ff`；失败即 `git merge --abort` 并记
  `merge-conflict`）→ 逐任务 `importTaskEvidence`（四类拒绝照旧，绝不尽力而为）→ `cleanupTaskWorktree`
  （有未导入则拒绝并打印清单，AC-009）→ `split/rework.json` + `missions/<id>/split/run.json`。
- **接线**（`split-dispatch.ts`，`dispatch.ts` 里 implement 入口调用）：`config.split.enabled` 且该阶段入口
  门禁是 `split-reviewed` 且有已审核、值得拆的 plan 时才派发；`not-worth-splitting` / `too-large` 走原
  plain implement（不建 worktree、不派 worker）。**不依赖 `autoDispatch.enabled`**：打开 split 就是
  "这个仓库派 worker"的决定，再加一道开关会让功能默认死亡。派发**不结算**阶段。
- **测试**：`packages/dsh-orchestrator/test/split-runner.test.ts`（12 例，真实 git 夹具 + 可控的假
  `subagents`：同组两 worker 在第一个完成前都已启动、`maxParallel=1` 退化串行、依赖反转的组仍按拓扑序
  启动、依赖失败后**后续任务零启动**、超阈值任务改用 `deepseek-reasoner`、缺 commit 前缀被点名、
  未审核/有环/自依赖/摘要不一致四种拒绝且不建 worktree）与 `split-dispatch.test.ts`（2 例，走真实
  `orchestrate advance` 从 split-review 进入 implement：`startActivation` 收到两个 worktree 路径与
  `deepseek-chat`、`orchestrator:worker` preset 已注册、run.json 两个任务 `failed`——假的子代理不产
  commit——且 mission 仍停在 implement）。`dsh-eng-core` 的派发接缝补 1 例（`cwd` 在 rc.1/rc.2 两种形状
  都在、不传时不存在）。
- **证据**：`packages/dsh-orchestrator` 149 例全过、`packages/dsh-eng-core` 328 例全过（1 skip，宿主无
  `ps` 的环境项）；`bash scripts/verify.sh --quiet` → exit 0；`bash scripts/standards-check.sh --quiet` → exit 0。
- **文档**：`docs/ARCHITECTURE.md` §5.38（流水线变化、写入模型、为什么合并与导入在这个顺序、
  部分 scope 门禁为何永不构成交付依据）。

## [0.8.14] — 2026-11-18

### 变更 · 把宿主审计阶段抽成 `scripts/host-audit-stage.sh`，用 C21 的反证钉住 SKIP 分支

上个 mission 把宿主 API 审计接进了 `verify.sh`，但那段 `if command -v dsh … else SKIP` 是**内联**的：
没有任何测试执行过 else 分支。有人改掉判定、或把 SKIP 写成一个通过，验收流水线的含义就变了而测试不会喊。
这次把它变成可独立执行的脚本并用反证覆盖两条分支；顺带把同类"找不到环境就跳过/拒绝"的分支查了一遍。

- **新增 `scripts/host-audit-stage.sh`**（无参数）：`command -v dsh` 为空 → 打印
  `SKIP host API audit: 没有检测到 dsh 安装（command -v dsh 为空），无法定位宿主包——这不是通过` 并 **exit 0**；
  有 `dsh` → `exec bash <同目录>/check-host-api.sh --quiet`，**退出码原样透传**
  （1 = 成员缺失 / 2 = 找不到宿主树，都不折叠成 0）。SKIP 路径不需要任何外部命令（`command -v` 是内建），
  脚本自身位置用参数展开而不是 `dirname`，所以"没有宿主"的机器上它连 coreutils 都不依赖。
- **`scripts/verify.sh`**：内联判定替换为 `run_stage "host API audit" bash "$ROOT/scripts/host-audit-stage.sh"`；
  `run_stage` 的 quiet 捕获在成功时若输出首行以 `SKIP ` 开头，打印该句并把阶段标成 **SKIP**（而不是 `ok`）——
  "没查"和"查过且成立"仍然必须显示为两句话。
- **`scripts/selftest-ops.sh` 新增 C21**，三条反证：
  ① PATH 里没有 `dsh`（用"本机 PATH 去掉一个名字"的符号链接夹具）→ exit 0，首行 `SKIP host API audit:`，
  且带原因 `command -v dsh 为空`；
  ② 夹具里放一个可执行的假 `dsh`（宿主树不完整）→ 审计真的跑起来并失败，脚本 **exit 1**（审计自己的退出码）；
  另一种假 `dsh`（它上面找不到宿主树）→ **exit 2** 透传（不是 0，也不是把 2 改写成 1）；
  ③ SKIP 输出必须含 `这不是通过`，且不得出现 ok/PASS 字样；
  外加一条端到端断言：无 `dsh` 的 `verify.sh --changed --quiet` 必须 exit 0、输出含 SKIP 句、
  阶段行是 `host API audit … SKIP` 且不是 `ok`（防 `run_stage` 把 SKIP 吞掉）。
- **同类排查（AC-003）**：`grep -n "SKIP\|command -v" scripts/verify.sh scripts/*.sh` 命中 5 处 `command -v`
  与 3 处 SKIP：`verify.sh` 的 dsh（C21 覆盖）与 git、`check-host-api.sh` 的 dsh 与 optional 包 SKIP、
  `repair-profile-closure.sh` 的 dsh、`standards-check.sh` 的 node、`flaky-hunt.sh` 的 node。
  其中 optional 包 SKIP 已有 C12 覆盖；其余几处"缺工具"分支原先只有代码、没有反证，这一轮一并补上：
  `repair-profile-closure` 无 dsh → exit 2、`check-host-api` 无 dsh → exit 2、`verify.sh --changed` 无 git 二进制
  → exit 2、`standards-check` 无 node → exit 1；`flaky-hunt` 无 node 是诊断降级，补"跳过单独重跑"仍 **exit 1**
  且 `本次失败仍然成立`。
- **证据**：`bash scripts/host-audit-stage.sh` → exit 0（本机 dsh 0.2.2-rc.2，7 条假设 0 条不成立）；
  `bash scripts/selftest-ops.sh` → OPS SELFTEST GREEN（C21 全过）；
  `bash scripts/verify.sh --quiet` → exit 0；`bash scripts/standards-check.sh --quiet` → PASS。
- **文档**：`docs/RC4-COMPAT.md` §2.3 附注补上抽取后的文件名/退出码语义与 C21 的反证。

### 变更 · 宿主 API 审计接进 `verify.sh`，删掉 role-guard 对一个不存在 API 的探测

两件事同一个病根：**审计的对象是记忆，不是宿主**。上个 mission 刚把 `check-host-api.sh` 的表修对，
但它仍不在验收流水线里（文档里一句"够用了"）；`dsh-role-guard` 也还在探测宿主**没有**的
`agentTeams` spawn 方法——探测永远返回同一个值，于是那段代码是死分支，文案一直在描述一个不存在的 API。

- **`scripts/verify.sh` 新增阶段**（工具链自检之后、`all green.` 之前）：
  `command -v dsh` 成功 → `run_stage "host API audit (dsh installed)" bash scripts/check-host-api.sh --quiet`，
  该阶段失败即 verify 失败；`command -v dsh` 为空 → 打印
  `SKIP host API audit: 没有检测到 dsh 安装（command -v dsh 为空），无法定位宿主包——这不是通过` 并继续（退出码 0）。
  探测就是审计脚本自己用的那一句 `command -v dsh`，所以"没有宿主"可以用 PATH 精确模拟；SKIP 永远带原因，
  不把"没查"说成"通过"。
- **证据（AC-004）**：本机（dsh 0.2.2-rc.2）`bash scripts/verify.sh --quiet` →
  `host API audit (dsh installed) ok`，整体 **exit 0**；把 `dsh` 从 PATH 里去掉
  （`PATH=<无 dsh 的 bin>:/usr/bin:/bin`，本机 node 与 dsh 同目录，故用 node wrapper 补回 node）再跑 →
  `host API audit (no dsh) SKIP` + 上面那行原因，整体 **exit 0**。
- **`dsh-role-guard`**：删掉 `agentTeams` 的 `spawnTeammate` 探测与 `programmatic-spawn` 分支。宿主真实的服务是
  `@deepseek-ai/dsh-agent-team` 的 `TeamService`，公开面只有
  `isEnabled/setEnabled/createTask/getTask/listTasks/updateTask`（Team 开关 + 共享任务图），
  **没有任何创建 teammate 的操作**；teammate 由模型面工具（`@deepseek-ai/dsh-tool-agent-team`）创建。
  现在按真实形状分类（`task-graph` / `unrecognised`，两者都不是派发通道），请求 `team` 时仍走本插件
  `subagents` 路径，并逐条点名角色需要、而宿主这一层表达不了的保证（persona 影子段 / 工具白名单 /
  模型路由 / 技能白名单）；`composeWithAgentTeams: 'off'` 的行为与文案未变。
- **测试**：`packages/dsh-role-guard/test/role-guard.test.ts` 的假服务改成真实形状（六个方法 + 调用计数，
  `calls()` 证明服务只被读形状、从未被调用），删除只针对探测分支的断言，改写为"服务即使按文档挂载
  也不被当作派发通道，且文案说明原因"（另加"形状不认识""形状探测抛错"两种情形）；其余断言未改。
  `node --test packages/dsh-role-guard/test/*.test.ts` → **58 个用例全过**。
- **包内残留引用清零**：`grep -rn "dsh-experimental-agent-team\|spawnTeammate\|programmatic-spawn" packages/dsh-role-guard`
  → **无命中**（`dist/` 已重建）。
- **文档**：`packages/dsh-role-guard/README.md` 的合成章节、`config.ts` / `teammates.ts` / `index.ts` 的说明按真实
  服务重写；`docs/ARCHITECTURE.md` §5.16 的能力表、`docs/RC4-COMPAT.md` §2.3 末尾"审计脚本不在 verify
  流水线里"的附注同步更新。`bash scripts/standards-check.sh --quiet` → **PASS**（无新增/恶化违规）。

### 修复 · 宿主 API 审计表与 rc.2 的真实接口对齐（`scripts/check-host-api.sh`）

背景：这张表是"我们通过 `ctx.get(...)` 用到的宿主服务与成员"的书面假设，但其中两行早已与宿主脱节——
一行**永远 FAIL**（`subagents … list`），另一行**永远 SKIP**（`agentTeams` 指向的包名
`dsh-experimental-agent-team` 两版宿主都不存在）。一条恒红的审计会被当成噪音，一条恒跳的审计等于没有：
rc.2 与 rc.4 的升级核实里这两条都被写成"与本 mission 无关的既有问题"，却没有任何东西会替我们修它。

- `subagents|dsh-subagent|startActivation,getProvider,list,registerProvider,prompt,sendMessage`
  → `…,listDescendants,…`。rc.2 的 `SubagentRuntime` 声明的是 `listDescendants(rootSessionId, signal?)`
  （`dsh-subagent/lib/types/index.d.ts:241`），**没有 `list`**。
- `agentTeams|dsh-experimental-agent-team|spawnTeammate|optional`
  → `agentTeams|dsh-agent-team|isEnabled,setEnabled,createTask,getTask,listTasks,updateTask|optional`。
  该服务由 `dsh-agent-team` 提供（`lib/index.js:752` 附近 `super(ctx, "agentTeams")`），暴露的正是这 6 个方法，
  **没有 `spawnTeammate`**——所以旧表审计的是一个不存在的方法，而真实方法一个都没被审计过。
- `|optional` 的语义同时**收紧**（不是放宽）：只允许"**包未安装**"跳过；**装着的包缺成员一律失败并点名**。
  旧实现把"缺成员"也当成可选，于是即使包名写对，下一次改名仍会被静默吞掉——那正是这次要消除的盲区。
- 验收：`bash scripts/check-host-api.sh` → **exit 0**，`agentTeams` 行输出 `ok … isEnabled,setEnabled,…`
  （不再是 SKIP）；反证（AC-003）：把 `listTasks` 临时改成 `listTaskz` → **exit 1** 并点名 `listTaskz`，改回后复绿。
- `scripts/selftest-ops.sh` C12：夹具的 `list()` 同步改为 `listDescendants(...)`（否则它钉住的是我们的旧记忆），
  并新增两条断言——"装着的可选包缺成员 → exit 1 且点名"、"可选包未安装 → 跳过不失败"；原有三条断言未改动。
- 文档：`docs/RC4-COMPAT.md` §2.3 的两条"既有问题"标记为已修并附修后输出。

### 文档 · dsh 0.2.2-rc.4 兼容核实：16 个包无需改动（`docs/RC4-COMPAT.md`）

背景：npm 上已有 `@deepseek-ai/dsh@0.2.2-rc.3` / `rc.4`，本机装的是 `rc.2`；先核实"要不要改"，再决定升不升。

- **结论**：**不需要改任何代码**。rc.2→rc.4 的升级指南**没有 `v0.2.2-rc.2` 段**（= rc.2→rc.3 无破坏性变更），
  只有 `v0.2.2-rc.3` 一条：DeepSeek 拒答（`stop_reason: "refusal"`）的错误码由 `MALFORMED_RESPONSE`
  改为 `CONTENT_REFUSED`——而本套件没有任何代码对 LLM 错误终止块或 `turn/end` 错误分类（`grep` 无命中）。
- **证据**：7 个接缝（`dsh-tools` / `dsh-user-approval` / `dsh-user-questions` / `dsh-subagent` / `dsh-commands` /
  `dsh-agent` / `dsh-plugin-manager`）的 `lib` + `src` + 全部 `.d.ts` 在 rc.2 与 rc.4 之间**逐字节相同**；
  rc.4 依赖闭包 165 个 `@deepseek-ai/*` 包比对：159 个相同、5 个不同（都是同一个错误码 + 新 bundle 清单）、
  1 个新增（`dsh-deepseek-chat-import`，可选的 Web 聊天记录导入，与本套件无关）；宿主主包 `lib` 无差异。
  rc.4 的 `evaluatePluginCompatibility` 对我们 16 个包判 **16/16 兼容**；用 rc.4 的 `.d.ts` 编译
  `packages/*/src` **282 个文件，`tsc` 退出 0**。
- **新能力**：rc.4 没有为本套件提供可用的新接缝；`CONTENT_REFUSED` 与 chat-import bundle 都**不采用**，
  理由写在 `docs/RC4-COMPAT.md` §5（AC-003 走"说明为何不采用"这一支）。
- **两条既有问题（与本 mission 无关，建议另开）**：`scripts/check-host-api.sh` 里 `subagents … list` 的期望已过期
  （宿主声明的是 `listDescendants`，且该脚本在 rc.2 上同样 `exit 1`），`agentTeams` 那一行的包名
  `dsh-experimental-agent-team` 两版宿主都不存在（应为 `dsh-agent-team`），导致该行永远 SKIP。
- 本机 dsh 宿主未升级（仍是 `0.2.2-rc.2`），`.tmp` 解包物已清理。

### 修复 · 升级后 profile 一个 dist 都没有：一个占位符 + 一条静默设置（`scripts/fix-profile-install.mjs`）

背景：`dsh plugin --profile tui update` 升到 0.8.13 后，包与 bundle 软链都在，`packages/*/dist` 却是 **0 个**，
启动报"找不到 10 多个内部插件"——而安装本身**退出码是 0**。根因是 profile 的 `pnpm-workspace.yaml` 里两行叠加：
`allowBuilds` 有一条 pnpm 自动插入却没填写的占位值（`protobufjs: set this to true or false`），
以及 `strictDepBuilds: false`。前者让 pnpm 无法判断是否放行该构建脚本，后者把"套件的 `prepare` 被拦"
降级成警告，于是安装报成功、工件为零。手动执行一次
`node node_modules/dsh-engineering-suite/scripts/prepare-install.mjs` 后，16 个 `dist` 立刻生成。

- **新增 `scripts/fix-profile-install.mjs`**（默认 dry-run，`--apply` 才写，`--check` 只读验收）：
  修正 `allowBuilds` 里的非布尔值为显式布尔（套件仓库 URL 条目保持 `true`，未知依赖一律 `false` 并在输出里
  点名"这些依赖不会被构建"）、删除 `strictDepBuilds` 行（恢复默认 `true`：被拦的构建必须让安装失败并点名）、
  保留并在缺失时补上 `'dsh-engineering-suite@git+https://github.com/kovey/dsh-engineering-suite.git': true`；
  写入走临时文件 + rename，先备份 `pnpm-workspace.yaml.bak-<时间戳>`，已是目标状态时不写文件
  （修复结果会被再规划一次，以证明它是不动点）。随后执行 `pnpm install`，**显式**再跑一次
  `prepare-install.mjs`（不依赖 pnpm 是否执行依赖的 `prepare`，也不依赖根 `postinstall` 是否被缓存跳过），
  最后做三条验收：版本（`--expect-version`，默认取已安装版本）、`packages/*/dist/index.js` 数量等于包数、
  `dsh-spec-gate` 在 profile 的 `node_modules` 内解析。任一不过 → **非零退出**并打印备份与回滚命令：
  没有 `dist` 的安装不会被当成成功。配置解析与验收分别在
  `scripts/profile-install-workspace.mjs`、`scripts/profile-install-checks.mjs`（均无副作用），
  CLI 只负责 I/O 与报告。
- **回归自测**（`scripts/selftest-ops.sh` 新增 C20，27 条断言）：dry-run 零写盘且点名占位符、
  占位符→显式 `false`、`strictDepBuilds` 消失、套件 URL 条目保留、第二次运行不再写（固定点）、
  无 dist 的 `--check` 与 `--apply --skip-install` 必失败（并点名计数）、`--expect-version` 不匹配失败、
  bundle 解析到 profile 之外失败、假 pnpm 装不出东西时**显式 prepare 仍造出 dist**、
  install 失败时**不执行** prepare 且打印回滚提示、缺失的 `pnpm-workspace.yaml` 会被创建且仍放行套件构建、
  缺 `allowBuilds` 只计划不写、`--apply --check` 是用法错误。
- **文档**：`docs/RELEASE.md` §六「装完之后：确认 `dist` 真的存在」——三条确认命令、脚本用法，
  以及为什么不能用 `strictDepBuilds: false` 换"安装能过"（默认 `true` 才会让被拦的构建失败并点名）。

## [0.8.13] — 2026-11-17

### 新增 · 知识库检索期自愈，代码来源扩到 11 种语言（`dsh-knowledge-base`）

背景：知识库是构建产物，编辑期的一次检索常常落在"刚改完、还没重建"的窗口里；此前 `kb_search` / IM `/kb`
只会在报告里说"索引可能过期，先 `kb_index`"，把重建留给人。另外 code 来源的默认 globs 只覆盖
ts/tsx/js/mjs/cjs/go/py，而门禁已支持 11 种语言——`.rb`、`.rs`、`.java` 等文件既不被索引，也无从说明。

- **检索期自愈**（`src/freshness.ts` + `src/operations.ts`）：`kb_search` 与 IM `/kb`（经服务的 `search`）在排序前
  用现有 git 指纹判断过期；过期则调用**与 `mission_complete` 同一个** `reindex` 管线（`buildIndex` 增量、原子写、内容寻址），
  成功时结果**首行**写「索引已自动更新（N 块）」；失败时照常返回旧索引的结果、**首行**写
  「索引过期且自动重建失败：<原因>；结果可能缺少最近改动」并 `logger.warn`——失败不抛异常，也绝不静默。
  触发它的那条陈旧原因仍保留在报告里（"为什么重建"可审计），但原来的建议（先跑 `kb_index`）被"已在本次检索前自动重建"取代。
- **冷却与并发**：新增配置 `freshness.cooldownMs`（默认 `10000`，`0` = 关闭冷却；profile 是上限，项目级只能调大）。
  同一工作区冷却窗口内只重建一次；**任何**真实构建（显式 `kb_index`、`/kb index`、交付后 `reindex`、自动重建本身）
  都重置窗口；同一工作区同时只允许一个自动重建（先占位再构建），配合既有原子写，并发检索不会写出半份索引或第二份。
  `/kb search` 不再被描述成"只读"：过期时它会重写 `.dsh/kb/`；`/kb status` 仍然只读、不自愈。
- **代码来源扩到 11 种语言**（`src/config.ts`）：code 默认 globs 增加 `rb/php/rs/java/kt/kts/cs/swift`
  （共 15 个扩展名、11 种语言，与 `dsh-eng-core/languages.ts` 的语言表对齐）。
- **"无符号提取器"从 skipped 改成 note**（`src/sources.ts`）：没有符号提取器的语言（ruby/rust/java/kotlin/csharp/php/swift）
  此前被写进 `skipped`（`unsupported-language` 理由），容易被读成"没进索引"；现在文本照常进 chunks，报告在来源说明里
  聚合写「无符号提取器（文本索引）：<语言> × N」，`skipped` 只留真正的跳过（二进制/超限/不可读/索引目录自身等）。
- **测试**（`test/self-heal-languages.test.ts`，8 条）：15 个扩展名各一个文件全部进 chunks 且 code 来源 `skipped` 为空、
  报告含无符号提取器 note、`.rb`/`.rs` 可被检索；过期 → 自动重建 → 首行"索引已自动更新"并命中新内容；
  索引目录只读 → 首行"索引过期且自动重建失败"、旧结果仍返回、manifest 字节未动、日志有 warn；
  注入时钟断言冷却窗口（20 s 重建、25 s 跳过、40 s 再重建）；两次并发检索只出现一次重建；IM `/kb` 同样自愈；
  `freshness.cooldownMs` 默认值与项目级只能调大。
- **文档**：`docs/ARCHITECTURE.md` §5.17（编辑期自愈 + 语言面）、`docs/KNOWN-LIMITS.md` 附一之十六、
  本包 README（配置项、工具语义、诚实的边界）。

### 新增 · 知识库可被交付自动重建，并能在 IM 里 `/kb` 搜索（`dsh-knowledge-base` / `dsh-evidence-gate`）

背景：知识库原先只有工具与 TUI 的 `/kb`，**不会**在改动/交付时自动重建（没有事件监听、也没有别的插件调用它），
而"改完代码就交付"恰恰是索引开始过时的那一刻；另外人希望**在 IM 里搜知识库、结果回到原会话**。三件事一起做：

- **可选服务**：`dsh-knowledge-base` 通过 `ctx.provide('knowledge-base', …)` 暴露
  `{ reindex(cwd, options?), search(input) }`（`src/service.ts`）。两个方法复用与工具**同一份**实现
  （`src/operations.ts`：把原先写在 `tools.ts` 里的建索引/检索管线抽出来，`runIndex`/`runSearch` 改成调用它，
  报告的每个字未变、既有 63 条断言一条未改），所以兄弟插件不必跨包 `import`，也不会因此把本插件变成硬依赖：
  服务缺席时调用方拿到 `undefined`，照常工作。
- **交付后 best-effort 重建**：`mission_complete` 在**签发回执与置 `delivered` 之后**通过
  `ctx.get('knowledge-base')` 调一次 `reindex(cwd)`（`dsh-evidence-gate/src/kb-sync.ts`）。顺序是刻意的：
  交付结论先定稿，重建才发生，因此重建抛错、服务缺席/版本过旧、超过 30 s 超时都不改变回执与 mission 状态，
  只写 `logger.warn` 并在交付输出末尾加一行附注：`知识库：索引已更新（N 块）` / `索引未变（N 块）` /
  `索引内容未变（仅刷新指纹）` / `更新失败：<原因>`。没有该服务时不加任何附注（不是"失败"）。
- **IM 命令 `/kb`**（`src/im.ts` + `src/im-config.ts` + `src/im-probe.ts`）：宿主装配 `dsh-chat-interaction`
  （≥ 0.3.8，`ctx.get('chatInteraction').api.registerCommand`）**且** `dsh-interaction-gate` 发布了 IM 目标
  （`ctx.get('interaction').imTarget()`，来自宿主的 `im.approvalChatId` / `im.p2pOnly`）才注册，**默认关闭**；
  每次调用再重读目标并校验 `ctx.chatId === imTarget().chatId`（不等 → 拒绝 + `warn` 日志，含 chatId 与原因，
  文案指向 interaction-gate 的 `im.approvalChatId`），`im.p2pOnly` 为真而会话不是 p2p 时同样拒绝并指向
  `im.p2pOnly`。回复每条带 `path:from-to` 引用与摘要（与 `kb_search` 同一个 `SearchOutcome`，不经过模型、
  不花 token、不经任何门禁），超过 `im.maxChars` 按行截断并追加"更多结果请在 TUI 用 kb_search"；搜索失败返回
  `搜索失败：<原因>` 而不是抛异常（抛出去只会被 IM 插件变成一句通用的"命令执行失败"）。
  配置（profile 行；项目级 `<repo>/.dsh/knowledge-base.json` 只能收紧预算）：

  ```yaml
  im:
    command: kb            # 默认 kb；非法命令名不注册并记警告
    maxResults: 5
    maxChars: 1800
    workspace: ''          # IM handler 没有 agent 可读 session.cwd，必须显式指定要检索的仓库
  ```

  会话与 p2p 要求**不在**知识库这边（见下一条：唯一来源是 interaction-gate 的 `im.approvalChatId` /
  `im.p2pOnly`）。`im.workspace` 是必要的显式项：一个 dsh 进程服务多个仓库，IM 的 handler 又没有会话可读 cwd，
  猜一个就是搜错的仓库；缺它时每条命令都返回"没有配置工作区"并指出该填的键。项目级只能调低
  `maxResults`/`maxChars`；`command`/`workspace` 是宿主决定，写了会被忽略并报告。
- **移除了知识库自己的 `im.chatIds` / `p2pOnly`（重复配置）**：上一版把它们当成"白名单即开关"，但
  `dsh-interaction-gate` 早就用 `im.approvalChatId` / `im.p2pOnly` 决定同一个会话——**同一件事两份配置必然漂移**
  （有人改了审批会话，知识库还在回答旧会话）。现在只有一个来源：
  - `dsh-interaction-gate` 的注册表新增只读访问器 `imTarget(): { channel, chatId, p2pOnly } | undefined`
    （接口与实现在 `src/channels.ts`，形状与推导在 `src/im-target.ts`；数据来自它已解析的 `im.channel` /
    `im.approvalChatId` / `im.p2pOnly`，未配置或全空白 →
    `undefined`，**不新增任何配置键**；解析器抛错也只记一条缺陷并返回 `undefined`，绝不猜一个会话）；
  - 知识库改为消费它：没有 `interaction` 服务 / `imTarget()` 为 `undefined` / `chatId` 为空 → **不注册** `/kb`
    （配了 `im.workspace` 时日志点名缺的是 interaction-gate 的 `im.approvalChatId`）；handler 每次调用重读目标，
    拒绝文案指向 interaction-gate 的键；`im.chatIds` / `im.p2pOnly` 从类型、解析、项目级覆盖规则、README 与文档中
    删除，profile 或项目级文件里残留的写法会被**报告为已移除并忽略**（不是静默丢弃——否则会以为白名单还在生效）；
  - 知识库只剩 `im.command` / `im.maxResults` / `im.maxChars` / `im.workspace`。

测试：`packages/dsh-knowledge-base/test/im-service.test.ts` 13 条（服务形状与真实建索引/检索、无 `ctx.provide`
时的降级、项目禁用时 `reindex` 报 `disabled` 而不是失败、注册条件（无 interaction 服务 / 无 IM 目标 / 无命令 api /
有目标时注册一次）、目标会话回答且带 `path:from-to` 引用、非目标会话拒绝且文案含 `im.approvalChatId`、
`p2pOnly` 群会话拒绝且文案含 `im.p2pOnly`、截断与 TUI 提示、搜索失败可读、缺 workspace、命令名校验、
`im.chatIds`/`p2pOnly` 已移除且项目级残留被报告、项目级只收紧预算），
`packages/dsh-interaction-gate/test/interaction-gate.test.ts` 新增 1 条（`imTarget()` 的形状与取值来源、
未配置时的 `undefined`、解析器抛错的降级）。本轮实测：`node --test packages/dsh-knowledge-base/test/*.test.ts`
76 条全绿、`node --test packages/dsh-interaction-gate/test/*.test.ts` 137 条全绿，两包 `tsc` 通过，
`scripts/standards-check.sh --quiet` PASS。**未跑** `scripts/verify.sh` 全量（按任务约定只跑受影响包 + `tsc` +
standards）；交付门禁仍需完整 `verify.sh --quiet` 的 PASS。

## [0.8.12] — 2026-11-17

### 新增 · 审批之后强制进入 implement（`dsh-orchestrator` / `dsh-spec-gate` / `docs/ARCHITECTURE.md` §5.37）

修掉一个真实事故：审批完规格后 agent 直接改代码，所有门禁全绿。根因是**角色强制只在 mission 处于
声明了角色的阶段时生效**，而 `spec_approve` 只记录审批、不推进阶段——mission 停在 `spec-clarify`，
角色规则"按设计"不管。两处修补：

- `dsh-orchestrator` 新增可选服务 `ctx.provide('orchestrator', { enterImplement(missionId, cwd?) })`：
  复用 `orchestrate advance` 的代码路径**逐级**推进到 `implement`（每次只结算一个阶段，硬上限 4 步，
  不跳级、不派发子代理），入口门禁不满足就以 `{ ok: false, stage, message }` 停下并说明缺什么。
- `spec_approve` 成功后 best-effort 调用它：成功时返回文本写明"已进入 implement + team_delegate"，
  推进不了时写"停在 `<stage>`：`<原因>`"；服务缺席/形状不对/抛错都只记日志，**绝不影响审批**。
- `dsh-spec-gate` 写守卫新增独立于角色的规则：mission 已审批但实现阶段尚未开始时拒绝**代码路径**写入
  （`packages/**`、`src/**`、`app/**`、`lib/**`、`tests/**` 与常见源码扩展名），文案含当前阶段、
  目标路径、`orchestrate advance 到 implement` 与 `team_delegate({ role: 'developer' })`；
  文档/配置/台账（`docs/**`、`*.md`、`.dsh/**`、`CHANGELOG*`、`package.json` 等）不受影响，
  未审批 mission 的既有拒绝文案优先。兼容边界见 §5.37：`mission.stage` 缺失、以及 `implement`
  之后的标准阶段（`quality-verify`/`delivery`）不受这条规则影响，既有断言未改动。

测试：`packages/dsh-orchestrator/test/enter-implement.test.ts` 6 条、`packages/dsh-spec-gate/test/approval-advance.test.ts`
7 条；两包全量 `node --test` 全绿（202 + 113），`tsc --noEmit` 与 `standards-check --quiet` 通过。


### 适配 · 入站附件不再"只有文本"（`.gitignore` / `docs/ARCHITECTURE.md` §5.36）

上游 `dsh-chat-interaction` 0.3.8 起，`InboundMessage` 带 `files[]`（本地路径）与 `fileErrors[]`，
图片继续走 `imagePaths`，附件落地在 `<cwd>/.dsh/chat-interaction/<channel>-media/`。本仓库随之：
把 `/.dsh/chat-interaction/` 加进 `.gitignore`（二进制附件不进版本库、不产生未跟踪噪音），并把
契约、落盘位置、"失败只记录不丢消息"、以及**旧的 `im/v1/messages` 自取绕行不再需要**写进
`ARCHITECTURE` §5.36。

实测边界：附件落地不改变 `policyVersion`（该目录不参与信任根指纹），不会把在飞 mission 的
mandate 判过期。本机 `tui` 已装 0.3.8 且进程于 09:37:40 重载（插件 09:37:24 安装）。


### 新增 · `scripts/switch-tui-to-release.mjs`：把 profile 切到发布版

把"tui 只消费发布产物"从口头约定变成可执行的一步：脚本备份 `package.json`/`pnpm-lock.yaml`，
补 `typescript`+`@types/node` 到 devDependencies、把 `dsh-engineering-suite` 钉到
`#v<version>`、写入仓库 URL 形式的 `allowBuilds` 与 `strictDepBuilds: false`，然后跑
`pnpm install`（由 profile 的 postinstall 生成 dist），最后做三条验收，任一不过就非零退出。

真机结果（本机 tui profile）：`version=0.8.11`、`dist=16/16`、
`require.resolve('dsh-spec-gate')` → `~/.dsh/profiles/tui/node_modules/dsh-engineering-suite/packages/dsh-spec-gate/dist/index.js`，
20 个 `dsh-*` 软链指向安装副本；共享层的开发树软链保持不动（nvim-tui 继续当测试面）。


### 修复 · 一条依赖毫秒推进的用例（`dsh-orchestrator`）

"本轮 PASS 允许离开阶段"的用例在为阶段记录 PASS 时直接读 `Date.now()`；而门禁的陈旧判定是
`checkedAt <= enteredAt`（fail-closed，产品语义保留）。两个调用落在同一毫秒时，真正新鲜的 PASS
会被判陈旧，用例间歇失败——它是昨天到刚才"全绿却退出 1"的第二个真身。

测试改为在记录 PASS 时把时钟前推 5ms（`try/finally` 复原），把"必然更晚"变成确定性事实而不是
概率。单用例连跑 30 次、orchestrator 全量连跑 3 次、`verify.sh --quiet` 连跑 2 次全部通过。

## [0.8.11] — 2026-11-13

### 修复 · 可选 peer 改为运行时解析；安装方改用 profile postinstall（`dsh-eng-core` / `docs/RELEASE.md`）

`context-error` 里的动态 `import(...)` 用的是**字面量模块名**，tsc 会在构建期解析它；独立安装
（git 依赖的 `prepare`）没有那个 peer，于是 `TS2307` 让整个构建失败。现在模块名在运行时才
计算：宿主装了这个包就用它的类，没装就回落同名 fallback（`name`/`code` 不变）。

实测（pnpm 12 + `nodeLinker: hoisted`，从 GitHub 装 `#main`）确认安装方最稳的姿势：profile 的
`devDependencies` 带 `typescript`/`@types/node`，`postinstall` 执行
`node node_modules/dsh-engineering-suite/scripts/prepare-install.mjs` —— **16 个 dist 全部生成**、
`require.resolve('dsh-spec-gate')` 指向安装副本、`node_modules` 下 16 条 bundle 软链。依赖自身的
`prepare` 路线受 pnpm 放行与副作用缓存影响，可能被跳过（也已写进文档）。

### 修复 · 安装时构建缺 `@types/node`（`package.json` / `docs/RELEASE.md`）

`prepare` 在真实安装里跑起来了，但 16 个包全部编译失败：`TS2688 Cannot find type definition
file for 'node'`。原因是 `tsconfig.base.json` 声明 `types: ["node"]`，而 devDependencies 只有
`typescript`（git 依赖的 `prepare` 只拿得到 devDependencies，拿不到仓库根的 `node_modules`）。
补 `@types/node`（^26.6.6，与本机 vendored 一致），并把"两者缺一都会让安装失败"写进
`docs/RELEASE.md`。

顺带清掉了探针遗留的 26MB `.pnpm-store`。


### 修复 · 宿主类探测与测试注入的竞态（`dsh-eng-core`）

`context-error` 在模块加载时启动一次后台探测（默认 loader），它和调用方显式注入的 loader
写同一个模块级变量：谁先完成谁被覆盖，于是同一个进程里同一种拒绝会按加载时序被分到两个
不同的类。表现是 `TC-1633` 在整包运行时**必然失败**（单文件运行才通过），也就是此前几次
"全绿却退出 1"的真身。

现在：显式注入的类一经写入即被尊重，后台默认探测只**返回**它本次解析到的值、不再把变量
拿回去；新增 `resetContextErrorProbe()` 供测试隔离（生产不调用——已解析的类本就应当粘住）。
eng-core 275 条用例连跑 3 次全绿，`verify.sh --quiet` 连跑 2 次均为 0。

## [0.8.10] — 2026-11-13

### 构建 · `dist` 不入库：安装时由 `prepare` 生成（`package.json` / `scripts/prepare-install.mjs` / `docs/RELEASE.md`）

`github:` 安装拿到的只有源码（`dist/` 在 `.gitignore` 里），而 dsh 的 bundle 按裸名解析、
源码里又有 148 处 `from 'dsh-eng-core'` —— 干净检出既没有编译器也没有包间链接。
`prepare` 现在补上这三步：建 `packages/<x>/node_modules/dsh-<y>`、按依赖顺序用安装到的
`typescript` 编译 16 个包、在本包位于 profile 的 `node_modules` 下时把 16 个 bundle 名软链到
同级目录。失败即非零退出并删除本次新建的 `dist/`（不留"看起来构建过"的半成品）。

实测（`git archive` 出的干净副本）：无 `typescript` → exit 1 并提示安装依赖；有 `typescript`
→ 16 个 `dist/index.js`、exit 0；放进 `<tmp>/node_modules/dsh-engineering-suite` 再跑 →
父目录 16 条软链，`require.resolve('dsh-spec-gate')` 指向安装副本；重复运行幂等（新链接 0 条）。

pnpm 10 默认不跑依赖构建脚本，profile 需声明 `pnpm.onlyBuiltDependencies`
（或 `--allow-build`），见 `docs/RELEASE.md`。

## [0.8.9] — 2026-11-13

### 特性 · `project-config.sh` 的 `detect_lint()` 与 `suggestCommands()` 补齐语言面（lint 只在有约定时给）

`detect()` 早就认 `composer.json`/`Gemfile`/`mix.exs`/`Package.swift`/`build.gradle(.kts)`/`pom.xml`/`CMakeLists.txt`/
`*.csproj`/`*.sln`，但 `detect_lint()` 只认 Cargo、pyproject+ruff、pnpm、npm，`dsh-eng-core` 的 `suggestCommands()`
也只覆盖 Cargo/go.mod/python/pnpm/yarn/package.json/Makefile——检测不说谎，默认 lint 却只对四五个生态成立。

- **`scripts/project-config.sh`：`detect_lint()` 改为按 `detect()` 已经判定的 `$KIND` 分支**，不再自己重查一遍文件
  （"是什么生态"与"lint 是什么"必须由同一个事实决定，两条清单各查一遍迟早各说各话）：`rust`→`cargo clippy -- -D warnings`、
  `go`→`go vet ./...`、`python`→`ruff check .`（**仅** `pyproject.toml` 自己声明了 ruff）、`node`→`pnpm run lint`/`npm run lint`
  （锁文件决定）、`php`→`vendor/bin/phpcs`、`ruby`→`bundle exec rubocop`、`swift`→`swiftlint`、
  `jvm`→`./gradlew detekt`（gradle）/`mvn -q -DskipTests verify`（maven）、`dotnet`→`dotnet format --verify-no-changes`、
  `elixir`→`mix format --check-formatted`；`cpp`/`make` **明确留空**（报告显示 `(无)`），`--lint` 显式给出时仍最优先。
  没有为没有约定 linter 的生态编命令：那只会给每次生成的门禁挂上一条必然失败的 lint。
- **`dsh-eng-core` 的 `suggestCommands()` 补 7 个生态**，顺序与 `detect()` 一致（包管理器清单先、通用构建文件后、
  Makefile 最后）：`composer.json`→php（`vendor/bin/phpunit` + `vendor/bin/phpcs`）、`Gemfile`/`*.gemspec`→ruby
  （`bundle exec rspec` + `bundle exec rubocop`）、`Package.swift`→swift（`swift test` + `swiftlint`）、
  `build.gradle(.kts)`→jvm（`./gradlew test` + `./gradlew detekt`，与 shell 一样无条件用 wrapper——两侧任何一侧
  偷偷加"存在 `gradlew` 才用"的条件就会漂移）、`pom.xml`→jvm（`mvn -q test` + `mvn -q -DskipTests verify`；shell 侧仍是
  `mvn test`，同一个 runner、识别结果一致）、`mix.exs`→elixir（`mix test` + `mix format --check-formatted`）、
  `CMakeLists.txt`→cpp（`ctest`，**无 lint**）、`*.csproj`/`*.sln`→dotnet（`dotnet test` + `dotnet format --verify-no-changes`）。
  两个内部小函数（`pair()` 收拢"test + 可选 lint"、`hasSuffixed()` 处理 `*.gemspec`/`*.csproj`/`*.sln`）让每个分支一行，
  `scan.ts` 反而仍在行数棘轮基线内（1081 ≤ 基线 1088）。
- **一致性测试**（`packages/dsh-eng-core/test/test-commands.test.ts`）：`detect()` 的每个分支各一个 fixture，两侧各跑一遍
  （shell `--print` + `scanWorkspace().suggestedCommands`），断言 kind 相同、lint 文本逐字相同、test 命令被
  `recognizeTestCommand` 识别成同一个 runner 且生态与 kind 对应，并断言"没有约定 linter 的生态不产出 lint 项"。
  `tsconfig.json` 也有一行：它**不是** `detect()` 的分支，所以两侧都必须回答"未识别"（shell `--print` exit 3）——
  测试钉的是真实行为，不是期望。`*.gemspec`/`*.sln` 作为后缀变体单独断言。新增断言只追加，既有断言与既有用例的
  期望值未改写。
- **文档**：`docs/ARCHITECTURE.md` §5.30.1 的检测优先级表补一列"shell 脚手架：`kind` / `test` / `lint`"，并说明 shell
  自己的优先级、它为什么比 `SuiteLanguage` 多 `elixir`/`cpp`/`make`、以及两侧如何被测试钉在一起。

**验证**（按团队约定本轮不跑全量 verify）：`node --test packages/dsh-eng-core/test/*.test.ts`（274 项：273 pass / 1 skipped）、
`node node_modules/typescript/bin/tsc -p packages/dsh-eng-core/tsconfig.json` 退出 0、`bash -n scripts/project-config.sh` 退出 0、
17 个临时 manifest 夹具的 `--print` dry-run（每个 kind 的 test/lint 见 §5.30.1 新列）、
`bash scripts/standards-check.sh --quiet` → PASS（无新增/恶化）。负向验证：把 `CMakeLists.txt` 分支临时改成带
`cppcheck` 的 lint 后，一致性测试按 manifest 名失败；改回后全绿。

### 特性 · 语言支持从 4 种扩到 11 种：检测、脚手架默认、结构度量与 `end` 词法（`dsh-suite-doctor` + `dsh-eng-core`）

`ts/js/go/py` 之外的七种生态（`rust/java/kotlin/csharp/php/ruby/swift`）现在从"检测 → 脚手架默认命令 →
结构度量 → standards 阈值"整条链路可用。三处一起改是刻意的：只补检测会让 `suite_init` 生成别家的命令，
只补阈值会让 `standards_check` 对一个语言静默地什么都不门禁。

- **检测（`dsh-suite-doctor/src/scaffold-catalog.ts`）**：`SuiteLanguage` 扩到 11 种，`detectLanguageInfo()` 按
  **固定优先级**查仓库根 manifest —— `tsconfig(.base).json` → ts、`go.mod` → go、`Cargo.toml` → rust、
  `pom.xml`/`build.gradle` → java、`build.gradle.kts` → kotlin、`*.sln`/`*.csproj` → csharp、`composer.json` → php、
  `Gemfile`/`*.gemspec` → ruby、`Package.swift` → swift、`pyproject/setup.py/requirements` → py、`package.json` → js，
  都没有 → ts。扩展名类依据（`*.sln`/`*.csproj`/`*.gemspec`）用 `readdir` 匹配并排序（两次运行同一答案；同名目录不算命中）。
  计划与 `/suite init` 打印**检测依据**（`语言判定：检测依据：命中 Cargo.toml`）：没有依据的"检测为 X"无法核对，
  而多生态仓库正是静默选错的地方。`detectLanguage()` 保留原签名（返回语言），证据由 `detectLanguageInfo()` 提供。
- **脚手架默认（`packages/dsh-suite-doctor/src/scaffold-languages.ts`，新拆出的数据模块）**：每种生态给出
  `test`/`lint`/`impact` 模板与 manifest 列表；覆盖率**只在报告格式受支持时**给命令（lcov / cobertura /
  go-cover）：rust `cargo llvm-cov --lcov`、csharp `dotnet test --collect:"XPlat Code Coverage"` → cobertura、
  ruby `bundle exec rspec` + simplecov-lcov、swift `swift test --enable-code-coverage` → lcov。
  **java/kotlin/php 的 `coverageCommand` 与 `reportFile` 写成空字符串**（jacoco/clover 不在受支持格式里：
  空值 = 未配置 → 覆盖率门禁拒绝执行），原因同时出现在 `suite_init` 的输出行
  （`覆盖率：java 的命令留空 —— …`）与 `docs/ARCHITECTURE.md` §5.30.1，并说明出路（先接入能产出 lcov/cobertura 的工具）。
  `standards.json` 的语言键改用度量侧真正使用的代码（**`python` 而不是 `py`**——旧键永远匹配不到被测文件，
  写了阈值却什么都不门禁）；花括号类沿用 ts 的 300/60，Ruby/Python 参照 py 的 400/60。
- **度量（`packages/dsh-eng-core`）**：新增 `src/languages.ts`（11 种语言的唯一扩展名表，`.rs .java .kt .kts .cs
  .php .rb .swift` 就位；`scan.ts` 改为 re-export，`other` 仍只是 `FileMetrics.language` 的兜底桶，
  **未知扩展名仍返回 `undefined`**）。`Language` 增加 `rust/java/kotlin/csharp/php/ruby/swift`。
  - 花括号族（`src/metrics-brace-languages.ts`，新）：Rust `fn`（含 `pub`/`impl` 内方法）、Java/C# 的
    `[修饰符] 类型 名字(`、Kotlin `fun`、PHP `function`、Swift `func`/`init`；参数表之后的返回类型/`throws`/`where`/
    `: base(...)` 按括号深度跳过再找配对的 `}`。表达式体（C# `=>`、Kotlin `fun f() = …`）没有可配对花括号，
    **不产出长度**（不是"1 行"）；匿名类体 `new X() { … }` 不算方法。
  - `end` 族（`src/metrics-ruby.ts`，新）：`def/class/module/if/unless/while/until/case/begin/for/do` 开、`end` 收；
    修饰符形式 `x if y` 不开块、`while … do` 只开一次、`do |x|` 同行算一次开、Ruby 3 `def f = expr` 不占 `end`；
    `ifBlocks` 记 `if`/`unless`；`exports` = 顶层 `def`/`class`/`module` 数（Ruby 无导出关键字，README 已声明这是近似）。
  - 屏蔽层：Ruby 的 `#` 是行注释；PHP 的 `#` 只在不是 `#[`（PHP 8 属性）时才是注释（把属性当注释会连声明一起删掉）；
    Rust 的 `'a` 识别为**生命周期**而不是字符字面量（否则参数表被当字符串吞掉，函数从度量里消失）。
  - `if`/`else` 块分析从 `metrics.ts` 拆到 `src/metrics-branch.ts`、参数计数拆到 `src/metrics-params.ts`、
    语言分析接口拆到 `src/metrics-analysis.ts`：`metrics.ts` 本就在文件行数棘轮上（1994 行基线），拆出后它反而变小
    （~1900），新增能力不再靠"再挤进同一个文件"。
- **扫描（`scanWorkspace`）**：新语言出现在 `stats.languages`（"有多少文件"是诚实的证据），但**不**用 TS 的正则去猜
  它们的符号与测试用例——猜出来的符号不是证据（`SCANNED_LANGUAGES`）。
- **测试**：`dsh-eng-core` 新增 `test/metrics-languages.test.ts`（7 种新扩展名各一条"函数跨度不被吞掉"的断言 +
  Ruby `end` 嵌套/修饰符/无尽方法 + 扩展名映射与 `stats.languages`），`scan.test.ts` 增加 `languageOf` 11 种映射与
  "新语言只计数不猜符号"；`dsh-suite-doctor` 新增 `test/suite-init-languages.test.ts`（11 种 manifest 检测表 +
  优先级冲突用例 + 每种生态的默认命令快照 + 三种不支持覆盖率的留空与说明）；`dsh-standards-gate` 新增
  `test/standards-gate-languages.test.ts`（7 种新语言各一条 fixture，函数超长必须 BLOCK）。
- **文档**：`docs/ARCHITECTURE.md` §5.30.1 新增"支持的生态与检测优先级（11 种）"（优先级表、默认命令表、
  覆盖率格式限制、语言码与阈值分组）；`packages/dsh-eng-core/README.md` 与 `packages/dsh-suite-doctor/README.md`
  记录新的度量家族、近似的边界与检测依据。

**验证**（按团队约定本轮不跑全量 verify，完整命令集留给交付门禁）：三个包 `tsc` 退出 0；
`node --test packages/dsh-eng-core/test/*.test.ts`（273 项：272 pass / 1 skipped）、
`node --test packages/dsh-suite-doctor/test/*.test.ts`（133 项全 pass）、
`node --test packages/dsh-standards-gate/test/*.test.ts`（44 项全 pass）；
`bash scripts/standards-check.sh --quiet` → PASS（无新增/恶化）。既有断言未改动（唯一的行为变化是检测优先级与
`standards.json` 的 `py` → `python`，两者都有新用例正面覆盖）。

### 运维 · `scripts/migrate-layout.sh`：把遗留仓库的套件台账迁进 `.dsh/engineering-suite/`（可回滚）

`resolveLayout()` 是"命名空间存在即优先"，但两个兄弟仓库（`dsh-memory`、`dsh-chat-interaction`）
仍是遗留布局：套件的门禁配置、`specs/ missions/ audit/ state/` 与别的插件的运行时数据（`memory/`、
`chat-interaction/`、`probe-*`）混在同一个 `.dsh/` 根下。本版新增迁移脚本：默认 dry-run、只搬白名单、
冲突逐条拒绝、跨设备退化有校验、并提供 `--rollback`。

- **用法**：`bash scripts/migrate-layout.sh --repo <path> [--repo <path>...] [--apply] [--rollback]`。
  `--repo` 可重复且必填（不默认当前目录）。输出按仓库分段，固定列出
  `将迁移 N 项 / 保持不动 M 项 / 冲突 K 项` 与目标路径；退出码 `0`=无需迁移/全部成功、
  `1`=有冲突或失败（dry-run 时也表示还有待办）、`2`=用法错误。
- **白名单**（写死在脚本里，逐条注明代码出处）：14 份项目级配置（9 个 `*-gate.json` +
  `standards.json`、`standards-baseline.json`、`secret-allow.json`、`budgets.json`、
  `flaky-quarantine.json`）、3 本台账（`plan.jsonl`、`releases.jsonl`、`deployments.jsonl`）、
  10 个状态目录（`specs missions audit state roles adr gates kb releases interaction`）。
  `memory/`、`chat-interaction/`、`probe-*` 等**绝不搬**，单独列在"保持不动"里——它们属于别的插件。
- **安全**：目标已有同名条目 → 该条记冲突、跳过、退出码 1（不覆盖、不合并，其余条目照常搬）；
  rename 失败（跨设备）退化为 copy+校验（条目数 / 逻辑字节 / 符号链接数）+ 删源，
  **校验通过前不删源**；一项都没搬成时删掉自己建的**空**命名空间，避免 `resolveLayout`
  指向空目录；`--rollback` 用同一套冲突规则搬回，并在搬空后 `rmdir` 命名空间，让布局真正回到
  `.dsh/`；读不到源目录（`find` 失败）按失败处理，不报"没有要迁移的条目"。
- **自检**（`scripts/selftest-ops.sh` C19，36 条断言）：dry-run 零写盘与分类计数、`--apply` 后
  白名单条目进入命名空间而 `memory/`、`chat-interaction/`、`probe-*` 原地不动、二次
  apply/rollback 幂等、冲突条目不覆盖不合并且其余照搬、无 `.dsh` 的仓库报"无可迁移"并 exit 0、
  回滚复原并移除空命名空间、rename 失败走 copy 路径、以及伪造"什么都不拷"的 `cp` 时**源必须仍在**。
- **文档**：`docs/ARCHITECTURE.md` §5.2.1 的「遗留布局迁移」小节记录白名单依据、不搬什么、安全性质、回滚、迁移后
  `resolveLayout` 的确认命令，以及已知边界（`mission.json` 的 `specPath` 不会被改写：规格工具读取
  走布局根，下一次写规格时自愈）。

**验证**（按团队约定本轮不跑全量 verify；完整命令集留给交付门禁）：
`bash -n scripts/migrate-layout.sh` 退出 0；`bash scripts/selftest-ops.sh` → OPS SELFTEST GREEN
（C19 的 36 条断言全部 PASS）；`bash scripts/standards-check.sh --quiet` → PASS（无新增/恶化）。
仓库内临时夹具上的 dry-run / apply / rollback 三态与冲突/跨设备/校验失败分支均已实测（夹具已删除）。
真实两仓迁移由 Lead 在沙箱外执行（同一脚本，先 dry-run 再 `--apply`）：

```bash
bash scripts/migrate-layout.sh --repo ~/workspace/deepseek/dsh-memory --repo ~/workspace/deepseek/dsh-chat-interaction
bash scripts/migrate-layout.sh --repo ~/workspace/deepseek/dsh-memory --repo ~/workspace/deepseek/dsh-chat-interaction --apply
```

### 修复 · `/suite init` 把十份配置写进 `.dsh/` 根：创建路径与读取路径分开（`dsh-eng-core` + `dsh-suite-doctor`）

用户实测发现的问题：空仓库（既无 `.dsh/engineering-suite/`、也无 `.dsh/<plugin>.json`）里执行
`/suite init --apply`，十份配置被写到 `<repo>/.dsh/` 根下，而不是约定的 `<repo>/.dsh/engineering-suite/`。
根因是写目标复用了读路径：`resolveLayout().configDir` 对未迁移仓库回退 `.dsh/`，写路径把它当成了写入位置；
因为读方也用同一份回退，文件确实读得到，所以既有测试全绿——缺陷是静默的。

- **新增创建判定**（`dsh-eng-core/src/scaffold.ts`，子路径导出 `dsh-eng-core/scaffold`）：
  `scaffoldConfigDir(cwd, { rootDir?, legacyFiles? })` 返回 `{ dir, layout, reason }`，四个分支按序：
  显式 `layout.rootDir`（`explicit`）→ 命名空间已存在（`namespace`，已迁移）→ `.dsh/` 下已有套件配置
  （`legacy`，**沿用遗留位置，避免数据分裂**）→ 空仓库（`namespace`，写入时创建）。
  判定是纯函数（只读盘、不建目录），dry-run 仍然零写入。
- **`/suite init` 与 `suite_init` 改用它**（`planSuiteInit` 内部调用；只有宿主的显式 `layout.rootDir` 才透传）：
  报告打印 `布局根：<相对路径>（<layout>）` 与 `布局判定：<reason>`；`show` / `doctor` 与各插件的读取路径不变
  （仍走 `resolveLayout`），init 之后立即能读到刚写入的配置。
- **测试**：空仓库（顶层目录名断言 + `.dsh/*.json` 必须为空）、已迁移（继续写命名空间、`.dsh/` 不新增 json）、
  仅遗留（写 `.dsh/`、reason 含"沿用遗留位置"、既有文件 skip 不被覆盖、不创建命名空间）、
  init 后 `show` / `doctor` 立即读到；另加 `scaffoldConfigDir` 的三类输入、显式覆盖、空串等于"跟随布局"、
  以及"已迁移 + 遗留文件并存仍写命名空间"的单测。
- **文档**：`docs/ARCHITECTURE.md` §5.2.1 新增"创建 vs 读取"小节（四个分支表 + 为什么判定必须是纯函数）。

**验证**（按团队约定本轮不跑全量 verify；完整命令集留给交付门禁）：
`node --test packages/dsh-suite-doctor/test/*.test.ts` → 128 条全绿（原 122 + 新增 6）；
`node --test packages/dsh-eng-core/test/*.test.ts` → 261 条（260 pass / 1 skip；新增 7 条）；
两个包 `tsc -p tsconfig.json --noEmit` 退出 0；`bash scripts/standards-check.sh --quiet` → PASS（无新增/恶化）。

### 兼容 · 适配 dsh 0.2.2-rc.2：子会话审批、新的"缺上下文"错误、扁平化的 activation spec

把 `@deepseek-ai/dsh-{tools,user-questions,user-approval,subagent,agent,commands}@0.2.2-rc.2` 拉进仓库内
临时目录解包，与本机安装的 `0.2.2-rc.1` 逐 `.d.ts`/构建产物 diff（临时目录比对完即删除）。结论是**两处真实
不兼容 + 一处新能力**，其余"确实没变"的项在 `docs/ARCHITECTURE.md` §5.35 逐项列出并给了依据。

- **被委派的子会话不再发注定被拒的 `user-questions`**（`dsh-spec-gate`，新模块
  `review-questions.ts`）：rc.2 把"谁可以问人"的判定从运行时所有权（`agents.roots()`）改成持久化的
  `session.header.origin === 'subagent'`，子会话调用一律 `DELEGATED_CALLER`。`spec_approve` 的富审阅卡
  因此在发问前先用**我们自己的委派台账**（`state/delegations.jsonl`）判断"当前会话是不是这个 mission 派出的
  子会话"（台账之外还看 `origin`：role-guard 写台账失败只告警，行缺失不等于没委派）：命中就跳过 questions，
  改走 nvim-tui 卡片 → 宿主 `approval/request`（两者都没有子会话限制）；一个面都没有时落回内核的
  `no-answerer`，错误里点名"被委派子会话 + DELEGATED_CALLER"。`reviewChannel=questions` 不静默降级，而是
  明确拒绝并给出改法。打回理由的追问（`askWhatToChange`）走同一条规则。用户可见文案与日志行
  （`questions 通道跳过：委派台账里 mission X 的子会话 Y …`）都写进了测试。
- **采用 `ToolContextUnavailableError`**（`dsh-eng-core`，新子路径 `dsh-eng-core/context-error`）：
  rc.2 用这个类（`extends HarnessError`，`code = 'TOOL_CONTEXT_UNAVAILABLE'`）表示"工具调用缺少上下文"，
  宿主按 `code`/`name` 归类为模型无法修正的失败。`toolContextUnavailableError(message)` 优先用动态
  `import('@deepseek-ai/dsh-tools')` 取到的宿主类（模块加载时启动一次、不阻塞、失败不抛），取不到
  （rc.1 没有该导出，或独立安装下 peer 不可解析）就回落成**同名同 code** 的 `Error`——rc.1 行为不变，
  rc.2 能正确归类。已改用的三处拒绝点：`dsh-spec-gate`/`dsh-suite-doctor` 的 `declaredCwdOf`
  （缺 `session.header.cwd`）与 `dsh-evidence-gate` 的 `noWorkspaceError()`；消息逐字保留。
- **一个 activation spec 同时适配两种形状**（`dsh-eng-core/delegation.ts`）：rc.1 的
  `startActivation` 只读 `spec.request.parent/prompt/agentPreset`，rc.2 的 spec 改为
  `extends Omit<SubagentStartRequest,'label'|'signal'>`（**平铺**）只读顶层字段——只发嵌套形状时 rc.2 会在
  `spec.parent.id` 上抛 TypeError，所有派发（角色、阶段自动派发、impact 复核、spec_bootstrap 草稿）都会挂。
  现在同一个对象既带 `request: {…}` 也带顶层 `…request` + `agentPreset`，两版各读自己认识的键。
  这一条容易漏掉：类型 diff 看着只是内部重排（`ActivationObserver` 移除、`pool` 移动），但入参
  `SubagentActivationSpec` 本身也从嵌套改成了平铺。
- **文档**：`docs/ARCHITECTURE.md` §5.35 逐项列出 rc.1 → rc.2 的新增/变更/未变（含包内原文与"0 命中"的
  依据）、A/B/C 的适配理由，以及诚实的边界——不升级用户宿主，所以 rc.2 路径由包内原文 + 在 rc.1 上模拟
  rc.2 读取规则的测试支撑，真机验证留到升级 rc.2 的第一步。

**验证**（按团队约定本轮不跑全量 verify）：`node --test packages/dsh-eng-core/test/*.test.ts` → 254 条
（253 pass / 1 skip；新增 TC-1631…TC-1635，另加一个"rc.2 扁平 spec"用例）；`node --test
packages/dsh-spec-gate/test/*.test.ts` → 195 条全绿（新增 TC-1641…TC-1646）；
`node --test packages/dsh-suite-doctor/test/*.test.ts` → 122 条全绿；`node --test
packages/dsh-evidence-gate/test/*.test.ts` → 61 条全绿；派发接缝的另外四个使用方
（`dsh-role-guard` 58 / `dsh-orchestrator` 107 / `dsh-impact-gate` 64 / `dsh-standards-gate` 43）
全绿；四个改动包 `tsc -p tsconfig.json --noEmit` 退出 0；`bash scripts/standards-check.sh --quiet`
→ PASS（无新增、无恶化；临时解包目录 `docs/rc2-probe/` 已删除，它曾贡献 17 项新增违规）。
`bash scripts/verify.sh --quiet --changed`（迭代模式，**不作为交付依据**）也全绿：build / type-check /
tests / 跨包集成 / 工具自检五段都 ok。`TC-1625`（完整 `verify.sh --quiet` 两次 + git status 无残留）
留给交付门禁的完整命令。

### 体验 · `/suite` 报告以 nvim-tui 浮窗呈现，文本端保持可用（`dsh-suite-doctor`）

在 TUI 里 `/suite doctor`、`/suite show` 的报告被压成一条长行：宿主用 nvim-tui 的 `app.notice()` 渲染命令结果，
而 `Feed.appendNotice` 会把空白改成空格。报告原本是分组、缩进的多行文本，到 feed 里就只剩"一坨"。
这一版把呈现交给浮窗，同时让没有 TUI 的端照旧拿到完整文本：

- **新增 `packages/dsh-suite-doctor/src/render-report.ts`**：`layoutReport(text)` 把现有渲染文本（`suite_config` /
  `suite doctor` / `suite_init` 计划 / `set|unset` 的 diff / `edit` 的结果）布局成 `{ title, lines, summary, folded }`：
  首行摘要是"标题 + 报告自己的关键数字"（doctor 的 ok/partial/missing/unknown、show 的份数与问题条数、
  init 的写入/覆盖/跳过、set|unset 的变更键数），段落之间空行，每行 ≤100 字符（超长按词换行，CJK 长串硬切），
  正文超过 24 行折叠为 `…另有 N 行（完整文本见 feed）`。
- **`showReport(ctx, title, text)`**：存在 `nvim-tui`（`ctx.get`，可选服务，不 `inject`）且 `capabilities().headless !== true`
  时调 `ui.float({ title, lines, height: min(lines+2, 24), width: 88 })`，feed 里留一行摘要（被折叠时摘要后附完整文本，
  否则"完整文本见 feed"是假话）；下一次 `/suite` 先关掉上一次的浮窗，不叠罗汉。无服务 / 服务缺 `ui.float`·`ui.floatClose`
  / headless / `float()` 抛错，一律回落为**原始的完整多行文本**，命令仍是 `success`。
- **`/suite` 全部子命令走同一渲染**：`init` / `show` / `set` / `unset` / `edit` / `doctor` 经 `render-report.ts`，
  标题形如 `suite · show|doctor|init|set|edit`；`help` 保持纯文本（用法是照着敲的，不弹窗）。浮窗与回落读同一份
  `layoutReport`，不存在两套文案。
- **文档**：`docs/ARCHITECTURE.md` §5.30 补"报告的呈现"一节，说明为什么用 `ui.float` 而不用 `ui.card`、硬指标与回落规则，
  以及"TUI 的 feed 仍是压平的一条长行"这一诚实的边界。

**验证**（按团队约定本轮不跑全量 verify）：`node --test packages/dsh-suite-doctor/test/*.test.ts` → 121 条全绿
（原 111 条 + 新增 10 条 TC-1610…TC-1615）；`node node_modules/typescript/bin/tsc -p packages/dsh-suite-doctor/tsconfig.json`
退出 0；`bash scripts/standards-check.sh --quiet` → PASS（无新增/恶化违规）。TC-1616（`verify.sh --quiet` 两次）留给
交付门禁的完整命令，本次部分验收不作为交付依据。

### 运维 · `scripts/flaky-hunt.sh`：把"下次偶发失败"变成有名字的证据（`scripts/`）

2026-11-12 的全量 verify 有 3 次偶发非零：前两次有名字所以修掉了（interaction-gate 的 40ms
超时预算、orchestrator metrics 的只读用例整树快照），第三次在 v0.8.8 发版前失败，输出里连
`✖` 都没有——没有包名、没有用例名，等于没有证据。这一版把"下次失败"的取证变成一条命令。

- **采样**：`bash scripts/flaky-hunt.sh [--runs N] [--command <cmd>] [--keep]`，默认 3 次
  `bash scripts/verify.sh --quiet`（cwd = 仓库根）。每次的完整输出写进
  `$TMPDIR/flaky-hunt-<时间戳>-XXXXXX/run-<i>.log`，**不写进仓库**（日志目录落在仓库内会被
  拒绝，exit 2）；失败日志永不删除，结尾打印目录（默认保留全部日志，`--keep` 只是显式声明）。
- **抓名字**：失败包取 `test-all.sh --quiet` 的 `==> <pkg> (exit N)`；用例名取 node:test 的
  `✖ …`（没有时回落到 TAP 的 `not ok`；`✖ failing tests:` 这类汇总标题会被过滤）；失败阶段行
  （`… FAILED`）一并记下。两者都没有时打印日志开头并明说"没有可识别的失败包/用例名"——不编名字。
- **分单独/并发**：对每个失败包用 `node --test packages/<pkg>/test/*.test.ts` 单独再跑 3 次：
  0/3 失败 = **单独不复现**（指向共享状态/实时钟/端口或临时目录竞争），≥1/3 失败 = **单独复现**
  （稳定失败，先按普通 bug 修）。这就是"先抓名字，再分单独/并发，再修"里的"分"。
- **退出码**：全绿 0（输出"未复现 + 采样次数"，并明说 3 次采样不足以排除低频失败）；
  任一次失败 1；参数错误 2（`--runs 0`/非数字/未知旗标/空命令都属于这一类：0 次采样不是通过）。
- **自检**（`scripts/selftest-ops.sh` C18，11 条断言）：脚本存在、`bash -n`、`--help` 退出 0
  且文档化了 `--runs`/`--command`、`--runs 0` 与 `--runs abc` 被拒（exit 2）、
  `--command true` 全绿且写"未复现 + 采样次数"、`--command false` 退出 1 且把 TMPDIR 下的
  日志目录打印出来（日志不落仓库）。采样命令用 `true`/`false`，日志落在 self-test 自己的临时目录。
- **文档**：`docs/ARCHITECTURE.md` §5.34 写清三步判定顺序、两种单独重跑结论的修法差异，
  以及"未复现 ≠ 不存在"。

**验证**（按团队约定本轮不跑全量 verify）：`bash -n scripts/flaky-hunt.sh` 通过；
`--runs 1 --command true` → exit 0，输出"未复现：1 次采样全部通过（采样次数 1，失败 0）。"；
`--runs 1 --command false` → exit 1，打印失败汇总（"没有可识别的失败包/用例名"）与日志路径；
`--help` → exit 0；`--runs 0` → exit 2；`bash scripts/selftest-ops.sh` → OPS SELFTEST GREEN；
`bash scripts/standards-check.sh --quiet` → PASS（无新增/恶化，基线已接受 544 项，扫描 1268 文件）。
另外用一次性夹具（临时目录，已删除）验证了两条单独重跑分支：包测试全绿时报告"单独不复现"，
包测试失败时报告"单独复现"并列出 `✖` 用例名。`flaky-hunt.sh --runs 3` 本身留给下一次排查。

## [0.8.8] — 2026-11-12

### 加固 · 委派台账去重变成跨进程原子（`dsh-eng-core` / `dsh-role-guard`）

上一版把"读台账 → 判重 → 追加"写成一个函数，并诚实承认它**不是原子的**（`delegations.ts` 原注释：
"The read-then-append is not atomic"）：两个写者同时进入临界区就会各写一行。这一版把整段临界区挪进
一个 `<ledger>.lock` **目录锁**（`mkdir` 的"创建成功"与"已存在"是同一个原子操作），于是"同一元组
只有一行"从"实践中如此"变成"可验证"。

- **锁协议**（新模块 `packages/dsh-eng-core/src/file-lock.ts`，178 行 / 5 导出）：
  `acquireDirLock(lockDir, logger?)` 最多 40 次、总预算 1.5s，10ms 起每次 ×1.5、100ms 封顶的退避；
  锁目录 mtime 超过 10s（`DIR_LOCK_STALE_MS`）按**过期锁**处理——**先 warn、再 `rmdir`**，删不掉就
  **放弃接管**（绝不递归删除一个可能是活着的持有者的锁），继续等到预算用尽。`releaseDirLock` 只做
  `rmdir`，失败只告警：写已经完成，此时抛错会把一次成功的追加报成失败。退避用共享 `Int32Array` +
  `Atomics.wait`（写入路径是同步的，不能 `await`）。
- **读在锁内**（`delegations.ts`，279 行 / 13 导出）：`appendDelegationOnce(cwd, input, options, logger?)`
  先取锁，**再**读台账判重，再追加，`finally` 释放。锁外读等于把竞态窗口挪个位置，没有消除。
  `delegationLockDir` 保证锁与台账同目录（`<ledger>.lock`），布局覆盖不会出现"锁一个目录、写另一个文件"。
- **降级不丢行**：拿不到锁（活着的持有者占满预算，或过期锁不可删除）→ 不加锁直接追加，返回
  `{ file, appended: true, deduped: false, warning }` 并 `logger.warn`；`role-guard` 的
  `recordStageDelegation` 把这个 warning 作为工具结果的 `warning:` 行带回（行在盘上，只是没去重）。
  `appendDelegation`（总是追加）语义不变，两条路径共用同一次 `appendFileSync` + 补换行（`appendJsonl`），
  所以降级也不会把行粘到崩溃截断的尾行上。
- **测试**（`packages/dsh-eng-core/test/delegations.test.ts` 7 → 13 条）：10 个**真子进程**（`spawn`，
  各自报 pid，断言 10 个不同 pid）并发写同一元组只留 1 行（TC-1571）、10 个并发写不同元组 10 行不丢
  （TC-1572）、锁被占用时等满预算后降级并在返回值与日志里告警（TC-1573）、过期锁被接管并释放
  （TC-1574）、追加抛错（台账路径是目录 → `EISDIR`）后锁目录不残留（TC-1575）、过期但**删不掉**的锁
  （非空目录 → `ENOTEMPTY`）不被强删、放弃接管并降级（AC-001）。**TC-1571 不是空测试**：
  把 `dist/file-lock.js` 的获取改成恒失败（变异）后，该用例从"1 行"变成"10 行"并失败；恢复构建
  （`bash scripts/build-all.sh dsh-eng-core`）后重新全绿，dist 里无变异残留。
- **文档**：`docs/ARCHITECTURE.md` §5.33 增加"去重是跨进程原子的"一节（锁协议、过期接管、降级语义），
  并把"已知边界"里的去重说明补上"锁不可用时降级为可能重复一行、但不丢行"。

**验证**：`node --test packages/dsh-eng-core/test/*.test.ts` → 248 条（247 pass / 0 fail / 1 skip，
skip 为既有 sandbox 限制）；`node --test packages/dsh-role-guard/test/*.test.ts` → 58/58；两个包
`tsc -p tsconfig.json --noEmit` 通过；`bash scripts/standards-check.sh --quiet` → PASS（0 新增/恶化，
本次扫描 1267 个文件）。按团队约定本轮只跑相关包测试、`tsc` 与 `standards-check`；规格里的 TC-1576
（`bash scripts/verify.sh --quiet` 两次全绿）由交付门禁执行。

### 加固 · 阶段角色成为硬约束：委派记录 + 写守卫 + advance 门禁（`dsh-eng-core` / `dsh-role-guard` / `dsh-spec-gate` / `dsh-orchestrator`）

`implement` 阶段一直声明 `role: developer`，但那是**声明**：写守卫不看它，`advance` 也不看它，主会话
可以在角色阶段里直接改实现，所有门禁照样全绿——职责分离形同虚设。这一版把"谁被委派做这个阶段"
变成三处门禁共读的一条事实链。

- **委派记录**（`packages/dsh-eng-core/src/delegations.ts`，本次改动时 213 行 / 12 导出；随后的原子
  去重把它扩到 279 行 / 13 导出，见上一节）：`appendDelegation` 向 `<布局根>/state/delegations.jsonl`
  追加 `{ missionId, role, childSessionId, stage, at }`
  （append-only、坏尾行读取时跳过、下一次追加先补换行）；`appendDelegationOnce` 是两条派发路径共用的
  去重写入（键 = `missionId + stage + role + childSessionId`，`at` 不参与；已存在则 `appended:false` 不追加）；
  `readDelegations` 只读解析并按 mission 过滤；`stageRoleOf(mission, store)` 从**当前阶段工件**取 `role`；
  `matchesDelegation` 是写守卫与 advance 共用的匹配。布局解析复用 `resolveLayout`，因此 rootDir 覆盖与
  mission 一致。模块经 `dsh-eng-core/delegations` 子路径导出（不扩大 `index.ts` 的导出面）。
- **role-guard 记录**（`src/stage-delegations.ts` + `src/tools.ts`）：`team_delegate` **成功启动子代理后、
  await 结果前**追加一行（mission 取 `resolveForAgent` 绑定，stage 取 `mission.stage`，子会话取
  `run.id`）。**写失败不阻断委派**：工具结果里出现 `warning: 未能写入委派记录…` 并落日志；子代理照常运行
  （宿主已授权的派发不该因台账失败而失败）。
- **自动派发也写**（`src/service.ts`）：`autoDispatch` 不走 `team_delegate`，它直接调 role-guard service 的
  `bind()` 起子代理——`bind` 现在在**成功写入角色绑定之后**追加同一形状的记录（mission 从传入 `agent` 的
  绑定 mission 解析，stage 取 `mission.stage`，role/childSessionId 用入参）。解析不到 mission → 不写行、
  不报错；写失败 → **只告警，不阻断派发**（`bind` 仍返回绑定，技能白名单照常生效）。两条路径共用
  `appendDelegationOnce`，重复 bind / 重复 team_delegate 不产生噪声行。为守住结构棘轮，`createRolePlanner`
  的 registry 解析抽成文件级 `registryFor`（`service.ts` 258 行，`createRolePlanner` 93 → 77 行）。
- **写守卫**（`src/stage-roles.ts` + `guard.ts`）：mission 当前阶段声明了角色时，只有
  `delegations.jsonl` 里 `missionId + stage + role + childSessionId(=调用会话)` 全部匹配的调用方可以写；
  主会话被拒，文案给出当前阶段、允许的角色、`team_delegate({ role: '<role>', … })` 与记录位置。
  **读操作不受影响**；无绑定 mission、阶段未声明角色时行为完全不变；检查不受 `enforceBoundaries: false`
  影响（"目标在我自己的边界里"不是主会话自己动手的理由）。为守住结构棘轮，`guard()` 内的审批/mandate
  判定抽成 `authorisationRefusal`（返回收窄后的 spec）：`guard.ts` 393 行（基线接受 413）、
  `guard()` 166 行、`createWriteGuard` 179 行。
- **advance 门禁**（`src/stage-role.ts` + `sequence.ts`）：`advance` 在门禁通过、后继阶段可进入之后、
  写 settled 工件之前要求该 mission/stage/role 的委派记录；缺失时默认拒绝（`stageRoleDelegation`
  新配置键，默认 `'reject'`，可设 `'warn'` 仅告警）。拒绝**不移动状态**（stages/implement.json 保持
  entered，重试免费）；未知取值回落 `'reject'` 并写进配置 issues。门禁失败回退（`onFail`）不受约束。
  `sequence.ts` 保持 1574 行 / `advanceAction` 122 行（基线 1574 / 124），`metrics` 解析抽到
  `config-metrics.ts`、入口门禁文案抽到 `advance-guards.ts`，`config.ts` 330 行（基线接受 358）。

**测试面**：新增 `packages/dsh-eng-core/test/delegations.test.ts` 6 条、`packages/dsh-role-guard/test/stage-delegations.test.ts`
3 条（TC-1550 记录落盘、无 mission 不写行、台账不可写仍派发成功且告警）、`packages/dsh-spec-gate/test/stage-role-guard.test.ts`
5 条（TC-1551 已委派子会话可写、TC-1553 主会话被拒且文案含 team_delegate/阶段/记录路径、别的 stage/role
子会话仍被拒、TC-1556 非角色阶段不受影响、读操作不拦）、`packages/dsh-orchestrator/test/stage-role-delegation.test.ts`
5 条（TC-1554 缺记录被拒且状态不动、TC-1552 有记录可推进、TC-1555 warn 仅告警、非角色阶段不受影响、
未知配置值回落 reject）。**autoDispatch 补齐**再新增：eng-core `appendDelegationOnce` 去重 1 条（TC-1563）、
role-guard `packages/dsh-role-guard/test/bind-delegations.test.ts` 4 条（TC-1561 bind 写行、TC-1563 重复 bind
与两条路径去重、TC-1564 无绑定 mission 不写、TC-1565 台账不可写只告警）、orchestrator
`stage-role-delegation.test.ts` 1 条（TC-1562：**装配真实 role-guard**，autoDispatch 进入角色阶段后
`advance` 直接通过，测试里没有 `appendDelegation()` 手工补记录）。运行结果（本轮重跑）：eng-core
**242（241 pass / 0 fail / 1 skip，skip 为既有 sandbox 限制）**、role-guard **58/58**、orchestrator
**107/107**；spec-gate **189/189** 为该条目首轮记录（本轮未改该包、未重跑）。**既有断言一条未改**：
orchestrator 有 9 条既有用例经过 `implement`，各自按新规则**制造一条委派记录**作为前置条件
（`delegateStage()` 一行），没有放宽任何断言或跳过用例。
按团队约定本轮只跑相关包测试、`tsc` 与 `standards-check`；规格里的 TC-1566（`verify.sh --quiet` 两次全绿）
由交付门禁执行。**已知边界**：① `autoDispatch`（默认关闭）现在也写委派记录——orchestrator 经 service
`bind()` 起子代理，`bind` 在写角色绑定后追加同一台账行，因此角色阶段的写守卫与 `advance` 对它同样成立；
② 手工 `subagent`/官方 teammate 派发仍然不写，因此仍不能满足角色阶段（详见 `docs/ARCHITECTURE.md` §5.33）。

**验证**：`node node_modules/typescript/bin/tsc -p packages/dsh-{eng-core,role-guard,orchestrator}/tsconfig.json`
通过；`node --test packages/dsh-{eng-core,role-guard,orchestrator}/test/*.test.ts` 全绿（见上）；
`bash scripts/standards-check.sh --quiet` exit 0（无新增/恶化违规）。

### 新增 · `shellPolicy: 'allowlist'`：只放行点名过的 shell 入口（`dsh-spec-gate`）

`targets`/`strict` 都在回答"这条命令写了什么"，前者把看不清的放过去、后者把看不清的拒掉；两者都默认
"没看到写 = 可能是安全的"。这一版加**正列表模式**：不在名单上的命令一律不执行，与它可能写什么无关——
分析器没建模的命令形状不再是一条绕过路径，而是默认被拒。

- **匹配**（`src/shell-allowlist.ts`）：按分析器同一组分隔符（`|`、`||`、`&&`、`;`、换行）逐段解析，
  **任意一段**不命中即拒绝。首个程序按 basename 比较（`/bin/ls` ≡ `ls`），多 token 条目按位置逐 token 前缀匹配
  （`git status` 命中 `git status --porcelain`）；最后一个 token 支持 glob（`bash scripts/*.sh`，`*` 不跨段、
  `**` 跨段）与以 `/` 结尾的路径前缀（`bash scripts/`）。命令替换/进程替换（`$(…)`、反引号、`<(…)`）因为
  里面运行的命令不在 token 序列里，命中条目也拒绝（fail closed）；找不到命令参数的 shell 调用沿用既有拒绝。
- **拒绝文案**（`src/guard-messages.ts`）：点出拒绝的段与首个程序、**最接近的条目**（只按前缀比较，接近≠命中）、
  如何在项目级追加 `shellAllowlist`，以及"改用 write/read/grep 等工具而不是 shell"的建议。
- **既有检查照常**：命中名单之后，目标/边界/信任根检查仍按原顺序执行（`echo x > .dsh/…` 即使 `echo` 被追加
  仍会被信任根拒绝；`touch outside.ts` 仍会被文件边界拒绝）。
- **配置**（`src/config.ts` / `src/config-values.ts`）：`shellPolicy` 新增 `'allowlist'`，默认仍是 `'targets'`；
  新键 `shellAllowlist: string[]`，默认 `ls`/`cat`/`head`/`tail`/`wc`/`rg`/`grep`/`find`/`git status`/`git diff`/
  `git log`/`git show`/`node --test`/`tsc`/`bash scripts/*.sh`。`shellAllowlist` 进入 `PROJECT_OVERRIDABLE_KEYS`
  但**只能追加**（宿主条目 ∪ 项目条目，项目删不掉宿主的条目）；`shellPolicy` 仍是宿主决策——项目级只能在不放宽
  宿主值的前提下取 `targets`/`strict`，不能自行切到 `allowlist`，也不能设成 `off` 关掉检查（写了会被忽略并记日志）。
- **开启方式**：profile 的 `dsh-spec-gate` 配置写 `{ "shellPolicy": "allowlist" }`，需要更多入口时同时给
  `shellAllowlist`；仓库侧只追加条目。追加条目 = 扩大可执行面（命中条目的命令不再经过正列表这道闸），
  过宽的条目（`bash`、`node`、`python3`）等于把该程序的所有用法放行——文档把这条风险写在键旁边。
- **结构**：新模块 `shell-allowlist.ts`（195 行、depth 3、6 个导出）、`guard-messages.ts` 增加一个文案函数、
  `config.ts`/`config-values.ts` 增加取值归一化与合并；`guard()` 与 `createWriteGuard` 实测 175/188 行（与基线
  持平，新增判定抽进 helper），`standards-check` 无新增/恶化违规。

**测试面**：新增 `packages/dsh-spec-gate/test/shell-allowlist.test.ts` 14 条（TC-1541…TC-1546 与 AC-008/AC-009
的补充：git status 允许、`bash scripts/verify.sh --quiet` 允许、git apply 拒绝并给出最接近条目/追加方式、
rsync 拒绝并点名、项目追加 `mycmd` 生效且宿主条目保留、默认策略仍为 targets、多 token 前缀与 glob、
逐段/管道/命令替换拒绝、项目不能切 allowlist 或 off、命中名单后信任根/边界仍生效、无命令参数 fail closed）。
`node --test packages/dsh-spec-gate/test/*.test.ts`：**184 通过 / 0 失败**（原 170 + 新增 14，既有断言未改、未跳过）。
按团队约定本轮只跑 spec-gate 测试、`tsc` 与 `standards-check`；规格里的 TC-1547（`verify.sh --quiet` 两次全绿）
由交付门禁执行。

**验证**：`node node_modules/typescript/bin/tsc -p packages/dsh-spec-gate/tsconfig.json` 通过；
`bash scripts/standards-check.sh --quiet` exit 0。文档：`docs/ARCHITECTURE.md` §5.32（含 5.2 配置表与
`packages/dsh-spec-gate/README.md` 的键表）。

### 加固 · 写保护的两道防线：七类命令建模 + 信任根运行时兜底（`dsh-spec-gate`）

**缺口是实测的**：`spec-gate` 的 shell 分析器按操作数位置判断写入，`tar -x -C .dsh/…`、`xargs -I{} cp {} .dsh/…`、
`git apply`、`rsync`、`unzip -d`、`mv -t`、`install -t` 都能直接到达 shell（等价的 `cat >> .dsh/…` 会被拒绝）。
这一版补两道互相独立的防线：

- **命令建模**（`src/shell-tools.ts` / `src/shell-git.ts`）：建模命中即 `handled`，调用方不再猜操作数。
  `tar` 解包写 `-C DIR`（缺省 `.`）、创建写 `-f FILE`；`xargs` 把下游命令**递归**再分析（变量/展开的下游 →
  `undecidable`，占位符落在目标上 → `undecidable`）；`git apply` 从补丁的 `+++`/`---` 取路径，`--directory` 或全局
  `git -C DIR` 加前缀，补丁不可见且无目录 → `undecidable`；`rsync` 取最后一个非选项操作数（远端目标 →
  `undecidable`）；`unzip -d` / `mv` / `install` 取目录或目标。顺带修掉 `git -C dir checkout` 被读成子命令 `-C`
  而放行；分段改为从原始文本切片，保留引号（否则 `xargs sh -c "cp …"` 的载荷在建模前就被拆散）。
- **运行时兜底**（`src/trust-root-watch.ts` + `src/trust-root-events.ts`）：监听宿主 `tools/result`（同时接受
  `tool/result` 拼写，宿主没有该事件时不注册不报错），每次工具完成后重算信任根指纹。指纹**直接复用**
  `dsh-eng-core` 的 `policyFingerprint`（与 mission mandate 的 `policyVersion` 同一个函数，运行时目录与 `*.jsonl`
  不参与），因此两处视图不会分叉。套件工具造成的合法变化只刷新基线；非套件工具造成的变化 → 向
  `<布局根>/state/trust-root-violations.jsonl` 追加违规行、通过可选的 `interaction` 服务发 warn 通知、并置粘性
  breach——之后 `guard()` 对写类操作返回"信任根在套件之外被修改，需重新审批 mission"（读操作不受影响），直到进程
  重启或新 mission 审批成功。纯函数 `fingerprint` / `classifyTool` / `evaluate` 与事件壳分离，便于测试。
- **结构**：`shell.ts` 的 lexing 抽到 `shell-lex.ts`、共享建模类型抽到 `shell-model.ts`，`guard.ts` 的拒绝文案抽到
  `guard-messages.ts`（`guard()` 反而缩短）；新增代码全部在结构阈值内，`standards-check` 无新增/恶化。

**测试面**：新增 `packages/dsh-spec-gate/test/shell-tools.test.ts`（11 条，七类命令 + xargs 递归 + 三类 undecidable）
与 `test/trust-root-watch.test.ts`（10 条，纯函数判定、违规落盘与粘性拒绝、套件工具不误报、interaction 通知、
`spec_approve` 解除、dispose 后不再观察）。`node --test packages/dsh-spec-gate/test/*.test.ts` **170 通过 / 0 失败**
（原 149 + 新增 21，既有断言未改、未跳过）。按团队约定本轮只跑 spec-gate 测试、`tsc` 与 `standards-check`；
规格里的 TC-1536（`verify.sh --quiet` 两次全绿）由交付门禁执行。

**验证**：`node node_modules/typescript/bin/tsc -p packages/dsh-spec-gate/tsconfig.json` 通过；
`bash scripts/standards-check.sh --quiet` exit 0。文档：`docs/ARCHITECTURE.md` §5.31。

### 新增 · `/suite set | unset | edit`：人改门禁配置（diff + 原子写），或在当前 UI 打开它

`suite_config` 能告诉你"这个键不会生效"，但改一个阈值仍然要离开会话手工编辑 `.dsh/*.json`。这一版给 `/suite`
补上三个**命令层**子命令（模型没有对应工具：`suite_init` / `suite_config` 仍是脚手架/只读）：

- **`/suite set <plugin> <key> <json-value> [--dry-run] [--allow-unknown]`**：改一个顶层键。键判定复用
  `inspect.ts` 的 `classifyKey`——与 `suite_config` 报告同一份契约知识，不存在第二份白名单。未知顶层键默认拒绝，
  `--allow-unknown` 才按字面键名写入并给出警告；`enabled` / `askTimeoutMs` / `layout` 这类宿主键**一律拒绝**
  （`--allow-unknown` 不放行）。值是完整 JSON 片段（`true` / `123` / `"x"` / `{...}` / `[...]`），按原始文本解析
  （不从 token 重拼，字符串里的空格不会被吞掉），解析失败直接拒绝。
- **`/suite unset <plugin> <key> [--dry-run] [--allow-unknown]`**：删一个顶层键；键不在文件里时报告"无变化"且不写盘。
- **写前 diff、写时原子**：逐键打印 `- 旧值` / `+ 新值`；`--dry-run` 只预览，不写盘也不留临时文件。真正写入时先写
  `<file>.tmp-<random>` 再 `renameSync` 覆盖；任一步失败都删除临时文件、**原文件字节不变**并报错。文件不是合法 JSON
  时拒绝改写（不尽力合并），`--dry-run` 与真实写入走同一份文档计算，不存在会分叉的第二条路径。
- **`/suite edit [plugin]`**：在当前 UI 打开配置文件。有 `nvim-tui` 服务时用它的公开入口
  `require("dsh_tui").open_file_tab(<绝对路径>)`（`/settings edit` 与 `gF` 用的同一个；只暴露 `luaExt.call` 的宿主走
  `dsh_tui.open_file_tab`）在标签页打开；desktop / web / headless、插件未装载或打开失败时**不报错**，打印绝对路径 +
  "在你的编辑器里打开它"，命令仍成功。文件不存在时提示 `/suite init --apply --only <id>`；不带 `plugin` 时打开配置目录。
- **结构**：`src/config-edit.ts`（键判定复用 + diff + 原子写）、`src/open-config.ts`（可选 nvim-tui 路由 + 路径回落）、
  `src/command-config.ts`（三个子命令的语法与执行）、`src/command.ts`（注册与分发，285 行）、`src/inspect.ts`
  导出 `classifyKey` 供两处共用（`validateKeys` 改用它，报告文本不变）。工具层（`tools.ts` / `tools-scaffold.ts`）无改动，
  测试用逐字符串断言钉住"工具层不引用任何写模块"。

**测试面**：新增 `packages/dsh-suite-doctor/test/suite-config-edit.test.ts` 23 条（覆盖 TC-1511…TC-1515；TC-1516 是
`verify.sh --quiet` 两次全绿的验证级用例，按团队约定本轮不跑全量 verify，交付门禁会跑）：set 新键/改既有键（含数组
JSON 与值内空格保留）、unset 删键/删不存在的键、未知键拒绝与 `--allow-unknown` 放行、`enabled`/`askTimeoutMs` 拒绝、
非法 JSON 拒绝、`--dry-run` 后布局根逐字节一致且无 `.tmp-*`、rename 失败后原文件字节不变且临时文件被清理（含
`writeFileAtomic` 单元面）、坏 JSON 拒绝改写、unknown plugin / 错位 flag、`edit` 无 nvim-tui 回落、有 nvim-tui 走
`open_file_tab` 且传绝对路径、只有 `luaExt.call` 的宿主、打开失败回落、文件不存在提示、打开配置目录、`/suite help`
列出新命令、工具层只读。
`node --test packages/dsh-suite-doctor/test/*.test.ts` **111 通过 / 0 失败**（原 88 + 新增 23，既有断言未改、未跳过）。

**验证**：`node node_modules/typescript/bin/tsc -p packages/dsh-suite-doctor/tsconfig.json` 通过；
`bash scripts/standards-check.sh --quiet` exit 0（无新增/恶化）。文档：`docs/ARCHITECTURE.md` §5.30 与包内 README。

### 新增 · `suite_init` / `suite_config` 与 `/suite` 命令：把门禁配置的初始化与检查变成可执行的一步

`dsh-suite-doctor` 原本只有一个只读的 `suite_status`。接入一个仓库仍然要手工翻 `.dsh/*.json`，而且写错一个
键名（插件根本不读它）不会报错——门禁看起来配置了，实际跑的是默认值。这一版补上写与查：

- **`suite_init({ apply?, force?, only? })`**：为调用方 agent 的**工作区**脚手架十份配置
  （spec-gate / test-design-gate / quality-gate / standards / evidence-gate / coverage-gate / impact-gate /
  supply-chain-gate / interaction-gate / deploy-gate）。**默认 dry-run**，逐份报告
  `path / action(write|skip|overwrite) / bytes`；`apply: true` 才写盘；已存在的文件默认 `skip`（这些文件是
  信任根，脚手架不得撤销已评审的阈值），`force: true` 才覆盖；生成内容按检测到的生态（ts/js/go/py）且确定性，
  第二次 apply 一个字节都不改（幂等）；`only` 未知或为空时在写任何文件之前拒绝。
  `standards.json` 在十份之内：没有它 `standards_check` 会拒绝运行；`deploy-gate.environments` 与
  `supply-chain-gate.deps.auditCommands` 故意留空（不编造仓库没有的命令/审计器）。
- **`suite_config({ plugin? })`**：只读（`loadProjectConfig` 以 `cache: false` 读取）。逐份报告生效来源
  （`repo` 仓库文件生效 / `profile` 有文件但没有可用键 / `default` 没有仓库文件，后两者都是 profile 或内置默认），
  并点名"文件 + 键"：JSON 不可解析、未知顶层键、被禁止的项目级覆盖键、越出工作区的路径值。未知 `plugin` 被拒绝。
- **`/suite` 命令**：`init [--apply] [--force] [--only <id,…>]` / `show [plugin]` / `doctor` / `help`。
  经 `ctx.get('commands')` 注册（可选服务，**不是** `inject`；宿主没挂载注册表时不注册也不报错），
  不依赖 nvim-tui 的扩展 API，因此 TUI / desktop / web 共用同一个注册面；卸载时由注册表返回的 disposer 注销。
  handler 复用工具的内部实现（`planSuiteInit` / `inspectSuiteConfig` / `runSuiteHealth`），人与模型不会得到两份结论。
- **`/suite doctor` 的配置级体检**：每份配置是否存在/可解析/键是否合法、`standards.json` 与
  `standards-baseline.json`、质量门禁是否有 required 命令、覆盖率来源与阈值、影响分析模板、依赖审计命令、
  证据检查表、部署环境是否声明回滚、以及所有显式路径是否都在工作区内。`missing` / `unknown` 都不是通过。
- **结构**：`src/scaffold-catalog.ts`（十份配置的键清单与选择）、`src/scaffold-content.ts`（按生态的默认值）、
  `src/scaffold.ts`（计划/写入）、`src/inspect.ts`（只读检查）、`src/health.ts`（doctor）、`src/command.ts`
  （`/suite`）、`src/tools-scaffold.ts`（两个工具）。`index.ts` 把工具、命令与提示词段的注册抽到
  `registerSurface()`，`apply` 从 88 行回到阈值内。

**测试面**：`packages/dsh-suite-doctor/test/suite-init.test.ts` 新增 16 条（覆盖 TC-1501…TC-1506；TC-1507 是
`verify.sh --quiet` 两次全绿的验证级用例，按团队约定本轮不跑全量 verify，交付门禁会跑）：空仓库 dry-run
不写盘、apply 写十份且 JSON 可解析、ts/js/go/py 默认命令、已存在不覆盖、force 覆盖、第二次 apply 后布局根
逐字节一致、`only` 过滤与未知/空过滤拒绝、`suite_config` 未知键/坏 JSON/越权键/越界路径、工具经调用方工作区
读写、无注册表不注册不报错、有注册表时 `/suite show|init|doctor` 可执行且 dispose 注销、doctor 空仓库为
`missing` 而初始化后配置行 `ok`。`node --test packages/dsh-suite-doctor/test/*.test.ts` **88 通过 / 0 失败**
（原 72 + 新增 16，既有断言未改、未跳过）。

**验证**：`node node_modules/typescript/bin/tsc -p packages/dsh-suite-doctor/tsconfig.json` 通过；
`bash scripts/standards-check.sh --quiet` exit 0（无新增/恶化）。文档：`docs/ARCHITECTURE.md` §5.30 与包内 README。

## [0.8.7] — 2026-11-11

### 变更（不兼容）· 移除 `approval: "auto"`：门禁批准不再能由配置自动放行

`dsh-spec-gate` 的 `approval` 只剩 `"seam"`。写 `"auto"` 的配置**加载期报错**并说明原因，不再静默降级。
此前的 `auto` 短路发生在 `spec_approve` 的调用方（`requestApproval()`），**绕过**了门禁授权内核：
它不问任何人就返回 `allowed-once`，并把 `by: "auto"` 写进 mandate——等于谁改了 `.dsh/spec-gate.json`，
谁就能让模型批准自己的规格，而"批准人"一栏写的是一个配置开关。

- **迁移**：`approval: "auto"` → `approval: "seam"`（或删掉该键，`seam` 就是默认值），并确认部署里有一条能回答的
  审批面（宿主接缝 / nvim-tui 扩展卡片 / `userQuestions` / 套件 IM 通道）。没有面时的结果是 `no-answerer`
  （失败关闭、点名"没有人被问到"），**不是**自动通过。
- **历史记录照读**：旧 mandate 里的 `by: "auto"`（或 `automatic: true`）仍可读取，强度规则对它们逐字不变
  （依旧永不 `explicit`）；`automatic` 现在恒为 `false`，因为已没有产生 `true` 的来源。
- **测试面**：`spec-gate` 的 10 处改用 `seam` + 脚本化应答者（夹具的 `approvalOutcome: 'allowed-once'`）；
  `test/integration.test.ts`（1 处）与 `dsh-evidence-gate` 测试（3 处，本就不是它的配置键，属被忽略的多余键）
  同步改/删。断言未改、用例数未减：spec-gate **148**、evidence-gate **60**、integration **3**，全绿。
- **结构违规清偿**：`config.ts` 382 → **277** 行（值解析器与 `bootstrap` 段拆到 `config-values.ts` /
  `config-bootstrap.ts`，各 78 行）；`tools.ts` 中 `rich` 的两个 >20 行 `if` 块（34 / 26 行）拆成
  `answerThroughQuestions()`（43 行，内部 `if` 块最长 7 行）。`bash scripts/standards-check.sh` exit 0
  （无新增/恶化；基线里 `#L` 行号敏感条目未漂移）。

### 重构 · 偿清结构规范剩余 7 项（五个插件，行为不变）

`bash scripts/standards-check.sh` 的"新增 5 / 恶化 2"逐项清零（`--quiet` 退出码 0，已接受 568 → **558**）：

- **deploy-gate**：`askHuman` 嵌套 8 → **4**、`driveChannels` 122 行 → 从 `askHuman` 的闭包里移出成为
  `driveRegistryChannels` / `driveOneChannel` / `driveOutcomeOf` / `noUsableChannelDrive`（每个 ≤ 60 行，
  嵌套 ≤ 4）；`interaction.ask()` 的卡片载荷成为 `askRequestOf`、宿主审批接缝成为 `hostSeamAnswer`；
  导出 18 → **15**（`MAX_REPORTED_ASKS` / `ACCEPT_VALUES` / `REJECT_VALUES` 只在本文件内使用，
  `index.ts` 与测试导入清单里都没有它们）。
- **spec-gate**：`reviewThroughQuestions` 71 → 47 行，送审卡片的组成搬到 `review-card.ts`（`reviewCardOf`）。
- **impact-gate**：`parseNamedTests` 嵌套 5 → **3**（`namesOnLine`）；`flaky_status` 的渲染整段移出到
  `flaky-status.ts`（`renderStatus` 111 行拆成 6 个函数），`parseReport` 的逐次运行读取成为 `observedRunOf`。
- **quality-gate**：`measureBudget` 嵌套 6 → **3**（`failedEvaluation` / `judgedEvaluation` / `unmeasurable`），
  同一文件里 `resolveTarget`、`readLockRecord`、`parseSpecBudgets` 的嵌套一并对齐到 ≤ 4。
- **suite-doctor**：`imApprovalChecks` 165 → 47 行（按分支拆成 `noServiceChecks` / `unreadableModeChecks` /
  `offModeChecks` / `configuredChecks` / `missingCheckOf` / `okCheckOf` / `p2pAdviceCheck`），
  `workspaceMappingCheckOf` 149 行拆到 `im-approval-workspace.ts`，词表（常量与事实类型）拆到
  `im-approval-contract.ts` 并由 `im-approval.ts` 重新导出——公开 API 与 15 个导出一个不少。

行为不变由各包自己的用例证明（deploy 79、spec 148、impact 64、quality 97、suite-doctor 72，全绿；
断言未改动、未跳过、未加 exempt/accept；`.dsh/**` 未改）。基线里的 `#L<行号>` 是位置敏感的，
因此 deploy-gate 的改动保持文件行数 2681 → **2681**：`registerTools` 里 12 条已接受的
`maxIfBlockLines|…#L<行号>` 一条都没有漂移。

### 修复 · 结构规范检查：脚本只做输出，判定与插件共用同一份实现（并钉住分叉）

会话里的 `standards_check` 与质量门禁的 `bash scripts/standards-check.sh` 对同一份基线给出两个结论：
"已接受 **574**、0 新增" 与 "已接受 **568**、新增 5 / 恶化 2"。查下来**不是**平行比较逻辑写错——
脚本早就 import 了 `readBaseline` / `compareViolations`；真正的原因是两边跑在**不同构建的引擎**上：

- 长驻宿主进程在启动时（13:59）把 `packages/dsh-eng-core/dist/metrics.js` 读进内存，之后
  `scripts/verify.sh` 在 16:29 重建了 `dist`（含 `c0d9789` 的"函数区间量到配对花括号"修复）；
  插件的内存副本不会热加载，脚本每次是新进程 → 读到的就是新构建。
- 证据（可复核）：用修复前的构建（`2099d7f`）重测本仓库得到 **574** 条违规，与插件 16:28 记录的度量
  **逐条一致**（key / actual / limit / detail 全同）；用 HEAD 的构建是 **575** 条（新增 5 / 恶化 2 / 已消除 4）。
  574 − 568 = 6 与"7 条被多报（11 条里 4 条是同键不同值）"完全对得上：那个基线是用旧度量冻结的，
  把 `askHuman` 1803 行（到文件末尾）之类的假值也冻了进去。

改动（都在脚本侧，不碰 `.dsh/**`、不碰其它包）：

- **删掉脚本里剩下的那份平行实现**：不再自己拼 `standards` 对象、不再自己跑一遍 `rules` 模式告警——
  改为调用插件的 `loadStandards` 与 `artifactPathOf`（`dsh-standards-gate/dist/tools.js`，与
  `standards_check` 同一个函数）。脚本只剩"把三种计数变成人读输出 + 退出码"；比较、计数、阈值归一化、
  observe 折叠仍然全部来自插件导出的函数。三种计数的输出前后一致（同一构建下仍是 568 / 5 / 2），
  变的只是"判定从哪来"。
- **C17b 自检**（`scripts/selftest-ops.sh`）：同一份夹具上并排跑"脚本路径"与"插件函数路径"
  （`loadStandards → measureWorkspace → readBaseline → compareViolations`，同一份 `dist`），
  断言已接受 / 新增 / 恶化**三种计数逐项相等**，并先断言夹具真的覆盖了三个桶（1 / 1 / 1）。
  分叉时自检红并把两个值都点出来。反向验证过：把脚本摘要里的"已接受"故意 +1，自检输出
  `the script says [2 1 1] but the plugin's own comparison says [1 1 1] — the two judgments have diverged`，退出码 1。
- 文档：`docs/ARCHITECTURE.md` §5.7.1 补了"判定只有一份实现"这条边界、这次分叉的根因与两条运维规则
  （比对数字前先确认引擎构建相同；基线必须由与当前构建一致的进程冻结）。

**仍未解决（需要人）**：现有基线是旧构建冻结的，所以本仓库此刻 `bash scripts/standards-check.sh` 仍是
exit 1（新增 5 / 恶化 2）。顺序是：**先重启宿主**（插件重新加载修好的 `dist`）→ 在会话里
`standards_check({ accept: true, note: "用修复后的度量重冻基线" })` 经人工批准（574 → 575）→ 脚本与插件
同时回到 575 / 0。本次不动 `.dsh/**`，也不通过放宽断言或改基线绕开。

## [0.8.6] — 2026-11-11

### 修复 · 函数长度度量把函数算到文件末尾

`askHuman` 被度量成 1803 行，实际 346 行（879–1224）。根因在词法层：模板字符串里的转义反引号被当成
字符串结束，其后的块注释起始符吞掉了函数的闭合花括号，函数体于是退化成"文件剩余部分"。修复后函数区间
严格取配对花括号，配不上就跳过并计入 `skippedFunctions`，不再产出假长度。全仓库 2092 个函数区间与
TypeScript 编译器 API 逐函数核对：0 差异；245 个文件括号配平。

### 重构 · gate-approval 按职责拆分

`packages/dsh-eng-core/src/gate-approval.ts`（633 行、22 导出、147 行入口）拆成
`gate-approval/` 下的 types / policy / surfaces / decide / text / index：8 条结构违规清零，
公开 API 与行为不变（22 个导出一致、429 条断言逐字段比对无差异）。

### 修复 · 结构规范命令与插件共用同一比较语义

`scripts/standards-check.sh` 不再平行实现比较逻辑，改为复用插件的 `loadStandards` 与同一比较路径；
自检 C17b 断言脚本与插件对同一基线给出相同计数，分叉即失败。

## [0.8.5] — 2026-11-11

### 修复 · 函数长度不再把函数算到文件末尾（346 行的函数曾报成 1803 行）

`maxFunctionLines` 会**虚高**：`dsh-deploy-gate/src/tools.ts` 的 `askHuman` 报 1803 行，而它真实的函数体是
879–1224 共 346 行（1803 恰好 = 文件 2681 − 879 + 1，也就是"到文件末尾"）。虚高的数字被直接用来判断债务
规模——按它去拆分重构，会去动一处根本不存在的问题。

- **根因（lexer）**：模板字符串的屏蔽不认 `\` 转义，于是 `\`` 被当成字符串结束，字符串里剩下的
  `` .dsh/** `` 落回"代码"，其中的 `/**` 开启了一个块注释，一路屏蔽到下一个 `*/`——正好吞掉了 `askHuman`
  真正的闭合 `}`。屏蔽层现在逐段跳过：转义反引号、`${…}` 洞（洞里还有一个模板或引号时同样跳过）、
  正则字面量（含字符类里的反引号与花括号）、`//` 与 `/* */`，这样模板里出现花括号或注释样式文字都不再泄漏结构。
  修复后全仓库 245 个 TS/JS 文件的括号结构**全部配平**（修复前 `dsh-deply-gate/src/tools.ts` 与
  `dsh-knowledge-base/src/index.ts` 各有 6 / 2 个不配对的花括号）。
- **根因（函数边界）**：带返回类型的声明（`): Promise<T> {`）此前落进"表达式体"的配平近似路径，一旦配平
  回不到 0（上面那个被吞掉的 `}` 正是如此）就把"文件剩下的部分"当成函数长度。现在函数边界一律取**配对**的
  函数体花括号：声明式先跳过返回类型（`): { ok: boolean } {`、`): value is { error: string } {` 不会被误认成
  函数体），箭头函数仍允许表达式体但必须在文件内配平回到 0。**配不上就跳过并计数**：
  `FileMetrics.skippedFunctions`（可选字段）报告被跳过的函数个数，绝不产生"到文件末尾"的假长度。
- **模块拆分**（棘轮不留新债）：屏蔽层 / 花括号结构 / 函数边界各自独立成 `metrics-text.ts`、
  `metrics-braces.ts`、`metrics-bodies.ts`；`metrics.ts` 由 2504 行回到 1994 行（基线 2194），其
  `maxFileLines`/`maxFunctionLines` 条目全部回到基线以内，三个新模块不产生任何违规。
- **实测与核对**：`askHuman` 1803 → **346**（879–1224）；全仓库 2162 个函数区间与 TypeScript 编译器 API 逐个
  比对**零差异**（含 `driveChannels` 122 行、`reviewThroughQuestions` 71 行这两个此前被漏掉的函数）。
  standards 条目随之修正：6 条消失（4 条虚假 `maxDepth`、1 条被拆掉的 `measureFile`、1 条 `lexSource` 的 if 块），
  同时**露出 5 条真实条目**（`askHuman` 嵌套 8、`driveChannels` 122 行、`reviewThroughQuestions` 71 行等）——
  它们是真代码，不是新债；因为基线是用带 bug 的度量冻结的，另有 2 条"恶化"（`imApprovalChecks` 118→165、
  deploy-gate 导出 17→18）同样是"以前看不见"。基线需要人工刷新，本次不动 `.dsh/**`。
- 测试：`packages/dsh-eng-core/test/metrics.test.ts` 新增 5 条用例——多行参数对象 / 模板含花括号 / 正则含 `{}` /
  嵌套函数四类构造的行区间、转义反引号不再把函数算到文件末尾、坏文件跳过并计数（`skippedFunctions === 1`）、
  以及直接在真实 `dsh-deploy-gate/src/tools.ts` 上断言 `askHuman` = 879–1224（346 行，不是 1803；注：任务描述里的
  348 = 879–1226，把 1225 的空行与 1226 行**下一个函数**的文档注释算进去了）。既有度量用例一条未删。

### 变更 · 门禁授权内核 + 两种呈现面（拒绝 / 取消 / 无人应答不再合并）

同一件"这里必须由人决定"此前在三个门禁里有三种实现，并因此产生两个真实故障：宿主会话策略
`policy=never` 时 `dsh-user-approval` 在**派发之前**就返回 `rejected`，只认接缝的门禁于是静默拒绝了
一件没人被问到的事；拒绝 / 取消 / 无人应答被合并成一句"人工审批未通过（拒绝/取消/无审批通道）"，
事后无法区分。本次把授权语义收敛到 `dsh-eng-core` 的单一入口，保留两种呈现面。

- **新增内核** `packages/dsh-eng-core/src/gate-approval.ts`（从包入口导出）：
  `requestGateApproval(input)` 是唯一入口，面类型由调用方**声明**并自带适配器。
  `rich` 只用自己的通道（nvim-tui 卡片 / `userQuestions` plan-review），**不**降级成二元浮窗；
  `binary` 先问套件 IM 通道，只有卡片压根没发出去时才退回宿主接缝。内核里没有 `auto` 分支，
  任何缺省/异常路径都 fail closed。
- **五种结果互不混淆**：`allowed-once` / `rejected` / `cancelled` / `no-answerer` /
  `rejected-by-host-policy`，每种一句独立文案（`describeGateApproval()`）。`rejected-by-host-policy`
  只在"接缝返回 rejected **且**读到了 `policy=never`"时出现（`readHostApprovalPolicy()` 是唯一的
  结构读取点；读不到就是普通 rejected，不猜）。
- **批准绑定材料版本**：富审阅必须带被展示材料的 `digest`；批准时重读不一致 → `rejected` +
  `digest-mismatch`，并要求重新送审。结果带 `by` / `via` / `hostPolicy`。
- **`spec_approve` 经内核发起（`surface:'rich'`）**：保留富审阅卡片（TUI 可打开/预览工件、桌面/web
  plan-review 可看规格 markdown），批准绑定规格摘要；mandate 新增 `via`（授权面）与 `hostPolicy`
  （批准时的宿主策略，只记录不参与判定），并新增 `specDigest`。digest 漂移时不给审批、不留 mandate。
- **`standards_check accept` / `standards_bootstrap freeze` 与 `deploy_run` / `deploy_verify` /
  `deploy_rollback` 改用二元面**：先套件 IM 卡片，再宿主接缝；拒绝性文案按四种原因分别输出，
  `no-answerer` 明确说"没有人被问到"并给出装配建议（standards）或点名 `ctx.approval` 与
  `verifyRequiresApproval`（deploy）。
- **`dsh-interaction-gate` 导出 `imApprovalSurface(ctx, cwd)`**：只读探测 IM 面是否可用
  （`{available, chatId?, reason}`，通道必须 `canAsk`）；`im.approvalVia=off|fallback|only` 的既有语义
  一条未改（它只决定是否接管宿主的 `approval/request` 瀑布）。
- 文档：`docs/ARCHITECTURE.md` 新增 5.28（内核、两种面、五结果、digest 绑定、IM 面探测）。

测试：eng-core 新增 10 条内核用例（五个原因各一条 + 永不自动通过 + digest 漂移 + 面回落顺序 + 策略读取）；
spec-gate 新增 TC-1344（展示后被改动 → 拒绝并要求重新送审）/ TC-1342（mandate 记录 `via` + `specDigest`）
与"policy=never 仍走富审阅面"；standards-gate 新增"四种非放行原因文案可区分、都不写基线"与
"policy=never + 可用 IM 通道仍会问人"；deploy-gate 新增"policy=never 点名策略"与"拒绝/取消/无人应答可区分"；
interaction-gate 新增 8 条探测用例。既有断言一条未放宽，`bash scripts/verify.sh --quiet` 两次全绿。

### 新增 · 结构规范检查进验收链（`scripts/standards-check.sh` + 脚手架按条件装配）

结构规范过去只能通过会话里的 `standards_check` 工具问到，质量门禁没有一条能调用的命令，"可维护"这条就和
测试、lint 断在了不同的地方。现在把**同一套引擎**（不是第二份规则）包装成确定性命令：

- **`scripts/standards-check.sh`**（可执行、只读）：以脚本自身位置推导仓库根（同 `verify.sh`），按插件的
  同一对路径读 `<布局根>/standards.json` 与 `<布局根>/standards-baseline.json`（命名空间优先，并走
  `resolveEffectiveConfig`——profile 是上限），调用 `measureWorkspace` 测量、`parseRuleModes` +
  `applyRuleModes` 折叠规则模式（`observe` 只报不阻断）、`readBaseline` + `compareViolations` 与基线比较。
  无新增/恶化 → 摘要一行 exit 0；有 → 逐条列出（最多 40 条 + "另有 N 条"）exit 1；`--quiet` 只留摘要与结论
  （质量门禁跑的就是这一种）。不新增运行时依赖：`node --input-type=module` 直接跑 `dist`。
- **三条 fail closed**：缺 `standards.json` → 明确指向 `standards_bootstrap`，exit 1（不是"无违规"）；
  缺（或无法解析）基线 → 全部违规按新增计并明说，exit 1（没有棘轮就分不清新债与存量债）；引擎未构建 /
  加载失败 → 说明缺什么、怎么构建，exit 1。`enforce: warn|off` **故意不作用于这条命令**：仓库文件不能把
  门禁里 `required` 的命令改成"只报告"；要"先测量再收紧"用规则级 `observe`（只报不阻断、不动棘轮）。
- **脚手架按条件装配**：`scripts/project-config.sh` 只在目标仓库根存在**可执行**的
  `scripts/standards-check.sh` 时，往 quality-gate 配置里追加
  `{"id":"standards","name":"结构规范（棘轮）","command":"bash scripts/standards-check.sh --quiet","phase":"gate","required":true}`
  （`id=standards` 已存在不重复；脚本不存在/不可执行则跳过并打印原因——一条指向不存在脚本的 required 命令
  会让每次交付 BLOCK 在一个跑不起来的东西上，比不配置更糟）。帮助文本写明它检查什么、如何通过
  `exempt` / `accept` 豁免、以及为什么它是 required。
- **自检 C17**：断言脚本存在且 `bash -n` 通过、脚手架源码含命令模板；并在 mktemp 临时仓库里实测
  "无违规 → 0 / 新增违规 → 1 / 缺基线 → 1 / 缺规范 → 1"与"有脚本才装配、没脚本不装配并说明原因"。
- **本仓库未启用这条命令**：`.dsh/engineering-suite/quality-gate.json` 属于信任根，模型不可改。要启用需由人
  把它加进 `commands`；注意此刻 `bash scripts/standards-check.sh` 是 exit 1（v0.8.5 引入的 35 项新增 /
  13 项恶化），顺序应是"先处理这批已知债务（改代码，或 `standards_check({ accept: true, note })` 经人工批准），
  再启用"，否则门禁一装进来就是红的。`docs/ARCHITECTURE.md` §5.7.1 记了这条命令与它的三条边界。

测试：C17 覆盖退出码的两个方向与装配条件；本仓库实测 `bash scripts/standards-check.sh` exit 1 并报出
35 项新增 / 13 项恶化；`bash scripts/verify.sh --quiet` 两次全绿。

## [0.8.4] — 2026-11-11

### 修复 · 剩下的 `.dsh/` 路径默认值一次改全（eng-core / evidence / interaction / kb / spec / supply-chain）

上一轮把 standards / deploy / knowledge-base / interaction 的路径默认值改成了"跟随布局根"，但仓库里还散着
一批**字面量默认值**：`dsh-eng-core` 的 conformance 与 doctor 检查、`dsh-evidence-gate` 的发布台账与发布说明
目录、`dsh-interaction-gate` 的 outbox 与 attention 旁路台账、`dsh-knowledge-base` 的四组默认索引源 globs、
`dsh-spec-gate` 的 ADR 目录/索引与规划台账、`dsh-supply-chain-gate` 的密钥豁免文件（连 patch 里也钉了一份）。
两种布局都是合法的，所以这些默认值不会让任何测试变红：迁移后的仓库把记录写到 `.dsh/` 下，而读取方去
`.dsh/engineering-suite/` 找——报告说"未配置 / 没有记录 / 规则会拒绝运行"，盘上那份却完好无损。

- 共享原语落在 `dsh-eng-core`：`LEGACY_TRAIL_DIR`（旧根名字只写一次）与
  `relativeRootFile(cwd, name, layout?)`（命名空间优先、未迁移回退 `.dsh/`，用 `path.relative` 而不是切
  `cwd.length + 1`——带尾部分隔符的调用会把默认值切成工作区的**兄弟目录**）；
  `projectArtifactOf(layout, value, key, name)` 让"显式值优先、否则跟随布局根"只写一次。
- 每个受影响的默认值改成**空串 + 解析 helper**：`releasesFileOf` / `releaseNotesDirOf`（evidence）、
  `outboxFileOf` / `attentionFileOf`（interaction）、`defaultSources(cwd)`（knowledge-base，四组 trail globs；
  有效配置还会按调用方工作区重新锚定，profile 行保持锚定形式）、`adrDirOf` / `adrIndexFileOf` / `planFileOf`
  （spec-gate）、`allowlistFileOf`（supply-chain）。显式配置（profile / 项目 overlay）的语义完全不变。
- 同一次审计里还修了三处"名字写死"的读取点：`conformance`/`doctor` 的规范文件与基线、
  `scan` 把命名空间目录下的规格文档认成"需求文档"、知识库 `mission` 过滤按 `.dsh/specs` 前缀匹配
  （迁移后该过滤会把命中全部丢掉），以及审批卡里的"需求文档目录"。
- `dsh-supply-chain-gate/cordis.patch.yml` 删掉 `allowlistFile` 行：patch 传的是显式配置，一个钉死的仓库内路径
  会让布局根解析对该插件彻底失效。
- 宿主侧路径**不动**：`~/.dsh/*.log`、`~/.dsh/interaction-approvers.txt` 仍属于宿主机；审批人名单是授权数据，
  仓库文件绝不能提供它。`interaction.approvers` 自检现在检查宿主路径，并把它显示成 `~/…`（不再显示成
  `../../Users/…` 这种看不懂的相对路径）。
- 新增可复核的审计：`bash scripts/audit-dsh-paths.sh`（`--quiet` 只报计数，`--selftest` 证明分类器两个方向都
  认得出）。它扫 `packages/*/src/*.ts` 与 `packages/*/cordis.patch.yml`，把剩余的 `.dsh/` 字面量分成
  `functional`（必须为 0，否则退出码 1）/ `host`（宿主路径）/ `text`（注释与提示文案；`scope`、`legacy` 单独标注
  理由）。当前结果：`functional 0 · host 34 · text 351`。

测试：每个受影响包的用例覆盖"命名空间优先 / 旧根回退 / 显式配置优先"（eng-core TC-1307/1308/1309、
evidence TC-1310、interaction TC-1311、knowledge-base TC-1313 + mission 过滤、spec-gate TC-1314、
supply-chain TC-1315），既有断言一条未放宽。`bash scripts/verify.sh --quiet` 两次全绿。

### 修复 · 部署台账 / 知识库索引 / 交互台账的默认路径回到布局根

`dsh-deploy-gate`、`dsh-knowledge-base`、`dsh-interaction-gate` 三处仍拿 `.dsh/` 字面量当默认值，
并且同一个字面量还写在各自的 `cordis.patch.yml` 里。patch 传的是**显式配置**，而显式值永远优先于
代码默认值——所以 v0.8.0 的"布局根"解析对这三个插件从来没生效（与 standards-gate 同一个形状）。
后果是可见的：本仓库的索引实际建在 `.dsh/engineering-suite/kb/`，而 `kb_status` 按 `.dsh/kb` 去找，
报"索引不存在"。

- 三个默认值改为空串，由导出的 `ledgerFileOf(cwd, config)` / `indexDirOf(cwd, config)` 解析：仓库存在
  `.dsh/engineering-suite/` 时落在该目录下（`deployments.jsonl`、`kb/`、`interaction/decisions.jsonl`），
  否则回退 `.dsh/`。用 `path.relative(cwd, layout.rootDir)` 而不是切 `cwd.length + 1`：带尾部分隔符的调用
  会把默认值切成工作区的**兄弟目录**；
- 三处 `cordis.patch.yml` 的 `ledgerFile` / `indexDir` / `approversFile` 整行删除，不再钉路径；
- `interaction-gate` 的 `approversFile` 代码默认本来就是宿主侧 `~/.dsh/interaction-approvers.txt`（P3.1），
  这次只删 patch 里仍指向**仓库内**的 `.dsh/interaction-approvers.txt`——它作为显式值覆盖了宿主默认，
  等于让仓库文件继续当审批人名单；
- 未迁移仓库（没有命名空间目录）的解析结果与改动前逐字相同；显式配置（profile / 项目 overlay）仍然优先。

测试：deploy-gate 74→77、knowledge-base 59→62、interaction-gate 124→127（每个包新增"命名空间 / 旧根 /
显式配置"三条），既有断言一条未放宽。`scripts/verify.sh` 两次全绿。

### 修复 · standards-gate 的配置路径与其它门禁同源

`packages/dsh-standards-gate/cordis.patch.yml` 把 `standardsFile` / `baselineFile` 写死成
`.dsh/` 下的字面量。宿主把这个**显式配置**传给插件，而显式值永远优先于代码里的默认值——所以
v0.8.0 的"布局根"解析对这个插件**从来没生效**（即使代码里已经实现了 `standardsFileOf()`）。
日志里打印的 `.dsh/standards.json` 就是 patch 传进来的值，与构建新旧、安装方式都无关。

现在两项从 patch 中删除，路径回到与 quality-gate / spec-gate 等相同的来源（共享布局根：
`.dsh/engineering-suite/` 优先，未迁移仓库回退 `.dsh/`），显式配置（项目 overlay 或 profile）仍然优先。
## [0.8.3] — 2026-11-10

### 回退 · 撤掉 v0.8.2 引入的打包改动

v0.8.2 加的 `files` 白名单、`prepack`/`prepare` 钩子、`scripts/verify-package.sh` 与 OPS 自检
C16 全部撤回，根 `package.json` 回到 v0.8.2 之前的形态（无 `files`，`scripts` 只有
`link-deps`/`build`/`typecheck`/`test`/`verify`）。

原因：这些改动是围绕"安装产物里没有 dist"做出的，但那条链在当前部署里并不成立——tui profile
解析到的插件来自共享层软链指向的本地检出，`dist` 由本地 `scripts/build-all.sh` 提供；宿主与
`scripts/install-into-dsh.sh` 都不会在安装时执行 `scripts.build`。加这些既没解决问题，也偏离了
"只做被要求的事"。根因另做调查。
## [0.8.2] — 2026-11-10

### 修复 · 发布产物缺 `dist`（v0.8.1 装不起来）

npm 决定打包内容的三级优先级是 `files` 白名单 → `.npmignore` → **`.gitignore`**。根 `package.json`
原先没有 `files`，于是继承了 `.gitignore` 里的 `dist/`：tarball 里只有 `packages/*/src`，而每个包的
`main` 都是 `./dist/index.js` —— 安装副本**加载不了**，重启也修不好（那份代码根本跑不起来）。

- 根 `package.json` 增加 `files`：用**目录 + 否选**（`packages` 与 `!packages/*/src` 等）。
  npm 的嵌套 glob（`packages/*/dist/` 这种写法）**不会**按预期匹配，这一点是实测出来的；
- 新增 `scripts/verify-package.sh`：读 `npm pack --dry-run --json` 的清单，断言每个包的 `dist/`
  至少有一个 `.js`，并断言产物里没有 `src`/`test`；缺失时非零退出并点名；
- OPS 自检 **C16** 钉住"产物带 dist"与"根 manifest 声明覆盖 `packages` 的 `files`"；
- `docs/ARCHITECTURE.md §5.28` 记录这条优先级规则与 glob 陷阱。

打包清单实测：**82 → 770 个文件**，含 16 个包的 `dist`（171 个 `.js`），`src`/`test` 为 0。
## [0.8.1] — 2026-11-10

### 修复 · shell 分析器遇管道符崩溃（含引号内的竖线）

`analyzeShellCommand` 按竖线切段，但没有区分**代码载荷与引号内的竖线**：`python3 - <<'PY'` 里写
`'|'.join(...)`、`node -e "a || b"`、甚至 `grep -E "a|b"` 都会产出垃圾"命令"，其首 token 被原样插进
`new RegExp`，抛 `Unmatched ')'`，整条命令被拒绝（实测两次拦住我自己的命令）。

现在：解释器名先做标识符校验并用 `escapeRegExp` 转义；payload 扫描只在剥离 heredoc 后的文本上分段；
分析内部异常一律降级为 `undecidable`（fail-closed），不再抛出。

### 新增 · 门禁配置脚手架覆盖每一类门禁，并修正"配置写了没人读"

`scripts/project-config.sh` 新增 `--test-design / --supply-chain / --coverage / --impact / --evidence`
（默认不写、已存在不覆盖、`--json` 只打印）；新增 `scripts/coverage.sh` 用 node 自带 lcov reporter 产出
报告，`coverage_check` 直接可读。写入路径改为**布局根**（命名空间优先），`.gitignore` 的运行时忽略清单
同样按布局根生成。

本仓库 `.gitignore` 原来整体忽略 `.dsh/`，导致信任根里的门禁配置从未被提交（`git ls-files .dsh` 为 0）。

### 修复 · standards-gate 的默认路径也走布局根

`standards-gate` 的 `standards.json` / `standards-baseline.json` 默认位置写死成 `.dsh/` 下的字面量，
迁移后的仓库把配置写进 `.dsh/engineering-suite/` 后它读不到（`standards_status` 一直说"没有规范文件"）。

现在默认位置按**布局根**推导（命名空间优先、未迁移回退 `.dsh/`），显式配置 `standardsFile` /
`baselineFile` 仍然优先。实现用 `path.relative` 而非 `slice(cwd.length + 1)`：带尾分隔符的 `cwd`
会多切一个字符，默认路径退化成工作区的兄弟路径，门禁随后把临时文件 rename 到工作区目录本身（EISDIR）。
测试 27 → 30（两个根各一条、显式配置优先一条），既有 27 条断言一条未放宽。## [0.8.0] — 2026-11-10

> **BREAKING**：本套件的产物与配置从 `<repo>/.dsh/` 收进 `<repo>/.dsh/engineering-suite/`。
> 迁移：`bash scripts/migrate-to-engineering-suite.sh --workspace <repo>`（默认 dry-run，`--apply` 才移动；
> 只搬本套件认识的条目，别的插件的运行时文件原地不动）。
> **未迁移的仓库行为不变**——布局解析是"命名空间存在就用它，否则仍用 `.dsh/`"，配置读取在新根缺失时回退旧根。

### 安全 · 已交付或已停止的 mission 不再放行写操作（"定死"，不靠自觉）

写门禁原来只看**文件边界**与 mandate，**不看 mission 状态**：于是一个 `delivered` 的 mission
仍然能在自己的边界内继续改代码——改动就这样在没有回执的情况下上线（实际发生过一次，只能事后
补一个 mission 把回执补上）。

现在状态是硬判定，且在边界检查**之前**：

- `delivered` → 拒绝，理由说明回执不可改写、要继续请 `spec_create` 新建 mission 并重新审批；
- `blocked`（含 mandate 撤回/熔断）→ 拒绝，说明授权已撤回；
- 边界内**不是**放行理由（这正是原来的洞）；只读工具与 `ls` 之类的只读命令不受影响；
- 新 mission 走完审批照常放行，行为不变。


### 修复 · 评审卡不再静默截断规格正文（24k 是我拍的，不是官方限制）

核实：`user-questions` **没有长度限制**（schema 只要求 `plan-review` 带 `detail`、`intent.approve`
点名选项之一），客户端把 `detail` 当 markdown 渲染在**可滚动**卡片里——不会截断。所以之前那个
`REVIEW_DETAIL_LIMIT = 24_000` 是本插件自己拍的，而且**截断时毫无提示**：人可能批准一份只看到
一部分的规格。

现在：上限提到 200k（只为挡住病态载荷，最大规格约 13KB），且**一旦真的触到上限，卡片里明说**
"正文过长、只显示前 N 字符、完整内容见 <spec 路径>、读完之前不要点通过"。

顺带修掉一个自己埋的缺陷：`detail` 变量算出来却没被使用（请求里仍传原始 `markdown`），
使截断逻辑成了死代码——正是新增的 TC-1152 照出来的。


### 新增 · `spec_approve` 的 user-questions 评审通道（desktop / web TUI 与 TUI 对齐）

TUI 里 `spec_approve` 能弹出规格与测试用例文档；web / desktop 之前只能看到一段 `reason` 文本
（审批卡把 `reason` 当标题渲染，没有文档区，也收不到打回理由）。

现在 `spec_approve` 增加一条通道：把规格 **markdown 正文**（含 `## 验收标准`、`## 测试设计`
与工件路径）放进 `user-questions` 的 `detail`，并把 `intent` 标成官方的 `plan-review`——客户端据此
渲染成"审阅文档"卡并按 markdown 美化。答案仍映射回宿主审批四词（通过 → `allowed-once`，
打回 → `rejected` + 理由入台账、轮次 +1），mandate 与写放行的判定一点没变。

- `reviewChannel` 增加 `questions`：`auto` 下顺序是 TUI 卡（能打开磁盘文件）→ questions → 审批接缝；
  显式 `questions` 而宿主没有该接缝时**明确报错**，不静默降级；
- 卡片键控到**真实** `callId`（`spec_approve` 本身就是工具调用，不是伪造）；
- 顺手修掉一个真缺陷：`resolveConfig` 里 `reviewChannel` 有**两处**手写枚举，其中一处漏了
  `questions`，导致配置被静默降级成 `auto`——现在归一到一个函数。这条是新增用例暴露出来的。


### 修复 · IM 审批应答者会抢走 desktop / web TUI 的审批

核实官方实现后的事实：`dsh-api-remotes` 把 `approval/request`（waterfall）与
`user-questions/request` 都暴露给客户端，所以 **desktop 与 web TUI 本来就能回答审批**；
`dsh-sdk-jsonrpc-server`、`dsh-acp` 也是应答者，并且都先判归属。而我们的应答者 `prepend` 且
**不看归属**——它会替所有请求作答，本地 UI 永远轮不到渲染。

现在接管范围收窄到"这个工作区被路由到 IM"（命中 `im.approvals`，或压根没声明映射 = P1 行为）：
未命中一律 `next()`，把审批交还原生面（desktop / web TUI / 终端）。`approvalVia=only` 例外——
它承诺"IM 或无人决定"，未命中时返回 `unavailable`，不静默回落。

另外明确一件事并写成源码用例：我们**不**占用 `user-questions` 接缝（它的 `callId` 必须对应真实
的 `ask_user_question` 调用，拿它承载插件提问等于伪造工具调用）。自由文本提问仍走
`chat-interaction`，审批才走共享接缝。新增面只需一个通道适配器 + `im.channels` 里的一个值。


### 变更 · 本套件的全部产物收进 `<repo>/.dsh/engineering-suite/`（从根上消掉"运行时文件被当成政策"）

`.dsh/` 是**共用**目录：chat-interaction 在里面写 `chat-history/`、`feishu-cards/`、`feishu-*.json`、
`chat-interaction-lease-*.json`。而信任根指纹把 `.dsh/**` 里的 `.json` 都当**政策**参与
`policyVersion` 计算 —— 于是**每收发一条飞书消息，策略版本就变一次，所有 mission 的 mandate
立刻 stale**。这和 deploy_verify 那个 bug 是同一类错误：把运行时状态当成规则。

现在本套件的一切（specs/missions/gates/receipts/state/audit/kb/interaction/deploy/roles/各类
`*.json` 配置与台账）都收进 `<repo>/.dsh/engineering-suite/`：

- **布局解析**：命名空间目录存在就用它，不存在仍用 `.dsh/`（未迁移仓库行为不变）；
  `layout` 同时保留 `legacyRootDir`，配置读取在新根缺失时回退旧根（迁移前照常工作）；
- **政策版本**：新根下只有 `*.json` 与 `roles/**` 计数，运行时目录豁免；未迁移仓库额外豁免
  `chat-history`、`chat-interaction-`、`feishu-` 前缀（文件与目录都豁免——只豁免目录会让
  `feishu-app.json` 继续搅动版本，这一版顺手修掉）；
- **迁移脚本** `scripts/migrate-to-engineering-suite.sh`：默认 dry-run；`--apply` 才移动；
  只搬本套件认识的条目（**别的插件的运行时文件原地不动**，这正是关键）；目标已存在同名内容时
  在**任何移动之前**停下；可重复执行（第二次 no-op）；打印回滚命令。## [0.7.5] — 2026-11-10

### 安全 · shell 分析器现在能看见"脚本里的写操作"（文件边界曾可绕过）

审查时实测到：`python3 - <<'PY' … open('../../outside.txt','w') … PY` 会改写 mission 文件边界
**之外**的文件，而分析器一个目标都没报——同样的写入换成 `cat >> file` 会被拦下。原因是分析器只看
外层 shell，解释器内联载荷（`-c`/`-e`/stdin heredoc）从未进入视野。

现在载荷也被检查：

- `python/python3 -c`、`node -e/--eval`、`bun`、`deno eval`、`ruby -e`、`perl -e`、`php -r` 的载荷里
  检测到写意图（`open(...,'w')`、`writeFileSync`、`File.write`、`file_put_contents` 等）时，
  **字面量路径**计入 targets，照常做边界与越界检查；
- 目标不是字面量（变量/拼装/子进程）→ `undecidable` 并点名原因（fail-closed），绝不"假定无害"；
- `bash/sh/zsh -c` 的载荷递归分析（深度上限 2，自嵌套会终止）；
- heredoc **正文仍是数据**：提交信息里的 `>`、`#` 不会产生目标；纯计算载荷（`python3 -c "print(1)"`）
  不产生目标、也不新增不可判定原因。


### 修复 · `team_delegate` 全面不可用：scope 插件用属性访问读可选服务

`dsh-eng-core/scope`（role preset 在子作用域里挂载的那个）写了 `ctx.tools?.restrict`。cordis 的
service 代理在插件**没有 `inject`** 时会**取值即抛**（`cannot get property "tools" without inject`），
可选链救不了它 —— 于是每个 role preset 都挂载失败，`team_delegate` 报错退出。scope 插件又**不能**
声明 `inject`（预置行会永久 pending），唯一正确写法是 `ctx.get('tools')`。

回归测试的替身也一并改了：原来是"普通属性"的假 ctx，所以这个 bug 一路绿灯；现在改为**属性访问即抛、
只有 `get()` 可用**的代理，与真 cordis 行为一致。

### 修复 · JSONL 台账的坏尾行会吞掉下一条记录

`appendJsonl`（mission 证据/门禁、审计日志、部署台账、归档索引共用）直接追加，不检查末字节。
崩溃留下的半行会把下一条新行粘在它后面，而 `readJsonl` **静默跳过**解析失败的行 —— 一次崩溃
静默吞掉一条证据/门禁记录。现在追加前先补换行（交互 outbox 早就这么做，这次收敛到共享写入器，
`decisions.jsonl` 与 attention sidecar 同样处理）。

### 修复 · 编排的 quality-pass 取"历史里任意一条 PASS"

阶段退出条件原先是"存在一条晚于进入时间的 PASS"，于是同一轮里先 PASS、后 BLOCK（最后一次才是
描述这份代码的结果）仍然晋级。现在要求**最新一条**门禁记录本身是 PASS（`pass-or-warn` 时允许 WARN）。


### 修复 · 大锁文件在干净工作区被判"孤儿变更"（真实部署的假 BLOCK）

`dependency_audit` 判断锁文件是否变更时，比的是 `git show base:<路径>` 的文本与工作区全文——
而命令输出有上限（eng-core 默认 64KB）。一个 397KB 的 `composer.lock` 在 base 侧被截断，于是
**它的全文与自己的截断副本"不同"**：干净工作区被判成"锁变了而 composer.json 没变"，直接 BLOCK。
任何超过上限的文件（composer.lock / package-lock.json / Cargo.lock / go.sum）都会中招。

现在变更判定改用 **git 对象 id**（`git rev-parse base:path` 与 `git hash-object path` 比较）：
没有大小上限、不搬运内容、也不受编码/换行差异影响；真实变更照样被抓住（两条用例分别钉住
"干净不报"与"改了必报"）。锁文件不再为了判变更去取全文。

### 修复 · "包已废弃"被当成 unknown severity，被 block 列表连带阻断

`composer audit` 的 `abandoned` 是**弃用通告**，不是 CVE；原来映射成 `unknown`，而一个为了
"拦下无法识别严重度的漏洞"而写了 `block: ["high","critical","unknown"]` 的部署，会因此把三个
废弃包当成阻断项（它们的 `advisories` 是空的）。

现在 abandoned 记为 `info` 并单独成类：报告里列出、给出 WARN 理由（值得排期替换），
**永不阻断**。doctor 与工具输出里关于 `"unknown"` 的建议文案也改准了——它指"报告没说有多严重"，
不是"包被废弃"。## [0.7.4] — 2026-11-10

### 修复 · 一条旧的"整 mission 作废"行会永久封杀该 mission 之后的所有提问

上一版修掉了**产生**这种行的规则（交付即作废所有未决提问），但已经写下的行仍在那里，而且
`closureOf()` 匹配 mission 级行时**没有比较时间**——`target.askedAt` 是参数却没被用上。于是
一条 01:44:40 写下的行，把 02:40 与 02:44 才发出的审批也判成 `refused:superseded`（真实台账）。

现在 mission 级行只能关闭**它被写下时已经存在**的提问（`row.at >= target.askedAt`）：
写行那一刻仍开着的提问照旧被关闭（历史语义不变），之后新问的不受影响。旧台账无需手工清理，
老行自然失去对未来的效力。## [0.7.3] — 2026-11-10

### 修复 · 交付之后的审批不再被作废（生产部署卡住的真因）

`deploy-gate` 的 go/no-go 要求 mission **已交付**，所以"部署后验证"的审批必然发生在
`delivered` 之后；而 `interaction-gate` 的 attention 把 `delivered` 当作"结束"，按 mission
**全量**扫掉未决提问（`supersede` 只看 mission 与 state）。于是卡片发出即作废，人点得再快也是
`refused:superseded` —— 确定性矛盾，不是竞态，也不是通道问题。

现在按"谁在问"与"怎么结束"区分：`AttentionRecord.source` 从台账行穿到派生层（原本就有，却被丢掉），
`AttentionMission.endedBy` 区分 `delivered` 与 `withdrawn`。规则是：**门禁发起的问题**（来源非
`interaction_ask`）在交付后仍然有效；**模型自己的提问**交付后作废；**mandate 被撤回**时一律作废；
熔断中的 `blocked` 既不暂停也不作废。豁免按语义写（"任何门禁来源"），不写某一条 `source` 的名字 ——
否则下一个从这条路问人的门禁会继承同一个坑。

端到端用例还原了真实时间线（已交付 + 会话绑定 + IM 审批 + 白名单回答），断言决定成立且台账里
不出现 `refused:superseded`。

### 修复 · `spec_create` 在参数名被改写的宿主上完全不可用

它的四个多词数组是 `required`，而参数传输层会把 camelCase 键改写成 snake_case ⇒ 校验器报
"missing required property acceptanceCriteria"，而调用方**确实发了**（审计台账证明到达的是
`acceptance_criteria`；同一次调用里其他单字键完好）。这个工具是唯一的规格登记入口，坏掉之后
门禁永远无法被满足。

现在"必填"判断移到处理器（`pickList`）：两种拼写都声明、任取其一；**同时存在且不一致就拒绝猜测**；
两者皆缺仍然报错 —— 校验没有放松，只是搬到知道名字的地方。回归三条：snake_case 必须成功、
冲突必须拒绝、两者皆缺仍然拒绝。## [0.7.2] — 2026-11-09

### 新增 · `dependency_audit` 认识 PHP composer / Rust cargo / Ruby bundler / .NET 的报告

一个 PHP 仓库的 `dependency_audit` 会返回 `BLOCK(无法判定)`：清单只认 go/npm/pip/Cargo，报告只认
govulncheck/npm/pip-audit——两端都不认识 composer。两端都补上了：

- 清单：`composer.json`（`require` + `require-dev`，跳过 `php`/`ext-*`/`lib-*` 等平台包）、`composer.lock`、
  `Gemfile`；锁文件表新增 `composer.lock` / `Gemfile.lock` / `packages.lock.json`（`.NET` 的锁文件对比它旁边的
  `*.csproj`）。孤儿锁检测仍是表查询，glob 由工具层解析；
- 报告：`composer audit --format=json`（`advisories` 逐条成 finding、`abandoned` 单独一类）、`cargo audit --json`
  （`vulnerabilities.list`，`cvss` 数值映射成级别）、`bundler-audit` json（`results` + `unpatched_gems`）、
  `dotnet list package --vulnerable --format json`（`projects[].frameworks[].topLevel/transitivePackages`）。
  四种都有严格的顶层识别，认不出来仍是 `problem` → BLOCK；
- composer 发现 advisory 时**退出码非零**：报告里有条目就按报告判定（"非零且没有任何条目"仍然无法判定）；
- 没配审计命令时，配置建议按**检测到的清单**给出对应命令（composer/cargo/bundler/dotnet）。

### 新增 · `im.unmappedWorkspace: local`：没配映射的工作区降级到本地审批，而不是卡死

P3.2 的默认策略是 `refuse`——未映射的工作区**一次决定也做不出来**（`refused:no-workspace-mapping`）。
这对"不想把卡片发错会话"是对的，但对"顺手就要在本机定一下"太硬：一个还没配映射的仓库，
每次审批都只能去改 profile。

新增第三个取值 `local`（默认仍是 `refuse`）：

- **审批**：未命中的工作区视为"IM 问不了"，交还原通道——`approvalVia=fallback` 时 `next()` 到宿主接缝
  （本机是 TUI），**一张卡片都不发**；
- **`interaction_ask`**：跳过 IM 通道（不传目标、不发卡），改用其他已注册的本地通道；若没有能问人的本地通道，
  按原来的"没有通道能问人"拒绝。显式 `prefer` IM 与 `local` 冲突时**明确拒绝**，绝不悄悄换通道；
- **矛盾配置要报错**：`approvalVia=only`（"IM 或无人决定"）与 `local` 互相否定，
  doctor 把它作为**必需项失败**并给三条出路，而不是让配置看起来能用。

安全性没有让步：`local` 只可能**失去**"远程决定"的便利，绝不会把卡片送到任何会话——
"该发给谁"这个问题仍然没有答案，只是这条工作区干脆不用 IM。

### 新增 · `verify.sh --changed`：迭代期只验改动包，且明说它不是交付依据

一次交付里全量验收入口跑了 4–5 次（我在门禁前手动跑、子代理收尾跑 2–3 次、门禁自己再跑），
68 次门禁里的 `verify.sh` 合计 **134.9 分钟**——而真写代码的时间只是一小部分。全量验收不能删
（它今天抓到了 5 个真 bug），但**迭代期不该付它的价**。

`--changed` 从 git 工作区（含未跟踪，`--untracked-files=all`）推出受影响的包，只 build/typecheck/test
这些包；`scripts/` 或 `test/` 改动时**自动升级为全量**（工具链自身不该有"部分验收"）；无法判定改动集
（没有 git / 不是仓库）**exit 2 拒绝**，绝不打印通过。输出前两行固定声明"这是部分验收，交付依据是完整
`verify.sh`"，而 quality-gate 的命令保持完整——**只有全量 PASS 才能授权交付**。

写这个特性时它自己抓到一个缺陷：`git status --porcelain` 会把崭新的整个目录折叠成一行 `?? packages/`，
于是"新增一个包"被判成"没有改动"。现在用 `--untracked-files=all`，并用 OPS 自检 C13 钉住四种情形
（只跑改动包 / 声明身份 / 空改动集 / 无 git 拒绝）。

### 新增 · `wait-quiet.sh`：先确认写入停了，再跑门禁

交付门禁比对"它观测时的树"与"交付时的树"，不一致就拒绝——这是对的，但**子代理还在写的时候跑去 gate**
会稳定触发它，然后两分钟的验收白跑（今天发生了三次）。`wait-quiet.sh <秒> [上限] [路径…]` 在窗口内
没有文件变动时返回 0，仍在变动则超时返回 1 并列出还在变的文件。OPS 自检 C14 覆盖"静止通过 / 仍在动超时 /
路径不存在是用法错误"。## [0.7.1] — 2026-11-09

### 修复 · 基线锁把"锁文件读不出内容"当成"锁已过期"

门禁的失败文本自己说出了根因：两个并发 writer，一个追加成功，另一个被判"锁已过期"，而那个锁
只是**正在被写入**（`open(wx)` 之后、JSON 还没落盘）。判据原本是
`stale = record === undefined ? true : age > staleMs` —— **无法判定就假定最坏**，代价是丢一次测量。

现在：不可读的锁在重试预算内继续等，**只有读得出记录且超龄才算过期**；写入侧改成
**原子发布**（临时文件 + `link`，EEXIST 即冲突），读者要么看到完整记录、要么看不到文件；
拒绝文案分成三种（已过期 / 仍被持有 / 无法判定），且**"无法判定"时不再建议删锁**——
那一刻分不清"有人在发布"和"崩溃留了空文件"，劝删第一种就是丢测量的原因。

### 修复 · 测试读到开发者本机配置，导致一条用例挂满 900 秒

P3.1 把宿主名单默认改到 `~/.dsh/interaction-approvers.txt`，而本机真有一个 ——
于是"期望名单为空"的用例拿到 id、发出卡片、等一个没人回答的提问，直到产品默认的 15 分钟超时。
修法：四份测试装配把 `im.approversFile` 钉到不存在的临时路径；脚本通道答案交付改**幂等**
（产品可能对同一问题 `wait()` 多次）；用例显式短超时，失败秒级结束。

### 新增 · 按工作区分配审批会话与审批人（P3.2）

P1/P3.1 让宿主拥有**一个**审批会话和**一份**审批人名单。一个宿主要服务多个仓库时，"一个"就是错的：
仓库 A 的审批卡会落进为仓库 B 配置的会话，B 的审批人被要求批准 A 的工作。`im.approvals` 把这件事按工作区分配，
而权威仍在宿主（仓库能给自己选审批会话，就等于选自己受审的房间）。这是"审批是权限"的下一步，不是新钩子。

- **两个宿主键**：`im.approvals: Array<{ workspace, chatId, approvers? }>`（默认 `[]` = 功能未启用，行为与 P1 逐字一致）
  与 `im.unmappedWorkspace: "refuse" | "host-default"`（默认 `refuse`）。都是宿主键：项目文件写 `im` 会被拒并记一条
  说明危害的问题（"仓库能给自己选审批会话，就等于选自己受审的房间"）。
- **解析用 realpath，不用原始字符串**：会话可能从符号链接启动，映射写在真实路径上；先 `realpath` 调用工作区
  （也 realpath 普通的绝对路径条目），再匹配。解析不出来的工作区**匹配不到任何条目并说明原因**，绝不拿未解析的字符串去比。
- **最具体者胜**：普通绝对路径按**路径边界**前缀匹配（`/a` 匹配 `/a/b`，不匹配 `/ab`）；条目可用 `*`（恰好一段）
  与 `**`（任意深度，含零段）。先比**字面前缀长度**（越长越具体），再比**通配符个数**（越少越具体，`**` 算两个）。
  **同分不裁决**：两条同等具体命中同一工作区时拒绝（`refused:ambiguous-workspace-mapping`）并点名两条——
  随机挑一条等于把卡片发到别人的会话里。
- **命中的效果**：该条的 `chatId` 取代 `im.approvalChatId`；该条声明了 `approvers` 就取代宿主名单
  （`denyApprovers` 仍然先减，项目唯一的杠杆不被取消）；省略 `approvers` 则**回落到宿主名单**，
  且 `interaction_status` 明写"回落到宿主名单"——省略不等于"这一条决定了名单"。
- **未命中**：`refuse` 时在发卡之前拒绝（`refused:no-workspace-mapping`），信息里给出工作区（原样 + realpath）、
  已声明的条目数，以及一条可以直接抄的 `{ workspace, chatId }`；`host-default` 时用 `im.approvalChatId` + 宿主名单，
  并在状态里说明"这是策略允许的回落，不是映射命中的结果"。
- **可见性**：`interaction_status` 新增「工作区映射（im.approvals）」一行（命中项/会话掩码/审批人数/是否回落、
  未命中/歧义 + 策略与后果）；「IM 审批目标」一行改为显示**生效**目标（来自映射时注明来源并掩码）。
  `im()` 报告新增 `workspaceMapping`（按 `im(workspace)` 解析，会话掩码），`suite_status` 因此能在
  **必需项** `runtime.im-approval-workspace` 上判定"这个工作区有没有审批会话"：映射在用 + 未命中 + `refuse`
  ⇒ 必需失败（点名 `im.approvals`、一条具体条目、以及另外两条出路）；歧义同为必需失败；`host-default` 回落是**建议项**。
  映射未启用、`approvalVia=off`、或服务不报告映射时**不产出该项**（默认部署不被唠叨，"读不到"也不编造状态）。
- **测试**：`dsh-interaction-gate` 95 → **106**（TC-961..968 + 解析规则/配置校验单测）；
  `dsh-suite-doctor` 62 → **68**（TC-961/965/968 的检查判定 + 歧义 + "默认部署不唠叨" + `im(workspace)` 端到端）。
  TC-969 = 两次 `bash scripts/verify.sh --quiet` 全绿。
- **文档**：`docs/ARCHITECTURE.md` §5.18 补"为什么映射必须宿主所有、具体度与歧义怎么裁决"；
  `docs/KNOWN-LIMITS.md` 记录映射表达不了什么（同一个仓库里按分支分会话做不到——那需要项目侧配置，而项目侧配置正是这里拒绝的）。

### 安全修复 · 审批人名单的权威收到宿主，仓库只能做减法（P3.1）

`approversFile` 曾是项目级可覆盖键，而它解析成**仓库里的** `.dsh/interaction-approvers.txt`：一个仓库可以提交自己的
审批人名单并把自己写进白名单——"审批是权限"（P1 的立场）被没人看的那一半直接废掉。这是安全修复，不是新功能。

- **权威在宿主**：审批人名单只来自 `im.approvers`（内联 id 数组）与 `im.approversFile`（**宿主侧**路径，
  默认 `~/.dsh/interaction-approvers.txt`，`~` 展开）。工作区相对路径会被拒绝并记问题（按"路径不可用"处理，
  绝不改按仓库解析），因为那正是这个洞的形状。顶层 `approversFile` 已废弃：宿主写了会记一条迁移问题，仓库写了
  会走既有的"项目级不可覆盖"路径被拒，并附上迁移理由（不是手写一套拒绝逻辑）。
- **有效名单的公式**：`(im.approvers ∪ im.approversFile 的 id) − (im.denyApprovers ∪ 项目 denyApprovers)`，
  比较与去重都是**大小写不敏感**（与落账前的 `approveCheck` 同一规则）。deny 与宿主名单**取并集**而非替换：
  替换会让项目把宿主 deny 掉的 id 放回来，也就是"加人"。
- **项目只剩减法**：新增项目级可覆盖键 `denyApprovers: string[]`（对应生效配置的 `im.denyApprovers`）。
  仓库里的任何文件都不能新增审批人；`.dsh/interaction-approvers.txt` **不再被审批路径读取**。
- **fail closed**：宿主名单为空而审批要走 IM 时，在发卡之前拒绝（`refused:approvers-missing`，原
  `refused:no-allowlist` 并入同一原因），绝不回落到仓库文件；拒绝信息里点名 `im.approvers` / `im.approversFile`
  与默认路径，并指出旧文件"存在但不再被读取"。
- **迁移可见**：`interaction_status` 的「审批人名单」行改写来源（哪个数组/哪个文件、存在与否、几个 id），
  新增「项目减法（denyApprovers）」行（宿主几个 + 项目几个、共去掉几个），并在仓库仍留着旧名单（或项目配置仍写
  `approversFile`）时打一条 `⚠️ 迁移` 行，说明它**不再影响审批**以及宿主侧名单在哪。
- **`im()` 通道报告新增 `approvers`**（只读：`inline` / `file` / `filePresent` / `fileCount` / `hostCount` / `deny`）：
  自检的"有没有名单"只能来自宿主，不能让 doctor 去读仓库文件。
- **`suite_status` 的 `runtime.im-approval`** 改为按**宿主**名单判定：名单为空是必需项失败（修复点名宿主键与默认路径，
  并说明仓库文件不是回退）；服务不报名单时是 `unknown` 式的失败（"读不到"绝不能写成"为空"）。
  新增 `runtime.im-approval-legacy-list`（建议项）：仓库里仍有旧名单文件、或项目配置仍写 `approversFile` 时，
  明确报出"不再影响审批"并给出搬运路径。
- **测试**：`dsh-interaction-gate` 87 → **95**（TC-931..935 + 宿主文件并集/相对路径拒绝/deny 不可加人）；
  `dsh-suite-doctor` 59 → **62**（TC-936 ×2 + "宿主名单读不到 ≠ 为空"）。TC-937 = 两次 `bash scripts/verify.sh --quiet` 全绿。
- **文档**：`docs/ARCHITECTURE.md` §5.18 补"为什么白名单必须宿主所有、而 deny 是项目唯一合法的杠杆"；
  `docs/KNOWN-LIMITS.md` 记录迁移（旧仓库的名单从此不生效，以及怎么搬）。## [0.7.0] — 2026-11-09

### 修复 · IM 通道在"提供方不发可用信号"时的半坏状态

上游曾把 `ctx.provide('chatInteraction', layer, true)` 的第三参当成 cordis 的可用性谓词，`true.call()` 抛错后依赖被删除——
于是 `ctx.inject` 回调**永不触发**，而 `ctx.get` 仍能读到值（旧的一次性探测因此看不出问题）。现在
`interaction_status` / `interaction_ask` 在使用点重探一次（`off` 仍零触碰、真缺失仍不注册），半坏状态可自愈。
上游 0.3.3 已去掉第三参；本兜底保留作纵深防御。

### 修复 · 调用宿主服务必须保留 `this`

第一次真机 `team_delegate` 才暴露：`const f = subagents.startActivation; f(spec)` 丢了接收者，宿主内部
`this.expectProvider` 抛 "Cannot read properties of undefined"。所有假宿主都是"函数对象"，脱挂调用照样工作，
所以单测全绿。改为通过对象调用，并补一条**脱挂就必炸**的回归（`#private` 字段 + 私有助手）。

### 新增 · IM 审批变成可运维的（P2：自检一项 + 状态一处看完）

P1 让宿主的审批接缝能走 IM 了，但"配了 `approvalVia` 却缺目标/名单"的部署会看起来收紧了、实际每一次审批都在发卡之前被拒绝
（`refused:no-target` / `refused:approvers-missing`）。P2 把这个问题挪到自检阶段，并把四件事实收进 `interaction_status` 的一段。

- **`suite_status` 新增交互段检查 `runtime.im-approval`（必需项）**：读宿主通过 `im()` 报告的生效配置（`im.approvalVia` /
  `im.approvalChatId` / `im.p2pOnly`——这些是宿主键，仓库文件里根本看不到）与项目级 `approversFile` 指向的审批人名单：
  - `off` → 一行 `ok`：「审批仍走宿主接缝（TUI）」，**零告警**；进程里根本没有 interaction 服务的默认部署同样只给一行 `ok`；
  - `fallback`/`only` 且目标与名单齐全 → `ok`，写明模式、目标已配置（可掩码）、名单人数与文件；
  - 目标缺失或名单为空/不可读 → **必需项失败**，点名 `im.approvalChatId` / 名单文件路径与后果，修复给出两条路：
    补配置，或把 `im.approvalVia` 设回 `off`；
  - 服务不报 `approvalVia`（旧版本）→ `unknown` + 升级指引：**读不到不写成 `off`**。
- **`runtime.im-approval-p2p`（建议项，绝不阻断）**：`im.p2pOnly=true` 而上游可能不报 `chatKind` 时，写明后果
  （每一次 IM 审批回答都会被按"未证明"拒绝）与两种处置（`im.p2pOnly: false`，或留在 `off`）。上游能力**无法从任何 API 判定**，
  所以自检不发明探测器，也不把它写成通过。
- **`interaction_status` 的 IM 段变成「IM 审批（一处看完）」**：模式 / 目标会话（说"已配置/未配置"，不隐藏缺席）/ 审批人名单人数 /
  被忽略的回答尝试，四行连续；「无法观测」（通道未注册 = 没有钩子可挂；或上游没有 `onAnswerIgnored`）与「没有发生」
  （已挂钩且 0 次）用不同的词，被忽略尝试的计数与最近几条仍逐条列出。
- **`dsh-interaction-gate` 的通道报告多一个 `approvalVia` 字段**（只读）：监听器仍由 `approval.ts` 决定是否注册，
  这个字段只是让自检不必猜 profile 里写了什么。
- **测试**：`dsh-suite-doctor` 53 → **59**（TC-921/923/924/925/926 + 「旧服务不报 approvalVia 是 unknown」）；
  `dsh-interaction-gate` 83 → **87**（TC-922 的三种计数措辞 + TC-926 的 `off` 零告警）。
- **文档**：`docs/ARCHITECTURE.md` §5.18 补"为什么这属于自检，以及为什么 `chatKind` 风险只能是建议"。

### 新增 · 宿主的审批接缝可以走 IM 回答了（P1，`im.approvalVia`）

在此之前套件自己的提问能到手机上，而**宿主的**审批接缝（`ctx.approval` / `approval/request`）只有一个终端应答者：
无头会话与手机都答不了。P1 在那个接缝上注册一个应答者，把它变成**同一条提问路径**——一次性令牌、ask outbox、
决策台账、P0 的 `from` 白名单与来源校验全部复用（`interaction_ask` 与审批应答者调用同一个 `askThroughChannels`，
不是两份实现）。

- **配置**：`im.approvalVia: 'off' | 'fallback' | 'only'`，默认 **`off`**。`off` 时**一个监听器都不注册**（不碰通道、不写台账），
  接缝行为逐字节等同于今天；不可用的值**报告并按 `off` 处理**，绝不升格（这个键决定谁能放行一次权限，打字错误不能把它打开）。
- **注册**：`ctx.on('approval/request', …, { prepend: true })`。cordis 的 waterfall 是"监听器按序执行、返回值即短路、
  `next()` 交给下一个、队尾落到宿主自己的 `'unavailable'`"，所以 `prepend` 的真实语义是**我们先问 IM**。
- **`fallback`**：问不了就 `next()` 交还原通道，判定依据是**"卡片是否可能已经发出"**（`AskRefusal.cardAttempted`）而不是猜原因：
  没发过卡（无可用通道 / 无审批目标 / 名单为空 / outbox 写不进）才落回；卡片发出之后等不到答案 = `unavailable`，
  **绝不先发卡再落回**（同一问题不问两遍）。
- **`only`**：问不了一律 `unavailable` 且**不调 `next()`**——说了"只走 IM"的部署不该在终端里被回答。
- **四词映射**：`allowed-once` ← 回答 allowed-once；`rejected` ← 回答 rejected；`cancelled` ← 请求信号 abort；
  其余（无通道 / 超时 / 名单外 / 来源不符 / 会话类型未证明）→ **`unavailable`**。"没有人决定"**绝不**写成 `rejected`。
- **审批更严，不会更宽**：审批路径额外要求审批人名单（`requireAllowlist`，即使宿主没把名单设为强制），
  名单为空时**连卡片都不发**（`refused:approvers-missing` / `refused:no-allowlist`）；超时/越权/来源不符都只写 `refused:*`，不写决定行。
- **落账**：由 IM 回答的审批写 `source: "approval-request"` + `userId` + `chatId`（被校验过的那个会话）+ `messageId`；
  `interaction_status` 新增「IM 审批应答者」与「审批接缝台账行」两行——`off` 必须读成"没碰过"，不能读成"答了但没发生什么"。
- **重构（无行为变化）**：`interaction_ask` 的提问主体抽成模块级 `askThroughChannels(deps, request, call)`，
  `AskRefusal`（含 `reason` 与 `cardAttempted`）取代原来的裸 `throw`；拒绝文案逐字不变，既有 76 个用例全绿。
- **测试**：`dsh-interaction-gate` 76 → **83**（TC-911…TC-917；含"off 不注册任何监听器"、"fallback 的三种『问不了』都不发卡"、
  "only 不落回"、"超时是 unavailable 不是 rejected"、"名单外回答只记 refused"、"台账行带 by/chatId/messageId"）。
  waterfall 由假宿主真实驱动（链路/`next()`/base 都是它的实现），只补回它忽略的 `{ prepend: true }` 顺序。
- **文档**：`docs/ARCHITECTURE.md` §5.18 补"`prepend` 意味着我们先问 IM，而『终端优先、IM 兜底』在 waterfall 里表达不出来"。

### 安全 · IM 审批改用显式目标会话 + P2P 白名单（P0）

IM 审批卡的目标会话此前由 `dsh-chat-interaction` 自己决定：不传 `chatId` 时它取 `p2pChat || activeChat`，
而 `p2pChat` 只是"最后一条给 bot 发消息的会话"（`plugin.js:217`）——**任何人私聊 bot 就能把审批卡改投到自己那里**，
再配上"按钮就是决定"的落账路径就是一条真实的越权链。P0 把目标变成宿主配置，并补上三层校验。

- **配置（profile 宿主键，仓库改不了）**：`im.approvalChatId`（默认 `''` = 不配置 = 今日行为）与
  `im.p2pOnly`（默认 `true`）。两者都**校验而不是静默强制**：不可用的 `approvalChatId`（非字符串 / 含空白或控制字符 /
  超 512 字符）会报告配置问题并让发问**拒绝**（不退回"由 IM 插件挑目标"）；不可用的 `p2pOnly` 保持严格默认 `true`。
  放在宿主侧的理由与 `requireApproverList` 同构：仓库能选自己的审批会话，就等于把卡片发给自己。
- **发送**：配置了目标时 `api.ask` 显式携带 `chatId = im.approvalChatId` 与 `from = 项目审批人名单`
  （上游 `dist/api.js:262` 对不在 `from` 里的回复直接忽略并继续等待）；未配置时载荷与今天**逐字一致**（不传这两个字段）。
- **fail closed（发卡之前）**：目标已配置但名单为空/不可读 → `refused:no-allowlist`，**一张卡片都不发**（也不降级到本地通道）；
  目标不可用 → `refused:bad-target`；显式开启 `p2pOnly` 却没有目标 → `refused:no-target`。
- **落账之前校验来源**：`answer.chatId` 必须等于配置目标（否则 `refused:wrong-chat`）；`p2pOnly` 时 `answer.chatKind`
  必须是 `p2p`——**缺失按"未证明"处理**，fail closed 拒绝（`refused:not-p2p`）。这两种拒绝都**不是决定**：
  不写决定行、不把令牌换成放行、outbox 记 `withdrawn`；既有的 `approveCheck` 照旧运行（纵深防御）。
- **可观测**：订阅上游 `onAnswerIgnored`，把"有人试过回答"的次数（按原因分）、发起者与会话记进通道报告，
  `interaction_status` 显示计数与最近几条；上游没有该钩子时如实写「无法观测」（那里的 0 次**不等于**没人试过）。
  被忽略消息的**原文不落盘**（拒答里可能仍有凭据）。
- **预检**：显式目标让旧预检里的"必须先有 active chat（先私聊 bot 一次）"不再适用——上游 `resolve()` 拿到 `chatId` 就直接用。
  新部署（bot 从没收到过消息）因此能直接发卡；没有目标时预检逐字不变。
- **上游细节（0.3.4 实测）**：`AskRequest` 的类型里 `channel`/`chatId` 都是可选的，但 `resolve()` 只有在
  **`channel` 与 `chatId` 同时给出**时才用显式目标；只给 `chatId` 会掉回 `resolveActive()`——即静默回到
  `p2pChat || activeChat`。所以显式目标必须与渠道名同行：渠道名不可知（没有 `api.channels` 也没配 `im.channelId`）时
  **拒绝发送**，而不是把一个会被忽略的 `chatId` 发出去。
- **测试**：`dsh-interaction-gate` 66 → **76**（TC-901…TC-907，另含"未配置目标时载荷逐字不变"、"显式 p2pOnly 却无目标即拒绝"、
  "没有 active chat 也能发到配置目标"、"渠道名不可知即拒绝"）。
- **文档**：`docs/ARCHITECTURE.md` §5.18 补"为什么 `p2pChat` 绝不能当审批目标"与三层模型。

### 新增 · `scripts/check-host-api.sh`：把我们对宿主 API 的假设变成可核对的表

我们已经两次被"宿主删了一个方法、我们的结构类型还在编译"击穿（`subagents.start` 在 0.2.1 被删除，
而它在五个包里各有一份手写副本）。修好调用点是治标；**让下一个人能在升级当天发现问题**才是治本。

脚本内置一张对照表（服务 → 声明它的包 → 我们实际用到的成员），只读本地已安装的 `lib/types/*.d.ts`：

- 必需成员缺失 → **非零退出**并点名服务与成员，提示"先查那个包的 lib/types 再改结构类型"；
- 读不到包或 d.ts → 同样算失败（**不把"读不到"当通过**）；表里标 `optional` 的才允许缺席；
- 宿主树定位失败是**用法错误（exit 2）**，绝不打印"全部通过"。

本机 0.2.2-rc.1 实测：**8 条服务假设全部成立**（`approval.request`、`subprocess.spawn`、`subagents.startActivation/
getProvider/list/registerProvider/prompt/sendMessage`、`agentPresets.register/mount`、`userQuestions.ask/askTimed`、
`workspaceChanges.summary/diff`、`agentTeams.spawnTeammate`）。

OPS SELFTEST 新增 **C12**（4 项）：缺成员失败、全部声明时通过、**一个成员改名就整体失败**（复刻真实事故）、
树不存在是用法错误。

⚠️ 顺带一条工具教训：写这个脚本时两次踩到 **bash 3.2（macOS 自带）** 的同一个坑——`$var（中文）` 会把中文字节
并入变量名导致 `unbound variable`，必须写 `${var}（`。


### 重构 · 委派债务清零：五份手写实现收敛成一份

上一版把委派收敛到 `dsh-eng-core/delegation`，但源码扫描当场扫出两个**文件边界外**的同类站点，只能列进棘轮基线。
这一版把它们也迁走——`packages/*/src` 里除 `delegation.ts` 外已**没有**任何 `subagents.start(` 调用，
扫描的 `PENDING_MIGRATION` 变成**空集**，并且空集本身是一条断言（想加回一条豁免必须先改测试并被评审看见）。
同一段"怎么起一个受约束的子代理"从五份手写实现变成一份：role-guard、orchestrator、impact-gate、spec-gate、standards-gate。

- **`spec-gate`：只读草稿子代理**（`spec_bootstrap({ action: "draft" })`）。新宿主上它是
  `planDelegation` → `startActivation` + preset `spec-gate:bootstrap:<过滤指纹>`，行 `spec-gate-bootstrap-scope`
  挂 `dsh-eng-core/scope`：`allow` 仍是 `bootstrap.readTools`（默认 `read`/`grep`/`glob`，**没有** `deny` 侧，
  与迁走的那份请求字段逐字等价），persona 三条逐字不变，模型路由（`agentOptions`）仍随请求。
  preset id 带 allow 列表的过滤指纹：`bootstrap.readTools` 允许项目级覆盖，而 `register()` 是按 id 的、过滤在注册时被固化，
  固定 id 会让**第二个工作区**的合法配置变成 `stale` 拒绝，且任何一次重启都只能满足其中一边；id 因此是过滤的身份，
  一个列表一个 preset。旧宿主（没有 `startActivation`）仍走 legacy 请求，那里的 `toolFilter`/`persona` 照旧。
- **`standards-gate`：结构评审子代理**（`standards_review`）。preset `standards-gate:review`（行
  `standards-gate-scope`）：`allow: read/glob/grep`、`deny: orchestrate`、三条只读 persona **逐字不变**，
  `maxDepth: max(1, reviewMaxDepth)` **仍随请求**（新宿主的请求仍有这个字段）。白名单是代码常量，所以不存在 stale。
- **不会静默降级**：两项功能现在要求宿主装配 `ctx.agentPresets`（0.2.2-rc.1 把它拆成 agent-preset +
  agent-preset-registry）且 provider 的 `capabilities.agentPreset` 不为 `false`。缺任一条，草稿功能**报错**并指向
  `spec_bootstrap({ action: "brief" })`（不依赖子代理的路径），结构评审在报告里写「未产出评审」并列出缺失的包——
  文案来自 eng-core 的那五种拒绝，与另外三个包同一套措辞。绝不再出现"输出写着只读、子代理其实拿着父 Agent 全部工具"。
- **测试**：`dsh-spec-gate` 117 → **120**（新宿主上草稿子代理走 `startActivation` 且 `request.agentPreset` 指向
  已注册的 preset、行 config 的 allow 逐字等于 `readTools`、请求里**没有** `toolFilter`/`persona`；自定义 `readTools`
  得到自己的 preset 而不是 stale 拒绝；缺 `agentPresets` 时拒绝且不启动子代理）。`dsh-standards-gate` 35 → **38**
  （同一套断言 + `maxDepth` 仍在请求 + provider `capabilities.agentPreset = false` 的拒绝）。两个包的旧宿主用例
  一条没删，全部照旧通过（legacy 路径仍把 persona/过滤器放进请求）。`dsh-eng-core` 212 条不变（棘轮基线改空集 +
  新增一条"名单关闭"的断言）。
- **文档**：`docs/KNOWN-LIMITS.md` 附一之十九改写为**已关闭**，并保留仍然成立的边界（这两项功能对 `agentPresets`
  与 provider 能力的硬要求，以及闭包过期时的处置）；附一之十八里"三处委派同形"的计数与 id 清单更新为五处。

### 重构 · 子代理委派收敛成一份实现：`dsh-eng-core/delegation`

三个包各自手写过同一段"怎么派子代理"的接缝（角色的 persona/白名单、被派发阶段的工具限制、复核子会话的只读收紧），
迁移进度各不相同：role-guard 与 orchestrator 早已改到 0.2.2-rc.1 的 `startActivation`，**impact-gate 的复核子会话还在调
0.2.2-rc.1 已删除的两参 `subagents.start(provider, request)`**——真机上它根本起不来；而它的 `toolFilter`/`persona` 在新宿主
也没有字段可放（`SubagentStartRequest` 两者都没有，身份与白名单只能作为 Agent Preset 交给子作用域）。同一个缺陷
第三次出现，说明"每个包自己实现一遍"本身才是缺陷。

- **一份实现**：新增 `packages/dsh-eng-core/src/delegation.ts`（随主入口导出，不新增子路径——`./scope` 是子路径是因为
  preset 行要按名字解析它，这里不需要）。导出面：
  `planDelegation`（纯决策 → `activation{presetId}` / `legacy` / `refused{reason}`）、
  `startDelegation`（两条路径归一到同一个 `{ id, result, dispose }`，`dispose` 一定有值）、
  `registerDelegationPreset`（幂等注册：单个行挂 `dsh-eng-core/scope`，按 id 记住**本插件**注册过什么、按过滤指纹识别
  "注册后被改"，并发调用只注册一次，`register` 的 rejection 如实变成失败状态而不是"注册成功"），以及五种拒绝文案
  （无 `startActivation` 也无 `start`；无 `agentPresets` 服务；preset 不是本插件注册的/注册失败/已过期；provider 未注册；
  `capabilities.agentPreset === false`）。文案共用、主语由调用方给（`角色 "x"` / `阶段角色 "y"` / `复核子会话`）。
- **三个调用点只剩领域逻辑**：role-guard 的 `role:<roleId>`（id 方案不变）与 `role-guard-scope` 行、orchestrator 的
  `orchestrator:<role>`（防递归 `withoutOrchestrate` 仍进 preset 行的 `deny`，`maxDepth` 仍随请求，旧宿主仍落在请求的
  `toolFilter` 里）、impact-gate 新增的 `impact-gate:review`（`allow: read/glob/grep`、`deny: orchestrate`、同一条只读
  persona、`maxDepth: max(1, reviewDispatch.maxDepth)`）。**收紧范围逐字保持不变**，只是从请求搬进 preset 行；
  迁移前请求里那份 `toolFilter`/`persona` 在 0.2.2-rc.1 上并不生效。
- **源码回归（AC-002）**：`packages/dsh-eng-core/test/delegation-seam.test.ts` 扫 `packages/*/src/**`，除
  `delegation.ts` 外再出现 `subagents.start(` 调用即失败（注释不计；`startActivation(` 不匹配；只看 `src/`，
  因为测试可以合法地调 fake 的 `start`）。扫描本身自检"该命中的段落能命中、不该命中的不命中"，并且**空目录/文件数
  过少算失败**——一个什么都没扫到的检查器最容易报绿。**首次运行的收获**：它立刻扫出两个本任务文件边界外的同类缺陷
  （`dsh-spec-gate` 的 `spec_bootstrap draft`、`dsh-standards-gate` 的结构评审，见 `docs/KNOWN-LIMITS.md` 附一之十九）。
  这两个文件被列进扫描的**棘轮基线**：新出现的调用一律失败，而基线里的文件一旦迁走还留在名单上同样失败，名单不能
  变成永久豁免。
- **测试**：`dsh-eng-core` 190 → **212**（`delegation.test.ts` 20 条：决策、五种拒绝、preset 归属/过期/并发/注册失败、
  归一化、两条路径的请求形状；`delegation-seam.test.ts` 2 条：源码扫描 + 扫描自检）；`dsh-impact-gate` 62 → **64**
  （新宿主上复核子会话走 `startActivation` 且 preset 行**逐字**等于旧的 allow/deny/persona；新宿主缺 `agentPresets` 时
  复核**拒绝**而不是放宽）。role-guard 51、orchestrator 100 不变（用例随代码迁移，没有删覆盖）。
- **文档**：`docs/ARCHITECTURE.md` §5.6 写明委派只有一份实现、三个 preset 前缀（`role:`/`orchestrator:`/`impact-gate:`）
  与"复查子会话与工具体系同一个缝"；`docs/KNOWN-LIMITS.md` 附一之十八更新为三处同形，新增附一之十九记下仍用已删除
  两参 `start` 的两个包（本版本文件边界外）与处置。

### 重构 · scope 插件上移到 `dsh-eng-core`，`autoDispatch` 改走 `startActivation` + Agent Preset

两件事一起做，因为它们共享同一个前提：**子作用域里"到底强制了什么"只有一个实现点**。

- **scope 插件搬家**：`packages/dsh-role-guard/src/scope.ts` → `packages/dsh-eng-core/src/scope.ts`，行为不变
  （先 `ctx.tools.restrict` 再 persona；能力缺失只告警；空白名单 `allow: []` 直接拒绝挂载）。eng-core 新增子路径导出
  `dsh-eng-core/scope`，role-guard **删掉自己的 `./scope` 导出与源码**。两个插件不再各带一份：复制一份的代价不是几十行，
  而是两处可以各自漂移——一边修好"空白名单必须拒绝挂载"、另一边没修，就有一个子代理带着父 Agent 的全部工具在跑，
  而测试只覆盖修好的那一边。方向规则不变：eng-core 不 import role-guard / orchestrator。
  preset 行里的插件名现在是**从实现 import 的常量**（`SCOPE_PLUGIN_NAME = name`），不是手写字符串——
  改名不会留下"指向旧名字的行"（那样的行加载失败，子代理就**没有限制**）。
- **orchestrator 的第二处 `subagents.start` 修掉了**：`autoDispatch` 之前还在调 0.2.2-rc.1 已删除的两参
  `start(provider, request)`（真机上就是 `start is not a function`），并靠请求里的 `toolFilter`/`persona` 传限制
  ——新宿主没有这两个字段。现在：每个被派发的阶段角色注册一个 preset
  `{ id: 'orchestrator:<role>'（无角色阶段是 'orchestrator:stage'）, order: 200+i, plugins: [{ id: 'orchestrator-scope', name: 'dsh-eng-core/scope', config: { persona?, allow?, deny } }] }`，
  派发走 `startActivation({ ..., request: { prompt, parent, agentPreset, maxDepth, agentOptions }, delivery: 'caller' })`。
- **防递归没有被顺手丢掉**：`withoutOrchestrate(toolFilter)` 现在是 preset 行 config 里的一行（`deny` 必含
  `orchestrate`，有 `allow` 时同时把它从 `allow` 里剔掉），`maxDepth` 仍然随请求传。两条路径共用同一个守卫函数：
  旧宿主上它落在请求的 `toolFilter` 里。真机事故（~800 个子会话）的修法因此是**结构性**的，不是提示词。
- **旧路径保留但不是默认**：只有宿主没有 `startActivation`、仍有 `start(provider, request)` 时才走旧路径，
  且派发记录里如实写「旧宿主 / persona、toolFilter 随启动请求传递 / orchestrate 已在过滤里剔除」，
  绝不把旧宿主描述成 preset 强制。
- **五种缺失前提 fail closed**（不会再出现裸 TypeError）：无 `startActivation` 也无 `start`；有 `startActivation`
  但无 `agentPresets` 服务；preset 不是本插件注册的（被他人注册 / 注册失败 / 注册时的限制与本次要用的不一致）；
  provider 未注册（列出 `service.list()`）；provider 的 `capabilities.agentPreset === false`（限制无法强制，等于剔不掉
  `orchestrate`）。报文点名缺什么、该挂哪些包，以及闭包过期时的 `bash scripts/repair-profile-closure.sh --apply`。
  另加一条同类的 fail-closed：角色白名单在剔除 `orchestrate` 后为空时拒绝派发，而不是把 `allow: []` 交给宿主。
- **测试**：`dsh-eng-core` 186 → **190**（scope 插件的用例随代码搬过来，并补上"先 restrict 后 persona"的顺序断言、
  section 身份稳定、非数组 `allow` 不算声明）；`dsh-role-guard` 53 → **51**（2 条 scope 用例搬走），但新增一行断言：
  preset 行的 `name` 必须等于 `dsh-eng-core/scope` 这个实现导出的常量；`dsh-orchestrator` 92 → **100**
  （新路径带 `agentPreset`+`maxDepth` 且 preset 里没有 `orchestrate`、无角色阶段的自有 preset、旧宿主回退且如实说明、
  五种拒绝）。`bash scripts/verify.sh --quiet` 全绿。
- **文档**：`docs/ARCHITECTURE.md` §5.6 改为"两处 preset 都挂 `dsh-eng-core/scope`"并写明为什么共享而不是复制；
  `docs/KNOWN-LIMITS.md` 附一之十八跟着改名，并补上 orchestrator preset 同样"注册时固化、按 id 与工作区无关"的代价。
  上一条 `[未发布]` 里写的 `dsh-role-guard/scope` 由本次上移取代（同一个未发布版本，不另留旧名）。


### 修复 · `orchestrate metrics` 的偶发不确定（0.1 天取整 × 实时钟）

门禁里偶发失败：`metrics distribution is deterministic: two runs on the same tree are
byte-identical`。**不是测试太严**——报告把时长按 **0.1 天**取整渲染，而采集用的是
`Date.now()`：两次调用相隔几毫秒，只要其中一次跨过取整边界（例如 0.049 → 0.051 天），
中位数就从 `0.0 天` 变 `0.1 天`。全量并发时间隔更大，所以只在门禁里出现。

修法是把**观察时刻变成依赖**，而不是放宽断言：

- `SequenceDeps` 增加可选 `now()`；`metricsAction` 通过它取时间（**默认仍是 `Date.now`**，
  生产行为不变，异常/非有限值回落到真实钟）；
- 宿主可以提供 `clock` 服务（cordis 的注入方式）；真实部署不提供，测试提供冻结时钟；
- 两条确定性用例都改用冻结时钟，**断言 `assert.equal(first, second)` 一字未改**；
- 新增反向用例：跨时钟（+2 小时）时报告**必须不同**——证明时钟仍被读取，不是靠忽略时间赢的确定性。

orchestrator 91 → 92 测试；`scripts/verify.sh --quiet` 连跑 3 次全绿。


### 修复 · `team_delegate` 改接 `startActivation` + Agent Preset（0.2.2-rc.1 的真实 API）

`packages/dsh-role-guard/src/tools.ts` 里的 `subagents.start(provider, request)` **在 0.2.2-rc.1 已不存在**：
`SubagentRuntime` 只暴露 `startActivation(spec)` / `registerProvider` / `getProvider` / `list` / `prompt` /
`sendMessage` / `interrupt` 与 catalog 一族。此前手写的 `SubagentsLike` 类型说了谎，真机上 `team_delegate`
死于 `subagents.start is not a function`。同一个版本还删掉了 `SubagentStartRequest` 的 `persona` 与
`toolFilter` 两个字段——角色策略不能再"随请求带过去"。

- **persona / 工具白名单改由 Agent Preset 承载**：新增 `presets.ts`，为每个角色注册
  `{ id: 'role:<roleId>', order: 100+i, plugins: [{ id: 'role-guard-scope', name: 'dsh-eng-core/scope' }] }`
  （该行的插件在同一个未发布版本里已上移到 eng-core，见文件顶部条目：`dsh-role-guard/scope` 不再存在）；
  新增 `scope.ts`，它是那一行的插件，**运行在子作用域**，在那里
  `ctx.tools.restrict({allow, deny})`（宿主强制）并写入 `role-guard:persona` section。限制**先于** persona 应用；
  `restrict` 被拒绝时**抛出**（子代理启动失败），绝不吞掉错误让子代理带着父 Agent 的全部工具跑起来。
- **派发路径**：`startActivation({ provider, label, request: { prompt, parent, signal, agentOptions, agentPreset }, signal, delivery: 'caller' })`，
  并把 activation 归一为 `{ id: childId, result, dispose }`。**`agentPreset` 必须随请求传**——不传时子代理加入
  父 Agent 的 composition，角色的 preset 根本不会挂载（"看起来派发了，其实没强制"）。
- **旧路径保留但不是默认**：只有当宿主没有 `startActivation`、仍有 `start(provider, request)` 时才走旧路径，
  且工具输出里如实写「旧宿主 / persona、toolFilter 随启动请求传递」，不假装用了 preset。
  两条路径的产物、绑定记录与提示词完全一致，差别只在工具输出里那一行 `派发:`。
- **四种缺失前提一律 fail closed**（不会再出现裸 TypeError）：既无 `startActivation` 也无 `start`；有
  `startActivation` 但无 `agentPresets` 服务；角色 preset 不是本插件注册的（被他人注册 / 注册失败 / 注册时的
  工具过滤与当前角色文件不一致）；provider 未注册（列出 `service.list()`）或 `capabilities.agentPreset === false`。
  报文点名**缺什么**、**该挂哪些包**（`@deepseek-ai/dsh-subagent` + 一个 provider +
  `@deepseek-ai/dsh-agent-preset-registry`），以及闭包过期时的 `bash scripts/repair-profile-closure.sh --apply`。
- **假宿主**（`dsh-eng-core/testing`）补上 `startActivation` 与 `agentPresets`：`withActivation` / `withAgentPresets` /
  `providers` / `activationChildId` / `activationResult` 全部可选，旧的 `start` 保持原样——同一个 fake 既能装旧宿主
  也能装新宿主；新增 `activationSpecs` / `activationDisposals()` / `presetDefinitions` / `presetRegistrations`。
- **测试**：`dsh-role-guard` 42 → **53**（11 条新增：两条派发路径、四种拒绝、preset 被他人注册 / 注册被拒 /
  过滤过期，以及 scope 插件的 restrict+persona 与"能力缺失不抛错、restrict 被拒必须抛"）。
- **文档**：`docs/ARCHITECTURE.md` §5.6 里"派发时把 persona/toolFilter 传进启动请求"的说法已被替换；
  `docs/KNOWN-LIMITS.md` 附一之十八 补上"闭包过期时 preset 行根本加载不了"与 id 按角色（而非工作区）固化的代价。

### 新增 · `scripts/repair-profile-closure.sh`：修掉 profile 共享闭包的过期软链

多个 profile 通过**一份共享闭包**（`~/.dsh/profiles/node_modules/@deepseek-ai`）解析 `@deepseek-ai/*`，而那是一堆指进
全局 dsh 安装树的符号链接。升级全局 dsh 会**改名与拆分**包（0.2.2-rc.1 把 `dsh-agent-presets` 拆成 `dsh-agent-preset` +
`dsh-agent-preset-registry`，把 `dsh-subagent-in-process-driver` 拆成 `-spawn-in-process` / `-fork-in-process`），闭包于是指向
不存在的路径——**悬空链接不会自己报错，它只是让某个包永远解析不到**。

脚本对账闭包与安装树，报告三类：断链 / 缺失（树里有、闭包没有）/ 冲突（同名但不是符号链接），**默认 dry-run 不写盘**，
`--apply` 只清断链、补缺失，**真实目录一律不覆盖**（共享闭包，覆盖等于破坏）。收敛结果由**重新读取**判定，不看自己的计划。

本机实测（dry-run）：**断链 23 / 缺失 104 / 冲突 0 / 正常 227**——`dsh-agent-preset` 与 `dsh-agent-preset-registry` 都在
缺失清单里，这解释了为什么 `agentPresets` 服务在当前 profile 上不可用。

OPS SELFTEST 新增 **C11**（5 项）：tree 不存在时以用法错误退出且不碰闭包、dry-run 零写盘、`--apply` 收敛、
真实目录不被链接替换、二次 `--apply` 为无操作。## [0.6.3] — 2026-11-06

### 兼容 · harness 0.2.2-rc.1（**两处文档断言此前是错的**）

`rc.2 → rc.1` 不是常规递增：**新增 26 个包、移除 1 个、301 个包版本变化**（cordis 4.0.5 → 4.1.0）。两处变化推翻了我们文档里的旧说法：

- **PTC 的启用方式变了**：`dsh-tools` 删除了 `mode` 配置（`z.never()`："Removed. Mount a native or PTC tool executor instead."），
  新增 `dsh-tool-executor-native` / `dsh-tool-executor-ptc`；PTC 现在 = **挂载 ptc 执行器**（base patch 里该行默认 `disabled: true`）。
  旧文档写"`config.mode: 'ptc'`"是**错的**——写下它就是一个硬配置错误。
- **守卫语义的措辞与实现位置变了**：字面 "no guard can force-allow" 已不存在；契约原文改为
  "Because guards have no allow result, listener ordering cannot turn a denial back into permission"，方法 `guardReason` → `checkGuards`，
  位置在 `waterfall('tools/pre-execute')` 之后。**结论不变**（守卫只能加拒绝）。PTC 子调用仍经过
  `ToolExecutionPipeline.prepare/dispatch/complete`（旧名 `prepareScheduledExecution`/`prepareExecution` 已删）。
- 其余契约**未变**（逐条复核）：`ApprovalOutcome` 四词、`workspaceChanges` 的 `summary`/`diff` 与事件、
  `SpawnTeammateRequest` 六字段、`commands` 与 `CommandResult`、cordis 4.1.0 的 `provide(name,value,check)` 语义。

### 修复 · peer 范围的真实缺口（0.2.2 正式版会被拒）

此前只把 `dsh-agent` 扩到 `<0.2.3-0`；`dsh-tools` / `dsh-llm` / `dsh-subagent` / `dsh-subprocess` 仍是 `<0.2.2`——
它们能接受 `0.2.2-rc.1`（预发布排序在正式版之前），但会在 **0.2.2 正式版**上被宿主门禁拒绝。现已全部改为
`>=0.2.0-rc.1 <0.2.3-0`；`cordis` 由 `~4.0.4` 改为 `^4.0.4`（rc.1 实际是 4.1.0，旧声明是假的，虽然宿主不强制）。

### 验证

- 在 **0.2.2-rc.1**（隔离安装，581 包）上：build / typecheck / `test-all --quiet` 全部 exit 0（16/16 包）；
  `E2E GREEN` 且 **15/15 插件挂载**，日志无 `skipping` / `incompatible`。
- semver 真值表（`includePrerelease`）：`0.2.1-rc.2` ✓、`0.2.2-rc.1` ✓、`0.2.2` ✓、`0.2.3-rc.1` ✗。## [0.6.2] — 2026-11-06

### 新增 · 门禁 quiet 模式与更可诊断的失败输出

`scripts/verify.sh --quiet` 与 `scripts/test-all.sh --quiet`：每阶段一行、失败时只打失败行（不再打上千行通过用例）。
门禁命令改为 `bash scripts/verify.sh --quiet`（`lint` 换成 `bash scripts/typecheck-all.sh`——`npm run lint` 在本仓库并不存在）。

顺带修掉三处会让失败**无法诊断**的自伤：

- stage 失败原本打印 `tail -40`，而真正失败的包在**头部**，被后面通过的包挤掉；
- 诊断代码里的 `printf "$output" | head` 会让 `printf` 收到 SIGPIPE，`pipefail` 把退出码改写成 **141**，把真实失败吃掉；
- `verify.sh --quiet` 没有把 `--quiet` 传给 `test-all.sh`，后者仍打上千行。

### 修复 · eng-core 的"孙进程不残留"用例只在全量并发时失败

它数的是**全机的 `sleep 60`**，而套件里其它超时用例也会 spawn 同名进程，于是全量跑时数到别人的进程。改为孙进程自带 marker、只数自己，并用有界轮询等待回收；**最终仍要求 0 残留**（不是放宽断言）。

### 新增 · `shellAllow`：strict 下区分受评审脚本与任意代码

`shellPolicy: 'strict'` 原本会连仓库自己的 `bash scripts/verify.sh` 一起拒掉（于是只能把门禁关掉）。新增**宿主键** `shellAllow`（glob 列表）：命中则放行，`python3 -c` / `node -e` 这类内联解释器仍**拒绝**；命令含 `..` 永不匹配。项目级不可覆盖（否则等于自我豁免）。5 条回归测试。

### 验证

- `bash scripts/verify.sh --quiet`：全绿（16 个包 + 跨包集成 + 工具自检）。## [0.6.1] — 2026-11-05

### 修复 · shell 分析器把 heredoc 正文与比较运算符当成重定向

真实使用中撞了两次：一条 `git commit -F -`（提交信息里有"apiVersion 大于等于 1"）被拒，理由是
"shell 命令要写等号，不在规格声明的文件边界内"——分析器把大于号当重定向、把紧随的等号当成目标文件；
heredoc 正文里的"大于号加文件名"也会被当作写盘。

- **扫描前剥离 heredoc 正文**（`stripHeredocs`）：正文是**数据**，不是 shell 语法。保留开标记那一行，
  因为真实重定向常写在它前面（例如 cat 重定向到文件的同时挂 heredoc）；未终止的 heredoc 直接丢弃剩余部分——
  它后面的内容同样不能再被当作可信的 shell 语法。
- **重定向目标不能以等号开头**：比较运算符里的等号是运算符的尾巴，不是文件名。
- 两处正则与分词都改为读取剥离后的文本（否则总有一条仍在扫描正文）。
- **不放松**：带引号的文本照旧不算，文件描述符复制仍不算文件，与号大于仍被检出，四种真实重定向写法逐条有断言。

新增 8 条回归测试（`packages/dsh-spec-gate/test/shell.test.ts`），其中第一条就是这个 bug 本身。

### 验证

- `bash scripts/verify.sh`：**1108 测试 / 1107 通过 / 0 失败 / 1 如实跳过**，OPS SELFTEST GREEN。

### 新增 · 测试命令识别覆盖主流语言（表驱动），脚手架同步

`doctor` 的"质量门禁里有没有测试类命令"此前是一段手写正则，**PHP 整块被漏掉**（`phpunit`/`vendor/bin/phpunit`/`pest`/
`php artisan test`/`composer test` 全不识别），于是健康的 PHP 仓库会被提示"没有一条能认出是测试"。

- 改成**冻结的表**（`dsh-eng-core/src/test-commands.ts`，52 行 / 127 个示例）：JS/TS、Python、Go、Rust、JVM、.NET、
  C/C++、**PHP**、Ruby、Elixir/Erlang、Swift/Apple、Zig/Nim/Lua/Perl/Shell、Haskell、以及 `make test|check|verify` 与
  `bash|sh *test*.sh` 这类包装器。
- 匹配规则写在模块注释里：按**命令词边界**锚定（`^(?:pattern)(?=\s|$)`）、大小写不敏感；跳过 `NAME=value`、`env/sudo/time/command/exec/nohup`、
  `npx/pnpx/bunx`、`pnpm|yarn exec|dlx`、`bun x`、`bundle exec`、`poetry|pipenv run` 等前缀；路径归约为 basename
  （`./`、`vendor/bin/`、`bin/`、`node_modules/.bin`、绝对路径）；工具名之后的参数忽略；`echo pytest`、`grep phpunit`、
  `cat jest.config.js` 这类**含词但不执行**的命令不识别；首行命中即止。
- `doctor` 的 detail 现在**点名生态与工具**（`识别为 PHP / phpunit、Rust / cargo…`），比"1 条测试命令"有用得多；
  严重度语义不变：命令列表为空才是 `required`，"有命令但认不出"仍是建议级。
- **脚手架同步**：`scripts/project-config.sh` 的 `detect()` 按清单文件给出建议命令，覆盖 composer.json→`vendor/bin/phpunit`、
  Gemfile→`bundle exec rspec`、mix.exs→`mix test`、Package.swift→`swift test`、gradle→`./gradlew test`、pom.xml→`mvn test`、
  Cargo.toml→`cargo test`、go.mod→`go test ./...`、pyproject/tox→`pytest`、package.json→`npm test`、CMakeLists→`ctest`、
  `*.csproj/*.sln`→`dotnet test`、Makefile→`make test`；`--test/--lint` 仍优先。新增 **`--print`**：只打印
  `kind=/test=/lint=`、**不写任何文件**（检测不出时返回 3）。
- **防漂移**：新测试用 16 个清单夹具跑 `--print`，断言脚手架给出的命令**恰好被识别器认出、且生态/工具一致**，
  同时断言没有写 `.dsh/`、重复运行结果相同。两个列表从此不能各自漂移。

### 已知未覆盖（明确报告）

- `scan.ts` 的 `suggestCommands`（**第三份**清单→命令列表，用于 `spec_bootstrap` 的建议）尚未同步这批清单文件——
  它有自己的测试钉着，本轮未动；
- 纯文本匹配无法区分 `phpunit --version` 与真正跑测试（参数被忽略）；
- `sudo -u deploy phpunit`、带引号的 `xcodebuild` destination、`make -C dir test` **刻意不匹配**（保守：宁可漏认，不可误认）。

### 验证

- `bash scripts/verify.sh`：**1090 测试 / 1089 通过 / 0 失败 / 1 如实跳过**（含 OPS SELFTEST GREEN）。
- 手工抽检：`vendor/bin/phpunit` → `PHP / phpunit`、`php artisan test` → `PHP / artisan`、`pest` → `PHP / pest`、
  `composer test` → `PHP / composer`；而 `php -l`、`echo pytest`、`grep phpunit` **不识别** ✓。## [0.6.0] — 2026-11-03

### 修复 · 知识库索引新鲜度可复现（一致性总览的最后一个盲区）

一致性总览此前只能读索引 manifest **自述**的陈旧标记，因为真正的计算在 `dsh-knowledge-base`（`eng-core` 不能依赖它，会成环），
而索引指纹是在**排除 `.dsh/kb`** 之后算的——读者用自己的排除集去比会**永久假 stale**，比"不知道"更糟。

- 新增 `dsh-eng-core/src/fingerprint.ts`：`fingerprintWithExcludes(cwd, {paths})`（git pathspec + `-uall`）、
  `sameFingerprint(a,b)`（只比六个字段）、`changedPathsWithExcludes()`（**点名**哪些文件变了）。`gitFingerprint` 一字未改。
- **产物声明怎么比较它**：`.dsh/kb/manifest.json` 的 `fingerprint` 增加 `algorithm: 'git-status-v1'` 与 `excludes: ['.dsh/kb']`；
  `indexFingerprint`/`stalenessOf` 仍从 `dist/index-store.js` 导出（`scripts/kb.mjs` 不变），但**只是 core 的薄转发**——全仓一份比较逻辑。
- **总览据此复算**：声明齐全 → `fresh` / `stale`（并列出改动的文件）；缺声明（旧索引）→ **`unknown` + 盲区行"旧索引未声明算法与排除集，无法复算"**，
  **绝不 `fresh`**；算法未知 / 排除集不可用 / 非 git 仓库同样 `unknown`。
- 一条测试专门证明读者**按声明在算**：把 `excludes` 手改成 `[]`，结论必须随之改变（这正是之前会产生"永久假 stale"的地方）；
  另有测试断言 `kb_status`、`scripts/kb.mjs`、一致性总览三处结论一致。

### 验证

- `bash scripts/verify.sh`：**1082 测试 / 1081 通过 / 0 失败 / 1 如实跳过**（含 OPS SELFTEST GREEN）。
- 包内计数：eng-core 173→179、knowledge-base 52→59。

### 新增 · 影子模式推广到 `standards-gate`（含一条硬规矩），`impact-gate` 明确不适用

- **`dsh-standards-gate`**：规则级 `mode: observe|enforce` 放在仓库自己的 `.dsh/standards.json` 的 `rules` 映射里
  （与阈值同文件、同信任根；缺省 `enforce`；未知规则名/未知 mode/无对应阈值的 mode 都是配置问题并保持 enforce）。
  规则 = 度量 id（`maxFileLines`/`maxFunctionLines`/`maxDepth`/`maxIfBlockLines`/`maxParams`/`maxExports`/`layer`/`cycle`），
  每条恰好判定一次，统一走 core 的 `applyRuleModes`；记录 `observations`、报告 `影子（observe）…` 段与切换下一步。
- **硬规矩（新）**：**影子测量永远不得写入基线（棘轮）**。规范门禁有只收紧的基线，若观察也参与写入，
  "观察一天"就会改变明天的裁决。两条写路径都只吃 enforce 规则——`accept` 冻结基线、自动收紧按 `rule|path|label` 修剪；
  并且**影子的"新增"与"恶化"都排除**（第一版只判断新增，被测试抓到）。影子测量保留在 `observations` 与度量明细工件里，门禁不回读。
- **`dsh-impact-gate` 不适用（结论，非遗漏）**：它不写任何 `GateRecord`，输出是风险分类 + 选中测试命令，阈值是 core 里的代码常量，
  也没有门禁消费 `risk`——造 `mode` 等于凭空发明规则条目。用两条"decision record"测试 + README 段落钉住这个判断。
- 顺带修正医生 `gate.observe` 的修复文案：此前只说"重跑 `quality_gate_run`"，现在点名**两个**门禁
  （`quality_gate_run` / `standards_check`），因为 observe 记录来自两者。

### 验证

- `bash scripts/verify.sh`：**1011 测试 / 1010 通过 / 0 失败 / 1 如实跳过**（含 OPS SELFTEST GREEN）。
- 包内计数：`dsh-standards-gate` 24→35、`dsh-impact-gate` 60→62。## [0.5.0] — 2026-11-02

### 文档 · 「上下文不是授权」写成硬规矩 + 被否决的设计清单

- `ARCHITECTURE §5.23`：把参考设计那句 "bypasses the gate and grants no new authority" 提升为**全局硬规矩**，
  并列出四类上下文（知识库片段 / IM 消息与点击 / 引用的文档 / 子代理产出）各自"可以影响什么、永远不能做什么"，
  以及**今天靠哪五条机制成立**（授权强度、证据完整性、一次性 token、信任根封闭、撤销与取代）——
  同时诚实标注哪些只是"提示级"（回答必须带引用这类要求，机械保证只有"命中必带 `path:from-to`"）。
- 新增 `docs/REJECTED-DESIGNS.md`：把散落各处的"我们刻意不做的事"收拢成一份**可引用**的清单（执行面 / 授权面 / 检索面 / 交付面 / 流程面），
  每条都写"否决什么 / 理由 / **什么条件下可以重新考虑**"——设计不是信仰，前提变了就该重新评估。

### 新增 · 注意力一等化（`Attention`）与"暂停只顺延"

- **派生而非第三真值源**：一个问题 = 台账 `ask` 行且 token 无决定行；只有无法派生的（`whyYou`、`superseded`/`withdrawn`、暂停区间）
  落盘到 `.dsh/interaction/attention.jsonl`。**回答仍只来自一次性 token + 台账**。
- **`whyYou` 两值**：`decision-required` / `result-usable`（未知默认前者；第三值被拒绝）。
- **`stale` 读时计算并给理由**（策略版本变了 / 等得太久（默认 24h）/ mission 已结束），**仍列出并打标记**，绝不静默隐藏。
- **取代与撤回**：mission 交付或授权撤回 → 每个未决问题**恰好一条** `superseded`；**迟到答案一律拒绝**（`refused:superseded`
  / `refused:withdrawn`）且**不写任何决定**——否则"当时的问题"可能几小时后被点成批准。
- **暂停只顺延**：`deadlineAt = askedAt + window + pausedMs`（精确相等），等待重新武装而非过期，超时文案写明"延长了 Nms"；
  恢复后从顺延后的截止继续。`suite_status` / `interaction_status` 保持只读（不扫单），所以已结束 mission 的旧问题在被下一次提问扫到前
  会显示为 `stale(mission-ended)`。
- **`suite_status` 只回答三个问题**（需要我做什么 / 系统健康 / 历史），并钉住不变量：计数等于列表长度、健康时一行、
  截断说明隐藏数量、一次探测失败不算问题、读不出来要写"未知（读取失败，不是没有）"。

### 修复 · 注册表计时器与通道超时的竞态（既有问题）

通道侧会在截止时间前 1ms 记"等待回答超时"，而注册表自己的计时器可能与它同时触发，导致 `problems()` 偶发为空。
现在注册表计时器在截止后 **5ms** 才触发（`TIMEOUT_GRACE_MS`），让通道记录先落定。

### 验证

- `bash scripts/verify.sh`：**998 测试 / 997 通过 / 0 失败 / 1 如实跳过**（含 OPS SELFTEST GREEN）。
- 包内计数：`dsh-interaction-gate` 42→53、`dsh-suite-doctor` 41→47。


### 新增 · 提问的持久化 outbox（提问不再随进程消失）

此前"要人拍板"是内联发送并等待：进程死掉/宿主重启/渠道抖动发生在"决定要问"与"卡片离开进程"之间时，问题**无声消失**，
门禁只看到"没有答案"。现在 `.dsh/interaction/outbox.jsonl` 先把**意图**落盘，再发卡；之后每次状态变化追加一行，读取时同 id 最后一行胜出。

- **先 intent 后网络**；**撕裂末行被容忍并计数**（"0 行" ≠ "读不出来"）。
- **内容寻址 id**（`channel+chatId+questionId`）：重放同一问题得到同一 id，**绝不会多问一次**。
- **同一会话保序**：后一条等前一条落定或连续失败到上限（坏问题不会永久堵住会话，转而成为医生里的系统问题）。
- **推迟 ≠ 失败**：无槽位/暂停/渠道临时不可用记 `deferred`，不增 `attempts`；只有真实发送失败才退避（5s 起翻倍至 300s）。
- **永久失败 → `dropped` + 原因，只记一次，永不再入队**。
- **重放是机会式的**（装配时 + 下次提问前），**空闲会话不会自己重试**——这是边界，明确写出而不是隐藏。
- **outbox 行永远不是答案**：重放 token 已过期/已消费的提问只记 `timeout`/`dropped`，**既不重问也不放行**。
- `interaction_status` 新增 outbox 段：各状态计数、`behind` 数量、最老未落定记录的年龄；连续失败 3 次进 `problems()`。

### 验证

- `bash scripts/verify.sh`：**981 测试 / 980 通过 / 0 失败 / 1 如实跳过**（含 OPS SELFTEST GREEN）。
- 包内计数：`dsh-interaction-gate` 30→41。


### 新增 · 门禁规则影子模式（`observe`）：先测量，再收紧

规则可带 `mode: 'observe' | 'enforce'`（**默认 `enforce`**，既有行为逐字节不变）。`observe` 下规则**照跑、结论照记**，
但**不计入**门禁裁决：

- 记录：`gates/*.json` 的 `observations: [{rule, mode:'observe', would, reason}]`（按规则 id 排序；无 observe 规则时不写该字段，
  旧记录照常渲染）；影子结果行渲染为 `[影子 would=…]`，永不显示成 PASS/FAIL/BLOCK。
- 报告专段：`影子（observe）：本会拦下 N 条 …` + 每规则一行 + 切换前的下一步；未知 `mode` 报"配置问题"并保持 `enforce`。
- **不削弱强制裁决**：强制 BLOCK + 影子通过 = BLOCK，且只点名强制规则。
- 医生新增 `gate.observe`（**建议级，永不是阻塞项**）：读最近 20 个 mission，汇总"本会拦下"总数、按规则分组与连续零差异次数，
  建议"同一规则连续 5 次零差异后再切 enforce"。
- 跨包细节：**影子预算行不写进 `results`**，因为 `spec-gate` 的 plan ledger 由 `gate.state` + 结果 id 推导"预算已验证"，
  未执行的预算不能读成已验证。
- 刻意不做：`contract_check` 暂无 `mode`；**规格里声明的预算不能自带 `mode`**（规格是模型可写的，会变成自我豁免）；
  无法测量的 observe 预算仍**拒绝**。

### 修复 · 一条超时用例的假失败（flake）

`interaction-gate` 的"超时记拒绝"用例用 `timeoutMs: 60`，而通道会把超时夹到 1s 下限；重负载下发送侧预检可能先输掉这场赛跑，
于是报 `send-failed` 而不是断言的 `timeout`。**断言不改**（仍然精确要求 `refused:timeout`），只把该用例的截止时间提到 3000ms
给出余量；连续 5 次全绿，之后的全量 verify 也不再出现。它此前会伪装成别人改动的失败，这类 flake 必须钉死。

### 验证

- `bash scripts/verify.sh`：**969 测试 / 968 通过 / 0 失败 / 1 如实跳过**（含 OPS SELFTEST GREEN）。
- 包内计数：eng-core 119→127、quality-gate 81→92、suite-doctor 35→41。


### 新增 · Mandate v2：准入记录 + 策略版本 + 恢复前重校验

补上"授权前史"：`spec_approve` 现在写一条**不可变**的授权记录（强度 / 范围 / 策略版本 / 批准人 / 时间），
外加 write-once 的 `missions/<id>/policy-fingerprint.json`（批准时刻的信任根逐文件摘要）。

- **强度是算出来的**：子代理一律 `inferred`（即使在白名单里）；配了白名单 ⇒ 只有名单内的人算 `explicit`（IM 途径同样适用）；
  没配白名单 ⇒ 仅本地/终端来源且非子代理算 `explicit`，未知来源按远端处理；`approval: auto` 只有**没有**白名单时才算 `explicit`
  （该取值已在后续版本移除，见「未发布」的"移除 approval: auto"；历史记录仍按此规则读取）。
  白名单以只读方式取自信任根 `.dsh/role-guard.json`（`approvers`/`allowlist`）与交互层的 `approversFile`。
- **`inferred` 今天失败关闭**：被记录并被点名，但不满足强制门禁——需要"已批准规格"的写操作仍被拒绝，理由点名 `inferred`。
- **不可变**：再次批准不覆盖旧记录；**要更宽的范围必须开新 mission**（会被拒绝并说明）。
- **只有人的 stop 撤销它**：新增 `orchestrate({ action: 'stop' })` 记录 `withdrawn`；`mission_complete` 不撤销任何东西。
- **恢复前重校验**：`orchestrate({ action: 'unblock' })` 校验策略版本 / 批准人仍在名单 / 未撤销 / 记录未损坏，不通过则
  **失败关闭**（仍 blocked，写 `result:"refused"` 台账行）。因记录不可变，**策略漂移的修复办法是新建 mission 重新送审**
  （拒绝信息与医生建议都这么说）。
- **可见性**：医生新增 `mandate.policy` 检查（在飞 mission 的策略版本不一致 = 必需级缺口，列出 ≤5 个 mission 与改动的信任根文件）；
  `legacy`（本机制引入前批准的 mission）按 `explicit` 兼容处理，并在报告里作为**事实**陈述。

### 验证

- `bash scripts/verify.sh`：**944 测试 / 943 通过 / 0 失败 / 1 如实跳过**（含 OPS SELFTEST GREEN）。
- `scripts/e2e-mission.sh`：**E2E GREEN，15/15 插件**，且真机会话里确认 mandate 已落盘
  （`strength: explicit`、`scope.paths` 来自规格、`policyVersion` 为空信任根的既定值）。## [0.4.0] — 2026-10-30

### 新增 · IM 交互通道（可选，基于 `dsh-chat-interaction` v0.3.0）

规格送审、部署 go/no-go、上线后验证这些"要人拍板"的环节，现在可以在**飞书/企微**里回答，
前提是宿主挂了 `dsh-chat-interaction` 且它暴露 `chatInteraction.api`（`apiVersion >= 1`）。

- **挂载条件**：`api.apiVersion >= 1`；服务缺席、版本过旧、对象不完整或访问抛错 = 没有 IM 通道，`apply` 照常完成。
- **`im.channel`（宿主键）三档**：`auto`（默认：有则用、无则本地）/ `off`（**永不触碰**该服务，逐字节等于旧行为）/
  `required`（必须存在，缺席时在 apply 阶段明确拒绝并给出安装指引）。
- **只做路由**：连接/去重/卡片/等待/按钮一次性 token 由官方插件负责；本套件保留**自己的问题身份**（`q-<128bit>` 台账 token），
  一次回答只消费一次——重放的点击或重复回答得到 `unknown-token`。
- **失败关闭**：`timeout` / `aborted` / `send-failed` / `channel-unsupported` / `internal` 映射为
  `timeout`/`cancelled`/`refused:<原因>` 并写台账；**超时不是同意**，门禁读不到"允许"。出站文本仍走既有脱敏。
- 现状可见：`interaction` 注册表的描述/问题列表会显示 IM 通道是否已挂载、未挂载时为什么——"没配置"是一个**被陈述的事实**，不是空白。

### 验证

- `bash scripts/verify.sh`：**911 测试 / 910 通过 / 0 失败 / 1 如实跳过**（含 OPS SELFTEST GREEN）。
- 说明：IM 通道目前是**用假 `chatInteraction` 做的单元级验证**（注册条件、卡片选项映射、一次性 token、重放拒绝、
  失败关闭、脱敏）；**尚未对真实飞书/企微渠道做端到端验证**（需要凭证与真实会话）。## [0.3.1] — 2026-10-19

### 兼容 · harness 0.2.1-rc.1 / rc.2

- **核实改动**：`rc.1 → rc.2` 为常规 rc 递增（新增 `dsh-client-ui-deepseek-model-label-1017`、`dsh-web-deepseek-api`
  两个 UI/web 包；295 个包版本号前移）。本套件依赖的 7 项契约**全部未变**（逐项复核，见 `docs/VERIFICATION.md`）。
- **验证**：0 类型错误；**903 测试 / 902 通过 / 0 失败 / 1 如实跳过**；**E2E GREEN 且 15/15 插件挂载**（在真机 0.2.1-rc.2 上）。
- **修正文档与实现的漂移**：文档此前写 `>=0.2.0-rc.1 <0.2.1-0`，而 manifest 实际声明 `<0.2.2`——后者更松，
  且在 `includePrerelease` 下会放进**未验证的 `0.2.2-rc.1`**。现统一为 `>=0.2.0-rc.1 <0.2.2-0`：
  接受 0.2.0/0.2.1 两条线（含预发布），拒绝 0.2.2 的任何预发布。历史条目不改写，仅在新记录里标注。## [0.3.0] — 2026-10-12

### 新增 · 项目知识库（`dsh-knowledge-base`，第 15 个插件）

把项目的**需求、决策、交付台账、文档与代码**整理成本地知识库，让 dsh 里的大模型能回答项目相关问题。
设计的核心是把问题拆成两半：**检索必须确定性、可引用**；**回答由模型做，但每个论断都要带引用**。

- **六类来源**：`spec`（`.dsh/specs/*.md`：需求/验收标准/测试设计原文）、`adr`（决策与备选）、
  `trail`（每个 mission **一条摘要** + 每条发布：读 store，不手解 `mission.json`）、`plan`（`.dsh/plan.jsonl`、`releases.jsonl`）、
  `docs`（仓库自己的 markdown）、`code`（源码：文件 + **符号表** + 分块正文）。
- **工具**：`kb_index({force?,only?})`（逐来源文档/块数 + **每个跳过文件的原因** + 指纹；未改动时明说"索引已是最新，未变"且不重写任何文件）、
  `kb_search({query,limit?,kinds?,pathPrefix?,missionId?})`（命中带 `路径:起-止`、片段、分数与**命中原因**）、
  `kb_status()`（覆盖/跳过/新鲜度 + "它是什么不是什么"）。
- **确定性**：分块 id 内容寻址（`docId:from-to`，**无时间戳**）；三个产物原子写且 **manifest 最后写**（提交点），
  `postings.json` 携带它由之构建的 chunks 摘要（不一致即拒绝作答）。未改动仓库两次重建 → `chunks.jsonl`/`postings.json`
  **逐字节相同**，只有 `builtAt` 变（有测试断言）。
- **检索**：ASCII 小写化 + 最小长度；CJK **重叠二元组**；**BM25**（k1=1.2、b=0.75、IDF 标准式）+
  字段加权折进词频（标题 3 / 符号 2 / 正文 1）+ **精确 ID 加成**（点名 `AC-003`/`R-7`/`ADR-0002`/`GATE-…` 能命中，
  且优先返回**定义处**而不是台账里的清单行）。
- **fail-closed**：无索引 → 拒绝并点名 `kb_index`；索引相对当前 git 指纹**陈旧** → 报告开头告警（"可能漏掉最近的改动"）而不是默默回答；
  跳过的文件（二进制/超大/不可读/语言不支持）逐个列名；**不做**嵌入/向量库/网络/模型调用，也不索引审计行与 git 历史。
- **索引是运行时产物**（`.dsh/kb/`）：医生与脚手架都已把它纳入"必须被 git 忽略"的清单——否则每次重建索引都会弄脏工作区，
  交付时的 `requireCleanTree` 会报指纹不一致。

### 修复 · 索引把自己判成过期（`dsh-knowledge-base`，真机抓出）

建索引会写出 `.dsh/kb/`；在一个 `.gitignore` 早于该目录的仓库里这就是未跟踪改动，于是**指纹在"建"与"比"之间变了**，
`kb_search` 会对它刚建好的索引告警（真机报告是自相矛盾的"工作区改动数从 0 变成 0"）。根因是 `gitFingerprint` 的
`excludePaths` **只过滤 `changedFiles`**（`dirty` 与无 pathspec 的 `git diff HEAD` 摘要不受影响），而它在 7 个包里有 21 处调用，
改它不 additive；因此排除放在本包自己的 `indexFingerprint(cwd, indexDir)` 里，交给 git 的 pathspec
（`:(top,exclude,literal)<dir>`，且必须 `-uall`——否则未跟踪目录被折叠成一行 `?? .dsh/`，产物又从父目录溜回来）。
四条回归测试，每条在旧行为上失败；除新鲜度那两行外工具输出逐字节不变。

### 修复 · 覆盖范围也是索引身份（`dsh-knowledge-base`）

同一类问题的第二个实例：构建只比较"内容字节 + 指纹"，于是**请求的范围**与 manifest 记录不一致时（例如先全量、再
`only:['docs']`、再全量），排除的来源恰好没有文档的话就报 `unchanged` 且不写盘——"对局部索引发起的全量请求"静默保持局部，
而 `kb_status` 一边说 `spec：**不在本次索引里**` 一边说 `文档/块：13 篇 / 13 块`。`ChangeKind` 新增 **`coverage`**，
优先级显式定义并断言：`created > coverage > content > postings > forced > fingerprint > unchanged`；
`artifactsWritten` 区分"范围变了且文档真的动了"与"范围变了但没有文档动"（只改写 manifest）。
`kb_status` 现在**从产物读覆盖范围**：某来源在磁盘上有 chunks 而 manifest 无记录时，明确写"manifest 与产物不一致，以产物为准"并给出重跑 `kb_index`。
七条测试（六条在修复前失败）。

### 新增 · 人/CI 入口与 `/kb` 命令

- **`bash scripts/kb.sh index|search|status [<repo>]`**：与插件共用同一份实现（建索引/加载/打分都从包内模块导入，
  不复制逻辑），真机在两个真实仓库上跑过（本仓库 468 文档 / 2 794 块；`golang/im` 含 spec/trail 来源）；
- **`/kb index|search|status|help`**：官方 `dsh-commands` 的**人类命令**（直接对 agent 执行、**不产生模型消息、不花 token**）。
  只通过 `ctx.get('commands')` 注册（**不加进 `inject`**，宿主没装该插件时本插件照常加载）；渲染抽到共享的 `report.ts`，
  且命令调用与工具**完全相同**的操作——有测试断言"命令输出与工具输出逐字节相同"。

### 运维

- 运行时忽略规则补齐到**你的其他真实仓库**：扫描所有带 `.dsh/` 台账的工作区，发现 `deepseek/dsh-memory` 缺
  `.dsh/missions`、`.dsh/state`、`.dsh/specs` **与新的 `.dsh/kb`**——同一个坑晚了一个目录（未忽略的台账会让每次门禁都弄脏工作区，
  交付时 `requireCleanTree` 报两个不同指纹）。已补齐并逐个 `git check-ignore` 确认；配置类文件仍被跟踪（信任根）。

### 验证

- `bash scripts/verify.sh`：**903 测试 / 902 通过 / 0 失败 / 1 如实跳过**（含 OPS SELFTEST GREEN）。
- `scripts/e2e-mission.sh`：**E2E GREEN，15/15 插件**挂载并跑完一条真实 mission。
- 真机验收：`golang/im` 上"改一个被跟踪但未被索引的文件 → 检索报陈旧 → 非 force 重跑 index → 警告消失"这条用户路径逐步验过。

### 已知边界（明确留下，未修）

- 记录的覆盖范围只比较**来源 id**：项目配置删掉一个**本来没匹配到文件**的 glob 仍报 `unchanged`；
- 由 `only` 排除的来源，提示文案仍是既有的 `已在配置里停用（enabled=false）`；
- `/kb` 目前只有单元测试层证据（命令文本与工具文本逐字节一致、注册与降级行为），**尚未在 nvim-tui 里真敲过**。

### 修复

- `scripts/e2e-mission.sh` 的成功文案从 `SUITE` 计数派生（此前硬编码"the fourteen plugins"，加了第 15 个插件后就与实际不符——
  挂载断言一直是动态的，只有这句文案漂移了）。

### 验证

- `bash scripts/verify.sh`：**881 测试 / 880 通过 / 0 失败 / 1 如实跳过**（含 OPS SELFTEST GREEN）。
- `scripts/e2e-mission.sh`：**E2E GREEN**，**15/15** 插件挂载并跑完一条 mission。## [0.2.3] — 2026-09-30

### 新增 · 交付度量（`orchestrate({ action: 'metrics' })`）

没有任何东西回答"交付到底怎么样"，而台账里其实什么都有。现在一次调用给出：

- **lead time**（创建 → 首个回执）与**审批等待**（创建 → 规格审批）：中位数 + p90，**写明分位方法**（linear interpolation, R-7），每行都带**样本量**（n=1 标"单样本"，n=0 说"没有数据：<原因>"）；
- **门禁失败率**：交付前最后一次门禁 ≠ PASS（WARN 也算），BLOCK 原因**按 source 归组**；"交付前完全没有门禁记录"单独计数，**不冒充 PASS、不缩小分母**；
- **部署失败率与回滚**：按环境配对（同一失败的回滚只算一次，失败率永不 >100%），无部署台账时明说"无部署台账"而不是报 0；
- **在飞**（无回执的 mission，最老在前，截断会报告）与**最近发布**；
- 缺口（台账缺失 / JSONL 末行撕裂 / 未知 state）一律降级为**有名字的缺口**，绝不变成看起来像测量值的 0。只读、不写任何文件；宿主级配置 `metrics.windowDays`（默认 90 天，被排除的数量会报告）。

### 修复 · 真机验证抓出的两个 bug（`dsh-impact-gate`）

- **无变更的轮次会静默复用上一轮的记录**：服务只在"有变更的轮"追加 `workspace/changes` 记录，于是同一会话里的后一次分析会把第 1 轮的改动逐字当成第 3 轮的。现在记录被使用后**标记已消费**，遇到已消费的最新记录就**回退 git 并说明原因**（"不用旧记录冒充本轮"）；新记录到达后照常使用。
- **同秒两次分析写同一个工件**：`stamp()` 是秒级，第二次分析覆盖第一次的 `impact/<stamp>.json`，而**两条证据行都指向那一个路径**。现在工件名唯一化，并有断言要求两条证据行指向**不同**工件。

### 修复 · 自检的两个假警报（`doctor`）

- `make test` 这类**包装命令**不被认作测试命令（旧启发式只认工具链二进制）→ 已扩到 make/gradle/dotnet/脚本包装；且"有命令但认不出是测试"降级为**建议**，"命令列表为空"才是必需缺口；
- **非 git 工作区**被要求补 `.gitignore` 运行时规则——那条规则在那里**不适用**（没有指纹就没有 `requireCleanTree` 冲突），现在如实写"不适用"并说明失去指纹保护，而不是当成阻塞项。

### 验证 · 官方 `workspaceChanges` 采纳路径真机跑通

在隔离安装的 **0.2.0-rc.2**（289 包，含 `dsh-workspace-changes`）上，用官方 **SDK stdio profile + 脚本化 JSON-RPC 客户端**跑出真实多轮：报告给出
`变更来源：workspaceChanges（会话 … 第 1 轮，事件 seq=46）`，工件 `added=[[1,1],[6,9]], removed=1` 与 `git diff -U0`（numstat `5 1`）**逐语义一致**，
`changeSource` 块（turn/granularity/limits/crossCheck）落盘，交叉核对**确实触发**（一致变体）；固化为 `changeSource: 'git'` 时，已挂载的服务**完全不被使用**。

### 运维

- 两个真实 Go 仓库补齐必填门禁配置：`golang/im`（运行时忽略 + 必填证据类型；其 Makefile 早已把 Go 缓存指到仓库内）、
  `golang/spider`（不是 git 仓库；门禁用 `env GOCACHE=<绝对路径> go test/vet`——沙箱会拒绝 Go 默认缓存，已当场验证退出码 0）。

### 验证

- `bash scripts/verify.sh`：**850 测试 / 849 通过 / 0 失败 / 1 如实跳过**（含 OPS SELFTEST GREEN）。
- `scripts/e2e-mission.sh`：**E2E GREEN**，14/14 插件。## [0.2.2] — 2026-09-30

**已在 harness `0.2.0-rc.2` 上完成全量验证：零代码改动。** 这一版是"验证 + 文档"的发布，理由值得写清楚：
同一 0.2.0 线的 peer 范围 `>=0.2.0-rc.1 <0.2.1-0` **本来就匹配 rc.2**（同时匹配 0.2.0 正式版），
所以宿主升 rc 不需要重发插件——这是放弃精确锁版换来的，也应当被记录成一次"无需改动"的证据。

### 验证

- 15 个包在 rc.2 上类型编译 **0 错误**；`bash scripts/verify.sh` **830 测试 / 829 通过 / 0 失败 / 1 如实跳过**
  （含 OPS SELFTEST GREEN）；`scripts/e2e-mission.sh` 在**真机安装的 rc.2** 上 **E2E GREEN**，14/14 插件挂载并跑完一条 mission。
- 依赖的契约逐条复核（非假设）：`ApprovalOutcome` 仍四个字符串；"每个生产者声明自己的 kind、无 `plugin` 兜底"仍在；
  单调守卫语义（"no guard can force-allow"）仍在；`run_code` 仍由 `dsh-tools` 的 `config.mode` 门控（默认 `native`）；
  PTC 仍走 `prepareScheduledExecution → prepareExecution`（我们的守卫仍在链上）。

### 文档 · 官方能力缺席时的行为

- **实测降级**：真机 profile 是 **250 包的基础安装**，不含 `dsh-workspace-changes` / `dsh-experimental-agent-team` /
  `dsh-experimental-auto-review` / `dsh-ptc-runtime(-node)` / `dsh-workflow-ptc`（完整安装为 289 包）。
  两个新集成按设计显式退化并说明原因：`impact_analyze` 报
  `变更来源：git（回退：宿主没有挂载 workspaceChanges 服务…）`，`role-guard` 记 `agentTeams=absent`；
  不报错、不静默改变语义。
- `docs/VERIFICATION.md` 基线 → rc.2，并新增本次适配记录（含上面的实测数据与 250/289 对比）；
- `UPGRADE §1.8` 说明"升到 rc.2 不需要改任何声明"，以及**官方能力是可选包**——要用需显式装进 profile
  （`dsh-base` 的 patch 声明了 PTC 两行，但缺包不会自动补）。## [0.2.1] — 2026-09-29

### 兼容与组合（官方 0.2.0 能力的采纳边界）

- **采纳**：`impact-gate` 的变更事实改用官方 `workspaceChanges`（`changeSource: 'auto' | 'workspaceChanges' | 'git'`，宿主键）。
  语义是**按轮**的：靠 `workspace/changes` 事件的 `seq` 定位、无变更的轮不产生事件、记录随会话消失。输出与工件**处处标注来源**
  （`workspaceChanges（会话 … 第 N 轮）` / `git` / `git（回退：<原因>）`）；不可用一律回退 git 并说明原因；
  与 `git diff <base>` 不一致时打印 ⚠️ 交叉核对（报告，不作为裁决）；二进制/超大文件只有路径与计数、重命名的旧路径
  无法从该服务恢复——都作为**明写的限制**而不是补出来的假数据。
- **互补（官方 spawn 对我们不可用，实测）**：官方 Agent Teams 的 `SpawnTeammateRequest` 只有
  `{name,description,prompt,context,provider,signal}`，无法表达 persona 影子段 / 工具白名单 / 模型路由 / 深度上限；
  而每个可加载角色都必须有 persona ⇒ 官方路径表达不了任何角色的策略。`role-guard` 因此**点名拒绝** `dispatch: 'team'`、
  回落自研 `subagents` 路径，并把官方创建出的 teammate 记为 **ungoverned**（`.dsh/state/teammates/<id>.json`）——
  刻意**不**声称"已阻止"：工具守卫只覆盖模型面的 `spawn_teammate`，插件直接调服务即可绕过。新增宿主键
  `composeWithAgentTeams: 'auto' | 'off'`（`off` 逐字段等于旧行为）。
- **不采纳**：官方 `auto-review` 不得接管授权。代码级核实它只返回 `deny` / `ask` / `cancel`，**从不 `allow`**；
  我们的强制拦截又是**单调守卫**（"任何守卫都可以拒绝，但没有任何守卫能强制放行"）。挂上它的后果是更严 + 更多问人 +
  更多 LLM 调用，不是绕过门禁——但它仍**不是**授权依据。
- **PTC 真机验证 + 量化**：`run_code` 只在 `dsh-tools` 的 `config.mode: 'ptc'` 下可见（默认 `native`）。打开后，
  PTC 程序里的 `await tools.write({...})` 被 spec-gate 拒绝（审计留下**子调用自己的两行**，拒绝原文与下一步提示都在），
  文件未被创建，拒绝作为程序错误传回。代价：1 次 `run_code` + 1 个子调用 = 4 行审计——治理预算要预期这个放大系数。
- **文档**：`ARCHITECTURE §5.16`（官方 vs 自研的采纳边界与守卫机制）、`UPGRADE` 的"采纳 / 不采纳"清单。

### 验证

- `bash scripts/verify.sh`：**830 测试 / 829 通过 / 0 失败 / 1 如实跳过**（含 OPS SELFTEST GREEN）。
- `scripts/e2e-mission.sh`：**E2E GREEN**，14/14 插件在 `@deepseek-ai/dsh-*` **0.2.0-rc.1** 上完成一条真实 mission。## [0.2.0] — 2026-09-29

### 兼容基线

声明并验证于 `@deepseek-ai/dsh-*` **0.2.0-rc.1**（cordis `~4.0.4`）；peer 用同一 0.2.0 线的范围
`>=0.2.0-rc.1 <0.2.1-0`。相比 0.1.7-rc.2，本轮**只有 peer 范围必须改**：15 个包零编译错误，审批四词契约、
消息来源 kind 规则、委派策略捕获与 Messages 协议都未变（详见 UPGRADE §1.6）。

### 内容

按 **六阶段（规划 / 实现 / 测试 / 交互 / 交付 / 部署）** 补齐套件：v0.1.0 覆盖了前四段中的三段半，
这一轮把**交互**与**部署**两段补上，并把"还缺什么"做成一个可回答的问题。

### 新增 · 插件（3）

| 插件 | 阶段 | 职责 | 工具 |
|---|---|---|---|
| `dsh-interaction-gate` | 交互 | 统一 ask / notify / progress；**通道可插拔**（IM 插件注册一个 channel 即可）；一次性 token；项目级审批人名单；决定台账；超时 fail-closed | `interaction_ask`、`interaction_notify`、`interaction_progress`、`interaction_status` |
| `dsh-suite-doctor` | 入口 | 一个工具回答"我们在哪、缺什么"：18 项配置/台账检查 + 运行时事实（插件挂载、阶段、待审批、通道能力）；每条发现带下一步命令 | `suite_status` |
| `dsh-deploy-gate` | 部署 | 环境清单 → go/no-go → 人工批准（生产默认要）→ argv 执行 → 上线后验证（有限重试）→ 回滚；部署台账记 revision/审批人/门禁 | `deploy_plan`、`deploy_run`、`deploy_verify`、`deploy_rollback`、`deploy_status` |

### 新增 · 机制

- **自检引擎**（`dsh-eng-core` 的 `checkWorkspace`/`renderDoctor` + `scripts/doctor.sh`）：离线可判定的部分（配置、台账、指纹陷阱、规模）与运行时事实合并成一份报告；**读不到就说 `unknown`，绝不算通过**；每条发现都给确切命令。
- **部署门禁**：编排器新增 `deploy-go` / `deploy-verified` 两种门禁种类（同一来源、最新一条必须 PASS、不早于阶段进入——与规范门禁同一套 fail-closed 规则）。**不进默认流水线**：多数 mission 不部署。
- **台账归档**（`archiveMissions` + `scripts/archive-missions.sh`）：把旧的**已交付** mission 移到 `.dsh/archive/<年-月>/`，写索引，仍可反查；未交付默认不动；只搬不删；目标冲突拒绝合并。
- **粒度忽略规则**：运行时（missions/audit/state/specs、已存在的根级 `*.jsonl`）必须被 git 忽略，配置类文件（`.dsh/*.json`、`roles/`）**不能**——否则 `requireCleanTree` 会把"每次门禁都改动工作区"报成两个不同的 diff 摘要。脚手架会自动补上正确的行，且幂等。
- **部署/交互的配置骨架**：`project-config.sh --interaction on --deploy on`；deploy 骨架默认 `environments: []`（未声明就拒绝部署）。

### 新增 · 测试有效性（P4）

- **变异测试**（`coverage-gate` 的 `mutation_check`）：16 个词法操作符，逐个变异 → 跑测试 → **按字节还原**；
  killed / survived / **run-error** 三分类，run-error 绝不算 killed 也不进分母；得分公式与两个数字一起打印；
  预算与抽样截断时如实标注"部分结果"，绝不分外推。
- **指标预算**（`quality-gate` 的 `budget_check`）：命令耗时或正则提取的数字；绝对上下限 + `maxRegressionPercent`
  对比历史最好值（点名那个值与时间）；首次运行只记录基线并如实说明"还没有数据"。
- **契约冒烟**（`quality-gate` 的 `contract_check`）：逐条断言退出码/stdout/JSON 路径（路径缺失 = 失败，不是跳过）。
- **flaky 隔离计划**（`impact-gate` 的 `flaky_plan`/`flaky_status`）：分类 + 必须有 owner 与到期时间 + 过期升级 +
  "隔离后长期未出现"提醒。
- **非功能预算进规格**：`spec_create`/`spec_amend` 接受 `budgets[]`（p95/包体积/迁移耗时…），
  随规格一起**审批**、渲染进 `## 非功能预算` 表、可关联 `requirementIds`；`spec_amend` 支持整组重声明与
  单条增改（删除作废、编号不复用）；`plan_status`/`spec_status` 显示"已验证/未验证"。
  宿主配置与规格同 id 时**宿主生效但差异被报告**（两个值都写出来）；`requireSpecBudgets`（宿主键，默认关）
  让"声明了却没验证"的预算拦住交付。
- **自检同步**：`suite_status`/`doctor.sh` 新增五项配置检查（变异/预算/契约/flaky/规格预算），未配置时如实说明"可选"。

### 修复

- **辅助裁决不得授权交付**：`budget_check`/`contract_check` 记录门禁时用 `scope.full=false`、不清 `pendingWrites`、
  reason 带前缀——否则"source 撞车 + full=true"能在没跑过宿主命令集的情况下授权交付（P4 实现时发现并固化）。
- `scripts/doctor.mjs` 的参数解析：`--json <path>` 时路径被忽略、结果报的是当前目录（看起来像"目标仓库是空的"）。
- 目录型忽略规则必须用尾斜杠查询，文件则不能带尾斜杠（两个 bug 都是在真实仓库上抓到的，不是测试里）。
- `.dsh/media/` 等只在对应插件被使用后才存在的运行时目录，改为"存在才要求忽略"（避免给每个仓库塞无效规则）。## [0.1.0] — 2026-09-28

首个发布（v0.1.0）：11 个插件 + 1 个共享库，`verify.sh` 全绿、真机 harness 端到端可复现（11 个插件全部挂载）。
每条能力与修复都有对应的回归测试。

### 新增 · 插件（11）

| 插件 | 职责 | 主要工具 |
|---|---|---|
| `dsh-eng-core`（库） | mission 工件、确定性命令执行、git 指纹、审计 JSONL、日志、扫描器、指标、变更影响、审批契约、fake host | — |
| `dsh-role-guard` | 角色文件（persona/模型/工具/技能白名单）、最小权限派发、结构化评审服务 | `team_delegate`、`role_list` |
| `dsh-spec-gate` | 结构化规格 + 人工审批 + 写操作前置拦截 + **需求增改删** + 存量仓库规格接入 | `spec_create`、`spec_approve`、`spec_amend`、`spec_status`、`spec_bootstrap` |
| `dsh-test-design-gate` | 测试设计评审（覆盖度/三类场景/可执行性/悬挂用例） | `test_design_review`、`test_design_template` |
| `dsh-quality-gate` | 宿主配置命令的三态门禁、覆盖范围、写后 lint 回路、收尾阻断 | `quality_gate_run`、`quality_gate_status` |
| `dsh-evidence-gate` | Mission → Evidence → Gate → Receipt、fail-closed 交付清单、伪造检测 | `evidence_record`、`evidence_status`、`mission_complete` |
| `dsh-audit-trail` | 全量工具调用 JSONL、写前快照、按轮次回滚、符号链接与"回滚点后被改"保护 | `audit_report`、`audit_rewind` |
| `dsh-orchestrator` | 阶段流水线、入口/出口门禁、回退、熔断、断点恢复、**按难度选模型**、**阶段自主派发** | `orchestrate` |
| `dsh-standards-gate` | 代码规范门禁：仓库自有阈值、**基线棘轮**、度量明细、只读结构评审 | `standards_check`、`standards_bootstrap`、`standards_review`、`standards_status` |
| `dsh-impact-gate` | 变更影响分析：反向依赖闭包、最小回归测试集、风险分级 | `impact_analyze`、`impact_tests`、`impact_status` |
| `dsh-coverage-gate` | 测试有效性：四种覆盖率格式、**增量覆盖率**、flaky 检测 | `coverage_check`、`flaky_check`、`coverage_status` |
| `dsh-supply-chain-gate` | 密钥扫描（分级 + 脱敏）、新增依赖人工审批、依赖审计 | `secret_scan`、`dependency_audit`、`supply_chain_status` |

### 新增 · 机制

- **审批接缝**：所有"需要人点头"的动作走同一个 `ctx.get('approval').request(...)`；套件侧的规范化
  函数接受"四个字符串"与可选溯源对象，无法识别一律 `unavailable`（fail closed）。理由里可嵌
  ```approval-context``` 块供 IM/卡片渲染字段。
- **交付人工审批**（opt-in `requireDeliveryApproval`，默认关）：确定性清单全绿之后才问人，
  回执里带审批人与来源（进摘要，不能换人重签）。
- **规范棘轮**：基线记录"接受时有多大"，同一条违规变大即失败；已消除的自动收紧；
  放宽必须人工批准（`.dsh/**` 在信任根内）。
- **变更影响**：Go 的包目录 import、TS 相对路径、Python 包都会被解析成图；重命名同时跟随旧路径；
  判不出来的一律写明（接口分派、DI、反射、字符串查表）。
- **门禁证据**：门禁记录带 `scope`、工作区指纹；交付要求"最新一条 PASS 且不早于最新 command/test 证据"，
  手写 `gates/*.json` 视为伪造。

### 修复（对抗式审计与真机发现的真缺陷）

- **信任根是词法判定** → 工作区里的符号链接可绕过 `.dsh/**` 保护：改为按 `realpath` 判定。
- **`standards-pass` 取"最新 PASS"** → 先 PASS 后 BLOCK 仍放行；同毫秒判为新鲜：改为"最新一条必须是 PASS"，
  同毫秒按陈旧处理（与 `quality-pass` 一致）。
- **伪造的规范门禁**能被交付接受：补台账行（`kind: 'gate'` + `data.gateId`）校验。
- **度量：无花括号的单行 `if` 吞掉后面的块**（本仓库凭空报出 349 行的 `if` 块；50 条违规里 20 条是幻觉）、
  真块被首字符过滤与 300 字符窗口漏掉、Go 导出面漏统计、TS 泛型函数整体消失、括号包裹箭头幻影参数：
  按语言解析 + 用 `go/ast` 与 TypeScript 编译器 API 对账（修后与 oracle 完全一致）。
- **棘轮不带量级、已消除的 key 永久保留、账本与文字不一致**（`accept` 打印 PASS 却不写记录、
  `enforce: warn` 记 BLOCK）：全部修正并补回归。
- **项目级覆盖会重置未列字段**（把宿主 60s 超时放大成 600s）：改为逐键覆盖 + 校验。
- **密钥扫描噪声**（真实仓库 120 文件 461 条命中，多为文档 base64）：按 severity 分级，
  只有已知凭据形状阻断；熵检测按上下文降为建议级（复测阻断级 0 命中）。
- 多个 flaky（时间容差、门禁新鲜度同毫秒、`isError` 与文本拒绝混用等）修正并补测试。

### 变更 · 兼容基线（harness `>=0.1.7-rc.2 <0.1.8-0`）

- `peerDependencies` 从 `^0.1.5-rc.2` 改为**精确锁版** `0.1.7-rc.1`（cordis `~4.0.4`）：semver 规定带预发布的
  `^0.1.x-rc.y` 不匹配 `0.1.7-rc.1`，用范围会导致 `dsh plugin add` 报 peer 不满足。
- **消息来源 kind**：0.1.7 移除了共享的 `plugin` kind（每个生产者声明自己的）→ 新增
  `dsh-orchestrator/src/sources.ts`、`dsh-quality-gate/src/sources.ts`。
- **DeepSeek provider 换成 Messages 协议**（`POST /messages`、帧带 `type`、无 `[DONE]`）→
  `scripts/stub-llm.mjs` 按新协议重写，端到端验证重新可用。
- **0.1.7-rc.2：peer 版本在加载时被强制校验**（`dsh-app-boot`），锁 `0.1.7-rc.1` 的插件会被整包跳过
  （真机：11 个插件 0 挂载、工具变 `unknown tool`、端到端全红）。声明改为同一 0.1.7 线的范围
  `>=0.1.7-rc.2 <0.1.8-0`（实测真值表见 UPGRADE），同线 rc 增量自动跟随、跨 minor 必须重新验证。
- `scripts/stub-llm.mjs` 新增 `STUB_DUMP_DIR`：把每个请求体落盘，协议漂移时以原始 body 为准排查。
- 详见 [UPGRADE.md](./UPGRADE.md)。

### 验证

- `bash scripts/verify.sh`：**498 个测试 / 497 通过 / 0 失败 / 1 如实跳过**（12 个包 + 跨包集成）。
- `bash scripts/e2e-mission.sh`：**E2E GREEN**，11 个插件在真实 harness 里全部 `applied` 并跑完一条 mission。
- 真机额外校准：`golang/im`（113 个 Go 文件、1522 条导入边）与 `golang/spider` 上验证影响分析、
  目标阈值下的规范违规量、真实 `go test -coverprofile` 的覆盖率解析与增量判定。

[0.1.0]: https://github.com/kovey/dsh-engineering-suite/releases/tag/v0.1.0
