# dsh 0.3.0-rc.1 兼容核实（0.2.2-rc.5 → 0.3.0-rc.1）

> **核实结论：16 个包（15 个宿主插件 + `dsh-eng-core`）的代码零改动。**
> **清单已改（v0.9.8）：15 个 `package.json` 里 40 行 `@deepseek-ai/dsh-*` 的 peer 上界已从 `<0.2.3-0`
> 放宽为 `<0.4.0-0`。** 改之前 rc1 自带的插件兼容性检查会判它们不兼容，且是「拒绝安装 / 启动时拒绝加载」，
> 不是警告；改之后用 rc1 的判定器复测：`0.2.2-rc.5` 与 `0.3.0-rc.1` 16/16 通过，`0.4.0-rc.1` 仍被拒（§4.1）。
> 另有环境前提：rc1 要求 Node `^24.22.3 || >=26.13.1`（本机 `v24.18.0`，低于下限）。
>
> 一句话：**API 面零改动，清单已改 40 行（只改一个上界），Node 必须升。**

- 任务：mission `dsh-0-3-0-rc1-0-2-2-rc-5-api-16-20261214-090131`（implement 阶段，只核实与报告）
- 落地：mission `dsh-0-3-0-rc1-15-peerdependencie-20261214-094318`（implement 阶段，改 40 行 peer 上界 + §4.1 实测三条边界）
- 核实日期：2026-12-14
- 基线（本机已装）：`/Users/zhangyong/.nvm/versions/node/v24.18.0/lib/node_modules/@deepseek-ai/dsh`，
  `version: 0.2.2-rc.5`，依赖闭包在 `…/dsh/node_modules/@deepseek-ai/`（339 个包）
- 目标（npm 已发布）：`@deepseek-ai/dsh@0.3.0-rc.1`，tarball `deepseek-ai-dsh-0.3.0-rc.1.tgz`，
  `shasum: 290089578e7ca06d155271b21aa347529214ccaa`，`fileCount: 820`，`unpackedSize: 9,736,546`；
  用 `npm install --prefix .tmp/rc1/install @deepseek-ai/dsh@0.3.0-rc.1` 取回完整依赖闭包（390 个 `@deepseek-ai/*` 包）
- 范围：`packages/` 下 16 个包；**本轮不改 `packages/**`，也不改任何代码，只出本文档**
- 产物（`.tmp` 已在 `.gitignore` 里，未提交）：`.tmp/rc1/{pack,diff-packages.mjs,diff-symbols.mjs,members.mjs,context-surface.mjs,gen-tsconfig.mjs,smoke/,*.json}`

---

## 0. 结论摘要

| 问题 | 回答 | 依据（见 §1 的证据链） |
|---|---|---|
| 代码能不能不改就编译？ | **能**：311 个源文件用 rc1 的 `.d.ts` 编译，`tsc` 退出 0（rc5 基线同样 0） | §1.3 |
| 7 个宿主接缝还在吗？ | **都在**：`scripts/check-host-api.sh` 对 rc5 与 rc1 两棵包树都是 7/7 ok | §1.2 |
| 我们 `ctx.get()` 的宿主服务还在吗？ | **都在**：11 个宿主声明服务名字与成员级签名逐一比对，见 §2.3 | §2.3 |
| 模块能不能在 rc1 的宿主包下加载？ | **能**：`--import` 解析钩子把 `@deepseek-ai/*` 指到 rc1 后，16/16 个 `dist/index.js` 导入成功，导出形状仍是 `apply`/`inject`/`name` | §1.4 |
| 能不能直接 `dsh plugin add`？ | **改完能**：上界放宽到 `<0.4.0-0` 后，rc1 的 `evaluatePluginCompatibility` 判 16/16 通过（改动前是 1/16 通过、15 个被拒；插件管理器对未豁免的不兼容包是**拒绝安装**，已装的是**启动时拒绝加载**） | §1.5、§4.1 |
| 需要改几处？ | **代码 0 处；清单 40 行（5 个 peer 名 × 15 个 `package.json`，同一个上界）——已在 v0.9.8 改完**；另需 Node ≥24.22.3 | §4.1 |
| 有没有「必须二选一」的取舍？ | **没有**：放宽后的 peer 范围同时覆盖 rc5 与 rc1，且上界仍把 0.4 关在门外（rc1 判定器实测三条边界：`0.2.2-rc.5` ok / `0.3.0-rc.1` ok / `0.4.0-rc.1` REFUSED） | §4.1、§4.3 |

---

## 1. 方法与证据链（为什么上面的结论可复核）

### 1.1 两棵包树

| 角色 | 路径 | 版本 | `@deepseek-ai/*` 包数 |
|---|---|---|---|
| 基线 | `…/lib/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai` | 0.2.2-rc.5 | 339 |
| 目标 | `.tmp/rc1/install/node_modules/@deepseek-ai` | 0.3.0-rc.1 | 390 |

两棵树的并集 399 个包：**330 个两边都有、60 个新增、9 个移除**（`.tmp/rc1/pkg-diff.json` 的 `summary.counts`）。

### 1.2 接缝审计（我们自己写的那张表）

```
$ bash scripts/check-host-api.sh --harness-root <rc5 的 …/@deepseek-ai>
host: …/@deepseek-ai (dsh 0.2.2-rc.5)
  ok   approval           request
  ok   subprocess         spawn
  ok   subagents          startActivation,getProvider,listDescendants,registerProvider,prompt,sendMessage
  ok   agentPresets       register,mount
  ok   userQuestions      ask,askTimed
  ok   workspaceChanges   summary,diff
  ok   agentTeams         isEnabled,setEnabled,createTask,getTask,listTasks,updateTask

7 条服务假设，0 条不成立。
宿主 API 与我们的假设一致。

$ bash scripts/check-host-api.sh --harness-root .tmp/rc1/install/node_modules/@deepseek-ai
host: .tmp/rc1/install/node_modules/@deepseek-ai (dsh 0.3.0-rc.1)
packages: .tmp/rc1/install/node_modules/@deepseek-ai
  ok   approval           request
  ok   subprocess         spawn
  ok   subagents          startActivation,getProvider,listDescendants,registerProvider,prompt,sendMessage
  ok   agentPresets       register,mount
  ok   userQuestions      ask,askTimed
  ok   workspaceChanges   summary,diff
  ok   agentTeams         isEnabled,setEnabled,createTask,getTask,listTasks,updateTask

7 条服务假设，0 条不成立。
宿主 API 与我们的假设一致。
```

### 1.3 用 rc1 的 `.d.ts` 编译我们的全部源码

`.tmp/rc1/gen-tsconfig.mjs` 生成两份 tsconfig：除 `@deepseek-ai/{cordis,dsh-tools,dsh-llm}` 的 `paths`
分别指向 rc5 与 rc1 的类型入口外完全相同，`include: packages/*/src/**/*.ts`。

```
$ node node_modules/typescript/bin/tsc -p .tmp/rc1/tsconfig.rc5.json   # exit 0，0 行输出
$ node node_modules/typescript/bin/tsc -p .tmp/rc1/tsconfig.rc1.json   # exit 0，0 行输出
$ … tsc -p … --listFiles | grep -c '/packages/.*/src/.*\.ts$'
311
```

### 1.4 在 rc1 的宿主包下真的 `import` 一次

`.tmp/rc1/smoke/hooks.mjs` 用 `module.registerHooks` 把 `@deepseek-ai/<pkg>` 解析到 rc1 的包（入口读各包自己的
`exports['.']`，不假设 `lib/index.js`），再逐个导入我们构建好的 `dist/index.js`：

```
$ node --import .tmp/rc1/smoke/hooks.mjs .tmp/rc1/smoke/smoke-import.mjs
ok   dsh-audit-trail … ok   dsh-test-design-gate      （16 行 ok）
16/16 imported; failed: (none)
$ node --import …/hooks.mjs …/shape.mjs
[ 'apply', 'inject', 'name' ]        # cordis 插件形状未变
```

这能抓到「宿主删了一个具名导出（如 `defineTool`）导致链接期报错」这类问题——rc1 里没有发生。

### 1.5 rc1 自己的兼容性判定

用 rc1 的 `@deepseek-ai/dsh-app-boot` 里的 `evaluatePluginCompatibility(manifest, exemptions, runtimeVersion)`
（判定规则见其 `plugin-compatibility.d.ts` 的契约注释：有 `engines.dsh` 就只看它，否则逐个校验 `@deepseek-ai/dsh*` peer 范围）
跑我们 16 个 `package.json`：

```
rc5 runtime (0.2.2-rc.5): compatible 16 / refused 0
rc1 runtime (0.3.0-rc.1): compatible  1 / refused 15   # 唯一通过的是 dsh-eng-core（没有 peers）
REFUSED@rc1 dsh-spec-gate {"@deepseek-ai/dsh-agent":">=0.2.0-rc.1 <0.2.3-0", …}
```

判定后的行为不是提示：`dsh-plugin-manager/lib/index.js:743-749` 收集不兼容项后 `return await rejected(preflight, "nothing was installed")`；
`:2584` 抛 `ManagementFailure("incompatible-version")`；`:875-885` 对已安装的包写
「it stays installed but profile startup denies it until you grant an exemption for those exact versions.」

### 1.6 上游自己的升级指南（rc5 → rc1 只有 6 段）

rc1 的 `docs/upgrade-guide/README.md` 里，rc.5 之后新增的段落正好是 `v0.2.2-rc.5`(110)、`v0.2.3-alpha.1`(104)、
`v0.2.3-alpha.2`(69)、`v0.2.3-alpha.3`(40)、`v0.2.3-alpha.4`(13)、`v0.3.0-alpha.1`(7)。
逐条筛过与本套件有关的只有 6 条（§5 逐条给出结论）：工具执行器→根注册表(99)、subagent provider 的 `continuable`(36)、
`workspace-changes.timeoutMs` 30000→3000(102)、`ctx.emit()` 错误隔离(45)、未执行监听器被跳过(46)、Node 24.22.3(108)。

---

## 2. 逐包差异（AC-001）

### 2.1 包级：`package.json` 的 `exports` 与 `lib/types/*.d.ts` 指纹

`diff-packages.mjs` 对 330 个共有包比对 `exports` 键与 `lib/types/**/*.d.ts` 的内容哈希：

| 指标 | 数量 |
|---|---|
| 共有包 | 330 |
| `exports` 有变化 | **21** |
| `lib/types/**` 内容有变化 | 238 |
| 完全一致（exports 与 d.ts 都相同） | 92 |

21 个 `exports` 变化的包里，只有 2 个属于我们依赖的包，而它们变化的**都不是我们使用的子路径**：

- `@deepseek-ai/dsh-tools` 删了 `./presentation` 子路径导出（我们只从包根 import `defineTool`，见 §3.3 #4）；
- `@deepseek-ai/dsh-commands` 删了 `./brand`（我们根本不 import 这个包，只用 `ctx.get('commands')`）。

其余是 client/bundle 侧的 `./client`、`./types`、`./typert`、`./remote` 等新增或 `./brand` 删除。

### 2.2 符号级：新增 / 删除 / 签名变化

`diff-symbols.mjs` 用仓库钉住的 TypeScript（5.9.3）编译每个包的入口 `.d.ts`，通过 checker 取模块导出
（`export * from`、别名、re-export 都按消费者的视角解析），对每个符号记录 kind、渲染后的签名和 `.d.ts` 证据行，
再对两棵树做 diff：

| 指标 | 数量 |
|---|---|
| 比对包 | 399（330 个两边都有；69 个只在一棵树里；4 个 client/bundle 包没有 `types` 入口，无法做符号级比对） |
| 有符号变化的包 | **138** |
| 新增符号 | **289** |
| 删除符号 | **82** |
| 签名变化 | **410** |

> 口径提醒：`changed` 是「这个导出符号的渲染签名变了」，**不等于「我们必须改」**。例如
> `SubprocessTerminalActivity` 只是联合类型成员顺序从 `"idle"|"unknown"|"busy"` 变成 `"idle"|"busy"|"unknown"`；
> cordis 的服务类是 decorator 类型，内部成员 id 已按 §1 的 `norm()` 去掉。真正与我们有关的变化全部在 §2.3 逐一判读。

### 2.3 我们依赖的 14 个宿主包（成员级，逐条判读）

成员级用 `members.mjs` 取某个导出的**成员表**（名字 + 渲染类型 + `.d.ts` 行号）再逐成员比对，
比整类 diff 更能说明「我们调的那个方法有没有变」。

| 包（rc5 → rc1） | 成员级差异 | 我们用的符号/成员 | 结论 |
|---|---|---|---|
| `@deepseek-ai/dsh-user-approval` | **类型文件逐字节相同**（sha256 `03c0316…2d7bdd`）；`ApprovalService` 10/10 成员相同；`ApprovalPolicy = 'ask' \| 'never'` 与 `APPROVAL_POLICIES` 不变 | `request({agent,toolName,reason,signal})`；读 `overrideOf(session)` / `config.policy` / `policy` | **零差异** |
| `@deepseek-ai/dsh-subprocess` | `SubprocessRuntime` 6/6 成员相同；2 个导出只是联合体成员顺序变了 | `spawn({argv,cwd,stdio,graceMs,signal,env})` | 无影响 |
| `@deepseek-ai/dsh-user-questions` | `UserQuestionService` 13/13 成员相同；`AskUserQuestionIntent` 的 **`approval` 变体**里 `always?` 变成 `remember?: {approve,reject}`（`plan-review` 变体不变） | `ask(request)`，intent 只用 `{kind:'plan-review', detail, approve}` | 无影响 |
| `@deepseek-ai/dsh-workspace-changes` | 类型面相同；`WorkspaceChanges` 2/2 成员相同 | `summary()`、`diff()` | 无类型影响；**行为见 §5.3** |
| `@deepseek-ai/dsh-agent-team` | 类型面相同；`TeamService` 14/14 成员相同 | 只做形状分类（`isEnabled/setEnabled/createTask/getTask/listTasks/updateTask` 仅核对存在，从不调用） | 无影响 |
| `@deepseek-ai/dsh-commands` | 类型面相同；`CommandRuntime` 17/17 成员相同 | `ctx.get('commands').register({name,description,run})` | 无影响 |
| `@deepseek-ai/dsh-authorization` | 类型面相同；`AuthorizationService` 13/13 成员相同 | 不直接调用该服务（`authorization()` 来自 `chatInteraction.api`，非宿主 API） | 无影响 |
| `@deepseek-ai/dsh-agent-preset-registry` | 33→37 成员：**只增**（`selectableProjectionHandle`、`recordComposition`、`requested`、`remoteComposedPreset`）；`register`/`mount` 不变 | `register(definition)`（`dsh-eng-core/src/delegation.ts:526`） | 无影响 |
| `@deepseek-ai/dsh-subagent` | `SubagentRuntime` 25→30：**只增**（`maxActiveSubagents`、`capacityOf`、`selectModel`、`selectModelByUser`、`assertListedModel`），既有成员签名不变；`SubagentProvider` 删 `prepareContinuable()`、加 `continuable?: true`（**我们不实现 provider**）；`ContinuableCreate{Request,Spec}` 删除（未引用）；`SubagentActivationSpec` **逐字相同** | `startActivation(spec)`（`delegation.ts:729`）、`getProvider(...).capabilities.agentPreset`（`:606`）、`listDescendants/prompt/sendMessage` | 无影响 |
| `@deepseek-ai/dsh-system-prompt` | `SystemPrompt` 13→17（`retirementOrder`、`sessionSources`、`admission`、`systemUpdates`；`getContextOrder` 多一个 `PLUGIN_CLIS`）；**`section(section: PromptSection)` 签名不变** | `section({name, order, text})`（`dsh-eng-core/src/scope.ts:181`） | 无影响 |
| `@deepseek-ai/dsh-tools` | `ToolsService` 19→32：公开方法**删 5**（`executable`/`resolve`/`definitions`/`schemas`/`setExecutor`）、**加 4**（`getAll`/`include`/`setRoot`/`setHosts`）、**改 2**（见下）；`ToolDefinition` **只增可选字段**（`guidance`、`host`、`origin`、`resolveHost`）；删 `ToolRegistrationOptions`/`ResolvedToolSet`/`ToolActivationContext`/`ToolExecutor` | `defineTool`；`ctx.tools.register(definition)`（**单参**）；`ctx.tools.get(name, scope)`（**两参**）；`ctx.tools.restrict(filter)` | 无影响（见 §3） |
| `@deepseek-ai/cordis`（4.1.0→4.2.0） | `Context` 25→24（删 `root`）；`Intercept` 接口删除；`symbols.config`→`symbols.metadata`；`Hook` 加 `removed`；`ValidationError` 加 `issues`。**我们实际用的成员签名全部相同**：`get/on/once/off/effect/inject/emit/plugin/isolate` | `import type { Context }`（15 个文件，全部 type-only）；`ctx.get/on/once/off/effect/inject/plugin/isolate`（不调用 `emit`） | 无影响 |
| `@deepseek-ai/dsh-llm` | 4 增 4 删（`ApiKeyCheck`/`ApiKeyRejection`/`assertUsableApiKey`/`normalizeApiKey` 删；`SystemPromptSectionState`/`extractTextContent`/`requestImageBudgetFailure`/`uniqueRequestImageRefs` 增）；`createUserMessage` **仍在** | `createUserMessage`（2 处） | 无影响 |
| `@deepseek-ai/dsh-agent` | 3 增 4 改（`AgentFactory`/`AgentRegistry`/`CreateAgentOptions`）；我们不 import 它 | —（只作为 peer 声明） | 无影响 |

`ToolsService` 的两处签名变化（`.tmp/rc1/m-ToolsService-rc1.json`，证据行 `dsh-tools/lib/types/index.d.ts:77`、`:158`）：

```
register: rc5 (definition: ToolDefinition, options?: ToolRegistrationOptions) => () => void
          rc1 (tool: ToolDefinition) => () => void
get:      rc5 (name: string, scope?: object, toolSet?: ResolvedToolSet) => ToolDefinition
          rc1 (name: string, scope?: object) => ToolDefinition
```

`SubagentActivationSpec` 两版逐字相同（`dsh-subagent/lib/types/types.d.ts`），所以 `delegation.ts:729` 里那种
「`request: {…}` 与顶层字段同时给」的双写仍然同时满足 rc5 与 rc1。

---

## 3. 对照我们的实际用法（AC-002）

### 3.1 七个接缝（`scripts/check-host-api.sh` 的表）

两棵树都 7/7 通过（§1.2 输出）。这张表之外，本套件还通过 `ctx.get()` 用了 4 个宿主服务、2 个**非宿主**服务、
3 个自有服务：

| 服务 | 由谁声明 | rc5 | rc1 | 我们怎么用 |
|---|---|---|---|---|
| `tools` | `dsh-tools` | ✓ | ✓ | register(1 参) / get(2 参) / restrict |
| `subagents` | `dsh-subagent` | ✓ | ✓ | startActivation / getProvider / listDescendants / prompt / sendMessage |
| `approval` | `dsh-user-approval` | ✓ | ✓ | request |
| `userQuestions` | `dsh-user-questions` | ✓ | ✓ | ask（plan-review intent） |
| `agentPresets` | `dsh-agent-preset-registry` | ✓ | ✓ | register |
| `workspaceChanges` | `dsh-workspace-changes` | ✓ | ✓ | summary / diff |
| `agentTeams` | `dsh-agent-team` | ✓ | ✓ | 只核对成员存在，不调用 |
| `subprocess` | `dsh-subprocess` | ✓ | ✓ | spawn |
| `commands` | `dsh-commands` | ✓ | ✓ | register |
| `systemPrompt` | `dsh-system-prompt` | ✓ | ✓ | section |
| `authorization` | `dsh-authorization` | ✓ | ✓ | 不直接调用（`authorization()` 是 chatInteraction 的 api） |
| `chatInteraction` | **非宿主包**（`dsh-chat-interaction`，第三方） | 无 | 无 | 运行时能力探测（`apiVersion>=1`、`api.authorization()`） |
| `nvim-tui` | **非宿主包**（外部） | 无 | 无 | 运行时能力探测 |
| `interaction` / `knowledge-base` / `orchestrator` | **本套件自己**（`dsh-interaction-gate` / `-knowledge-base` / `-orchestrator`） | 无 | 无 | 自有服务 |
| `clock` | 两棵树都没有声明 | 无 | 无 | `orchestrator/src/index.ts:266` 可选读，读了才用 |

> 所以 `chatInteraction` 的 `apiVersion` 与 `authorization()` **不受 rc1 影响**：它们不属于 dsh 的 API 面，
> rc1 的包树里也搜不到 `chatInteraction` 声明。这一条决定了它不构成升级阻塞。

### 3.2 我们调用的四处「强类型入口」

| 我们的调用点 | rc1 对应符号 | 结论 |
|---|---|---|
| `packages/*/src/tools.ts` 等 15 个插件的 **17 处** `ctx.tools.register(guardTool(...) as never)`（audit-trail:222、coverage-gate:494、deploy-gate:1510、evidence-gate:182、impact-gate:1115、interaction-gate:1916、knowledge-base:153、orchestrator/sequence.ts:1522、orchestrator/split-plan-tool.ts:275、quality-gate:138、role-guard:326、spec-gate:822、standards-gate:917、suite-doctor/tools.ts:223、suite-doctor/tools-scaffold.ts:138、supply-chain-gate:500、test-design-gate:237） | `ToolsService.register(tool: ToolDefinition): () => void`（`index.d.ts:77`） | **无影响**：全部单参调用；返回的 `() => void` 也被我们当 disposer 用 |
| `dsh-orchestrator/src/probes.ts:75`、`dsh-role-guard/src/index.ts:142`/`:199`/`:226`、`dsh-spec-gate/src/index.ts:93`/`:102` 的 6 处生产调用 `ctx.tools.get(name, scope?)`，以及 `dsh-eng-core/src/testing.ts:364`/`:427` 的 2 处测试替身 | `get(name, scope?)`（`index.d.ts:158`） | 无影响：传 1 个或 2 个参数在 rc5/rc1 都合法 |
| `dsh-eng-core/src/scope.ts:165-174` 的 `ctx.get('tools').restrict(filter)`（白名单强制；空 allow 与未知名字由宿主拒绝，我们不吞异常） | `restrict(filter)`（成员表中签名未变） | 无影响 |
| `dsh-eng-core/src/delegation.ts:729` 的 `startActivation({provider,label,request:{…},…,agentPreset,signal,delivery})` | `SubagentRuntime.startActivation(spec)`（成员未变）+ `SubagentActivationSpec`（逐字相同） | 无影响 |

### 3.3 差异 → 调用点 → 结论（全表）

| # | rc1 的差异（证据） | 我们的调用点 | 结论 |
|---|---|---|---|
| 1 | `ToolsService.register` 去掉第 2 个参数 `ToolRegistrationOptions`（`dsh-tools/lib/types/index.d.ts:77`；指南 `v0.2.3-alpha.2/tool-registry-roots`） | §3.2 的 17 处，全部单参 | **无影响** |
| 2 | `ToolsService.get` 去掉第 3 个参数 `toolSet`（`:158`） | 6 处生产调用（1 参或 2 参，无第 3 参） | **无影响** |
| 3 | `ToolsService` 删 `executable/resolve/definitions/schemas/setExecutor`（指南同上） | `grep -rn "\.executable(\|\.definitions(\|\.schemas(\|setExecutor(" packages/*/src` **无命中**（命中的 `.resolve(` 全是 `path.resolve`/`Promise.resolve`） | **无影响** |
| 4 | `dsh-tools` 删 `./presentation` 子路径导出（§2.1） | 只从包根 `import { defineTool }`（17 处 import 语句，73 处调用） | **无影响** |
| 5 | `ToolDefinition` 新增可选 `guidance/host/origin/resolveHost`（`contracts.d.ts:52` 起的 diff 全是 `+`） | 我们的 `defineTool({...})` 不含新字段 | **无影响**；但默认 `host` 语义见 §5.4 |
| 6 | `SubagentProvider.prepareContinuable()` → `continuable?: true`；`ContinuableCreate*` 删除（`types.d.ts:276` 起） | 我们**不注册 provider**（`grep -rn "registerProvider\|prepareContinuable" packages/*/src` 无命中；`registerProvider` 只出现在审计表里）；只做消费者 `startActivation` | **无影响** |
| 7 | `SubagentRuntime` 新增 `capacityOf/selectModel/…` | 不调用 | **无影响**（可作为新特性，见 §6） |
| 8 | `AgentPresetRegistry` 仅新增成员 | `register(definition)`（`delegation.ts:526`） | **无影响** |
| 9 | `UserQuestionService` 成员不变；`approval` 变体 `always`→`remember` | `ask({question, detail, intent:{kind:'plan-review',…}})`（`spec-gate/src/tools.ts:1978`、`review-questions.ts:193`） | **无影响**（`plan-review` 变体不变，且我们不发 `always`） |
| 10 | `ApprovalService` 与整个 `dsh-user-approval` 类型逐字节相同 | `request({...})`（`deploy-gate/src/tools.ts:1218`、`evidence-gate/src/tools.ts:326`）；策略读取 `overrideOf/config.policy`（`gate-approval/policy.ts:33-58`） | **零差异** |
| 11 | `WorkspaceChanges` 类型不变，`timeoutMs` 默认 30000→3000（指南 `v0.2.3-alpha.2/workspace-changes-timeout`） | `impact-gate/src/changes.ts:347,361,395`（`summary()`/`diff()`） | **类型无影响 / 行为见 §5.3** |
| 12 | `AgentTeamService` 成员不变 | 只做形状分类（`role-guard/src/agent-teams.ts`） | **无影响** |
| 13 | `CommandRuntime` 成员不变 | `knowledge-base/src/command.ts:292`、`suite-doctor/src/command.ts:285` | **无影响** |
| 14 | `SubprocessRuntime` 成员不变（只有联合体顺序变化） | `eng-core/src/run.ts:176` `spawn({...})` | **无影响** |
| 15 | `cordis`：删 `Intercept`、`symbols.config`→`metadata`、`Hook.removed`、`ValidationError.issues`、`Context.root` 删除（`Intercept` 等见 §2.3） | 我们只用 `import type { Context }` + `ctx.get/on/effect/inject/emit/plugin/isolate`；不碰 `intercept`/`symbols`/`ctx.root` | **无影响**（`ctx.emit` 的行为变化见 §5.5） |
| 16 | 服务集合：rc5 146 → rc1 174；**删** `root`、`configuredAgentIdentities`、`sessionFileReferences`；**加** `sessionData` 等 31 个 | `grep -rn "configuredAgentIdentities\|sessionFileReferences\|ctx\.root\b\|get('root')" packages/*/src` **无命中** | **无影响** |
| 17 | 包移除 9 个（含 `dsh-tool-executor-native/-ptc`、`dsh-tool-office`、`dsh-tool-working-directory`、`dsh-client-ui-settings-plugins*`、`dsh-personalized-recommendations`、`dsh-experimental-cua-macos`、`libreoffice-kit-wasm`） | `packages/**`、`scripts/**` 里**零引用**；仅 3 个历史/说明文档提到旧名（§8.3） | **无影响（代码）**；文档漂移见 §8.3 |
| 18 | `dsh-tools` 的公共方法改成「路由到根注册表」（指南 `tool-registry-roots`：`ctx.tools.execute()` 跑每个模型直调批次） | 我们的工具注册在 `ctx.tools` 上；rc1 的 `dsh-base` 默认挂 `tool-registry-native`（`dsh-base/cordis.patch.yml:545-550`，**未 disabled**），注册→查找→执行的链路仍然成立 | **无影响**（条件见 §5.6） |
| 19 | Node 版本要求 `^24.22.3 \|\| >=26.13.1`（`dsh/package.json` engines；指南 `v0.2.3-alpha.1/node-24-22-3`） | 本机 `v24.18.0`；我们的 `engines.node` 是 `^22.19 \|\| >=24` | **环境必须升**（不是代码问题） |
| 20 | `peerDependencies` 的 `@deepseek-ai/dsh-*` 上界 `<0.2.3-0` 不覆盖 0.3.0 | 15 个 `package.json`、40 行 | **已改（v0.9.8）**：40 行上界放宽为 `<0.4.0-0`；rc1 判定器复测 16/16 通过、0.4.0-rc.1 仍拒（§4.1） |

---

## 4. 清单改动（已落地，AC-004）

### 4.1 `peerDependencies`：40 行、5 个 peer 名、15 个文件 —— **已改（v0.9.8）**

**改动前**：`@deepseek-ai/dsh-agent`、`-dsh-llm`、`-dsh-tools`、`-dsh-subagent`、`-dsh-subprocess` 的 40 行声明
全部是 `">=0.2.0-rc.1 <0.2.3-0"`，而 rc1 的版本是 `0.3.0-rc.1` → 不满足上界；rc1 的兼容性检查逐个校验这些 peer，
判 15/16 不兼容（§1.5）。

**改动后（本版）**：这 40 行的上界统一放宽为 `">=0.2.0-rc.1 <0.4.0-0"`，其它一个字符没动
（键名、行序、`@deepseek-ai/cordis: "^4.0.4"`、`engines`、`files`、`dsh.bundle` 全部原样）。行号即下表
（改动只换字符串，文件行数不变）：

| 文件 | 行（`peerDependencies`） | 行数 | peer 名（按行序，均省略 `@deepseek-ai/` 前缀） |
|---|---|---|---|
| `packages/dsh-audit-trail/package.json` | 37-39 | 3 | `dsh-agent`, `dsh-llm`, `dsh-tools` |
| `packages/dsh-coverage-gate/package.json` | 37-38 | 2 | `dsh-agent`, `dsh-tools` |
| `packages/dsh-deploy-gate/package.json` | 38-39 | 2 | `dsh-agent`, `dsh-tools` |
| `packages/dsh-evidence-gate/package.json` | 36-38 | 3 | `dsh-agent`, `dsh-llm`, `dsh-tools` |
| `packages/dsh-impact-gate/package.json` | 37-38 | 2 | `dsh-agent`, `dsh-tools` |
| `packages/dsh-interaction-gate/package.json` | 37-38 | 2 | `dsh-agent`, `dsh-tools` |
| `packages/dsh-knowledge-base/package.json` | 38-39 | 2 | `dsh-agent`, `dsh-tools` |
| `packages/dsh-orchestrator/package.json` | 36-38 | 3 | `dsh-agent`, `dsh-llm`, `dsh-tools` |
| `packages/dsh-quality-gate/package.json` | 36-39 | 4 | `dsh-agent`, `dsh-llm`, `dsh-subprocess`, `dsh-tools` |
| `packages/dsh-role-guard/package.json` | 37-40 | 4 | `dsh-agent`, `dsh-llm`, `dsh-subagent`, `dsh-tools` |
| `packages/dsh-spec-gate/package.json` | 36-38 | 3 | `dsh-agent`, `dsh-llm`, `dsh-tools` |
| `packages/dsh-standards-gate/package.json` | 37-38 | 2 | `dsh-agent`, `dsh-tools` |
| `packages/dsh-suite-doctor/package.json` | 37-38 | 2 | `dsh-agent`, `dsh-tools` |
| `packages/dsh-supply-chain-gate/package.json` | 37-39 | 3 | `dsh-agent`, `dsh-subprocess`, `dsh-tools` |
| `packages/dsh-test-design-gate/package.json` | 37-39 | 3 | `dsh-agent`, `dsh-llm`, `dsh-tools` |
| **合计** | | **40** | 5 个 peer 名 × 15 个文件 |

`dsh-eng-core` 不在此表：它没有 `dsh-*` peer（本来就 16/16 里的那 1 个通过者）。

**改法（已应用；每行只改字符串，键名/行序不动）**：

```diff
-    "@deepseek-ai/dsh-tools": ">=0.2.0-rc.1 <0.2.3-0",
+    "@deepseek-ai/dsh-tools": ">=0.2.0-rc.1 <0.4.0-0",
```

`@deepseek-ai/cordis: "^4.0.4"` **不用改**：rc1 带的是 cordis 4.2.0，满足 `^4.0.4`；而且兼容性检查只看
`@deepseek-ai/dsh` / `@deepseek-ai/dsh-*`，cordis 不参与判定。

**验证一：改动确实落地（全仓 grep）**

```
$ grep -c "<0.2.3-0" packages/*/package.json        # 16 个文件全是 0
$ grep -rc "<0.4.0-0" packages/*/package.json | awk -F: '{s+=$2} END {print s}'
40
$ git diff --stat -- packages
15 files changed, 40 insertions(+), 40 deletions(-)
```

**验证二：用 rc1 自己的判定器实测三条边界（AC-002）**

判定器是 rc1 自带的 `evaluatePluginCompatibility(manifest, exemptions, runtimeVersion)`
（`.tmp/rc1/install/node_modules/@deepseek-ai/dsh-app-boot/lib/index.js`；契约见
`dsh-app-boot/lib/types/plugin-compatibility.d.ts`：有 `engines.dsh` 就只看它，否则逐个校验 `@deepseek-ai/dsh*` peer）。
把 16 个 `packages/*/package.json` 原样喂进去、只换 `runtimeVersion`，实测矩阵（2026-12-14，本机 Node v24.18.0）：

```
package                 0.2.2-rc.5   0.3.0-rc.1        0.3.0   0.4.0-rc.1        0.4.0
dsh-audit-trail                 ok           ok           ok      REFUSED      REFUSED
dsh-coverage-gate               ok           ok           ok      REFUSED      REFUSED
dsh-deploy-gate                 ok           ok           ok      REFUSED      REFUSED
dsh-eng-core                    ok           ok           ok           ok           ok
dsh-evidence-gate               ok           ok           ok      REFUSED      REFUSED
dsh-impact-gate                 ok           ok           ok      REFUSED      REFUSED
dsh-interaction-gate            ok           ok           ok      REFUSED      REFUSED
dsh-knowledge-base              ok           ok           ok      REFUSED      REFUSED
dsh-orchestrator                ok           ok           ok      REFUSED      REFUSED
dsh-quality-gate                ok           ok           ok      REFUSED      REFUSED
dsh-role-guard                  ok           ok           ok      REFUSED      REFUSED
dsh-spec-gate                   ok           ok           ok      REFUSED      REFUSED
dsh-standards-gate              ok           ok           ok      REFUSED      REFUSED
dsh-suite-doctor                ok           ok           ok      REFUSED      REFUSED
dsh-supply-chain-gate           ok           ok           ok      REFUSED      REFUSED
dsh-test-design-gate            ok           ok           ok      REFUSED      REFUSED

runtime 0.2.2-rc.5  -> compatible 16 | refused  0     # 老宿主不被落下
runtime 0.3.0-rc.1  -> compatible 16 | refused  0     # 本次目标（改动前是 1/16）
runtime 0.3.0       -> compatible 16 | refused  0     # 0.3 正式版同一条线
runtime 0.4.0-rc.1  -> compatible  1 | refused 15     # 上界生效，仍被拒
runtime 0.4.0       -> compatible  1 | refused 15     # 0.4 正式版同样被拒
```

单条 peer 的读数（以 `dsh-quality-gate` 的 4 条声明为例，失败时判定器回显的就是这 4 条）：

```
probe dsh-quality-gate @ 0.2.2-rc.5  => ok
probe dsh-quality-gate @ 0.3.0-rc.1  => ok
probe dsh-quality-gate @ 0.4.0-rc.1  => REFUSED {"@deepseek-ai/dsh-agent":">=0.2.0-rc.1 <0.4.0-0",
                                                "@deepseek-ai/dsh-llm":">=0.2.0-rc.1 <0.4.0-0",
                                                "@deepseek-ai/dsh-subprocess":">=0.2.0-rc.1 <0.4.0-0",
                                                "@deepseek-ai/dsh-tools":">=0.2.0-rc.1 <0.4.0-0"}
```

结论：上界既**覆盖了 rc1**（`0.3.0-rc.1` 16/16 通过，而改动前是 15 个被拒），也**没有被放到失控**——
`0.4.0-rc.1` 与 `0.4.0` 依旧整片 REFUSED，`dsh-eng-core`（无 peer）除外。

### 4.2 Node 版本（环境前提，不是我们的代码）

| 项 | rc5 | rc1 | 本机 |
|---|---|---|---|
| `dsh` 的 `engines.node` | `>=24.9.0` | `^24.22.3 \|\| >=26.13.1` | `v24.18.0`（满足 rc5，**不满足 rc1**） |
| 我们的 `engines.node`（16 个包） | `^22.19 \|\| >=24` | 同左 | 满足 |

rc1 的 CLI 在 24.18.0 下能打印 `0.3.0-rc.1`（`engines` 不是启动硬闸），但这是**不受支持的组合**：
本报告的运行时结论（§1.4）是在 24.18.0 上取的，升级到 rc1 时应先升到 ≥24.22.3 再复跑一次验收。
我们的 `engines.node` **不需要放宽也不要收紧**：`^22.19 || >=24` 同时覆盖「rc5 在 22/24 上」与「rc1 在 24.22.3+ 上」，
真正的下限由宿主决定。

### 4.3 兼容期 / 取舍

**没有必须二选一的地方。**

- 放宽后的范围 `>=0.2.0-rc.1 <0.4.0-0` 同时满足 rc5（`0.2.2-rc.5`）与 rc1（`0.3.0-rc.1`），并已按这个范围落地（v0.9.8）；
  rc1 的判定器复测见 §4.1（含 `0.4.0-rc.1` / `0.4.0` 被拒的读数）。
- 代码侧没有任何「rc1 有、rc5 没有」的**必需**调用：所有差异要么是我们不用的方法，要么是我们已经在用的兼容子集（§3.3）。
- 唯一可能的兼容性取舍出在「要不要现在用 rc1 的新特性」：见 §6，本报告的建议是**先不用**（用能力探测再考虑），
  这样单一份代码同时跑 rc5 与 rc1。

---

## 5. 不改代码、但升级后要知道的行为变化

### 5.1 tool-call 的 `parent` 变成对象

`ToolExecutionInput.parent` 从 token 变成 `ToolCallParent`（`dsh-tools/lib/types/contracts.d.ts:231`；指南
`v0.2.3-alpha.3/tool-call-parent`，README:67）。我们**不读** `exec.parent`（`grep -rn "exec\.parent" packages/*/src` 无命中），
`tool-guard` 只包 `execute`/`finalizeContent`。无影响。

### 5.2 `ctx.emit()` 错误隔离

rc1 的 `ctx.emit()` 会跑完所有监听器、把同步错误合成一个 `AggregateError`、被拒绝的 promise 只记日志
（指南 README:45）。我们**不调用** `ctx.emit(`（`grep` 无命中），只 `ctx.on(...)` 订阅 + `ctx.effect()` 释放。无影响。

### 5.3 `workspace-changes.timeoutMs` 默认 30000→3000

指南 README:102。`impact-gate` 在 `changeSource=auto` 时**优先**用宿主 `workspaceChanges` 的改动集
（`dsh-impact-gate/src/changes.ts:347,361,395`），拿不到就回退 git 并在报告里写明回退原因。
所以影响是：**大仓库（一条 git 快照命令 >3s）下 `auto` 会更频繁地回退到 git diff**，报告会多一行「回退原因」，
不会静默改变结论（`changeSource=workspaceChanges` 固定时依旧是「拿不到就拒绝」，`:309-322`）。
若要保住旧上限：按指南在 profile patch 里给 `workspace-changes` 行显式写 `timeoutMs: 30000`（宿主的决定，不是我们的代码）。

### 5.4 未声明 `host` 的工具默认「只在本机跑」

`ToolDefinition.host` 的文档（`contracts.d.ts:52` 起的新增段）：省略 = 工具只在本地宿主运行，**发往另一台执行主机的调用会以
`HOST_UNSUPPORTED` 在策略之前失败**。我们注册的工具都没声明 `host`。
本地 profile 无影响；只有在「远端执行主机（exec-host）」组合里，本套件的工具才会被拒绝。
现在**不建议**补 `host: 'independent'`：rc5 的 `ToolDefinition` 没有这个字段，写了会让 rc5 的类型检查失败。
等不再支持 rc5 时再逐个评估（纯规划/问答类工具适合 `independent`，读写文件/跑命令的不适合）。

### 5.5 未执行监听器被跳过

`v0.2.3-alpha.3/cordis-listener-removal-snapshot`（README:46）：活跃 dispatch 中在被调用前被注销的监听器不再执行。
我们的监听器都在 `apply` 里注册、靠 `ctx.effect` 在卸载时统一释放，不在 dispatch 中间注销自己。无影响，但这是
「插件在事件回调里 dispose 自己」这种写法的**行为变更**，以后写新 hook 时不要依赖旧行为。

### 5.6 工具根注册表（composition 侧）

rc1 的 `dsh-base` 把 `tool-executor-native/ptc` 两行换成 `tool-registry-native/ptc`
（`dsh-base/cordis.patch.yml:545-550`，native 未 disabled、ptc 仍 `disabled: true`）。
我们**不挂任何行**（`packages/*/package.json` 的 `dsh.bundle.patch` 只挂自己的插件），所以代码不用改；
但任何**外部** profile/overlay 若手写了 `tool-executor-*` 行，升级时必须按指南改名（这是 profile 的迁移，不是本套件的）。
另外：`ctx.tools.get/getAll` 在 **PTC 根**下只会看到 `run_code`——如果用户显式启用 PTC 根，
我们「用 `get(name, agent)` 探测工具可见性」的地方（`role-guard/src/index.ts:142,199,226`、`orchestrator/src/probes.ts:75`、
`spec-gate/src/index.ts:93,102`）会看到「不可见」。默认组合（native 根）不受影响。

### 5.7 其他（已确认不涉及我们）

- `dsh-session` 不再是插件、改挂 `dsh-session-store`，`ctx.sessionData` 新增（指南 README:56/60）：我们不 import、不 `ctx.get('sessions'|'sessionData')`。
- `sessionActivities`→`sessionPanelActivities`、React 19、Slot props 变化（client 侧）：本套件没有 client 插件。
- `dsh-client-ui-rewind` 删除（README:11）：未使用。
- `ctx.sessionQuery.inspectSession` 删除（README:126）：未使用（`grep` 无命中）。

---

## 6. 可选的「新特性利用」建议（只列有收益且不破坏 rc5 兼容的）

前提：**都必须在运行时做能力探测**（`typeof (svc as any).xxx === 'function'`）+ 结构性类型转换，
不把 rc1 的类型写进我们的 `.d.ts` 依赖，这样同一份代码在 rc5 下继续工作。

| 特性 | rc1 里的证据 | 可能的收益 | rc5 兼容写法 |
|---|---|---|---|
| `ctx.subagents.capacityOf(caller)` → `{running, limit}` | `SubagentRuntime` 新增成员（`dsh-subagent/lib/types/index.d.ts`，成员表 25→30） | `role-guard` / `orchestrator` 的派发说明里可以报告「当前子代理树占用/上限」，而不是只说「已派发」；超限时能提前给出可读的拒绝理由 | `if (typeof subagents.capacityOf === 'function')` 才调用；rc5 走原来的路径 |
| `ctx.tools.getAll(scope)` 列出某个 agent 可见的全部工具 | `ToolsService` 新增（`dsh-tools/lib/types/index.d.ts`，公开方法 +4） | `role-guard` 的白名单校验 / `suite_status` 可以从「逐个 `get(name, agent)` 探测」改成一次枚举，减少探测次数、也能发现「白名单里写了但宿主没有」的项 | 同上；rc5 保留逐个探测 |
| `ToolDefinition.guidance` | `ToolDefinition` 新增可选字段 | 可以把「工具的系统提示段」挂在工具上，注册/注销同步，不用我们自己在 `systemPrompt.section` 里管生命周期 | **暂不建议**：rc5 的类型没有这个字段，写上就破坏 rc5 编译；等放弃 rc5 后再做 |
| `ToolDefinition.host` 显式声明 | 同上 | 远端执行主机场景下让纯规划类工具可用 | **暂不建议**，理由同 §5.4 |

不建议现在做的：`setRoot`/`setHosts`/`include`（那是**执行器/根注册表**作者要用的接缝，我们是注册方）、
`ctx.sessionData`、`ctx.agents` 创建族、client 侧任何新特性。

---

## 7. `peerDependencies` / `engines` 核对（题目第 6 步）

| 项 | 现状（`packages/*/package.json`） | 是否需要改 | 依据 |
|---|---|---|---|
| `@deepseek-ai/cordis` | `^4.0.4`（15 个包） | **否**：rc1 是 4.2.0，满足 | §2.3、§1.5 |
| `@deepseek-ai/dsh-agent / dsh-llm / dsh-tools / dsh-subagent / dsh-subprocess` | `>=0.2.0-rc.1 <0.4.0-0`（40 行；v0.9.8 改前是 `<0.2.3-0`） | **已改**：上界放宽到 `<0.4.0-0`，rc1 判定器复测 0.2.2-rc.5 / 0.3.0-rc.1 通过、0.4.0-rc.1 被拒 | §4.1 |
| `engines.dsh` | **16 个包都没声明** | 否（保持不声明）；若想表达「已验证到 0.3.x」，可加 `"dsh": ">=0.2.0-rc.1 <0.4.0-0"`——但一旦声明它就**独占判定**（指南 `v0.2.1-alpha.3/plugin-engines-dsh`），含义比 peer 更强，需要人决定 | `dsh-app-boot/lib/types/plugin-compatibility.d.ts` |
| `engines.node` | `^22.19 \|\| >=24`（16 个包） | 否：宿主决定下限；rc1 在 24.22.3+ 上运行，我们的范围覆盖它 | §4.2 |
| 包自身 `version` | 全部 `0.9.7` | 否（发布决策，不属于兼容性） | — |

---

## 8. 本次核实的边界与未覆盖风险

### 8.1 做了什么、没做什么

- **做了**：两棵树解包/安装（rc1 用 `npm install` 取全闭包）、包级 `exports`+`d.ts` 指纹 diff、399 包符号级 diff、
  14 个依赖包（其中 12 个类型做成份级复核：10 个服务类 + `Context` + `SystemPrompt`）、`ctx` 服务面 146↔174 diff、
  我们 311 个源文件对 rc1 类型编译、16 个 dist 在 rc1 宿主包下导入、7 条接缝审计两版对比、rc1 自己的兼容性判定器实测、
  升级指南 6 段逐条筛。
- **没做**（诚实边界）：
  1. **没有用 rc1 完整启动一次宿主**（需要 Node ≥24.22.3 + profile + 模型凭据）。§1.4 只证明「模块能链接」，
     不证明「插件在 rc1 的 apply 生命周期里每一步都成功」；§3.3 #18 的注册→查找→执行链路是靠 rc1 的类型、rc1 的默认
     composition（native 根未 disabled）和我们的调用形状推出来的，不是跑出来的。曾试图只挂 `dsh-tools` +
     `dsh-tool-registry-native` 做注册冒烟（`.tmp/rc1/smoke/register-smoke.mjs`），但 `ToolsService` 的 `inject`
     需要 `systemPrompt` / `sessionProjections`，没有完整 composition 时服务根本不出现（7 步只过 2 步），
     所以这条路没有给出结论，也没有冒充结论。
  2. **没有跑 Web/Desktop 客户端**：本套件没有 client 插件，React 19、Slot props 那些变化与我们无关，但未实测。
  3. **符号 diff 的 `changed` 含噪声**：联合体成员顺序、cordis decorator 内部类型都会算「变」；9 个有变化的依赖包我们做了成份级复核（§2.3），
     其余 129 个有符号变化的包只有整包级结论（「我们不用」）。
  4. **`chatInteraction`/`nvim-tui` 无法从 rc1 包树核实**：它们不是宿主包，兼容性取决于对应第三方插件的版本。

### 8.2 仍然存在的风险（按大小排序）

1. ~~清单不改就装不上~~ → **已修（v0.9.8）**：40 行上界放宽到 `<0.4.0-0`，rc1 判定器复测 16/16 通过（§4.1）。
   剩下的不是缺陷而是**有意的边界**：dsh 0.4 发布时这 40 行会重新挡住我们，届时要么再评估一次兼容、要么就先不升。
2. **Node <24.22.3 不受支持**（§4.2）——本机就处在这个状态。
3. **远端执行主机场景**：未声明 `host` 的工具会被 `HOST_UNSUPPORTED` 拒绝（§5.4）。
4. **PTC 根被显式启用时的可见性探测**（§5.6）。

### 8.3 顺带发现的文档漂移（`docs/**` 在本 mission 边界内，但本轮只报告不改）

rc1 已把 `dsh-tool-executor-*` 改名为 `dsh-tool-registry-*`，以下历史文档仍在用旧名（不影响代码，但会误导排障）：

- `docs/ARCHITECTURE.md:785`、`:787`、`:804`
- `docs/VERIFICATION.md:34`、`:69`
- `UPGRADE.md:118`

建议单独开一个文档任务改这三处（连带确认 `docs/ARCHITECTURE.md` 里「PTC 由工具执行器提供」的表述是否要改成「根注册表」）。

---

## 9. 复现命令与产物

```bash
cd /Users/zhangyong/workspace/deepseek/dsh-project

# $RC5 = 已装基线（0.2.2-rc.5）；$RC1 = 本脚本装出来的 rc1 闭包
RC5="$HOME/.nvm/versions/node/v24.18.0/lib/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai"
RC1="$PWD/.tmp/rc1/install/node_modules/@deepseek-ai"

# 1) 取 rc1（.tmp 已 gitignore；--cache 避开 npm 全局缓存 EPERM）
mkdir -p .tmp/rc1/pack .tmp/rc1/rc1
(cd .tmp/rc1/pack && npm pack @deepseek-ai/dsh@0.3.0-rc.1 --cache "$PWD/../../../.tmp/npmcache")
tar -xzf .tmp/rc1/pack/deepseek-ai-dsh-0.3.0-rc.1.tgz -C .tmp/rc1/rc1 --strip-components=1
npm install --prefix "$PWD/.tmp/rc1/install" @deepseek-ai/dsh@0.3.0-rc.1 \
  --no-audit --no-fund --ignore-scripts --cache "$PWD/.tmp/npmcache"

# 2) 包级 / 符号级 / 成员级 / 服务面
node .tmp/rc1/diff-packages.mjs "$RC5" "$RC1" .tmp/rc1/pkg-diff.json
node .tmp/rc1/diff-symbols.mjs  "$RC5" "$RC1" .tmp/rc1/sym-diff.json
node .tmp/rc1/members.mjs       "$RC1" dsh-tools ToolsService .tmp/rc1/m-ToolsService-rc1.json
node .tmp/rc1/context-surface.mjs "$RC1" .tmp/rc1/context-rc1.json

# 3) 用 rc1 的类型编译我们全部源码（rc5 基线同法）
node .tmp/rc1/gen-tsconfig.mjs "$RC1" .tmp/rc1/tsconfig.rc1.json
node node_modules/typescript/bin/tsc -p .tmp/rc1/tsconfig.rc1.json   # 期望 exit 0

# 4) 在 rc1 宿主包下导入我们 16 个构建产物
node --import "$PWD/.tmp/rc1/smoke/hooks.mjs" .tmp/rc1/smoke/smoke-import.mjs

# 5) 两版接缝审计
bash scripts/check-host-api.sh --harness-root "$RC5"
bash scripts/check-host-api.sh --harness-root "$RC1"

# 6) 本套件验收
bash scripts/verify.sh --quiet

# 7) peer 上界的三条边界（rc1 自带判定器，读的就是我们 16 个 package.json）
node --input-type=module -e "
const RC1 = process.cwd() + '/.tmp/rc1/install/node_modules/@deepseek-ai';
const { evaluatePluginCompatibility } = await import(RC1 + '/dsh-app-boot/lib/index.js');
const fs = await import('node:fs');
const manifests = fs.readdirSync('packages').map((d) => JSON.parse(fs.readFileSync('packages/' + d + '/package.json', 'utf8')));
for (const rt of ['0.2.2-rc.5', '0.3.0-rc.1', '0.3.0', '0.4.0-rc.1', '0.4.0']) {
  const refused = manifests.filter((m) => evaluatePluginCompatibility(m, undefined, rt)).length;
  console.log(rt.padEnd(11), 'compatible', manifests.length - refused, '| refused', refused);
}
"
```

其中 `$RC5` 是已装的 0.2.2-rc.5 闭包、`$RC1` 是 `.tmp/rc1/install` 下的 0.3.0-rc.1 闭包（见上方两行赋值）。

**验收结果**（`bash scripts/verify.sh --quiet`，2026-12-14；v0.9.8 的 40 行 peer 改动前、改动后各跑一次，输出相同——
清单改动不触及构建/测试口径）：

```
per-package build (dependency order)           ok
type-check (no emit)                           ok
per-package tests                              ok
cross-package integration test                 ok
the tooling's own self-test (no dsh, no build, no network) ok
host API audit                                 ok

all green.
```

结构规范同轮：`bash scripts/standards-check.sh --quiet` → `结构规范检查：PASS — 无新增/恶化违规（基线已接受 526 项，
本次扫描 1793 个文件）`，exit 0。

关键产物（都在 `.tmp/rc1/`，未提交）：`pkg-diff.json`、`sym-diff.json`、`relevant-symbols.txt`、
`m-<Service>-rc5|rc1.json`、`context-rc5.json`、`context-rc1.json`、`tsconfig.rc5.json`、`tsconfig.rc1.json`、
`smoke/{hooks,smoke-import,register-smoke}.mjs`。

---

## 附录 A. 全部符号级变化清单（包名 → 符号）

由 `.tmp/rc1/diff-symbols.mjs` 生成，完整渲染签名与证据行在 `.tmp/rc1/sym-diff.json`。
记号：`+` 新增、`-` 删除、`~` 签名变化（含仅联合体顺序变化的噪声，见 §2.2 口径提醒）。
只列有变化的 138 个共有包；其余 192 个共有包的导出符号集与签名完全相同。

- `@deepseek-ai/cordis`：-`Intercept`；~`Context`, `Events`, `Hook`, `Inject`, `InjectKey`, `ValidationError`, `symbols`
- `@deepseek-ai/cordis-plugin-group`：~`default`
- `@deepseek-ai/cordis-plugin-include`：+`ConfigIssue`, `EntryYamlStringifyOptions`, `PatchResult`, `entryYamlErrorPosition`, `parseEntryYaml`, `stringifyEntryYaml`；-`entryListSchema`；~`ConfigFileError`, `applyEntryPatches`
- `@deepseek-ai/cordis-plugin-loader`：+`EntryValidationError`, `Issue`, `Locate`, `ModuleNotFoundError`, `SourceLocation`, `formatIssue`, `formatIssues`, `formatLocation`, `relocate`, `validateOptions`；~`Entry`, `EntryGroup`, `EntryOptions`, `EntryTree`, `Group`
- `@deepseek-ai/dsh-action-cards`：+`ActionCardFence`, `ActionCardId`；-`ActionCardError`；~`ActionCardDecision`, `ActionCardKind`, `ActionCardProposal`, `ActionCards`, `Config`, `default`
- `@deepseek-ai/dsh-agent`：+`ConsumedWorkFoldState`, `CreateAgentFromDataOptions`, `foldConsumedWorkForEvent`；~`AgentFactory`, `AgentRegistry`, `CreateAgentOptions`, `default`
- `@deepseek-ai/dsh-agent-instructions`：~`loadBaselineInstructions`
- `@deepseek-ai/dsh-agent-loop`：-`CONFIGURED_AGENT_IDENTITIES_KEY`, `ConfiguredAgentIdentities`, `LauncherAgentIdentity`；~`AgentLoop`, `Config`, `default`
- `@deepseek-ai/dsh-agent-preset-registry`：~`AgentPresetRegistry`, `default`
- `@deepseek-ai/dsh-api-gateway`：~`Config`
- `@deepseek-ai/dsh-api-job-controller`：~`JobView`
- `@deepseek-ai/dsh-api-session-controller`：-`ModelCatalog`, `ModelCatalogFailure`, `ModelCatalogModel`, `ModelProviderGroup`, `ModelReasoning`, `ModelReasoningEffort`, `SessionControllerInternals`, `SessionFileReferences`, `SessionOpenWorkspacePathRequest`, `SessionOpenWorkspacePathValue`, `SessionWorkspacePathApplication`；~`Config`, `SessionController`, `SessionForkRequest`, `SessionSummary`, `SessionWireHeader`, `default`
- `@deepseek-ai/dsh-api-settings-controller`：+`ModelCatalog`, `ModelCatalogFailure`, `ModelCatalogModel`, `ModelCatalogSelection`, `ModelController`, `ModelProviderGroup`, `ModelReasoning`, `ModelReasoningEffort`
- `@deepseek-ai/dsh-api-terminal-controller`：+`TerminalHandBackOutcome`；~`AgentTerminal`, `TerminalController`, `WebTerminalInfo`, `default`
- `@deepseek-ai/dsh-api-workspace-controller`：+`WorkspaceArchiveAllSessionsRequest`, `WorkspaceArchiveAllSessionsValue`；~`WorkspaceController`, `default`
- `@deepseek-ai/dsh-api-workspace-files`：+`DesktopFileOpenRequest`, `DesktopFileOpenValue`, `DesktopFiles`, `NativeFileApplication`；~`Config`, `WorkspaceDirectoryEntry`, `WorkspaceFileSearchMatch`, `WorkspaceFiles`, `default`
- `@deepseek-ai/dsh-app-boot`：+`BundlePlugin`, `reportBundlePluginWarnings`；~`ProfileContext`, `ProfileRuntimeResolution`, `RuntimeResolution`, `UnsupportedBundlePlatformError`
- `@deepseek-ai/dsh-atomic-write`：+`FileLockError`
- `@deepseek-ai/dsh-attachment`：~`AttachmentError`, `ImageRequestTarget`, `requestImageDimensions`
- `@deepseek-ai/dsh-attachment-local`：+`RequestImageResizePolicy`；~`Config`, `LocalAttachmentStore`, `default`, `readRequestImageFile`, `requestImageVariantId`
- `@deepseek-ai/dsh-bash-local`：~`LocalBashExecutor`, `default`
- `@deepseek-ai/dsh-bash-sandbox`：~`SandboxBashExecutor`, `default`
- `@deepseek-ai/dsh-client-connection`：+`AuthenticationProvider`, `ConnectionAuthentication`；-`ConnectionAdmission`, `ConnectionIndexRequest`, `ConnectionIndexResponse`, `ConnectionRequestRejection`；~`Config`, `ConnectionConfig`, `ConnectionTrustRequest`, `HostConnectionHandle`, `HostConnectionService`, `PeerAdmission`, `apply`, `clientRequestSchema`, `rpcErrorSchema`, `rpcIdSchema`, `rpcMessageSchema`, `rpcResultSchema`, `serverResponseSchema`
- `@deepseek-ai/dsh-client-hmr`：+`PluginsEventBaseline`, `PluginsEventIncrement`；-`EVENTS_ENDPOINT`；~`PluginsEventFrame`
- `@deepseek-ai/dsh-client-modules`：+`ClientIsolation`；~`BootModuleRow`, `BootPluginRow`, `ClientModuleRegistry`, `WebBootEntry`, `default`
- `@deepseek-ai/dsh-client-shortcuts`：~`Config`, `apply`
- `@deepseek-ai/dsh-client-ui-account-notifications`：~`Config`, `apply`
- `@deepseek-ai/dsh-client-ui-context-menu`：+`Config`；~`apply`
- `@deepseek-ai/dsh-client-ui-conversation`：~`Config`
- `@deepseek-ai/dsh-client-ui-settings-models`：~`Config`, `apply`
- `@deepseek-ai/dsh-client-ui-sidebar-documentpreview`：~`Config`, `apply`
- `@deepseek-ai/dsh-client-ui-theme`：~`Config`, `THEME_PREFERENCES`, `ThemeSettings`
- `@deepseek-ai/dsh-client-ui-workspace`：+`Config`
- `@deepseek-ai/dsh-compaction-basic`：~`BasicCompactionEngine`, `default`
- `@deepseek-ai/dsh-config-editor`：~`ConfigEditor`, `default`
- `@deepseek-ai/dsh-cordis-host-runner`：+`InspectError`, `InspectErrorCode`, `PluginToolError`, `PluginToolErrorCode`；~`CordisInspectRegistryService`, `DynamicCordisRunnerService`, `default`
- `@deepseek-ai/dsh-creation-recommendations`：~`PageData`
- `@deepseek-ai/dsh-credentials`：+`ApiKeyCheck`, `ApiKeyRejection`, `credentialRefConfigured`, `normalizeApiKey`, `resolveCredentialRef`
- `@deepseek-ai/dsh-cua`：+`Config`, `CuaCompanionLauncher`, `CuaOperationInput`, `CuaOperationPrepareEvent`, `CuaOperationSubmitEvent`, `CuaPrograms`, `CuaWindowRead`；~`CuaAccess`, `CuaBackend`, `CuaConfig`, `CuaStartupCapabilities`, `apply`, `installCua`
- `@deepseek-ai/dsh-deepseek-account`：+`AccountRequestCredential`, `ChatHistoryExport`, `ChatHistoryExportAccess`, `ChatHistoryExportRequestOutcome`；~`Config`, `DeepSeekAccount`, `SignInAttemptView`, `default`
- `@deepseek-ai/dsh-deepseek-chat-import`：+`AccountExportArchive`, `AccountExportRequest`, `AccountExportSource`, `AccountRouteHandler`, `ExportConversationErrorCode`, `ExportEntryErrorCode`, `StagedArchive`；~`Config`, `DeepseekChatImportDependencies`, `DeepseekChatImportFailureReason`, `DeepseekChatImportLimits`, `DeepseekChatImportLine`, `DeepseekChatImportRequest`, `DeepseekChatImportResponse`, `ExportConversationError`, `ExportEntryError`, `ExportSourceError`, `UploadRouteHandler`
- `@deepseek-ai/dsh-deepseek-llm-api-extensions`：+`DeepSeekLlmApiHeaderMap`, `DeepSeekLlmApiHeaderProvider`, `DeepSeekLlmApiHeaderRequest`；~`DeepSeekLlmApiExtensionRegistry`, `DeepSeekLlmApiExtensionRequest`, `default`
- `@deepseek-ai/dsh-error`：+`errorMessage`
- `@deepseek-ai/dsh-experimental-client-ui-forge`：+`ForgeChangeCommits`, `ForgeCommitsUpTo`, `ForgeExtensionState`, `ForgeLens`, `ForgeLensFile`, `ForgeLensFrame`, `ForgeLensId`, `ForgeLensInput`, `ForgeLensKeep`, `ForgeLensRequest`, `ForgeLensResult`, `ForgeLensSource`, `ForgeLineRange`, `ForgeLocalWrite`, `ForgeLocalWriteFile`, `ForgeLocalWriteResult`, `ForgeProviderHosts`, `ForgeProviderHostsFrame`, `ForgeRegisteredLens`, `ForgeRemoteBranches`, `ForgeRemoteDefault`, `ForgeReviewChangeRequest`, `ForgeReviewCountFrame`, `ForgeReviewFrame`, `ForgeReviewHost`, `ForgeReviewList`, `ForgeReviewQuery`, `ForgeReviewRepository`, `ForgeWorktreeBases`；-`ForgeBranches`；~`Config`, `ForgeBaseBranch`, `ForgeDiffFile`, `ForgeLocalDiff`, `ForgeLocalScope`, `ForgePanelChangeRequest`, `ForgePanelController`, `ForgePanelWorktree`, `ForgeWorktreeCreation`, `ForgeWorktreeFailure`, `ForgeWorktreeRequest`, `WorktreeRecord`, `default`
- `@deepseek-ai/dsh-experimental-forge`：+`AutoMergeRequest`, `ChangeRequestActivity`, `ChangeRequestActivityItem`, `ChangeRequestAutoMerge`, `ChangeRequestBrief`, `ChangeRequestBriefListener`, `ChangeRequestBriefUpdate`, `ChangeRequestDescription`, `ChangeRequestKnownState`, `ChangeRequestLabel`, `ChangeRequestNoun`, `ChangeRequestStateChange`, `ChangeRequestSummary`, `ChangeRequestViewerReview`, `ChangeRequestWatchOptions`, `ForgeDescription`, `ForgeRegistrationHandle`, `ForgeReviewChange`, `ForgeViewerCapability`, `ForgeViewerFilter`, `ForgeViewerList`, `ForgeViewerOrder`, `ForgeViewerQuery`, `ForgeViewerSource`；~`ChangeRequestSnapshot`, `ForgeFailure`, `ForgeProvider`, `ForgeReadiness`, `ForgeReviewData`, `ForgeService`, `default`
- `@deepseek-ai/dsh-experimental-forge-github`：~`Config`
- `@deepseek-ai/dsh-experimental-forge-session`：+`ForgeCommandArguments`, `ForgeCommandGroup`, `ForgeCommandRule`, `ForgeCommandSelection`；~`BindingRecord`, `CommandEvidence`, `ForgeSessionService`, `PendingCommand`, `default`
- `@deepseek-ai/dsh-experimental-inspector`：+`StallProfileReader`, `StallProfileSummary`；~`Config`, `InspectorHandle`, `InspectorOptions`, `InspectorService`, `InspectorSpec`
- `@deepseek-ai/dsh-experimental-liveshare`：~`LiveshareShares`
- `@deepseek-ai/dsh-experimental-liveshare-protocol`：+`LIVESHARE_OWNER_PLATFORMS`, `LiveshareOwnerPlatform`；~`TunnelShareSpec`, `TunnelWorkerEvent`
- `@deepseek-ai/dsh-experimental-speech-to-text`：+`SpeechAutomaticChoice`, `SpeechFailureCode`, `SpeechTranscriptionError`, `SpeechUnavailableReason`；~`Config`, `SpeechPreparationState`, `SpeechSelection`, `SpeechSelectionPatch`, `default`
- `@deepseek-ai/dsh-experimental-worktree`：+`EnterWorktreeRequest`, `EnteredWorktree`, `WorktreeError`, `WorktreeErrorCode`；~`CreateWorktreePhase`, `CreateWorktreeRequest`, `WorktreeProjectionState`, `WorktreeService`, `createdWorktreeSchema`, `default`, `worktreeProjection`
- `@deepseek-ai/dsh-file-reference`：~`FileReferenceService`, `default`
- `@deepseek-ai/dsh-file-reference-local`：-`DEFAULT_FILE_SEARCH_EXCLUDED_DIRECTORIES`, `DEFAULT_FILE_SEARCH_MAX_ENTRIES`, `DEFAULT_FILE_SEARCH_MAX_RESULTS`, `FILE_REFERENCE_PROMPT`, `WorkspaceFileSearch`, `activeAtToken`, `formatFileMention`；~`LocalFileReferenceService`, `default`
- `@deepseek-ai/dsh-fs`：+`FsWriteBytesOutcome`；~`FileSystem`, `FsDirEntry`, `FsInfo`, `FsPathInfo`, `FsWriteOutcome`, `default`
- `@deepseek-ai/dsh-fs-local`：+`FileOperationHooks`；~`LocalFileSystem`, `default`
- `@deepseek-ai/dsh-fs-sandbox`：~`SandboxedFileSystem`, `default`
- `@deepseek-ai/dsh-goal`：~`GoalErrorCode`, `GoalSnapshotChangeMeta`
- `@deepseek-ai/dsh-home-paths`：+`DshHomeCategory`, `DshPathLocation`, `dshPath`
- `@deepseek-ai/dsh-host-directory-picker-auto`：-`SURFACE_PACKAGES`；~`DirectoryPickerBackendKind`, `resolveDirectoryPickerBackend`
- `@deepseek-ai/dsh-host-plugin-inventory`：~`readPluginInventory`
- `@deepseek-ai/dsh-host-webserver`：+`WebAdmission`, `WebAuthPolicy`, `WebAuthRequest`, `WebAuthenticationRule`, `WebEntryUrl`, `WebFallback`；~`WebResourceRoute`, `WebRoute`, `WebServer`, `WebUpgradeRoute`, `default`
- `@deepseek-ai/dsh-jobs`：~`JOB_ERROR_CODES`, `JobError`, `JobOutcome`, `JobView`
- `@deepseek-ai/dsh-llm`：+`SystemPromptSectionState`, `extractTextContent`, `requestImageBudgetFailure`, `uniqueRequestImageRefs`；-`ApiKeyCheck`, `ApiKeyRejection`, `assertUsableApiKey`, `normalizeApiKey`；~`LLM_FAILURE_CODES`, `LlmRuntime`, `MessageSourceMap`, `SystemPromptMessageSource`, `default`, `requiredImageOffload`
- `@deepseek-ai/dsh-llm-deepseek`：+`DEFAULT_REQUEST_IMAGE_TARGET_BYTES`, `resolveRequestImageTargetBytes`；-`DEFAULT_REQUEST_IMAGE_MAX_BYTES`, `deepSeekApiKeyConfigured`, `rejectDeepSeekAccountToken`, `resolveDeepSeekAccountToken`, `resolveDeepSeekApiKey`, `resolveRequestImageMaxBytes`；~`Config`, `DEFAULT_FILES_API_TIMEOUT_MS`, `DeepSeekAdapter`, `DeepSeekAdapterOptions`, `DeepSeekCatalogModel`, `DeepSeekFileConnection`, `DeepSeekFilePolicy`, `DeepSeekFileStore`, `DeepSeekFilesClient`, `DeepSeekRequestAuth`, `DeepSeekUploadIndex`, `ListingCacheDependencies`, `RequestDefaults`, `catalogModelFields`, `createModelListingCache`, `deepSeekConfigFields`, `registerDeepSeekProvider`
- `@deepseek-ai/dsh-llm-deepseek-account`：-`plainAccountOptions`, `resolveAccountOptions`；~`Config`
- `@deepseek-ai/dsh-llm-deepseek-api-key`：-`plainOptions`, `resolveAdapterOptions`；~`Config`
- `@deepseek-ai/dsh-llm-pi-ai`：+`PiAiProviderRegistration`, `PiAiProviders`, `ProviderRowConfig`；-`recordKeyFor`；~`PiAiAdapter`, `PiAiCompatProfile`, `PiAiModelProfile`, `PiAiProviderProfile`, `ResolvedPiAiProviderProfile`
- `@deepseek-ai/dsh-mcp-client`：+`ConfigInput`, `McpAuthorizationReason`, `McpClientHost`, `McpLocalError`, `McpLocalErrorCode`, `McpOAuthAttemptId`, `McpOAuthAttemptView`, `McpOAuthAuthorization`, `McpOAuthConfig`, `McpOAuthConfigInput`, `McpServerInstance`, `McpToolError`, `McpToolErrorCode`；-`ReconnectSchema`, `SERVER_NAME_PATTERN`, `assertTemplateSyntax`, `connectionStatusOf`, `probeServer`, `resolveReconnectPolicy`；~`McpConnectionStatus`, `McpConnectionStatusHandle`, `StdioConfig`, `StreamableHttpConfig`
- `@deepseek-ai/dsh-mcp-manager`：~`McpManagedServerEntry`, `McpManagedServerView`, `default`
- `@deepseek-ai/dsh-message-feedback`：-`MessageFeedbackSessionNotFound`；~`MessageFeedbackDeleteResult`, `MessageFeedbackFailure`, `MessageFeedbackListResult`, `MessageFeedbackPutResult`, `MessageFeedbackService`, `default`
- `@deepseek-ai/dsh-office-kit`：+`DocumentRenderer`, `EditorDocument`, `EditorEvent`, `EditorInfo`, `EditorViewport`, `OfficeEditorRequest`, `OpenDocumentOptions`, `PresentationControl`, `RuntimeInfo`；~`Config`, `OfficeImagesRequest`, `OfficeImagesResult`, `OfficeKit`, `default`
- `@deepseek-ai/dsh-official-bundles`：+`CONNECTOR_BUNDLES`, `DESKTOP_ONLY_BUNDLES`, `OFFICIAL_CONNECTOR_CATALOG`；~`OfficialBundleCatalogEntry`
- `@deepseek-ai/dsh-otel`：+`Config`, `ExecutionEnvironmentSnapshot`, `SessionLogBatch`, `SessionLogBatchEvent`, `SessionLogBatchSessionFacts`, `ShellImplementation`；-`SessionLogRecord`；~`SessionLogReporter`, `default`
- `@deepseek-ai/dsh-output-retention`：~`RetentionNotice`, `describeOmitted`
- `@deepseek-ai/dsh-package-manifest`：+`ClientAsyncRequireOptions`, `ClientBundleRequire`, `ClientModuleFactory`, `ClientModuleMeta`, `ClientModuleMetaFactory`, `ClientModuleStyleContext`, `ClientModuleStylesheetDescriptor`, `DshClientModuleManifest`
- `@deepseek-ai/dsh-permission-presets`：+`PermissionPresetSetRequest`；~`PermissionPresetService`, `default`
- `@deepseek-ai/dsh-plan-mode`：+`PlanModeError`, `PlanModeErrorCode`；~`PlanModeController`, `PlanUnitState`, `default`, `planProjectionDefinition`
- `@deepseek-ai/dsh-plugin-manager`：+`ListBundlesOptions`, `PluginManagerError`, `PluginManagerErrorCode`；~`ChangeResult`, `ManagementError`, `PluginManager`, `PluginUpdateResult`, `UpdateBundleOptions`, `default`
- `@deepseek-ai/dsh-plugin-market`：+`PluginMarketError`, `PluginMarketErrorCode`；~`default`
- `@deepseek-ai/dsh-plugin-recommendations`：~`PluginData`, `PluginRecommendations`, `RecommendationDetails`
- `@deepseek-ai/dsh-ptc-runtime`：+`PTC_RUNTIME_ERROR_CODES`, `PtcImage`, `PtcInspectableValue`, `PtcOutput`, `PtcRuntimeError`, `PtcRuntimeErrorCode`, `RESERVED_BINDING_WORDS`；-`DUNDER_MEMBER`, `PORTABLE_RESERVED_WORDS`；~`PtcBindingFunction`, `PtcProgramFormat`, `PtcRunFailure`, `PtcRunRequest`, `PtcRunResult`, `PtcRunSpec`, `PtcRuntime`, `default`
- `@deepseek-ai/dsh-ptc-runtime-node`：~`Config`, `NodePtcRuntime`, `default`
- `@deepseek-ai/dsh-pwsh-local`：~`PwshLocalExecutor`, `default`
- `@deepseek-ai/dsh-pwsh-sandbox`：~`SandboxPwshExecutor`, `default`
- `@deepseek-ai/dsh-repeat-tool-reminder`：~`Config`
- `@deepseek-ai/dsh-sandbox`：+`EscalationHost`, `SANDBOX_RUNNERS`, `SandboxBackendDescription`, `SandboxRunner`, `remoteSandboxPolicy`；~`EscalationRequest`, `SandboxProvider`, `default`
- `@deepseek-ai/dsh-sandbox-local`：~`LocalSandboxProvider`, `default`
- `@deepseek-ai/dsh-sandbox-policy`：~`SandboxPolicyService`, `default`
- `@deepseek-ai/dsh-schedule`：+`AutomationCandidate`, `SourceError`, `SourceErrorCode`；~`ScheduleService`, `default`
- `@deepseek-ai/dsh-sdk-jsonrpc-server`：+`RuntimeObservation`, `RuntimeProcessEvent`；~`HarnessSdkJsonRpcServer`, `HarnessSdkJsonRpcServerOptions`, `JsonRpcConfig`
- `@deepseek-ai/dsh-sdk-protocol`：~`SessionPromptParams`, `SessionQueryParams`, `SessionResumeParams`
- `@deepseek-ai/dsh-session`：+`CheckSessionLogResult`, `MESSAGE_PROJECTION_EVENT_TYPES`, `SessionConstructionOptions`, `SessionHeaderMeta`, `SessionOrigin`, `SessionSeedMode`, `SurfaceTransitionValidator`, `SystemSurfaceNode`, `assertSourceEventReferences`, `buildSessionHeader`, `checkSessionLog`, `needsInheritedSeedMarker`, `validateSessionEventData`, `validateSurfaceMetadata`；-`CreateSessionOptions`, `PrepareSessionOptions`, `RestoredSessionOptions`, `SessionForkSource`, `SessionPreparation`, `SessionPreparationOptions`, `appendPluginRecord`, `canonicalHeader`, `default`, `foldRequestHeader`, `foldSurface`, `headerEquals`, `pluginRecordOf`；~`PluginRecordMap`, `Session`, `SessionEventMap`, `SessionHeader`, `SessionStore`, `SessionSurface`
- `@deepseek-ai/dsh-session-format`：~`SessionFormatHeader`
- `@deepseek-ai/dsh-session-format-v2-to-v3`：~`releasedV3SessionFormatCodec`
- `@deepseek-ai/dsh-session-format-v3-to-v4`：~`releasedV3SessionFormatCodec`, `releasedV4SessionFormatCodec`
- `@deepseek-ai/dsh-session-log-deepseek`：+`DeepSeekSessionLogWireEnvironment`；~`Config`, `DeepSeekSessionLogExtension`, `DeepSeekSessionLogWireHeader`, `SessionLogDeepSeekService`
- `@deepseek-ai/dsh-session-persistence`：~`SessionHeader`, `SessionPersistenceCreateOptions`
- `@deepseek-ai/dsh-session-persistence-jsonl`：+`JsonlSessionPersistence`
- `@deepseek-ai/dsh-session-projection`：+`ProjectionStateMeta`；-`ProjectionCheckpoint`, `ProjectionCheckpointRow`；~`ProjectionSnapshot`, `SessionProjectionMap`, `SessionProjectionRegistry`, `default`
- `@deepseek-ai/dsh-session-projection-cache`：+`CachedSnapshotOptions`, `CheckpointRows`；-`checkpointRow`；~`SessionProjectionCache`, `checkpointIdentity`, `checkpointRecord`, `default`, `projectionCacheDomainSpec`
- `@deepseek-ai/dsh-session-query`：+`SessionListMetadata`；~`ColdSessionLog`, `SessionObservation`, `SessionQueryEngine`, `default`
- `@deepseek-ai/dsh-session-query-sqlite`：~`SqliteSessionQueryEngine`, `default`
- `@deepseek-ai/dsh-session-reference`：~`SessionReferenceResolver`, `default`
- `@deepseek-ai/dsh-session-telemetry`：~`SessionTelemetryCoordinator`
- `@deepseek-ai/dsh-session-telemetry-otel`：~`Config`, `OpenTelemetrySessionBackend`, `default`
- `@deepseek-ai/dsh-session-title`：~`SessionTitleService`, `default`
- `@deepseek-ai/dsh-shell`：+`ShellDialect`, `ShellProgram`；~`ShellExecutor`, `default`
- `@deepseek-ai/dsh-skill`：+`SkillError`, `SkillErrorCode`；~`SkillLookupOptions`, `SkillResourceBase`, `SkillViewOptions`
- `@deepseek-ai/dsh-skill-filesystem`：~`FileSystemSkillProvider`
- `@deepseek-ai/dsh-storage`：~`KvUnitDescriptor`
- `@deepseek-ai/dsh-storage-domain`：~`DomainSpec`
- `@deepseek-ai/dsh-subagent`：+`SubagentCapacity`, `SubagentErrorCode`, `SubagentSelectModelReceipt`, `SubagentSelectModelRequest`；-`ContinuableCreateRequest`, `ContinuableCreateSpec`；~`ContinuableSubagentDescriptorInput`, `SubagentDepthError`, `SubagentError`, `SubagentProvider`, `SubagentRuntime`, `SubagentTimingProjection`, `childSessionMeta`, `default`
- `@deepseek-ai/dsh-subprocess`：~`SubprocessTerminalActivity`, `SubprocessTerminalEnvironment`
- `@deepseek-ai/dsh-system-prompt`：+`SystemUpdate`；~`AssembleContext`, `AssembledSection`, `Config`, `PromptAssembly`, `PromptSection`, `SystemPrompt`, `default`
- `@deepseek-ai/dsh-terminal`：+`TerminalSessionControl`；~`TerminalBackendSession`, `TerminalSessionSnapshot`, `TerminalSpawnResult`
- `@deepseek-ai/dsh-terminal-panel`：~`GUIDANCE`
- `@deepseek-ai/dsh-tool-fs-search`：~`RipgrepRun`
- `@deepseek-ai/dsh-tool-goal`：~`apply`
- `@deepseek-ai/dsh-tool-ralph`：+`RalphError`, `RalphErrorCode`
- `@deepseek-ai/dsh-tool-skill`：~`Config`
- `@deepseek-ai/dsh-tool-subagent`：~`apply`
- `@deepseek-ai/dsh-tool-todo`：+`ReminderConfig`；~`Config`
- `@deepseek-ai/dsh-tool-web`：~`applyWebFetchTool`, `applyWebSearchTool`
- `@deepseek-ai/dsh-tool-workspace-dependencies`：+`WorkspaceDependencyError`, `WorkspaceDependencyErrorCode`
- `@deepseek-ai/dsh-tools`：+`AgentToolRegistry`, `HostUnavailableError`, `HostUnsupportedError`, `NativeToolRegistry`, `ToolCallParent`, `ToolCompositionError`, `ToolGuidance`, `ToolHostId`, `ToolHostMode`, `ToolHostTarget`, `ToolRegistry`, `ToolRegistryUnavailableError`, `ToolStep`；-`ResolvedToolSet`, `ToolActivationContext`, `ToolActivationError`, `ToolExecutor`, `ToolExecutorUnavailableError`, `ToolModelInput`, `ToolPromptSection`, `ToolRegistrationOptions`；~`ToolBatchInput`, `ToolDefinition`, `ToolDispatchExecution`, `ToolExecution`, `ToolExecutionInput`, `ToolRunContext`, `ToolRuntime`, `ToolsService`, `default`
- `@deepseek-ai/dsh-typert-protocol`：~`RemoteErrorDetailsMap`, `TypertRegistryChange`, `createTypertRemoteInfo`
- `@deepseek-ai/dsh-typert-registry`：~`typertEndpoint`
- `@deepseek-ai/dsh-user-questions`：~`AskUserQuestionIntent`
- `@deepseek-ai/dsh-util-crypto`：+`base64ToBytes`
- `@deepseek-ai/dsh-util-values`：+`hasPlainPrototype`, `readBrowserModel`, `readBrowserUserAgent`
- `@deepseek-ai/dsh-util-workspace-path`：+`relativeDirectoryUnder`, `relativePathUnder`
- `@deepseek-ai/dsh-web-app`：~`internals`
- `@deepseek-ai/dsh-web-search-deepseek`：~`DeepSeekSearchProvider`, `DeepSeekSearchProviderOptions`
- `@deepseek-ai/dsh-workflow`：~`WorkflowError`, `WorkflowErrorCode`, `WorkflowResult`, `WorkflowResultInfo`
- `@deepseek-ai/dsh-working-directory`：+`WorkingDirectoryHost`；~`WorkingDirectoryError`, `WorkingDirectoryService`, `default`
- `@deepseek-ai/dsh-workspace`：+`ActiveWorkspaceSession`, `Config`, `WorkspaceActiveSessionsError`；~`Workspace`, `WorkspaceRegistry`, `default`, `workspaceDomainState`, `workspaceRecord`
- `@deepseek-ai/libreoffice-kit`：~`ENGINE_VERSION`, `IMAGE_FORMATS`

合计：新增 289 个、删除 82 个、签名变化 410 个符号。
