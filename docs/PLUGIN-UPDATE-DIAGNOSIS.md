# 为什么只有 `dsh-engineering-suite` 不会被 `dsh plugin update` 升级

- 诊断对象：`~/.dsh/profiles/tui`（**只读**，诊断前后 sha256 一致）
- 复现方式：把 `package.json` / `pnpm-workspace.yaml` / `pnpm-lock.yaml` 复制到 `.tmp/` 下解算，**不安装、不编译、不碰真实 profile**
- 环境：pnpm `12.18.0`、node `v24.18.0`、dsh `0.2.2-rc.5`、git `2.50.1`
- 结论一句话：**解算层没问题。根因是升级命令传错了目标——传的是仓库路径 `kovey/dsh-engineering-suite`，而不是依赖名 `dsh-engineering-suite`。pnpm 对前者匹配不到任何已声明的依赖，于是什么都不做（pnpm 12 下退出码 0、`Done in 10.5s`、lockfile 一字不改）；对后者才会把我们的包解到 `03f295b`（v0.9.1）。**

---

## 0. 四个问题的直接回答

| 问题 | 回答 |
|------|------|
| **根因是什么** | **命令目标写错**。真实 profile 的 `.plugin-manager` 日志里，唯一的 5 条本项目相关记录是同一条失败命令：`pnpm update kovey/dsh-engineering-suite`（11-13 11:27–11:40，连续 5 次，全部 `exit code 1`）。把同一个参数放到今天的 pnpm 12.18 上：**退出码 0、`Done in 10.5s`、lockfile 不变**（§3.3）；**同一目录**里只把参数换成 `dsh-engineering-suite`，立刻变成 `03f295b4…`（§3.4）。所以不是"升不上去"，而是"这条命令根本没在升它"。 |
| **证据是哪几行** | ① `~/.dsh/profiles/tui/.plugin-manager/logs/operation-{k9Ivx3,kj6b1w,EEbTn1,f5RUmK,1Rtti1}/pnpm.log` 五份，内容逐字相同：`Command failed with exit code 1: pnpm update kovey/dsh-engineering-suite`；② §3.4 的同目录 A/B 对照（同一份副本，只改一个参数，一个 0 字节改动、一个解到 `03f295b`）；③ `.tmp` 里 `pnpm update --lockfile-only` 的原文输出（§3.1）。 |
| **要修哪里** | **不一定要改代码**：把升级命令的目标写成依赖名。`dsh plugin update dsh-engineering-suite` 或裸 `dsh plugin update` 都能升（§3.1/§3.4）。如果要让它"永远不可能传错"，改动点在**发起更新的那一侧**（谁把 `kovey/dsh-engineering-suite` 这个仓库路径当成了包标识）——见 §8。另外，命令修好之后还有**第二道坎**（安装期构建，§6），那才需要动仓库或 profile。 |
| **为什么恰好是我们这个包** | 因为只有我们的包被用**仓库路径**去更新。另外三个是 11-25 在两次独立操作里更新成功的（`dsh-memory` + `dsh-chat-interaction` 于 15:42、`dsh-nvim-tui` 于 20:08，目录 mtime 与 `pnpm-lock.yaml` 的 20:08:15 完全对得上），我们的包目录 mtime 停在 11-17 再没动过。**不是 pnpm 偏爱谁，是三次调用的参数不一样。** |

---

## 1. 复现方式与"真实 profile 未被改动"的证明

```console
$ mkdir -p .tmp/update-probe .tmp/logs
$ cp ~/.dsh/profiles/tui/package.json         .tmp/update-probe/package.json
$ cp ~/.dsh/profiles/tui/pnpm-workspace.yaml  .tmp/update-probe/pnpm-workspace.yaml
$ cp ~/.dsh/profiles/tui/pnpm-lock.yaml       .tmp/update-probe/pnpm-lock.yaml
$ ls -la .tmp/update-probe
-rw-r--r--  1 zhangyong  staff   1144 Dec  2 11:11 package.json
-rw-r--r--  1 zhangyong  staff  27358 Dec  2 11:11 pnpm-lock.yaml
-rw-r--r--  1 zhangyong  staff    264 Dec  2 11:11 pnpm-workspace.yaml
```

副本与原件逐字节一致：

```console
$ shasum -a 256 ~/.dsh/profiles/tui/{package.json,pnpm-workspace.yaml,pnpm-lock.yaml}
656aaca45ffdc8699103c71e5736be908e8336aa99e6d9b012ad8834f3343be4  package.json
5391594c6c9241280f64915c6cbb2498862e29f20bdba1eaf28a912a1225e9b3  pnpm-workspace.yaml
fba04f7f2277579bad776f2372582eedc0bf7be99dc0ffa84ba5ae0fb6c9d7a4  pnpm-lock.yaml
# 副本三个文件 sha256 与上面完全相同
```

> 全程只跑 `--lockfile-only`（只解算、不落 `node_modules`、不跑脚本）与只读命令。`.tmp/update-probe` 跑完后**没有生成 `node_modules`**。

---

## 2. 四个包在原始 lockfile 里的逐字记录（AC-001）

`lockfileVersion: '9.0'`，`importers['.'].dependencies` 原文：

| 包 | `specifier` | 解析结果 `version`（原文） | `packages` 段的 `version` |
|----|-------------|------------------------------|---------------------------|
| `dsh-chat-interaction` | `github:kovey/dsh-chat-interaction` | `…/dsh-chat-interaction/tar.gz/8d943ba6320b886f7630145d61b2953a4d98908d(debug@4.4.3)` | `0.3.10` |
| `dsh-engineering-suite` | `github:kovey/dsh-engineering-suite` | `…/dsh-engineering-suite/tar.gz/ef6711672e30e510a0b4adc3c44c719709875c75` | `0.8.13` |
| `dsh-memory` | `github:kovey/dsh-memory` | `…/dsh-memory/tar.gz/6006845bc2c60abfa3760e9426e34ac347551349` | `0.4.2` |
| `dsh-nvim-tui` | `github:kovey/dsh-nvim-tui` | `…/dsh-nvim-tui/tar.gz/7789ae202a763d8e1462c40179da633ea6e19200` | `0.6.10` |

四条 `resolution` **完全同构**（排除"resolution 写法差异"这个假设）：

```yaml
  dsh-chat-interaction@…/tar.gz/8d943ba6…:
    resolution: {gitHosted: true, integrity: sha512-MHWJZ2cs…, tarball: https://codeload.github.com/kovey/dsh-chat-interaction/tar.gz/8d943ba6…}
  dsh-engineering-suite@…/tar.gz/ef671167…:
    resolution: {gitHosted: true, integrity: sha512-kFY0+DBi…, tarball: https://codeload.github.com/kovey/dsh-engineering-suite/tar.gz/ef671167…}
  dsh-memory@…/tar.gz/6006845b…:
    resolution: {gitHosted: true, integrity: sha512-IZjeIVOY…, tarball: https://codeload.github.com/kovey/dsh-memory/tar.gz/6006845b…}
  dsh-nvim-tui@…/tar.gz/7789ae20…:
    resolution: {gitHosted: true, integrity: sha512-DixaQqY8…, tarball: https://codeload.github.com/kovey/dsh-nvim-tui/tar.gz/7789ae20…}
```

### 远端真实状态（`git ls-remote`，2026-12-02）

| 仓库 | 远端 `main` HEAD | lockfile 里的 commit | 状态 |
|------|------------------|----------------------|------|
| `dsh-engineering-suite` | `03f295b4dbfa4b9f6d48b6f0be719a154f7dc629` | `ef6711672e30e510a0b4adc3c44c719709875c75` | **落后**（`main` 的 `package.json` = `0.9.1`） |
| `dsh-memory` | `6006845bc2c60abfa3760e9426e34ac347551349` | 同左 | 已最新 |
| `dsh-chat-interaction` | `8d943ba6320b886f7630145d61b2953a4d98908d` | 同左 | 已最新 |
| `dsh-nvim-tui` | `7789ae202a763d8e1462c40179da633ea6e19200` | 同左 | 已最新 |

> 两个细节必须说清：
> 1. **"其它三个照常前进"无法观测**——它们本就钉在远端 `main` HEAD，`main` 之后没动，所以"没变化"就等于"已经最新"。这也说明 11-25 那两次更新是真的把它们解到了当时的最新。
> 2. **`v0.9.1` tag ≠ `main` HEAD**：`refs/tags/v0.9.1` = `48d87843fd4d61bdea8736d6f5a100cd5eee1f7f`，`main` = `03f295b4…`（tag 之后还有提交，`package.json` 仍是 `0.9.1`）。裸 spec `github:kovey/…` 跟的是 **`main` HEAD**，不是 tag——锁到 `03f295b` 是正确行为。

---

## 3. 解算探针：五种命令的前后对照（AC-002）

统一命令形状（`--store-dir` 指向 `.tmp/` 内的临时 store，避免污染真实 store）：

```bash
pnpm <命令> --lockfile-only --store-dir …/.tmp/pnpm-store
```

### 3.1 裸 `pnpm update`（等价于 `dsh plugin update` 不带参数）

```console
$ cd .tmp/update-probe
$ pnpm update --lockfile-only --store-dir …/.tmp/pnpm-store
✓ Lockfile passes supply-chain policies (verified 21h ago)
[WARN] Issues with peer dependencies found. Run "pnpm peers check" to list them.
Done in 8.8s using pnpm v12.18.0
[exit code: 0]        # stderr 为空
```

→ **我们的包被解到 `03f295b4…`（0.9.1）**。lockfile 里唯一变化的 git 依赖就是我们这条：

```console
$ diff -u ~/.dsh/profiles/tui/pnpm-lock.yaml .tmp/update-probe/pnpm-lock.yaml | grep -E "^[+-]  dsh-"
-  dsh-engineering-suite@…/tar.gz/ef67116…:
+  dsh-engineering-suite@…/tar.gz/03f295b…:
-  dsh-engineering-suite@…/tar.gz/ef67116…: {}
+  dsh-engineering-suite@…/tar.gz/03f295b…: {}
```

副作用：裸 `pnpm update` 会顺手改写 `package.json` 的两个 semver 区间（正常行为，与 git 依赖无关）：

```diff
-    "@larksuiteoapi/node-sdk": "^1.74.0",       +    "@larksuiteoapi/node-sdk": "^1.77.0",
-    "@types/node": "^26.6.6",                   +    "@types/node": "^26.6.11",
```

### 3.2 指名更新——**依赖名**（第二个干净副本）

```console
$ cd .tmp/probe-targeted
$ pnpm update dsh-engineering-suite --lockfile-only --store-dir …/.tmp/pnpm-store
✓ Lockfile passes supply-chain policies (verified 22h ago)
[WARN] Issues with peer dependencies found. Run "pnpm peers check" to list them.
Done in 9.3s using pnpm v12.18.0
[exit code: 0]
```

→ 解到 `03f295b4…`，且 `package.json` **逐字节不变**（`diff -q` 无输出）。这正好解释真实 profile 里 `package.json` 的 mtime 为何停在 11-17——11-25 的两次操作是**指名更新**，不是裸 `pnpm update`。

### 3.3 指名更新——**仓库路径**（第三个干净副本，复现那条历史命令）

```console
$ cd .tmp/probe-badarg
$ pnpm update kovey/dsh-engineering-suite --lockfile-only --store-dir …/.tmp/pnpm-store
✓ Lockfile passes supply-chain policies (verified 22h ago)
[WARN] Issues with peer dependencies found. Run "pnpm peers check" to list them.
Done in 10.5s using pnpm v12.18.0
[exit code: 0]        # ← 注意：成功退出
```

→ **lockfile 一字未改，我们的包仍然停在 `ef671167…`**：

```console
$ grep -A2 "^      dsh-engineering-suite:" .tmp/probe-badarg/pnpm-lock.yaml
      dsh-engineering-suite:
        specifier: github:kovey/dsh-engineering-suite
        version: https://codeload.github.com/kovey/dsh-engineering-suite/tar.gz/ef6711672e30e510a0b4adc3c44c719709875c75
$ diff -q ~/.dsh/profiles/tui/package.json .tmp/probe-badarg/package.json && echo IDENTICAL
IDENTICAL
```

`kovey/dsh-engineering-suite` 不是依赖名（依赖键是 `dsh-engineering-suite`），pnpm 把它当成"要装的另一个包"去处理，匹配不到任何已声明依赖，于是**什么都不做，还报告成功**。

### 3.4 决定性对照：**同一份副本，只改一个参数**

在 `3.3` 用过的那个目录里，只把参数从 `kovey/dsh-engineering-suite` 换成 `dsh-engineering-suite`：

```console
$ cd .tmp/probe-badarg                      # 还是同一个目录
$ pnpm update dsh-engineering-suite --lockfile-only --store-dir …/.tmp/pnpm-store
✓ Lockfile passes supply-chain policies (verified 22h ago)
[WARN] Issues with peer dependencies found. Run "pnpm peers check" to list them.
Done in 8.8s using pnpm v12.18.0
[exit code: 0]

$ grep -A2 "^      dsh-engineering-suite:" pnpm-lock.yaml
      dsh-engineering-suite:
        specifier: github:kovey/dsh-engineering-suite
        version: https://codeload.github.com/kovey/dsh-engineering-suite/tar.gz/03f295b4dbfa4b9f6d48b6f0be719a154f7dc629
```

| 同一目录、同一 lockfile、同一 pnpm | 退出码 | 耗时 | 我们的包 |
|---|---|---|---|
| `pnpm update kovey/dsh-engineering-suite` | 0 | 10.5s | `ef671167…`（**没动**） |
| `pnpm update dsh-engineering-suite` | 0 | 8.8s | **`03f295b4…`（0.9.1）** |

**这是本次诊断的核心证据：问题不在 spec 形式、不在 lockfile、不在 allowBuilds、不在 pnpm 配置，而在"传给 pnpm 的那个名字"。**

### 3.5 附赠结论：`install` 永远不会升级

```console
$ cd .tmp/probe-install
$ pnpm install --lockfile-only --store-dir …/.tmp/pnpm-store
✓ Lockfile passes supply-chain policies (verified 22h ago)
Done in 32ms using pnpm v12.18.0
[exit code: 0]
# lockfile 一字未改，我们的包仍是 ef671167…
```

`install` 在"lockfile 与 `package.json` 一致"时**不重新解析 git 依赖**。只有 `update` / `add` 会重新解算；走 `install` 的路径（例如 `dsh plugin install`）对四个包都不会有升级效果，排查时别把两条路径混为一谈。

### 3.6 关键否证：`--lockfile-only` **不跑构建**

五次运行的 stdout 里**一行 `prepare-install:` 都没有**（该脚本每次都会打印 `prepare-install: 构建 N 个包…`，失败会打印 `prepare-install: 找不到 typescript 编译器…`），耗时 8.8s / 9.3s / 10.5s / 32ms。→ **解算阶段不执行 `prepare`**，构建发生在安装（link）阶段，`--lockfile-only` 探针覆盖不到（§6）。

---

## 4. 逐项排除（AC-003）

| # | 假设 | 结论 | 证据 |
|---|------|------|------|
| 1 | **spec 形式不一致** | ❌ 不是 | 四条 `specifier` 逐字相同：`github:kovey/<repo>`（§2） |
| 2 | **`overrides` / `catalog` / `onlyBuiltDependencies` 干扰** | ❌ 不是 | `pnpm-workspace.yaml` 全文只有 `packages`、`nodeLinker`、`autoInstallPeers`、`allowBuilds` 两条；三个键都**不存在**（`onlyBuiltDependencies` 只有被注释的两行） |
| 3 | **`resolution` 写法不同** | ❌ 不是 | 四条都是 `{gitHosted: true, integrity: sha512-…, tarball: …}`（§2） |
| 4 | **`pnpm update` 与 `pnpm update <pkg>` 行为不同** | ❌ 不是 | 两种正确写法都能解到 `03f295b`（§3.1、§3.2）；差别不在"带不带参数"，在"参数是什么"（§3.4） |
| 5 | **pnpm 版本行为** | ❌ 不是 | 同一版本 `12.18.0` 下，两个参数给出相反结果（§3.4）；旧版本下同一条命令是 exit 1（§5.1），结果一样是"不升级" |
| 6 | **`minimumReleaseAge` / `updateConfig` 等设置** | ❌ 不是 | `pnpm config list`（副本内）只有 `registry`/`registries`/`allowBuilds`/`autoInstallPeers`/`nodeLinker`/`packages`/`userAgent`；`~/.npmrc` 与 profile 下 `.npmrc` 都不存在 |
| 7 | **我们仓库根的 `pnpm-workspace.yaml` / `packageManager`** | ❌ 不是 | 解算发生在 **profile 目录**，用的是 profile 的 workspace 文件；本次探针里解算成功，等于直接否证 |
| 8 | **`allowBuilds` 挡住了构建** | ❌ 不是本次根因；⚠️ 是**下一步**的风险 | 该键是**放行**（`…@git+https://…: true`），不是拦截。它影响的是安装期构建（§6），不影响解算——`kovey/…` 那条命令连解算都没触发 |
| 9 | **包内 `prepare` 影响解算** | ❌ 不影响解算；✅ 影响安装 | `--lockfile-only` 下 `prepare` 一次都没跑（§3.6），解算照样到 `03f295b` |
| 10 | **dsh 兼容性门禁拒绝 0.9.1 并回滚** | ❌ 不是 | 直接调用 dsh 自己的判定函数（运行时 `0.2.2-rc.5`）：`0.8.13` → `COMPATIBLE`、`0.9.1` → `COMPATIBLE`（见下）。不会触发 `restore()` |

兼容性判定实测（不是推理）：

```console
$ node .tmp/compat-check.mjs
running dsh runtime version: 0.2.2-rc.5
0.8.13 (installed, ef671167): COMPATIBLE (no unmet requirement)
0.9.1  (remote main, 03f295b): COMPATIBLE (no unmet requirement)
[exit code: 0]
```

两版 `package.json` 的 dsh 相关字段都为空（无 `engines.dsh`、无 `peerDependencies`）。按 `@deepseek-ai/dsh-app-boot/src/plugin-compatibility.ts` 的 `unmetRequirements()`（有 `engines.dsh` 只看它，否则看 `@deepseek-ai/dsh*` peers），两版都没有不满足项 → 不会被判不兼容。

---

## 5. 根因：更新命令的目标写成了仓库路径（已证明）

### 5.1 `.plugin-manager` 里留下了 5 条铁证

该目录一共 **74 个操作**，其中 **9 个** `pnpm.log` 非空。9 个里有 **4 个**是历史兼容性警告（`dsh-vision-bridge@0.1.0`、`dsh-memory@0.3.1`，与本次无关），另外 **5 个**内容逐字相同：

```console
$ find ~/.dsh/profiles/tui/.plugin-manager/logs -name pnpm.log -size +0
./operation-emQUy7/pnpm.log   # 1116B  09-29  dsh-vision-bridge 兼容性警告
./operation-1Rtti1/pnpm.log   #   72B  11-13  ← 失败命令
./operation-m2EvMh/pnpm.log   # 1402B  10-19  dsh-memory 兼容性警告
./operation-2MRXBi/pnpm.log   # 1116B  09-29  dsh-vision-bridge 兼容性警告
./operation-1hdc42/pnpm.log   # 1116B  09-29  dsh-vision-bridge 兼容性警告
./operation-EEbTn1/pnpm.log   #   72B  11-13  ← 失败命令
./operation-f5RUmK/pnpm.log   #   72B  11-13  ← 失败命令
./operation-k9Ivx3/pnpm.log   #   72B  11-13  ← 失败命令
./operation-kj6b1w/pnpm.log   #   72B  11-13  ← 失败命令

$ cat operation-k9Ivx3/pnpm.log          # 其余 4 份（kj6b1w/EEbTn1/f5RUmK/1Rtti1）内容完全相同
Command failed with exit code 1: pnpm update kovey/dsh-engineering-suite
```

**时间点**：11-13 的 11:27、11:29、11:31、11:35、11:40——13 分钟内连续 5 次，典型的"改一下再试一次"。

**当天随后发生的事**（`pnpm-workspace.yaml` 的 4 个 `.bak`）：14:13、14:16、14:18 连续三次修改 `allowBuilds`（从空 → `'…@git+https://…': true`），11-18 09:43 又加了一次 `protobufjs` 与 `strictDepBuilds: false`。**也就是说：当时看到的失败被当成了"构建许可问题"，而命令里的目标写错这件事没有被发现。**

> 为何这 5 条只留下 execa 的一句话：`@deepseek-ai/dsh-plugin-manager/src/operations.ts:487-493`——子进程失败且**没有捕获到输出**时，日志里写的就只有 `result.shortMessage`。CLI 模式下 pnpm 的 stdout/stderr 是 `inherit`（`operations.ts:386-393`，配合 `dsh/src/plugin.ts:85-92` 的 `execution: 'cli'`），所以 pnpm 自己打印的内容不会进这个文件。**这也意味着：现在再跑，日志依旧不会告诉你原因，输出只在你终端里。**

### 5.2 `dsh plugin <args>` 就是把参数原样交给 pnpm

`~/.nvm/.../@deepseek-ai/dsh/src/plugin.ts:71-98`：

```ts
const result = profile === 'desktop'
  ? await withFileLock(… runProfilePnpm(context, args, options) …)
  : await runPluginCommand(context, args, options)      // ← tui profile 走这里
```

`@deepseek-ai/dsh-plugin-manager/src/operations.ts:597-610` 里 `runPluginCommand` 直接 `return runProfilePnpm(context, args, options)`，而 `runProfilePnpm` 用 `execa('pnpm', [...args], { cwd: dir })` 执行。**没有包名解析、没有别名归一化——你给什么，就变成 pnpm 的第几个参数。**

这也解释了为什么 `dsh plugin update kovey/dsh-engineering-suite` 和 `pnpm update kovey/dsh-engineering-suite` 的行为完全一致（§3.3）。

### 5.3 为什么这个错特别难发现

| 观感 | 实际 |
|------|------|
| "命令跑完了，没报错" | pnpm 12 退出码 **0**，还打印 `Done in 10.5s`（§3.3） |
| "大概升了但没生效" | lockfile 与 `package.json` **一个字节都没变**（§3.3） |
| "日志里应该有原因" | 5 条历史日志只有一句 `Command failed with exit code 1: pnpm update kovey/…`；成功的那次连日志都不会写（§5.1） |
| "另外三个能升，说明网络/权限没问题" | 另外三个是被用**正确的名字**更新的（§0 第 4 问） |

旧版 pnpm 下这条命令直接 `exit 1`（日志原文），新版 pnpm 12.18 下变成"成功但空转"。**两种表现都等价于"我们的包没升级"，只是后者更沉默。**

---

## 6. 第二道坎：命令修好之后，安装期构建仍会拦你

这一节是**下一步的风险**，不是本次"没升级"的原因（原因见 §5）。

> **2026-12-02 补记（以 §10 为准）**：§10 的实测推翻/补全了本节的推断。pnpm 12 在 `allowBuilds` 命中后**会**在临时 checkout 里跑 `prepare` 并成功构建 16 个 `dist`；真正的第二道坎是 pnpm 随后用 npm-packlist 重新打包 prepared tree，而仓库 `.gitignore` 里的 `dist/` 让这些产物被过滤掉。并且 `pnpm update`（`dsh plugin update` 的实际命令）不会运行 root project 的 `postinstall`，所以 profile 里那条"装完再构建"的脚本救不了 update。详见 §10。

### 6.1 只有我们的包需要在安装期构建

| 包 | 版本 | `scripts.prepare` | `dsh.bundle` | `files` | 在 `allowBuilds` 里 |
|----|------|-------------------|--------------|---------|---------------------|
| **`dsh-engineering-suite`** | 0.8.13 | **`node scripts/prepare-install.mjs`** | **无** | **无**（整仓都装：`packages/`、`docs/`、`test/`、`scripts/`） | **是**（`…@git+https://github.com/kovey/dsh-engineering-suite.git: true`） |
| `dsh-memory` | 0.4.2 | 无 | `{patch: "./cordis.patch.yml"}` | `dist/`, `docs/`, … | 否 |
| `dsh-chat-interaction` | 0.3.10 | 无 | `{patch: "./cordis.patch.yml"}` | `dist/`, `examples/`, … | 否 |
| `dsh-nvim-tui` | 0.6.10 | 无 | `{patch: "./cordis.patch.yml"}` | `lib`, `nvim`, … | 否 |

上游 `package.json`（`raw.githubusercontent.com` 拉取，两个 commit 逐字段 diff）：`0.8.13`（`ef671167`）与 `0.9.1`（`03f295b`）**只有 `version` 不同**，其余完全一致——`private: true`、`engines: {node: "^22.19 || >=24"}`、`prepare: "node scripts/prepare-install.mjs"`、**没有 `files`**、**没有 `dsh` 字段**、没有 `peerDependencies`、没有 `engines.dsh`。**升级到 0.9.1 不会改变构建形状，它照样需要构建。**

### 6.2 这个 `prepare` 只能在 profile 里就地跑

`~/.dsh/profiles/tui/node_modules/dsh-engineering-suite/scripts/prepare-install.mjs`：

```js
// :76-86  —— 编译器只在这三个位置找
function resolveTsc() {
    const candidates = [
        path.join(ROOT, 'node_modules', 'typescript', 'bin', 'tsc'),               // ① 包内
        path.join(path.dirname(ROOT), 'typescript', 'bin', 'tsc'),                 // ② 上一层 node_modules（= profile 根）
        path.join(path.dirname(path.dirname(ROOT)), 'typescript', 'bin', 'tsc'),   // ③
    ]
    …
}
// :196-199 —— 找不到编译器 = 安装失败
if (tsc === undefined) fail('找不到 typescript 编译器：请安装依赖…')
// :208-211 —— 任一包编译失败 = 安装失败，并删掉本次新建的 dist
if (failed.length > 0) { removeFresh(freshDists); fail(`构建失败：${failed.join(', ')}…`) }
// :153-155 —— 只有"父目录恰好叫 node_modules"时才建立 bundle 软链
const parent = path.dirname(ROOT)
if (path.basename(parent) !== 'node_modules') return { linked: 0, skipped: [] }
```

实测：候选 ② 成立、候选 ① 不成立：

```console
$ ls -la ~/.dsh/profiles/tui/node_modules/typescript/bin/tsc
-rwxr-xr-x  1 zhangyong  staff  45 Nov 13 14:13 node_modules/typescript/bin/tsc
$ ls -la ~/.dsh/profiles/tui/node_modules/dsh-engineering-suite/node_modules/typescript/bin/tsc
ls: …/dsh-engineering-suite/node_modules/typescript/bin/tsc: No such file or directory
```

`typescript` 在包里是 **devDependency**（`"typescript": "^5.9.3"`），git 依赖的 devDependencies 不随依赖安装。**所以这个 `prepare` 是给 profile 的 `postinstall` 用的，不是给 pnpm 的 git 构建用的**——profile 里正好有：

```json
"scripts": { "postinstall": "node node_modules/dsh-engineering-suite/scripts/prepare-install.mjs" }
```

### 6.3 时间线（能对上所有 mtime）

| 时间 | 事件 | 证据 |
|------|------|------|
| 11-13 11:27–11:40 | 5 次 `pnpm update kovey/dsh-engineering-suite` → exit 1 | 5 份 `pnpm.log`（§5.1） |
| 11-13 14:13–14:18 | 三次改 `allowBuilds`（空 → `…git+…: true`） | 3 个 `.bak` |
| 11-17 17:57:51 | profile `package.json` 定稿（含 `postinstall`） | mtime |
| 11-17 17:58:39 | `node_modules/dsh-engineering-suite` 落地（0.8.13） | 目录 mtime |
| 11-17 18:03:19 | **16 个** `packages/*/dist` 就地构建完成（`packages/` 下共 16 个包，全部有 dist） | dist mtime 晚于包目录 5 分钟 |
| 11-18 09:43:38 | `allowBuilds` 加 `protobufjs` + `strictDepBuilds: false` | 文件 mtime + `.bak` |
| 11-25 15:42:15 | `dsh-memory` + `dsh-chat-interaction` 更新成功 | 两个目录 mtime（`operation-dk4TIp` 15:42:05） |
| 11-25 20:08:15 | `dsh-nvim-tui` 更新成功（lockfile 同步改写） | 目录 + lockfile mtime（`operation-GrcA8S` 20:08:08） |
| 11-17 之后 | **我们的包再没被重新安装过** | 目录 mtime 停在 11-17 |

`pnpm-workspace.yaml` 的历史版本（原文节选）：

```yaml
# 11-13 06:13Z（157B）—— 等于没开许可
allowBuilds:
  #dsh-engineering-suite: true
#onlyBuiltDependencies:
#  - dsh-engineering-suite

# 11-13 06:16Z / 06:18Z（243B）—— 换成 name@git+url 形式
allowBuilds:
  'dsh-engineering-suite@git+https://github.com/kovey/dsh-engineering-suite.git': true

# 11-18 01:43Z（307B）—— 粘进了 pnpm 的提示占位符，并关掉了严格模式
allowBuilds:
  'dsh-engineering-suite@git+https://github.com/kovey/dsh-engineering-suite.git': true
  protobufjs: set this to true or false
strictDepBuilds: false
```

当前文件（264B）里 `strictDepBuilds` **已经不在了**——11-18 那次"别因为跳过构建就让安装失败"的修补后来被回退了。

### 6.4 修好命令后，两种可能只有一种是生效的

| 分支 | 机制 | 后果 |
|------|------|------|
| **H-A**（`allowBuilds` 匹配上） | pnpm 在自己的构建位置跑 `prepare` → ①②③ 都找不到 `typescript` → `fail('找不到 typescript 编译器')` → exit 1 | 整次安装失败 |
| **H-B**（`allowBuilds` 没匹配上） | pnpm 跳过构建（`Ignored build scripts`）；若 `strictDepBuilds` 为默认严格模式，仍以非 0 退出 | 同上；只有显式 `strictDepBuilds: false` 才降级为警告并继续 |

**这一段是推断**：区分 H-A / H-B 需要一次真实安装的输出，而本任务明令不安装、不编译（AC-005），所以我没有跑。§9 给出一次就能定性的抓取方式。

**§10 实测补上了第三种（也是实际发生的）分支 H-C**：`allowBuilds` 命中 → pnpm 在临时 checkout 里执行 `prepare` → 16 个 `dist` 构建成功 → 但 pnpm 用 packlist 重新打包 prepared tree 时按仓库 `.gitignore` 的 `dist/` 把它们全部丢掉 → 安装退出码 0，`node_modules` 里是源码壳。H-A / H-B 的"缺 typescript / 安装失败"在本机 profile 条件下**没有发生**。

---

## 7. 为什么恰好是"我们这个包"

| 层面 | 我们的包 | 另外三个 |
|------|----------|----------|
| **被调用时的参数** | `kovey/dsh-engineering-suite`（仓库路径，**不是依赖名**）→ pnpm 空转 | 正确更新于 11-25（两次独立操作），目录 mtime 与 lockfile 对得上 |
| **发行物形状** | 不带 `dist/`，安装期必须构建（`prepare`） | `files: ["dist/"]`，装下来即可运行，安装期零脚本 |
| **profile 配置** | 唯一出现在 `allowBuilds` 里的包 | 无 |

两层原因叠在一起：**参数错**导致它从来没被真正升级（本次现象）；**只有它需要安装期构建**导致即使命令对了，还有第二道坎（§6）。第一个是"为什么现在看起来升不上去"，第二个是"为什么它天生比其他三个脆"。

---

## 8. 修复方向

### 方向 A（首选，零改动）：用依赖名，不要用仓库路径

```bash
# ✅ 只升这一个
dsh plugin update dsh-engineering-suite
# ✅ 或者全部一起升
dsh plugin update
# ❌ 这条不会升（旧 pnpm 直接 exit 1，pnpm 12 静默空转）
dsh plugin update kovey/dsh-engineering-suite
# ❌ 这条也不会升（install 不重新解算，§3.5）
dsh plugin install
```

注意裸 `dsh plugin update` 会顺带把 `@larksuiteoapi/node-sdk`、`@types/node` 的 semver 区间推到最新（§3.1），升级前先确认这是你要的。

### 方向 B（治"参数传错"这件事本身）：在发起更新的那一侧加约束

现状是参数**原样透传**（§5.2：`execa('pnpm', [...args])`，无归一化）。如果这个错不是手输而是某个 UI/脚本/文档给的，就改那一处：

- 文档/命令示例里统一写**依赖名**（`dsh-engineering-suite`），不要写 `github:kovey/...` 或 `kovey/...`；
- 若是 UI 生成的命令，改成从 `package.json` 的 `dependencies` 键里取名字；
- 更稳的做法：在更新前校验"这个名字是不是 `dependencies` 的键"，不是就报错而不是静默透传。

### 方向 C（治第二道坎，改 profile，最小改动）

`~/.dsh/profiles/tui/pnpm-workspace.yaml`：

1. 去掉我们那条 `allowBuilds`（或设 `false`），让 pnpm 不要去跑这个构建；
2. 加回 `strictDepBuilds: false`，保证"构建被跳过"只是警告、不会让安装失败；
3. 依赖 profile 已有的 `postinstall` 在**就地**构建——这条路 11-17 已被验证（dist mtime 18:03 晚于包目录 17:58）。

### 方向 D（治第二道坎，改仓库，最彻底）

让包"装上即用"，与另外三个对齐：把 `packages/*/dist` 纳入发布产物并**删掉 `prepare`**。收益是四个包形状一致、`allowBuilds` 整条可删、不再依赖 profile 里有没有 `typescript`；代价是仓库要放构建产物（与现有"`dist/` deliberately not in the repository"的取向相反），需要配一个"产物与源码同步"的检查防漂移。

> 若不接受方向 D，退一步是让 `prepare` 在 pnpm 的构建沙箱里自足：把编译器从 `devDependencies` 挪成运行时可得（`dependencies.typescript` 或 vendor 一个 tsc），并让 `linkBundles()` 不依赖"父目录恰好叫 `node_modules`"。

### 方向 E（最小仓库侧修法，§10 实测）

在仓库根加一个 `.npmignore`，内容等于 `.gitignore` **去掉 `dist/` 那一行**。pnpm 的 packlist 在有 `.npmignore` 时就不再读 `.gitignore`，构建产物因此能进入 CAS、装进 `node_modules`。实测：profile 配置一行不改（沿用现有的 hashless `git+` allowBuilds 键），`pnpm update` 一次装出 16 个 `dist`。这是 §10 的推荐修法；方向 D（发 dist）仍然更彻底，但不再是唯一选择。

---

## 9. 想再确认第二道坎，抓这一次日志即可

因为 CLI 模式直接继承 stdio（§5.1），pnpm 的输出**只在你终端里**。把命令改对之后再抓一次：

```bash
cp -R ~/.dsh/profiles/tui ~/tui-profile-backup-$(date +%Y%m%dT%H%M%S)   # 先备份

dsh plugin update dsh-engineering-suite 2>&1 | tee ~/dsh-update-engineering-suite.log
echo "exit=$?"

# 失败后立刻看两处状态
ls -d ~/.dsh/profiles/tui/node_modules/dsh-engineering-suite/packages/*/dist 2>/dev/null | wc -l   # 期望 16
grep -n "dsh-engineering-suite" ~/.dsh/profiles/tui/pnpm-lock.yaml | head -3                        # 看有没有变成 03f295b
```

判读关键字：

| 日志里出现 | 说明 | 对应分支/方案 |
|------------|------|---------------|
| lockfile 变成 `03f295b` 且无错误 | 一次成功，收工 | — |
| `prepare-install: 找不到 typescript 编译器` | pnpm 在构建沙箱里跑了 `prepare`，但那儿没有编译器 | **H-A**（§6.4）→ 方向 C 或 D |
| `prepare-install: 构建失败：…` | 编译器找到但某些包编译不过 | H-A 变体 → 先看是哪个包、缺什么 |
| `Ignored build scripts` | pnpm 跳过了构建 | **H-B** → 方向 C（补 `strictDepBuilds: false`） |
| `ERR_PNPM_…` | pnpm 自身拒绝（fetch / git / 磁盘） | 按错误码单独查 |
| `dsh: installation rejected: …` | 命中了兼容性回滚（`operations.ts:544-565`），说明你运行时的 dsh 版本与 `0.2.2-rc.5` 不同，需要按实际版本重算兼容性 | 把 `dsh --version` 的原文给我 |

另外请顺手提供 `dsh --version` 与 `pnpm --version` 的原文——兼容性判定依赖运行时的精确版本（本次按 `0.2.2-rc.5` 算的）。

---

## 10. pnpm 12 与 git 依赖的 prepare：实测矩阵

本节记录 mission `tmp-pnpm-12-git-prepare-install-20261202-145949` 的实测结果。它回答三个问题：pnpm 12 认可哪种 `allowBuilds` 键、`prepare` 到底有没有执行、以及**为什么执行了却仍然 0 个 dist**。§6 的推断在这一节被实测修正。

环境：`pnpm 12.18.0`（native binary，`~/.nvm/versions/node/v24.18.0/bin/pnpm`）、`node v24.18.0`、`dsh 0.2.2-rc.5`、macOS arm64。实验全部在 `.tmp/pnpm-lab`，依赖固定为 `github:kovey/dsh-engineering-suite#03f295b4dbfa4b9f6d48b6f0be719a154f7dc629`（0.9.1），`nodeLinker: hoisted`，与 profile 的形状一致。场景日志在 `.tmp/pnpm-lab/logs/<scenario>.log`（实验目录已按 AC-004 清理，关键原文摘录如下）。

### 10.1 结论先行

1. **profile 现在的 `allowBuilds` 键是对的**：`'dsh-engineering-suite@git+https://github.com/kovey/dsh-engineering-suite.git': true` 能让 pnpm 真正执行 `prepare`（抓到 `prepare-install: 构建 16 个包…`）。名字形式、`github.com/owner/repo`、`onlyBuiltDependencies` 数组、`package.json#pnpm` 都不行；在 `github:`（tarball）依赖下，带 commit 的 `git+…#sha` 键也不匹配（dep path 是 codeload URL）。pnpm 自己 help 里的 codeload 精确 dep path 能命中，但它绑死 commit。
2. **dist=0 的根因不是 allowBuilds，而是 packlist**：`prepare` 在临时 checkout 里成功构建了 16 个 `dist`，但 pnpm 把 prepared tree 重新打包进 CAS 前会跑 npm-packlist；仓库没有 `.npmignore`，packlist 于是读 `.gitignore`，而 `.gitignore` 第 2 行是 `dist/` → 16 个 `dist` 全部被过滤掉。装进 `node_modules` 的是一个源码壳。
3. **`pnpm update` 与 `pnpm install` 的关键差别**：`dsh plugin update` 把参数原样转给 pnpm（= `pnpm update <pkg>`，见 §10.5）。实测 `pnpm update` **不会运行 root project 的 `postinstall`**（`postinstall_lines=0`），所以 profile 里"装完再构建"的 `postinstall` 在 update 时救不了场；`pnpm install` 才会跑它。这解释了为什么 11-17 的完整安装能看到 16 个 dist，而今天 14:52 的 update 之后是 0。
4. **仓库侧修法（已实施，见 §10.11）**：在仓库根加 `.npmignore`，内容 = `.gitignore` 去掉 `dist/` 一行。实测在**不改 profile** 的情况下，`pnpm update` 一次装出 **16 个 dist**（`clone-real-fixed` / `update-fixed` 场景），prepare 输出仍然可见。
5. **"完全不改 profile"的极限**：做不到"既在安装期构建、又不需要任何 profile 授权"。pnpm 12 默认拒绝构建脚本；实测在 `.npmignore` 已修好的仓库上，去掉 `allowBuilds` 仍然 `ERR_PNPM_GIT_DEP_PREPARE_NOT_ALLOWED`，不会静默降级。Zero-profile-config 的唯一路径是**不需要 prepare**（把 dist 放进发行物/提交进仓库），这与"仓库不发布 dist"的目标冲突。正确目标是：profile 保留一条 `allowBuilds`（现状已有），仓库用 `.npmignore` 消除丢件的第二道坎。

### 10.2 装置与判据

每个场景一个目录，最小复现文件：

```jsonc
// .tmp/pnpm-lab/<scenario>/package.json
{
  "name": "lab",
  "private": true,
  "dependencies": {
    "dsh-engineering-suite": "github:kovey/dsh-engineering-suite#03f295b4dbfa4b9f6d48b6f0be719a154f7dc629"
  }
}
```

```yaml
# .tmp/pnpm-lab/<scenario>/pnpm-workspace.yaml
packages:
  - '.'
nodeLinker: hoisted
# ……本场景追加的 allowBuilds / onlyBuiltDependencies / strictDepBuilds 等
```

运行：

```console
$ cd .tmp/pnpm-lab/<scenario>
$ CI=1 pnpm install --store-dir ../store
```

判据（严格按任务要求）：

- **prepare 执行**：输出里出现 `prepare-install: 构建 16 个包…`（该脚本只有 16 个包全部编译成功才打印这一行；失败会打印 `构建失败` / `找不到 typescript` 并以非 0 退出）。
- **产物就位**：`ls -d node_modules/dsh-engineering-suite/packages/*/dist | wc -l` = 16。
- 两者都满足才算"一次装好"；只有其一是"执行了但白干"或"没执行"。

为了让每个场景都真的重新 prepare，每次运行前删 `node_modules`、`pnpm-lock.yaml` 和 store 的 `v11/index.db*`。原因：store 的 index 记住"这个 git 包已 prepare 过"，实测第二次 `pnpm install --force` **不会**重跑 prepare（见 §10.9）。

### 10.3 主矩阵：allowBuilds 键形式

| # | 配置（原文） | 退出码 | prepare 输出 | dist | 判读 |
|---|--------------|--------|--------------|------|------|
| 1 | 无 `allowBuilds`（对照） | 1 | 无 | 0 | `ERR_PNPM_GIT_DEP_PREPARE_NOT_ALLOWED`，安装直接失败 |
| 2 | `allowBuilds: { dsh-engineering-suite: true }` | 1 | 无 | 0 | 名字形式不能放行 git 制品（策略要求 registry 形状的 semver 身份） |
| 3 | `allowBuilds: { 'dsh-engineering-suite@git+https://github.com/kovey/dsh-engineering-suite.git': true }`（**profile 现状**） | 0 | **有** | **0** | allowBuilds 已命中、prepare 已执行；dist 被 packlist 丢掉 |
| 4 | `allowBuilds: { 'github.com/kovey/dsh-engineering-suite': true }` | 1 | 无 | 0 | 不是 pnpm 识别的键形 |
| 5 | `onlyBuiltDependencies: [dsh-engineering-suite]` | 1 | 无 | 0 | pnpm 12 下不能放行 git 的 prepare |
| 6 | `onlyBuiltDependencies: ['dsh-engineering-suite@git+https://github.com/kovey/dsh-engineering-suite.git']` | 1 | 无 | 0 | 数组元素不做 dep-path 匹配，仍不放行 |
| 7 | `onlyBuiltDependencies: ['dsh-engineering-suite@https://codeload.github.com/kovey/dsh-engineering-suite/tar.gz/03f295b…']` | 1 | 无 | 0 | 同上 |
| 8 | `pnpm.onlyBuiltDependencies` 写进 `package.json` | 1 | 无 | 0 | pnpm 11 起不再读 `package.json#pnpm` 的构建设置 |
| 9 | `allowBuilds: { 'dsh-engineering-suite@git+https://github.com/kovey/dsh-engineering-suite.git#03f295b…': true }` | 1 | 无 | 0 | 本实验是 `github:` tarball：dep path 是 codeload URL，带 hash 的 git+ 键匹配不上 |
| 10 | `allowBuilds: { 'dsh-engineering-suite@https://codeload.github.com/kovey/dsh-engineering-suite/tar.gz/03f295b…': true }`（pnpm help 原文） | 0 | **有** | **0** | 精确键命中；dist 仍丢 |
| 11 | `dangerouslyAllowAllBuilds: true` | 0 | **有** | **0** | 全部放行；dist 仍丢 |
| 12 | `allowBuilds: { 'dsh-engineering-suite@0.9.1': true }` | 1 | 无 | 0 | 版本键只对 registry semver 生效 |
| 13 | `strictDepBuilds: false` + 无 `allowBuilds` | 1 | 无 | 0 | 12 下该开关不能把 git prepare 的拒绝降级成警告 |
| 14 | clone 依赖 `git+https://github.com/kovey/dsh-engineering-suite.git#03f295b…` + 场景 3 的键 | 0 | **有** | **0** | clone fetcher 同样走 packlist，症状一致 |
| 15 | **修复后**：clone 同一仓库，但依赖仓库新增 `.npmignore`（= `.gitignore` 去掉 `dist/`） | 0 | **有** | **16** | 仓库侧修复生效 |

pnpm 12 在本实验中**真正能放行**的只有下面两条形式（都必须写在 `pnpm-workspace.yaml`；`package.json#pnpm` 自 v11 起不读）：

```yaml
allowBuilds:
  # 推荐：hashless git repo key，跨 commit 稳定；对 github: tarball 与 git+ clone 都生效
  'dsh-engineering-suite@git+https://github.com/kovey/dsh-engineering-suite.git': true
  # pnpm help 原文（精确 tarball dep path）：能命中，但升级 commit 后即失配
  'dsh-engineering-suite@https://codeload.github.com/kovey/dsh-engineering-suite/tar.gz/03f295b4dbfa4b9f6d48b6f0be719a154f7dc629': true
```

注意：**这两条只解决"允许构建"**；在本仓库当前没有 `.npmignore` 的情况下，即使 allowBuilds 命中，dist 仍会被 packlist 丢掉（见 §10.5.2）。

### 10.4 主矩阵：机制验证（update / postinstall / 生命周期）

| # | 场景 | 配置 | 退出码 | prepare/postinstall | dist | 判读 |
|---|------|------|--------|---------------------|------|------|
| 16 | 未修复仓库 + profile 式 `postinstall`，跑 `pnpm install` | allowBuilds 现状键 | 0 | 有 + postinstall 有 | 16 | 完整安装时 profile 的 `postinstall` 会就地补建 dist |
| 17 | 未修复仓库，跑 `pnpm update`（= `dsh plugin update`） | allowBuilds 现状键 | 0 | 有，postinstall **无** | **0** | 真实故障复现：prepare 成功、dist 0、退出 0 |
| 18 | 修复后仓库，跑 `pnpm update` | allowBuilds 现状键 | 0 | 有，postinstall **无** | **16** | 仓库侧修复让 update 一次到位 |
| 19 | 修复后仓库 + 无 `allowBuilds` | 无 | 1 | 无 | 0 | `.npmignore` 不能绕过构建授权 |
| 20 | 本地 git 探针 A：只有 `.gitignore: dist/` | allowBuilds hashless 键 | 0 | prepare 有 | 0 | 最小复现“执行了但产物被过滤” |
| 21 | 本地 git 探针 B：同一 `.gitignore` + `.npmignore` | allowBuilds hashless 键 | 0 | prepare 有 | 1 | `.npmignore` 保留产物 |
| 22 | 本地 git 探针 C：无 prepare，只有 `postinstall` | allowBuilds hashless 键 | 0 | 依赖 postinstall 在链接后就地跑 | 1 | preinstall/postinstall 走“依赖构建脚本”通道 |
| 23 | 同 C，但无 `allowBuilds`（默认严格） | 无 | 1 | 无 | 0 | `ERR_PNPM_IGNORED_BUILDS` |
| 24 | 同 C，无 `allowBuilds` + `strictDepBuilds: false` | 无 | 0 | 无 | 0 | 只警告 `Ignored build scripts: …`，静默留下空壳 |
| 25 | 本地 git 探针 D：无 prepare，只有 `preinstall` | allowBuilds hashless 键 | 0 | 依赖 preinstall 在链接后就地跑 | 1 | 与 postinstall 同通道 |

### 10.5 输出摘录

#### 10.5.1 所有未命中形式：同一个错误

场景 1、2、4–9、12、13、19 的失败输出一致（只有 key 不同）：

```console
Progress: resolved 1, reused 0, downloaded 0, added 0
Error: ERR_PNPM_GIT_DEP_PREPARE_NOT_ALLOWED

  × installing dependencies
  ╰─▶ The git-hosted package "dsh-engineering-suite@0.9.1" needs to execute
      build scripts but is not in the "allowBuilds" allowlist.
  help: Add the package to "allowBuilds" in your project's pnpm-workspace.yaml
        to allow it to run scripts. For example:
        allowBuilds:
          dsh-engineering-suite@https://codeload.github.com/kovey/dsh-
        engineering-suite/tar.gz/03f295b4dbfa4b9f6d48b6f0be719a154f7dc629:
        true
```

help 给的是 **codeload tarball URL + commit**（`github:` 依赖在 pnpm 12 里按 tarball 下载，不是 clone），不是 profile 里那条 hashless `git+` 键；两种都能命中（匹配规则见 §10.6），但 help 的键每次升级 commit 都要改。

#### 10.5.2 键命中时 prepare 确实执行

场景 3（profile 现状键，`github:` tarball）：

```console
.../T/.tmp8cd5tu pnpm-install: . prepare$ node scripts/prepare-install.mjs
.../T/.tmp8cd5tu pnpm-install: . prepare: prepare-install: 构建 16 个包（编译器 node_modules/typescript/bin/tsc，内部链接 225 条）
.../T/.tmp8cd5tu pnpm-install: . prepare: Done
...
+ dsh-engineering-suite 0.9.1
Done in 16.1s using pnpm v12.18.0
### exit=0

$ ls -d node_modules/dsh-engineering-suite/packages/*/dist | wc -l
0
```

"构建 16 个包"和"0 个 dist"同时出现，就是第二道坎的形状。场景 10（codeload 精确键）、11（allow all）、14（clone）的输出形状完全相同。

#### 10.5.3 packlist 直接证据：同一条命令，`.gitignore` vs `.npmignore`

`pnpm pack` 与 git/tarball fetcher 用的是同一个 `pnpm_fs_packlist::packlist`。用一个复制了本仓库真实 `.gitignore` 的探针目录（放了 `packages/dsh-eng-core/dist/{index.js,extra.json}`；第一次 pack 时目录里只有 `index.ts`，之后才补 `src.js` 与 `node_modules` 夹具）：

```console
# 只有 .gitignore（.gitignore 第 2 行是 dist/）
$ pnpm pack --ignore-scripts --pack-destination ../out-without
Tarball Contents
package.json
packages/dsh-eng-core/index.ts
pnpm-workspace.yaml

# 加 .npmignore（内容 = .gitignore 去掉 dist/ 行）
$ pnpm pack --ignore-scripts --pack-destination ../out-with
Tarball Contents
package.json
packages/dsh-eng-core/dist/extra.json
packages/dsh-eng-core/dist/index.js
packages/dsh-eng-core/index.ts
packages/dsh-eng-core/src.js
pnpm-workspace.yaml
```

空的 `.npmignore` 也能救回 dist，但会漏进嵌套 `node_modules`（packlist 只强制跳过**顶层** `node_modules`）：

```console
# 空 .npmignore + packages/dsh-eng-core/node_modules/nested-leak.js
Tarball Contents
...
packages/dsh-eng-core/node_modules/nested-leak.js
...
```

所以推荐的是"镜像 `.gitignore` 去掉 `dist/`"，不是空文件。

#### 10.5.4 本地 git 探针 A/B：prepare 成功 ≠ 产物保留

```console
# repo-a：只有 .gitignore（dist/）
... npm-install: > probe-a@1.0.0 prepare
... npm-install: probe-a: build finished, wrote dist/out.mjs
安装后的文件：package.json scripts/build.mjs src/index.mjs     # dist 不在

# repo-b：.gitignore 相同 + .npmignore: node_modules/
... npm-install: > probe-b@1.0.0 prepare
... npm-install: probe-b: build finished, wrote dist/out.mjs
安装后的文件：dist/out.mjs package.json scripts/build.mjs src/index.mjs
```

#### 10.5.5 `pnpm update` 复现真实故障（场景 17）

从 0.9.0 升到 0.9.1，`allowBuilds` 现状键：

```console
.../T/.tmpfbzWjY pnpm-install: . prepare$ node scripts/prepare-install.mjs
.../T/.tmpfbzWjY pnpm-install: . prepare: prepare-install: 构建 16 个包（编译器 node_modules/typescript/bin/tsc，内部链接 225 条）
.../T/.tmpfbzWjY pnpm-install: . prepare: Done
...
- dsh-engineering-suite 0.9.0
+ dsh-engineering-suite 0.9.1
Done in 15.2s using pnpm v12.18.0
### exit=0

$ ls -d node_modules/dsh-engineering-suite/packages/*/dist | wc -l
0
$ grep -c 'postinstall:' logs/update-probe-update.log
0
```

同一个仓库先跑 `pnpm install`（场景 16），profile 式 `postinstall` 会跑：

```console
. postinstall$ node node_modules/dsh-engineering-suite/scripts/prepare-install.mjs
. postinstall: prepare-install: 构建 16 个包（编译器 ../typescript/bin/tsc，内部链接 240 条）
. postinstall: prepare-install: profile 软链 16 条
```

#### 10.5.6 修复后 `pnpm update`（场景 18）

```console
.../T/.tmpXdbzPS pnpm-install: . prepare: prepare-install: 构建 16 个包（编译器 node_modules/typescript/bin/tsc，内部链接 225 条）
...
- dsh-engineering-suite 0.9.0
+ dsh-engineering-suite 0.9.1
Done in 11.3s using pnpm v12.18.0
### exit=0   dist=16   postinstall_lines=0
```

#### 10.5.7 preinstall / postinstall 探针（场景 22–25）

```console
# probe-c：无 prepare，只有 postinstall，有 allowBuilds
node_modules/probe-c postinstall$ node scripts/build.mjs
node_modules/probe-c postinstall: probe-c: postinstall build finished, wrote dist/out.mjs
安装后：node_modules/probe-c/dist/out.mjs 存在

# probe-c 无 allowBuilds（默认严格）
Error: ERR_PNPM_IGNORED_BUILDS
  ╰─▶ Ignored build scripts: probe-c@git+file:///…/repo-c#23add550…
  help: Run "pnpm approve-builds" to pick which dependencies should be allowed to run scripts.
### exit=1

# probe-c 无 allowBuilds + strictDepBuilds: false
Ignored build scripts: probe-c@git+file:///…/repo-c#23add550….
Done in 193ms using pnpm v12.18.0
### exit=0；安装后 dist 不存在（静默空壳）

# probe-d：无 prepare，只有 preinstall，有 allowBuilds
node_modules/probe-d preinstall$ node scripts/build.mjs
node_modules/probe-d preinstall: probe-d: preinstall build finished, wrote dist/out.mjs
安装后：node_modules/probe-d/dist/out.mjs 存在
```

结论：git 依赖的 `preinstall` / `postinstall` **不会**在 fetch/prepare 阶段自动跑；它们是"依赖构建脚本"，在链接之后按 `allowBuilds` 政策执行。`prepare` 则是在 fetch 阶段执行，但同样要 `allowBuilds` 放行。**没有任何脚本能在不授权的情况下自动产生产物。**

### 10.6 机制：pnpm 12 的源码链路

（源码取自 pnpm 仓库 tag `v12.18.0`；本地二进制是 native，字符串与源码行号对得上。）

- `pnpm/crates/git-fetcher/src/prepare_package.rs`
  - `:100-114`：git 包有非空 `prepare`（或需要 prepublish）时进入构建判定；`allowBuild` 返回 `None` → `PreparePackageError::NotAllowed`（`ERR_PNPM_GIT_DEP_PREPARE_NOT_ALLOWED`）。
  - `:428-449`：被检查的键是 `format!("{name}@{pkg_resolution_id}")`，其中 `pkg_resolution_id` 是裸的 `git+…#<commit>` 或 tarball URL；help 里的示例就是这个键。
- `pnpm/crates/deps-restorer/src/build_modules/allow_build_policy.rs`
  - `:164-206`：`check()` 先看精确 dep path / hashless git repo key；name-only 规则额外要求版本能解析成 semver（因此 `dsh-engineering-suite: true` **按设计**不能放行 git 制品）。
  - `:340-450`：`BuildKeys` 把无 `#` 的 `name@git+…` 归类为 git repo key；`git_repo_allow_build_key_from_dep_path` 在匹配前砍掉 `#commit`；codeload tarball URL 会被归一化成同一个 `name@git+https://…git` 键（`git_hosted_tarball_repo_url`）。
  - pnpm CHANGELOG `12.0.0-beta.1` 条目原文：allowBuilds entries can now approve git-hosted packages that pnpm downloads as a tarball … by their repository URL without the resolved commit hash。
- `pnpm/crates/git-fetcher/src/tarball_fetcher.rs:64-124`：materialize tarball → `prepare_package` → `packlist_of(&prepared.pkg_dir)` → `import_into_cas`。**prepare 的产物在这里被重新筛选。**
- `pnpm/crates/git-fetcher/src/fetcher.rs:100-143`：clone 路径完全相同的 `prepare_package` + `packlist_of`。
- `pnpm/crates/fs-packlist/src/ignore_walk.rs:325-333`：`read_dir_rules` 优先 `.npmignore`，只有没有它时才读 `.gitignore`。
- `@deepseek-ai/dsh-plugin-manager/src/operations.ts:386`：`execa('pnpm', [...options.args ?? [], ...args…])`——`dsh plugin` 不改写参数，`dsh plugin update dsh-engineering-suite` 就是 `pnpm update dsh-engineering-suite`。`@deepseek-ai/dsh@0.2.2-rc.5` 的 CLI 只在 pnpm **非 0** 退出时打印 allowBuilds 提示（`lib/plugin-DC80YBt4.js:98`），所以场景 17 这种"退出 0、产物为空"不会触发任何提示。

因果链：

1. `dsh plugin update dsh-engineering-suite` → `pnpm update dsh-engineering-suite`。
2. pnpm 解析 `github:kovey/dsh-engineering-suite` 到 codeload tarball（03f295b）；`allowBuilds` 的 hashless `git+` 键命中。
3. pnpm 在临时目录展开 tarball、跑 `<pm> install`，触发包的 `prepare`；`prepare-install.mjs` 在临时目录里成功构建 16 个 `dist`（日志证据见 §10.5.2）。
4. pnpm 对 prepared tree 跑 `packlist`；仓库没有 `.npmignore`，于是读 `.gitignore`，`dist/` 被排除 → 进入 CAS 的文件集里没有 `dist`。
5. pnpm 链接这个源码壳；`pnpm update` 不执行 root `postinstall` → 安装结束、退出 0、`dist=0`。
6. 用户手动 `node node_modules/dsh-engineering-suite/scripts/prepare-install.mjs` 在**真实安装位置**重建 16 个 dist（profile mtime 也支持这条时间线：包目录 14:52:37，dist 14:57:34）。
7. 仓库加 `.npmignore`（去掉 `dist/` 规则）后，第 4 步不再丢件，第 5 步直接得到 16 个 dist，无需第 6 步。

真实 profile 的只读核对（未修改）：`pnpm-lock.yaml` 的依赖版本是 `https://codeload.github.com/kovey/dsh-engineering-suite/tar.gz/03f295b…`；`node_modules/dsh-engineering-suite` mtime `2026-12-02T14:52:37`，`packages/*/dist/index.js` mtime `2026-12-02T14:57:34`——与"update 装源码壳、5 分钟后手工补建"完全一致。

### 10.7 仓库侧修法（推荐；已实施，见 §10.11）

在仓库根新增 `.npmignore`，内容等于 `.gitignore` 去掉 `dist/` 一行：

```bash
# 生成一次，提交上库
sed '/^dist\/$/d' .gitignore > .npmignore
```

文件内容（当前 `.gitignore` 的镜像，示意）：

```gitignore
node_modules/
*.log
.tmp/
coverage/
/.dsh/memory/
/.dsh/chat-interaction/
/.dsh/engineering-suite/missions/
/.dsh/engineering-suite/specs/
/.dsh/engineering-suite/audit/
/.dsh/engineering-suite/state/
/.dsh/engineering-suite/kb/
/.dsh/engineering-suite/deploy/
/.dsh/engineering-suite/interaction/
/.dsh/engineering-suite/coverage/
/.dsh/engineering-suite/worktrees/
/.dsh/engineering-suite/*.jsonl
```

为什么有效：packlist 在包根看到 `.npmignore` 就不再使用 `.gitignore`；`dist/` 不在规则里，`packages/*/dist` 因此进入 CAS 并出现在 `node_modules`。`.gitignore` 保持不动，`dist/` 仍然不进 git。

验证（全部在 `.tmp`）：

- 场景 15/18：把本仓库 clone 到 `.tmp`、加 `.npmignore`、提交，用 `git+file://…` 依赖；`pnpm install` 与 `pnpm update` 都得到 **16 个 dist**，且 update 场景 `postinstall_lines=0`。
- 场景 20/21：最小 git 探针同样从 0 → 1。
- 场景 10.5.3：`pnpm pack` 的文件清单从"无 dist"变为"有 dist"。

维护约束：

- `.npmignore` 会**取代** `.gitignore` 成为 packlist 的规则源；以后任何"既要 git 忽略、也要安装时排除"的规则要同时写进两个文件。只写 `.gitignore` 的规则对安装不再生效。
- `.npmignore` 自身不会被装进包（packlist 默认排除），无需担心泄漏。
- 发布/打包仍然以 `.npmignore` 决定内容；这与"仓库不提交 dist"不冲突（dist 在 prepare 时生成）。

落地顺序：

1. 提交并推送 `.npmignore` 到 `main`（profile 的 spec 是 `github:kovey/dsh-engineering-suite`，跟 `main` HEAD；若 profile 的 lockfile 钉在旧 commit，下一次 update 会重新解析到新 commit）。
2. profile 的 `allowBuilds` **保持现状**（hashless `git+` 键），不要改成 help 里那条带 commit 的精确键——后者每次升级都会失配。
3. 运行 `dsh plugin update dsh-engineering-suite`（包名，不是 `kovey/...` 仓库路径；见 §5/§8）。
4. profile 现有 `postinstall` 可以保留：它负责在**完整 install**时创建顶层 bundle 软链；但 update 时它不跑，所以不能作为唯一保障。修复后的 update 不依赖它来产生 dist。

### 10.8 "完全不改 profile"的极限

| 方案 | 需要 profile 改动？ | 实测/结论 |
|------|---------------------|-----------|
| `.npmignore` + 现有 allowBuilds 键 | **不需要**（现状已够） | `pnpm update` 后 dist=16（场景 18） |
| `.npmignore` + 没有 allowBuilds | 需要加键 | `ERR_PNPM_GIT_DEP_PREPARE_NOT_ALLOWED`（场景 19）——仓库不能自行批准 |
| 把构建挪到 `preinstall`/`postinstall` | **仍然需要** allowBuilds | 有键：就地构建成功（22/25）；无键：`ERR_PNPM_IGNORED_BUILDS`（23），或 `strictDepBuilds:false` 下静默空壳（24） |
| 把 `dist/` 提交进仓库、删掉 `prepare` | 不需要（没有构建脚本） | 唯一真正零配置路径，但与"仓库不发布 dist"的目标冲突 |

因此，"不发布 dist + 一次 `dsh plugin update` 装好"这两个条件下的**唯一可行路径**是：

> **profile 保留一条 `allowBuilds`（现状已有，hashless `git+` 形式）+ 仓库根加 `.npmignore`（镜像 `.gitignore` 去掉 `dist/`）。**

仓库侧的极限是**让产物不被丢掉**，不是**自行授权构建**。若坚持连 `allowBuilds` 都不要，则只能选择"发行物自带 dist"（方向 D）或另一套不需要安装期构建的加载机制；pnpm 12 的默认拒绝是安全策略，`package.json#pnpm` 自 v11 起不被读取，`onlyBuiltDependencies` 的 name 列表也无法表达 git 制品身份（实测 #5–#8 全部失败）。

### 10.9 未覆盖 / 风险

1. **tarball 路径 + `.npmignore` 没有做 GitHub 端到端验证**（不能为实验往仓库推提交）。证据链是：tarball 路径的 prepare 已实测执行（场景 3）、tarball/clone 两个 fetcher 调用同一个 `packlist_of`（源码 §10.6）、`pnpm pack` 用本仓库真实 `.gitignore` 证明过滤行为、clone 路径端到端证明 `.npmignore` 修复。剩余风险是 GitHub codeload tarball 必须包含被跟踪的 `.npmignore`——它是普通文本文件，按 git 语义会被包含。
2. **`pnpm install --force` 不会重跑 prepare**：实测第二次 `--force` 只用了 6.2s、没有 prepare 行；实验里用删除 store `v11/index.db*` 强制重来。实际升级时新 commit 会产生新的 package id，不受影响；但若要在同一 commit 上重测修复，需要清 store 或换 store。
3. **顶层 bundle 软链**：`prepare-install.mjs` 的 `linkBundles()` 只在父目录 basename 为 `node_modules` 时才创建 `node_modules/dsh-spec-gate` 等软链；fetcher 的临时目录不满足，所以 pnpm 本身不会创建它们。完整 `pnpm install` 会跑 profile `postinstall` 创建（16 条）；`pnpm update` 不跑，依赖上一次安装留下的软链。若有人清空 `node_modules` 后只跑 `dsh plugin update`，dist 虽在、顶层软链可能缺失——这种场景应先 `dsh plugin install` 或保留 profile 的 `postinstall`。
4. **`onlyBuiltDependencies` 对 registry 包的语义没有穷举**：本节只证明它不能放行本 git 依赖的 prepare（名字、git+ URL、codeload URL 三种写法都失败），没有否定它作为 registry 包的 name 列表仍被配置层接受。
5. **dsh 服务路径未实测**：只核对了 `dsh plugin` CLI 的参数透传（`operations.ts:386`）与错误提示（`plugin-DC80YBt4.js:98`）；dsh 的 service/工具调用路径可能额外有审批流程，未在本节覆盖。
6. **版本绑定**：全部实测在 pnpm 12.18.0 / dsh 0.2.2-rc.5。若 dsh 运行时换用 pnpm 10/11，`allowBuilds` 的 tarball hashless 匹配行为不同（pnpm 12.0.0-beta.1 才加入），需要重跑矩阵。
7. **边界与清理**：全程只写 `.tmp/**` 与 `docs/**`；`~/.dsh/profiles/**` 只读（hash 见 §10.10），未提交 git。实验目录已删除，只保留 `.tmp/pnpm-lab/store` 供复用。

### 10.10 本轮边界核对（AC-004）

真实 profile 只读核对（未写入）：

```console
$ shasum -a 256 ~/.dsh/profiles/tui/package.json ~/.dsh/profiles/tui/pnpm-workspace.yaml ~/.dsh/profiles/tui/pnpm-lock.yaml
656aaca45ffdc8699103c71e5736be908e8336aa99e6d9b012ad8834f3343be4  package.json
5391594c6c9241280f64915c6cbb2498862e29f20bdba1eaf28a912a1225e9b3  pnpm-workspace.yaml
1ddc872e7cc480b1bb472e997d2101fb2becb49a62afc760056305e7f544b77e  pnpm-lock.yaml

$ stat -f '%Sm %N' -t '%Y-%m-%dT%H:%M:%S' ~/.dsh/profiles/tui/{package.json,pnpm-workspace.yaml,pnpm-lock.yaml}
2026-11-17T17:57:51 package.json
2026-11-18T09:43:38 pnpm-workspace.yaml
2026-12-02T14:52:37 pnpm-lock.yaml
```

`package.json` / `pnpm-workspace.yaml` 的 mtime 仍是任务开始前的时间；`pnpm-lock.yaml` 的 14:52:37 是任务开始前（14:59）就存在的最近一次 update 痕迹。实验目录 `.tmp/pnpm-lab` 已按 AC-004 删除，只保留 `store/`。

### 10.11 仓库侧修法已实施（2026-12-02）

§10.7 的"推荐"已经落地成仓库改动，不再是建议。mission `npmignore-gitignore-dist-pnpm-pr-20261202-154003`。

**改动**：仓库根新增 `.npmignore`，内容 = `.gitignore` 去掉 `dist/` 一行：

```bash
sed '/^dist\/$/d' .gitignore > .npmignore
```

核对（三条都通过）：

```console
$ grep -n 'dist' .npmignore ; echo "exit=$?"
exit=1                         # 没有任何排除 dist 的行
$ diff <(sed '/^dist\/$/d' .gitignore) .npmignore && echo DIFF-EMPTY
DIFF-EMPTY                     # 与 .gitignore 的唯一差异就是 dist/ 那一行
$ grep -nE '^(node_modules/|\*\.log|\.tmp/|coverage/)' .npmignore
1:node_modules/
2:*.log
3:.tmp/
6:coverage/
```

`node_modules/`、`.tmp/`、`coverage/`、`*.log` 与 `.dsh/` 的运行时子目录（`missions/`、`specs/`、`state/`、`kb/`…）
仍然被排除；`/.dsh/` 下**已提交的配置**（信任根，约 135 KB）与改动前一样照常进包。`.gitignore` 一字未改，
`dist/` 仍然不进 git。

**打包验证**（`pnpm pack` 走的是与 fetcher 同一个 packlist）：

```console
$ pnpm pack --pack-destination .tmp/pack
# 本次实测的输出目录是 docs/.pack-verify（该 mission 的文件边界不含 .tmp），验证后已删除
$ tar -tzf .tmp/pack/dsh-engineering-suite-0.9.1.tgz | grep -cE '^package/packages/[^/]+/dist/index\.js$'
16
$ tar -tzf .tmp/pack/dsh-engineering-suite-0.9.1.tgz | grep -c 'node_modules'
0
$ tar -tzf .tmp/pack/dsh-engineering-suite-0.9.1.tgz | wc -l
1733
$ stat -f '%z' .tmp/pack/dsh-engineering-suite-0.9.1.tgz
4687632
```

读数（`tar -tvzf` 逐条求和）：

| 指标 | 值 |
|------|-----|
| tarball 体积 | **4,687,632 B（≈4.47 MiB）** |
| 条目数 | 1733（无 `.npmignore` 时同口径只有 541 条：差的就是 1192 个 `dist` 文件） |
| `packages/*/dist/index.js` | **16**（16 个包各一个） |
| `packages/*/dist/` 文件数 | 1192（去包解压共 8,799,444 B，其中 `.map` 3,250,670 B） |
| `node_modules` 条目 | **0** |
| `.tmp` 条目 | **0** |
| 无 dist 的同文件集对照 tarball | 2,672,640 B（`dist` 之外的文件原样重打一遍） |
| `.npmignore` 自身 | 不在包里（packlist 默认排除） |

⚠️ 计数要带锚点：`grep -c 'packages/[^/]*/dist/index.js'` 会连同一目录下的 16 个 `index.js.map`
一起数成 **32**，看起来像"多了一倍"。用 `grep -cE '^package/packages/[^/]+/dist/index\.js$'`。

`pnpm pack --dry-run --json` 的文件清单与上表一致（1733 条、16 个 `dist/index.js`、0 条 `node_modules`），
所以这不是某一次打包的偶然。

---

## 11. 验证与清理（AC-005）

> 本节是**上一轮**（"更新命令目标写错"那次 mission）的清理记录，保留作历史；2026-12-02 这次 pnpm 实验的边界核对与清理见 §10.10。

- 真实 profile：诊断前后 `package.json` / `pnpm-workspace.yaml` / `pnpm-lock.yaml` 的 sha256 完全一致（§1），mtime 仍是 `11-17T17:57:51` / `11-18T09:43:38` / `11-25T20:08:15`；`node_modules` 未改动（只做了 `ls`/`stat`/`grep`/读取）。
- 未执行真实安装、未执行任何构建：五次 pnpm 调用全部带 `--lockfile-only`，`node_modules` 从未生成。
- `.tmp` 下的复现目录（`update-probe` / `probe-targeted` / `probe-install` / `probe-badarg` / `pnpm-store` / `logs` / 两个一次性脚本 / 指纹文件）在报告完成后已删除，`.tmp` 只剩诊断前就存在的 `npmcache`。

## 12. 未覆盖 / 风险

1. ~~**第二道坎（§6）未实证**~~：**2026-12-02 已由 §10 实测**。结论：pnpm 12 会执行 `prepare`，但 packlist 会按 `.gitignore` 丢掉 `dist/`；`pnpm update` 不跑 root `postinstall`。本节其余条目是上一轮受"不安装、不编译"约束时留下的，保留作历史记录。
2. **11-13 那 5 次 exit 1 的具体错误文本已不可得**：日志只留了 execa 的 `shortMessage`（`Command failed with exit code 1: …`），pnpm 自己的输出没被采集。当时用的 pnpm 版本也不是现在的 12.18.0，所以"为什么 exit 1"无法 100% 复原——但**参数写错这一点是确定的**，且用今天的 pnpm 已能复现"不升级"的结果（§3.3）。
3. ~~**`allowBuilds` 的键匹配规则读不到源码**~~：**2026-12-02 已补**：本地二进制是 native，但上游 `pnpm` 仓库 `v12.18.0` 的 Rust 源码可读，键匹配规则见 §10.6；并用 §10.3/§10.4 的二十余个场景做了实测。
4. **`v0.9.1` tag ≠ `main` HEAD**（§2）：若将来想按 tag 装，spec 要写成 `github:kovey/dsh-engineering-suite#semver:^0.9.1` 之类；现在的裸 spec 永远跟 `main` HEAD，与 tag 无关。
5. **其它三个"没变化"不等于探针没生效**：它们本就钉在远端 `main` HEAD（§2），本次无法构造"另外三个前进"的对照。
