# dsh-local-review-loop

本地模型干活、当前会话模型验收的循环插件。Ollama / llama.cpp 双引擎扫描，本地 KV 缓存一键全清，设置页可选执行模型。

## 安装

**用 DSH 自己的插件安装入口**（设置 → 插件 → 添加插件），三选一：

| 填什么 | 例子 |
|---|---|
| npm 包名 | `dsh-local-review-loop` |
| GitHub 仓库地址 | `https://github.com/ccr-wer/dsh-local-review-loop` |
| 本地目录路径 | `D:\scnet\dsh-local-review-loop` |

安装源选「npm 官方源」时，包名会从 npm 拉取（当前 `latest` 为 0.3.1）。装完重启 DSH，设置页会出现「本地模型验收」。

`tools/install.mjs` 仅作为**离线/开发用备用方式**：它把仓库目录链接进 profile 并写 `dependencies` + `dsh.profile.bundles`。日常安装不需要它，且不要与官方安装器同时使用，否则会出现两份登记。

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
| `src/scan.js` | 引擎扫描（已知端口 + 动态端口，见下） |
| `src/ports.js` | 端口枚举：`netstat` / `/proc/net/tcp` / `lsof` 三平台解析，纯函数可测 |
| `src/clean.js` | 缓存清理（Ollama `keep_alive: 0` 全部卸载；llama.cpp 如实报告不支持） |
| `src/review.js` | 执行→验收→重跑循环，`pass / fail / unavailable` 三态判定 |

## 行为

- **端口发现**：先探已知端口（Ollama 11434 与 `OLLAMA_HOST` 里的端口，llama.cpp 8080/8081/8000/1234/5000），再向系统要当前实际监听 TCP 端口（剔除 49152 及以上的临时/RPC 段），把没覆盖到的逐个试 `/api/tags` 与 `/v1/models`。响应的 JSON 形状是判据——`{"models":[...]}` 算 Ollama，`{"data":[...]}` 算 llama.cpp，别的 200 不算引擎。已知与显式配置的端口给 700ms，动态端口给 400ms。已知局限：只探 `127.0.0.1`（只监听 `::1` 的引擎扫不到），49152 以上的端口不自动发现（可在设置里显式指定）。
- **启动引擎**：没扫到引擎时，设置页会给出「启动 Ollama」/「启动 llama.cpp」按钮。点击后后台拉起、等到端口响应再自动重扫。llama.cpp 需要先填 gguf 路径（文件不存在则不启动）；已在运行时不会重复拉起。子进程 detached、不经 shell、argv 固定。
- **启用 / 取消启用**：设置页有一个“作为子 Agent 启用”开关，默认关闭；未启用时 `local_review_run` 直接返回 `disabled`，不会偷偷跑。没扫到本地模型时开关置灰并提示原因。开关改动立即落盘。
- **执行入口在会话，不在设置页**：Agent 通过三个工具调用 —— `local_review_run`（执行+验收+重跑）、`local_engines`（列引擎）、`local_cache_clean`（清缓存）。设置页只做配置与清理。
- **清理是全部清理**：本地 KV 缓存无法按任务区分，按你的要求一次清光。
- **验收不可用 ≠ 不通过**：审查模型调不到时返回 `review-unavailable` 并停止。
- **轮数上限**默认 3，宿主侧强制夹在 1–10。
- **验收输入有上限**：本地输出超过 8000 字符会截断后再交给审查模型。

## 状态文件

```
~/.dsh/dsh-local-review-loop/boot.json    每次挂载/卸载的回执
~/.dsh/dsh-local-review-loop/config.json  执行模型、最大轮数
```

## 测试

```powershell
node test/run.mjs     # 17 项：扫描、清理、循环、能力探测、挂载回执
node test/extra.mjs   # 43 项：本地引擎调用、任务全链路、会话工具、配置合并、前端渲染
node test/start.mjs   # 13 项：引擎启动的命令构造、幂等、并发、超时、spawn 失败
node test/ports.mjs   # 29 项：三平台端口解析、探测顺序、动态端口发现、形状校验、临时端口隔离、超时预算
```

四套都是离线的：mock 引擎 + 假宿主 + stub React，不需要 DSH、不需要真机。

## 备用安装（开发/离线）

```powershell
node tools/install.mjs
```

它会在 profile 里建立到本仓库的目录联接，并登记 `dependencies` 与 `dsh.profile.bundles`；备份为 `package.json.bak-local-loop`。生产安装优先用上面的 DSH 安装入口。
