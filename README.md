# AgentHub — Windows 原生多 Agent 协作桌面客户端与网关

**AgentHub** 是一款 100% Windows 原生、本地优先（`127.0.0.1` 回环监听）、零外部工具依赖的多 Agent 协作桌面应用与网关。它将本机已安装的 **Claude Code**、**Codex CLI** 与 **Antigravity (`agy`)** 打通到同一个协作群聊工作台，同时完整保留各自原生 Skills、插件、Hooks 与 MCP 服务。

## 核心特性

- **多 Agent 群聊与自由互调（A2A + MCP）**：支持单点 `@claude` / `@codex` / `@agy`、多选并行 `@all` 并排对比方案、Agent 间通过 `gateway_ask_agent` 实时互调与按需汇总，可自定义岗位分工与负责人顺位。
- **跨机器自动发现（零硬编码路径）**：启动自动扫描 Windows `PATH`、npm / pnpm / bun / Volta / fnm / nvm4w / Scoop、Claude Desktop、Codex WindowsApps MSIX 与 Antigravity，换电脑即用，同时支持手动覆盖 CLI 路径。
- **100% 独立供应商识别与分时计费引擎**：直读 `~/.claude/settings.json`、`~/.codex/config.toml`、`~/.codex/auth.json`、`~/.claude/.credentials.json`，自动识别 DeepSeek、OpenAI、Anthropic、OpenRouter、SiliconFlow、Kimi/Moonshot、智谱 GLM、阿里百炼、Ollama / LM Studio 以及 ChatGPT / Claude OAuth 订阅；内置 52 项主流模型单价 + DeepSeek 北京时间分时 5 折半价 + 自定义模型单价与渠道倍率；支持配置热重载免重启。
- **实时账户余额、Agy 额度与跨 CLI 开销账本**：
  - 官方接口直查 DeepSeek / Moonshot / SiliconFlow / OpenRouter 实时余额（密钥仅内存鉴权不落盘）；
  - 调用官方 `agy usage --json` 展示 Gemini / 第三方模型每周与 5 小时剩余额度进度条及刷新倒计时；
  - 独立直读本机 Claude / Codex / Agy 原生 JSONL 日志，区分「实付按量 API」与「订阅制等效估值」，统计今日 / 7 日 / 30 日真实开销与 `tok/s` / TTFT。
- **统一 Skill 同步、历史会话库与 CLI 更新**：三端原生 Skill 同步矩阵与一键新建、跨 CLI 历史会话预览并导入群聊继续、按需检查并安全升级本机 CLI。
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
