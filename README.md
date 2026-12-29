# AgentHub — Windows 原生多 Agent 协作桌面客户端与网关

**AgentHub** 是一款 100% Windows 原生、本地优先（`127.0.0.1` 回环监听）、零外部工具依赖的多 Agent 协作桌面应用与网关。它将本机已安装的 **Claude Code**、**Codex CLI**、**Antigravity (`agy`)**、**GitHub Copilot CLI** 与 **DeepSeek Harness (`dsh`)** 5 大本地 CLI 打通到同一个协作群聊工作台，同时完整保留各自原生 Skills、插件、Hooks 与 MCP 服务。

## 核心特性

- **5 大 Agent 群聊与原生 MCP 互调（A2A + MCP）**：支持单点 `@claude` / `@codex` / `@agy` / `@copilot` / `@dsh`、别名补全与多选并行 `@all` 多栏分屏对比；Claude、Codex、Copilot、DSH 均原生挂载 `local_agent_gateway` MCP 实现实时互调与项目章程/里程碑自主落盘。
- **全机跨电脑自动发现（零硬编码路径）**：启动自动扫描 5 大核心 CLI（覆盖 Windows `PATH`、npm/pnpm/bun/Volta/Scoop、VS Code Copilot Shim、DeepSeek Harness、Codex MSIX 等）及本机其他 AI 工具（Qoder、Cursor、Cline、CodeBuddy、WorkBuddy、TRAE 等），支持手动覆盖 CLI 路径。
- **100% 独立 CC-Switch 级余额与实时额度引擎**：
  - 支持 DeepSeek API、DeepSeek Harness 平台账号、GitHub Copilot 高级请求额度、Antigravity 周/5h 额度、Moonshot/Kimi、Kimi For Coding、硅基流动、OpenRouter、StepFun、Novita AI、智谱 GLM、MiniMax、88API、通用 NewAPI/OneAPI 及自定义 JSON 路径余额接口（抗代理直连，密钥仅内存鉴权不落盘）；
  - 内置 62+ 主流模型单价 + DeepSeek 北京时间分时 5 折半价 + 5 端渠道倍率与自定义单价。
- **5 大 CLI 跨端开销账本、历史会话库与 5 端统一 Skill 同步**：
  - 独立直读 Claude / Codex / Agy / Copilot (`session-store.db`) / DSH (`.jsonl.zstd` 原生解压) 日志，支持「近 7 天 / 近 30 天 / 全部历史」拆解；
  - 5 端原生 Skill 同步矩阵（`~/.claude` · `~/.codex` · `~/.gemini/config` · `~/.copilot` · `~/.dsh`）与一键新建对齐，支持跨 CLI 历史会话预览导入及按需检查升级本机 CLI。
- **项目工作区、持久化章程、文件夹引用与里程碑任务板**：支持 3 种文件夹引用与跨目录 `--add-dir` 授权、最新优先上下文裁剪、接力新对话自动继承项目章程与里程碑清单。
- **应用内设置与 GitHub Releases 覆盖更新**：内置「设置与更新」页面，支持主题切换（浅色 / 深色 / 跟随系统）、Windows 开机自启、按需检查 GitHub Releases 并自动校验 SHA-256 覆盖更新（完整保留本地数据）。
- **纯 Windows 原生工程底座**：Node.js 内置 `node:sqlite`（WAL + FTS5 中文全文检索 + 热备份）、L2 写盘补丁审批与原子回滚、CSRF + Host/Origin 护栏、Windows 进程树清理与崩溃自愈。

## 快速安装（Windows 10/11 x64）

### 方式一：从 GitHub Releases 一键覆盖安装（推荐）

在 Windows PowerShell 中执行（自动下载最新 Release、校验 SHA-256、安装到 `%LOCALAPPDATA%\Programs\AgentHub` 并创建桌面与开始菜单快捷方式；重复执行即为覆盖升级，完整保留 `%LOCALAPPDATA%\AgentHubGateway` 中的所有历史对话与配置）：

```powershell
powershell.exe -NoProfile -ExecutionPolicy Bypass -File scripts\install-local.ps1 -FromGitHub
```

也可直接从 [Releases 页面](https://github.com/haomingtang787-ai/AgentHub/releases) 下载 `AgentHub-v*-win32-x64.zip` 解压后运行 `AgentHub.exe`。

### 方式二：源码构建与本机覆盖安装

前置要求：Windows 10/11 x64、Node.js `>= 22.5.0`。

```powershell
npm install
npm run desktop:build
npm run desktop:install
```

## 常用开发与验证命令（PowerShell）

```powershell
npm run desktop          # 开发模式启动桌面端
npm run verify:stage1    # 端到端 MVP / 审批 / 补丁 / 崩溃恢复验证
npm run verify:perf      # SQLite 索引 / FTS5 / 压缩与维护压测
npm run desktop:build    # 打包 Windows 便携桌面版
npm run desktop:install  # 覆盖安装到本机 %LOCALAPPDATA%\Programs\AgentHub
```

## 安全与隐私边界

- 网关与 MCP HTTP 严格绑定 `127.0.0.1` 回环地址，不对外网暴露端口。
- 所有 API Key 仅在本地内存中用于官方余额查询或由各 CLI 自行读取，绝不写入日志、接口响应或同步到远端。
- 检查更新默认仅在用户手动点击时访问 GitHub Releases API。
