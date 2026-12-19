# dsh-local-review-loop

Local-model execution with session-model review: scan Ollama and llama.cpp, run a task on the local engine, let the current session model accept or reject it, and clear each engine's cache with its own API.

本地模型干活、当前会话模型验收的循环插件。Ollama / llama.cpp 双引擎扫描，缓存按引擎分别清理，设置页可选执行模型。

## 安装

**用 DSH 自己的插件安装入口**（设置 → 插件 → 添加插件），三选一：

| 填什么 | 例子 |
|---|---|
| npm 包名 | `@ccr-wer/dsh-local-review-loop` |
| GitHub 仓库地址 | `https://github.com/ccr-wer/dsh-local-review-loop` |
| 本地目录路径 | `D:\scnet\dsh-local-review-loop` |

安装源选「npm 官方源」时，包名会从 npm 拉取。装完重启 DSH，设置页会出现「本地模型验收」。

包名带 scope：`npm i @ccr-wer/dsh-local-review-loop`，DSH 安装器里直接填这个名字即可。

`tools/install.mjs` 仅作为**离线/开发用备用方式**：它把仓库目录链接进 profile 并写 `dependencies` + `dsh.profile.bundles`。日常安装不需要它，且不要与官方安装器同时使用，否则会出现两份登记。

## 前置条件 / Prerequisites

- 本机要有引擎：Ollama（默认 `127.0.0.1:11434`，`ollama` 在 PATH）或 llama.cpp 的 `llama-server`（默认 `127.0.0.1:8080`）。
- 没扫到引擎时设置页只有空卡片——先启动引擎，再点「重新扫描」。
- 插件靠 `package.json` 里的 `dsh.bundle`（`cordis.patch.yml`）与 `dsh.client` 加载；`dsh.client` 单独存在不构成可安装插件。
- 装完要重启 DSH，设置页才会出现。

## 已知限制 / Known limits

- **停止引擎仅 Windows**：终止走 `tasklist` / `taskkill`；Linux / macOS 上「停止」会失败，其余功能可用。
- **只扫 `127.0.0.1`**：只监听 `::1` 的引擎扫不到。
- **49152 以上端口不自动发现**：需要时显式配置端口。
- **llama.cpp 的 KV 清理依赖 `--slots`**：服务未以该参数启动时如实报“未开放槽位接口”，不会假装清过；释放权重只能重启进程。
- **0–24 小时内发布的版本**：`dsh plugin add` 会跳过，需写明版本号，例如 `@0.4.2`。

## 设计约束

**不随 DSH 版本变化。** 具体做法：

- 全包零 `@deepseek-ai/*` import，不读 DSH 版本号，不写 `peerDependencies`
- 宿主能力靠运行时探测（`src/kernel.js` 的 `detect`），不靠契约假设
- 任何能力缺失都降级，不抛异常：没有设置页就当作无 UI 模块加载
- 每次挂载写回执 `~/.dsh/dsh-local-review-loop/boot.json`，记录探测到的能力与方法名

需要说明的边界：如果 DSH 哪天删掉设置页 slot，"插件仍能加载、但界面消失"；这不是崩溃，也不是需要改代码才能启动。真正无法保证的是"UI 一定还在"——那由宿主决定。

## 目录

| 文件 | 作用 |
|---|---|
| `index.js` | 插件入口：探测宿主、注册设置页、后台扫描、导出业务函数 |
| `src/kernel.js` | 唯一的宿主接触面（探测 / 取服务 / 调会话模型 / 读写状态） |
| `src/scan.js` | 引擎扫描（已知端口 + 动态端口，逐个交给适配器判定） |
| `src/engines.js` | **适配器注册表**：每个引擎的探测路径、形状判据、能力、启动命令、预检、超时，全是数据 |
| `src/constants.js` | 两个引擎的默认二进制与端口，供适配器与测试共用 |
| `src/ports.js` | 端口枚举：`netstat` / `/proc/net/tcp` / `lsof` 三平台解析，纯函数可测 |
| `src/clean.js` | 缓存清理，按引擎分流（见下） |
| `src/residency.js` | 驻留查询（`/api/ps`）与按 LRU 卸载，够用即停 |
| `src/queue.js` | 按引擎串行队列：同一引擎同时只跑一个任务 |
| `src/engine-start.js` | 引擎的启动命令构造与就绪等待：固定 argv、不经 shell、detached、幂等 |
| `src/processes.js` | 停止：只对自己记录的 pid 动手，并在终止前校验进程镜像名，避免误杀 |
| `src/review.js` | 执行→验收→重跑循环，`pass / fail / unavailable` 三态判定 |

## 行为

- **端口发现**：先探已知端口（各适配器的默认端口与 `OLLAMA_HOST`），再向系统要当前实际监听 TCP 端口（剔除 49152 及以上的临时/RPC 段），把没覆盖到的逐个交给适配器判定。**判据是响应形状，不是状态码**：`models` 数组算 Ollama，`data` 数组算 llama.cpp，别的 200 不算引擎。Ollama 也兼容 `/v1/models`，所以 llama.cpp 适配器声明了 `deferTo`：当 `/api/version` 有响应时把端口让给 Ollama，不靠名字猜。已知与显式配置的端口给 700ms，动态端口给 400ms。已知局限：只探 `127.0.0.1`（只监听 `::1` 的引擎扫不到），49152 以上的端口不自动发现（可显式指定）。
- **新增引擎不改代码**：引擎是 `src/engines.js` 里的一条数据——探测路径 + 形状判据 + 能力 + 启动命令 + 预检 + 超时。扫描、启动、设置页状态都从注册表读，没有任何 `if (kind === ...)` 分支。
- **附加参数是通用开关**：每个引擎都可以在设置页填“附加参数”（空格分隔，存为数组），启动时追加到 argv。它不是 shell 字符串，所以值只能是一个个独立开关，无法拼出命令、管道或重定向。
- **启动引擎**：没扫到引擎时，设置页给出「启动 Ollama」/「启动 llama.cpp」按钮。点击后后台拉起、等到端口响应再自动重扫。llama.cpp 需要先填 gguf 路径，缺了在 spawn 之前就报错；已在运行时不会重复拉起。子进程 detached、不经 shell、argv 固定。
- **停止引擎**：引擎运行时设置页的按钮换成「停止」。只停**本插件自己拉起并记录过 pid** 的进程；手动启动的会得到一句“没有本插件启动的记录”，不会被盲杀。终止前校验进程镜像名与记录的 `bin` 一致，防止 pid 被系统复用后误杀其它程序。
- **启用 / 取消启用**：设置页有一个“作为子 Agent 启用”开关，默认关闭；未启用时 `local_review_run` 直接返回 `disabled`，不会偷偷跑。没扫到本地模型时开关置灰并提示原因。开关改动立即落盘。
- **执行入口在会话，不在设置页**：Agent 通过三个工具调用 —— `local_review_run`（执行+验收+重跑）、`local_engines`（列引擎）、`local_cache_clean`（清缓存）。设置页只做配置与清理。
- **清理是各清各的**：设置页每个引擎都有自己的「清理缓存」——本地引擎列表里每行一个；底部的「清理全部缓存」只是把它们一起点一遍。每个引擎只用自己的接口：
  - Ollama：对每个已加载模型发 `keep_alive: 0`，让它卸载
  - llama.cpp：调 `/slots` 逐槽位清 KV，权重保留；服务未以 `--slots` 启动时报“未开放槽位接口”，不会假装清过，也不会杀进程。正在生成的槽位会跳过
- **同一引擎串行执行**：两个 `local_review_run` 不会同时打一个引擎——第二个排队，等第一个结束。理由与 ComfyUI 的单槽队列相同：并发不会更快，只会抢同一份显存、还可能触发重新加载权重。不同引擎（Ollama 与 llama.cpp）之间仍并行。设置页会显示排队数。
- **排队有上限，超时改走会话模型**：排队超过 60 秒（`queueWaitSeconds`，可设 1–600）时，这次任务不再等，改由当前会话模型直接完成，返回 `session-fallback` 并注明“本轮没有本地执行，也没有经过验收”。若会话模型也不可用，返回 `busy` 说明原因。回退不会伪装成本地结果：`rounds` 为空，`route` 为 `session`。
- **驻留可见**：Ollama 的 `/api/ps` 告诉插件哪些模型真在显存里、各占多少；`local_engines` 会列出来。llama.cpp 没有这个接口，如实显示“驻留未知”。
- **清理只动驻留的**：清理按 `/api/ps` 的驻留名单走，不再对“所有已安装模型”逐个发 `keep_alive: 0`——对没加载的模型发这个反而可能让它先加载再卸载。`/api/ps` 不可用时才退回扫描名单。
- **验收不可用 ≠ 不通过**：审查模型调不到时返回 `review-unavailable` 并停止。
- **轮数上限**默认 3，宿主侧强制夹在 1–10。
- **验收输入有上限**：本地输出超过 8000 字符会截断后再交给审查模型。

## 状态文件

```
~/.dsh/dsh-local-review-loop/boot.json       每次挂载/卸载的回执
~/.dsh/dsh-local-review-loop/config.json     执行模型、最大轮数、附加参数
~/.dsh/dsh-local-review-loop/processes.json  本插件启动过的 pid（用于停止）
```

## 测试

```powershell
node test/run.mjs     # 17 项：扫描、清理、循环、能力探测、挂载回执
node test/extra.mjs   # 58 项：本地引擎调用、任务全链路、会话工具、配置合并、串行与排队回退、前端渲染
node test/start.mjs   # 12 项：命令构造、幂等、并发、超时、spawn 失败
node test/ports.mjs   # 29 项：三平台端口解析、探测顺序、动态端口发现、形状校验、临时端口隔离、超时预算
node test/engines.mjs # 14 项：附加参数拆分、注册表、URL 推导、命令构造、探测消歧
node test/stop.mjs    #  9 项：无记录不动手、pid 失效、镜像名校验、终止失败如实报错
node test/queue.mjs   # 23 项：串行、排队深度、失败不堵队列、中断、跨引擎并行、外层信号
node test/residency.mjs # 24 项：驻留解析、LRU 顺序、够用即停、只卸驻留、无 /api/ps 回退
node test/slots.mjs   # 25 项：槽位列举、逐槽位 erase、跳过生成中、未开放接口的如实失败
```

九套都是离线的：mock 引擎 + 假宿主 + stub React，不需要 DSH、不需要真机。

## 备用安装（开发/离线）

```powershell
node tools/install.mjs
```

它会在 profile 里建立到本仓库的目录联接，并登记 `dependencies` 与 `dsh.profile.bundles`；备份为 `package.json.bak-local-loop`。生产安装优先用上面的 DSH 安装入口。
