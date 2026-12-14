# dsh-quick-restart 重启机制改造与设计方案

> 版本：0.5.0  
> 适用范围：DeepSeek Harness 桌面端（Windows）的一键重启插件  
> 文档日期：2026-12-15

## 1. 背景

`dsh-quick-restart` 需要在保持当前会话和桌面端配置的前提下，关闭 DSH 的全部进程再重新启动应用。

旧方案依赖外部 shell 和系统工具，链路大致为：

```text
Host 插件
  → 生成临时 .cmd 启动脚本
  → PowerShell 调用 WMI Win32_Process.Create
  → helper 进程
  → tasklist / taskkill 枚举并结束应用进程
  → 重新启动应用
```

这条链路存在以下问题：

- 依赖 `cmd.exe`、Windows PowerShell、WMI 服务和 `tasklist` / `taskkill` 控制台工具。
- PowerShell 在无控制台的 detached 模式下可能静默退出，导致重启 helper 没有真正运行。
- WMI 服务状态会影响重启是否可用，报错信息也不够直观。
- `tasklist` / `taskkill` 的输出需要考虑系统语言和文本格式。
- DSH 的进程位于带 `KILL_ON_JOB_CLOSE` 的 Job Object 中，普通子进程会随旧应用一起被结束。

## 2. 本次改进概览

| 项目 | 旧方案 | 新方案 |
| --- | --- | --- |
| 启动 helper | 写 `.cmd` 文件，通过 PowerShell 调 WMI | `koffi` 调用 `CreateProcessW`，带 `CREATE_BREAKAWAY_FROM_JOB` |
| helper 运行环境 | 依赖启动链和外部 shell | 使用 DSH runtime 自带的 `node.exe` |
| 进程枚举 | `tasklist` | `EnumProcesses` + `QueryFullProcessImageNameW` |
| 结束进程 | `taskkill /F /T` | `OpenProcess` + `TerminateProcess` |
| 外部依赖 | cmd、PowerShell、WMI、控制台进程工具 | DSH 已携带的 `koffi` + Win32 API |
| 失败保护 | 依赖 helper 自行检查 | 原生 API 不可用、枚举失败或进程残留时中止重启 |
| 版本 | 0.4.9 | 0.5.0 |

核心原则是：**不依赖外部命令、不依赖 WMI、不在旧进程尚未完全退出时启动第二个应用**。

## 3. 总体架构

```text
Web Client
    │
    │ POST /quick-restart/api/restart
    ▼
Host 中的插件（lib/index.js）
    │
    │ 解析应用 exe、runtime node.exe、koffi 路径
    │ koffi → CreateProcessW(CREATE_BREAKAWAY_FROM_JOB)
    ▼
restart-helper.cjs（独立于 DSH Job Object）
    │
    ├─ 记录目标应用信息
    ├─ 等待 armDelayMs，让 HTTP 响应先返回
    ├─ 检查待安装更新标记
    ├─ dryRun 时提前结束
    ├─ EnumProcesses + QueryFullProcessImageNameW 枚举目标进程
    ├─ TerminateProcess 逐个结束
    ├─ 轮询确认旧进程全部退出
    ├─ 移除 ELECTRON_RUN_AS_NODE 环境变量
    └─ spawn 目标 exe 重新启动应用
```

启动 helper 时的 Job Object 关系：

```text
DSH Job Object (KILL_ON_JOB_CLOSE, BREAKAWAY_OK)
  └─ DSH 主进程与子进程

CREATE_BREAKAWAY_FROM_JOB
  └─ restart-helper（在 Job Object 之外，旧应用退出后继续运行）
```

## 4. 模块划分

### 4.1 Host 插件：`lib/index.js`

负责：

- 读取和规范化插件配置。
- 解析目标桌面应用可执行文件。
- 解析 helper、runtime `node.exe` 和 `koffi` 的绝对路径。
- 提供 HTTP 接口。
- 在重启前检查待安装更新。
- 通过原生 API 启动 helper。
- 原生启动失败时尝试直接 detached spawn 作为兼容回退。
- 提供状态和日志接口。
- 提供插件启用/禁用接口。

状态接口目前包含：

```json
{
  "armed": false,
  "exe": "应用可执行文件",
  "helper": "restart-helper.cjs",
  "helperExists": true,
  "image": "应用镜像名",
  "armDelayMs": 200,
  "launcher": "CreateProcessW+CREATE_BREAKAWAY_FROM_JOB",
  "runtime": "runtime node.exe 路径",
  "koffi": "koffi 目录"
}
```

### 4.2 重启 helper：`lib/restart-helper.cjs`

运行在独立进程中，负责真正执行重启动作：

1. 校验镜像名，拒绝误杀系统程序。
2. 加载 `koffi` 和 Win32 API；加载失败则中止。
3. 枚举当前目标应用进程。
4. 等待 `armDelayMs`，避免在 HTTP 响应返回前应用就消失。
5. 再次检查待安装更新标记。
6. `dryRun` 模式下只记录日志，不执行任何终止或启动操作。
7. 逐个 `TerminateProcess` 结束目标进程。
8. 等待并确认旧进程全部退出；仍有残留时中止，不启动新实例。
9. 清除 `ELECTRON_RUN_AS_NODE`，再重新启动应用 exe。
10. 验证新进程是否成功启动并记录日志。

### 4.3 Win32 原生模块：`lib/win32-native.cjs`

封装最小必要的 Win32 调用：

- `CreateProcessW`：使用 `CREATE_BREAKAWAY_FROM_JOB | CREATE_NO_WINDOW` 启动脱离 Job 的子进程。
- `EnumProcesses`：枚举系统 PID。
- `QueryFullProcessImageNameW`：获取进程镜像路径。
- `OpenProcess`：打开进程句柄。
- `TerminateProcess`：结束进程。
- `CloseHandle`：关闭句柄。
- `IsProcessInJob`：检查进程是否位于 Job Object 中。
- `GetLastError`：返回原生错误码。

模块通过 Host 传入的绝对 `koffi` 目录加载，避免依赖插件自身的 `node_modules` 链接结构。

### 4.4 更新保护：`lib/app-version.cjs`

Host 和 helper 共用同一套版本比较与更新标记判断逻辑：

- 只有当待安装更新严格高于当前版本时，才中止重启并提示走官方更新流程。
- 已应用但残留的旧标记不会阻止正常重启。
- 无法读取当前版本或标记不完整时采用 fail-open 策略，让重启继续。

### 4.5 其他保留模块

- `client/`：重启按钮、状态展示和插件管理界面。
- `scripts/test-update-guard.mjs`：更新保护逻辑测试。
- `docs/`：使用说明与架构讲解图。

## 5. 关键设计决策

### 5.1 为什么必须脱离 Job Object

DSH 桌面端运行在带 `KILL_ON_JOB_CLOSE` 的 Job Object 中。如果 helper 是普通子进程，旧 DSH 退出时 Windows 会一并结束 helper，重启流程就会中断。

实测该 Job Object 允许 breakaway，因此用 `CREATE_BREAKAWAY_FROM_JOB` 启动 helper。验证中 helper 自报：

```text
inJob = false
```

也就是说它已经位于 Job Object 之外，可以在旧应用退出后继续执行重新启动。

### 5.2 为什么使用 DSH 自带 runtime 的 `node.exe`

helper 需要作为独立进程运行，同时加载 `koffi` 并执行 JS 代码。使用 DSH 安装目录中已有的 runtime `node.exe` 可以：

- 不要求系统 PATH 中存在 Node.js；
- 不受 `ELECTRON_RUN_AS_NODE` 环境变量继承问题影响；
- 与 DSH 版本绑定，减少环境差异。

### 5.3 为什么使用 `koffi`

`koffi` 已经是 DSH 自带依赖，插件无需引入新的原生依赖，也不需要编译 C++ 扩展。它可以直接调用 `kernel32.dll` 和 `psapi.dll` 中的必要接口。

### 5.4 为什么不再使用 PowerShell detached 和 WMI

Windows PowerShell 5.1 在没有控制台的 detached 模式下存在静默退出的情况，导致 helper 根本没有启动。WMI 又额外依赖系统服务，故障时不容易定位。改用直接调用 `CreateProcessW` 后，启动结果和错误码都可以直接检查。

### 5.5 为什么终止进程改为直接调用 `TerminateProcess`

实测 Electron 相关进程对 `WM_CLOSE` 优雅关闭不明显，最终往往仍需要强制结束。旧方案用 `taskkill` 调控制台工具，新方案直接调用 `TerminateProcess`，减少一层进程启动和文本解析。

当前实现中 `--graceful` 参数仍被保留并传给 helper，用于兼容旧调用和日志记录；但 helper 不再尝试 `WM_CLOSE` 优雅关闭，而是直接对目标 PID 执行 `TerminateProcess`。

### 5.6 为什么杀完一定要确认残留

如果 `TerminateProcess` 失败或进程尚未完全退出就启动新应用，会出现两个实例同时运行、端口冲突或用户看到多个窗口。helper 会在结束进程后轮询确认目标镜像的 PID 数量，只有确认没有残留后才重新启动。

### 5.7 为什么还要保留直接 detached spawn 回退

如果 `CreateProcessW` 启动失败，Host 会尝试用普通的 detached spawn 启动 helper，尽量保留兼容路径。不过 helper 自身仍要求原生 API 可用：如果 `koffi` 或 Win32 API 加载失败，它会主动中止，不会执行不完整的重启。

## 6. 重启时序

```text
用户点击重启
  │
  ▼
Host 检查待安装更新
  │
  ├─ 有严格更新的待安装版本 → 返回 update-pending，不重启
  │
  ▼
Host 通过 CreateProcessW 启动 helper
  │  （CREATE_BREAKAWAY_FROM_JOB）
  ▼
helper 启动，等待 armDelayMs
  │
  ▼
helper 再次检查待安装更新
  │
  ├─ 有新更新 → 中止
  ├─ dryRun → 记录日志后结束
  │
  ▼
helper 枚举目标镜像的所有 PID
  │
  ▼
TerminateProcess 逐个结束
  │
  ▼
轮询确认没有目标进程残留
  │
  ├─ 仍有残留 → 中止，不启动新实例
  │
  ▼
移除 ELECTRON_RUN_AS_NODE
  │
  ▼
重新启动应用 exe
  │
  ▼
记录验证日志
```

## 7. HTTP 接口

接口沿用原有路径：

| 接口 | 作用 |
| --- | --- |
| `/quick-restart/api/restart` | 触发重启；请求体可带 `dryRun` 等参数 |
| `/quick-restart/api/status` | 返回应用、helper、runtime、koffi、arm 等待等状态 |
| `/quick-restart/api/logs` | 返回启动日志和 helper 日志 |
| `/quick-restart/api/plugins` | 返回插件列表与启用状态 |
| `/quick-restart/api/set-plugin` | 启用或禁用单个插件 |
| `/quick-restart/api/set-plugins` | 批量启用或禁用插件 |

重启接口返回值保留原有字段，并补充启动模式信息：

```json
{
  "ok": true,
  "armed": true,
  "dryRun": false,
  "mode": "native",
  "pid": 12345,
  "helper": "restart-helper.cjs 路径",
  "helperLog": "helper 日志路径"
}
```

`mode` 可能为：

- `native`：使用 `CreateProcessW + CREATE_BREAKAWAY_FROM_JOB` 启动。
- `direct`：原生启动失败后的 detached spawn 回退。

## 8. 配置项

插件保留以下主要配置：

| 配置项 | 说明 |
| --- | --- |
| `armDelayMs` | helper 启动后等待多久再结束旧应用，避免 HTTP 响应先于退出返回；限制在 0 到 10000 毫秒 |
| `gracefulSeconds` | 兼容旧配置并写入 helper 参数；当前 helper 直接强制结束进程，不再依赖该参数做优雅关闭 |
| `shutdownExitMs` | 控制相关关闭流程的等待时间，保留原有行为 |

## 9. 安全与边界

- 仅支持 Windows，因为核心流程依赖 Win32 进程 API、Job Object 和 `koffi`。
- helper 会校验目标镜像名，拒绝把系统程序当作用户应用结束。
- 目标应用进程按镜像 basename 匹配，因此若系统中存在同名程序，也会被纳入枚举范围。
- helper 不依赖命令行工具解析输出，也不受系统显示语言影响。
- 原生 API 不可用、进程枚举失败、更新标记阻断或旧进程残留时，都会安全中止。
- 每次重启前都会重新检查待安装更新，避免强杀导致官方更新流程无法完成。

## 10. 验证

已完成的验证：

- `lib/index.js`、`lib/restart-helper.cjs`、`lib/win32-native.cjs` 均通过 `node --check`。
- `scripts/test-update-guard.mjs` 全部通过。
- helper `--dry-run` 能加载原生 API 并枚举 DSH 进程，不执行实际重启。
- 通过 `CreateProcessW + CREATE_BREAKAWAY_FROM_JOB` 启动 helper，子进程确认位于 Job Object 外。
- 使用临时进程验证了原生 `TerminateProcess` 和重新拉起流程。
- 使用临时可执行文件验证完整流程：枚举 → 终止 → 确认残留 → 重新启动。
- 路由层使用模拟上下文测试了 `status` 和 `restart { dryRun: true }`，返回 `200`，启动模式为 `native`。

未实际重启当前 DSH 会话，避免中断正在进行的任务。

## 11. 升级与生效说明

- 本次修改的版本号为 `0.5.0`。
- 已更新 `README.md`、`README_ZH.md`、`CHANGELOG.md`。
- 当前正在运行的 DSH 仍然加载旧版插件模块；需要重新加载插件或重启一次 DSH，新机制才会生效。
- `docs/dsh-quick-restart-architecture.html` 是之前的架构讲解图，若仍显示旧的 WMI 链路，应以本文档和当前代码为准。
