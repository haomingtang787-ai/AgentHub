# 本地多 Agent 协作网关（Windows 原生）— 阶段 0 架构与契约基线

> 状态：**阶段 0 契约基线（已验证 Schema/DDL；网关运行服务尚未实现）**
> 运行环境基线（已实测）：Windows 11 Build 26100 / Windows PowerShell 5.1 / Node.js v26.15.1（内置 `node:sqlite` + SQLite 3.54.1，零 C++ 编译依赖）。

## 1. 目标架构图

```mermaid
flowchart TB
  User["用户 (Web 面板 / PowerShell CLI / 审批操作)"]
  WebUI["Web 面板 (127.0.0.1:18790 HTML+SSE)"]
  Master["主控 Agent (通过 Adapter/MCP 接入)"]

  subgraph GW["Windows 原生协作网关核心 (Node.js v26, 127.0.0.1)"]
    API["本地 Control API & SSE 推送"]
    Orch["中央编排器 (DAG 拆分/防环/路由/聚合/验收)"]
    Reg["注册表 (Agent Card / 能力索引 / 健康态)"]
    Queue["任务队列与调度器 (SQLite 租约/优先级/退避重试)"]
    EvBus["事件总线 (Transactional Outbox + 内存 PubSub)"]
    Ctx["上下文服务与账本 (摘要/裁剪/引用/脱敏/预算)"]
    Art["工件库 (SHA-256 内容寻址 + 只读快照)"]
    Perm["权限与审批服务 (路径规范化/危险等级/审批票据/审计)"]
    McpSrv["网关本地 MCP Server (受控文件/工件/任务工具)"]
    Watchdog["Windows 守护与恢复 (租约超时/Job Object/PID 核对)"]
  end

  subgraph DB["本地持久化层 (NTFS 当前用户 ACL)"]
    SQLite[("SQLite WAL (gateway.sqlite)")]
    Vault[("Artifact Vault (data\\artifacts)")]
    Logs[("UTF-8 JSONL 日志 (data\\logs)")]
  end

  subgraph Adapters["四类 Windows 原生 Adapter"]
    A_CLI["Win-CLI Adapter (spawn + Job Object / taskkill)"]
    A_HTTP["HTTP API Adapter (127.0.0.1 + NO_PROXY)"]
    A_MCP["MCP Agent Adapter (stdio / Streamable HTTP)"]
    A_DIR["Watch-Folder Adapter (原子 rename + HMAC)"]
  end

  AgentA["现有 Agent A (方案/设计)"]
  AgentB["现有 Agent B (实现/审查)"]
  AgentC["其他隔离 Agent (CLI/HTTP/MCP/目录)"]

  User <--> WebUI
  WebUI <--> API
  API <--> Orch
  API <--> Perm
  EvBus --> API

  Master <--> A_CLI
  Master -. 受控工具调用 .-> McpSrv
  McpSrv <--> Perm
  McpSrv <--> Art
  McpSrv <--> Orch

  Orch <--> Reg
  Orch <--> Queue
  Orch <--> Ctx
  Orch <--> Perm
  Orch --> EvBus
  Ctx <--> Art
  Ctx <--> Perm

  Queue --> A_CLI
  Queue --> A_HTTP
  Queue --> A_MCP
  Queue --> A_DIR

  A_CLI <--> AgentA
  A_HTTP <--> AgentB
  A_MCP <--> AgentC
  A_DIR <--> AgentC

  Watchdog <--> Queue
  Watchdog --> A_CLI

  Orch <--> SQLite
  Queue <--> SQLite
  Reg <--> SQLite
  EvBus <--> SQLite
  Perm <--> SQLite
  Art <--> SQLite
  Art <--> Vault
  EvBus --> Logs
```

## 2. 端到端数据流（MVP 闭环）

```mermaid
sequenceDiagram
  autonumber
  actor U as 用户
  participant UI as Web 面板 (127.0.0.1:18790)
  participant O as 中央编排器 & 任务队列
  participant P as 权限/上下文/工件服务
  participant M as 主控 Agent Adapter
  participant A as Agent A Adapter (方案)
  participant B as Agent B Adapter (实现/审查)

  U->>UI: 提交顶层目标 (goal + acceptance_criteria)
  UI->>O: POST /api/tasks (生成 root_task_id, trace_id, idempotency_key)
  O->>M: 派发拆解任务 (plan.decompose + 受控上下文包)
  M-->>O: 返回结构化 DAG 计划 [Task A -> Task B -> Acceptance]
  O->>O: 校验 DAG 无环 + Agent 能力/Schema + 权限子集约束 (单事务落库)
  O-->>UI: SSE 推送 task.created / dag.committed

  O->>P: 为 Task A 构建 Context Pack (摘要+裁剪+脱敏+权限过滤)
  P-->>O: context_pack_id + 权限放行审计记录
  O->>A: 抢占租约 submitted -> working, 投递任务包
  A-->>O: progress 心跳事件 -> SSE 实时刷新面板
  A-->>P: 产出方案文档 -> 写入 Artifact Vault (SHA-256 不可变)
  A-->>O: Task A completed + output_artifact_refs

  O->>O: 依赖满足，解锁 Task B (ready)
  O->>P: 权限检查 (若 >= L2 则转 waiting-approval 等待用户确认)
  O->>P: 为 Task B 构建 Context Pack (仅引用 Task A 工件 SHA-256，不传全量历史)
  O->>B: 抢占租约 submitted -> working, 投递任务包
  B-->>P: 产出代码补丁/审查报告 -> Artifact Vault
  B-->>O: Task B completed

  O->>M: 派发最终汇总与验收任务 (对照 acceptance_criteria 核验)
  M-->>O: 返回最终结论 + 交付物引用
  O->>O: Root Task -> completed (事务写入 events Outbox)
  O-->>UI: SSE 推送完整任务图、调用链、事件日志与交付物下载/预览
```

## 3. 任务状态机

```mermaid
stateDiagram-v2
  [*] --> submitted: 创建任务 / DAG 落库
  submitted --> waiting_approval: 预检触发高危审批
  submitted --> working: 依赖满足 + 抢占租约
  submitted --> failed: 队内超时 / 依赖失败 / 路由不可达
  submitted --> canceled: 用户或父任务取消

  working --> input_required: Agent 缺参请求补充 (释放租约)
  working --> waiting_approval: 执行中申请高危操作 (释放租约)
  working --> submitted: 租约失效崩溃恢复 / 可重试退避
  working --> completed: 输出通过 Schema 与验收
  working --> failed: 不可重试错误 / 崩溃 / 超时
  working --> canceled: 用户或父任务取消 (终止进程树)

  input_required --> submitted: 补充信息就绪，重新入队
  input_required --> working: 热会话直接恢复
  input_required --> failed: 等待补充超时 (INPUT_TIMEOUT)
  input_required --> canceled: 用户或父任务取消

  waiting_approval --> submitted: 人工批准，重新入队
  waiting_approval --> working: 人工批准，热会话恢复
  waiting_approval --> failed: 审批拒绝 / 审批超时 (retryable=false)
  waiting_approval --> canceled: 用户取消任务

  failed --> submitted: 符合重试策略自动退避 / 用户显式手动重试

  completed --> [*]
  canceled --> [*]
```

## 4. 契约文件索引

- Agent Card Schema: `contracts\agent-card.schema.json`
- Task Contract Schema: `contracts\task.schema.json`
- Message & Artifact Schema: `contracts\message-artifact.schema.json`
- SQLite DDL & 状态机触发器: `contracts\sqlite-schema.sql`
- 网关配置样例: `config\gateway.example.json`
- 四类 Adapter 模板样例: `config\agents.example.json`
- 阶段 0 验证脚本: `scripts\verify-stage0.ps1`
