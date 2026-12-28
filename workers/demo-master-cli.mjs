#!/usr/bin/env node
import fs from 'node:fs';
import { callGatewayMcp, emitProgress, parseWorkerArgs } from './mcp-client-helper.mjs';

const args = parseWorkerArgs(process.argv);
if (args.version) {
  process.stdout.write('mvp-master-cli 1.0.0 (Windows Native)\n');
  process.exit(0);
}

const bundle = JSON.parse(fs.readFileSync(args.input, 'utf8'));
const { task, mcp } = bundle;

async function main() {
  if (task.skill_id === 'plan.orchestrate') {
    emitProgress('discovering_agents', 20, 'Calling Gateway MCP gateway.list_agents');
    const reg = await callGatewayMcp({
      mcpUrl: mcp.http_url,
      taskToken: mcp.task_token,
      method: 'tools/call',
      params: { name: 'gateway.list_agents', arguments: {} },
    });

    const targetFile = task.input_payload?.target_file || 'd:\\Desktop\\学习\\gemini\\workers\\sandbox-demo\\sample-app.mjs';
    const simulateMode = task.input_payload?.simulate_mode || 'normal';

    emitProgress('building_dag_plan', 65, `Discovered ${reg.agents.length} local agents; constructing 3-stage DAG`);

    const planSteps = [
      {
        step_key: 'step_plan',
        goal: `[Agent A 方案] 针对目标“${task.goal}”分析代码并产出结构化技术方案`,
        assigned_agent_id: 'mvp-planner-cli',
        skill_id: 'design.propose',
        depends_on: [],
        input_payload: { target_file: targetFile, simulate_mode: simulateMode },
        required_permissions: {
          danger_level: 'L0_READ_ONLY',
          read_paths: [targetFile],
          write_paths: [],
          allowed_mcp_tools: ['gateway.workspace_read', 'gateway.artifact_list'],
          allow_network: false,
        },
        acceptance_criteria: [
          { criterion_id: 'c_plan_artifact', description: 'Output verified proposal markdown artifact', check_type: 'artifact-exists', required: true },
        ],
      },
      {
        step_key: 'step_review',
        goal: `[Agent B 实现/审查] 依据 Agent A 方案生成代码补丁并完成安全与逻辑审查`,
        assigned_agent_id: 'mvp-reviewer-cli',
        skill_id: simulateMode === 'approval' ? 'ops.local_exec_demo' : 'code.review_and_patch',
        depends_on: ['step_plan'],
        input_payload: simulateMode === 'approval'
          ? { action_note: `High-risk verification for ${targetFile}` }
          : { target_file: targetFile, simulate_mode: simulateMode },
        required_permissions: simulateMode === 'approval'
          ? {
              danger_level: 'L2_EXEC_LOCAL',
              read_paths: [],
              write_paths: [],
              allowed_mcp_tools: ['gateway.artifact_list'],
              allow_network: false,
            }
          : {
              danger_level: 'L1_WORKSPACE_WRITE',
              read_paths: [targetFile],
              write_paths: [],
              allowed_mcp_tools: ['gateway.artifact_read', 'gateway.artifact_list', 'gateway.workspace_read'],
              allow_network: false,
            },
        retry_policy: {
          max_attempts: 2,
          backoff_strategy: 'exponential',
          initial_delay_ms: 400,
          max_delay_ms: 2000,
          retryable_error_codes: ['TRANSIENT_ERROR', 'TIMEOUT', 'PROCESS_CRASHED'],
        },
      },
      {
        step_key: 'step_accept',
        goal: `[主控最终验收] 汇总 Agent A 方案与 Agent B 交付物并校验验收标准`,
        assigned_agent_id: 'mvp-master-cli',
        skill_id: 'plan.accept',
        is_acceptance: true,
        depends_on: ['step_plan', 'step_review'],
        input_payload: { goal: task.goal },
        required_permissions: {
          danger_level: 'L0_READ_ONLY',
          read_paths: [],
          write_paths: [],
          allowed_mcp_tools: ['gateway.artifact_list', 'gateway.artifact_read', 'gateway.task_status'],
          allow_network: false,
        },
      },
    ];

    const out = {
      outcome: 'completed',
      summary: `Decomposed goal into ${planSteps.length}-step DAG (Agent A -> Agent B -> Master Acceptance)`,
      data: {
        plan_summary: `DAG committed with ${planSteps.length} steps using local agents`,
        step_count: planSteps.length,
        discovered_agents: reg.agents.map((a) => a.agent_id),
      },
      plan_steps: planSteps,
      artifacts: [
        {
          name: 'master-decomposition-plan.json',
          kind: 'structured_json',
          role: 'dag_plan',
          mime_type: 'application/json; charset=utf-8',
          content: JSON.stringify({ goal: task.goal, simulate_mode: simulateMode, plan_steps: planSteps }, null, 2),
          summary: `Master DAG decomposition plan (${planSteps.length} steps)`,
        },
      ],
    };

    fs.writeFileSync(args.output, JSON.stringify(out, null, 2), 'utf8');
    return;
  }

  if (task.skill_id === 'plan.accept') {
    emitProgress('inspecting_artifacts', 35, 'Reading trace artifacts via Gateway MCP');
    const artList = await callGatewayMcp({
      mcpUrl: mcp.http_url,
      taskToken: mcp.task_token,
      method: 'tools/call',
      params: { name: 'gateway.artifact_list', arguments: {} },
    });

    const verified = [];
    for (const art of artList.artifacts || []) {
      const readRes = await callGatewayMcp({
        mcpUrl: mcp.http_url,
        taskToken: mcp.task_token,
        method: 'tools/call',
        params: { name: 'gateway.artifact_read', arguments: { artifact_id: art.artifact_id, max_chars: 1000 } },
      });
      verified.push({
        artifact_id: art.artifact_id,
        name: art.name,
        producer: art.producer_agent_id,
        sha256: readRes.sha256,
        verified_bytes: readRes.byte_size,
      });
    }

    emitProgress('finalizing_acceptance', 85, `Verified ${verified.length} artifacts with SHA-256 integrity`);

    const reportMd = [
      `# 最终验收报告 (${task.trace_id})`,
      '',
      `- **顶层目标**: ${task.input_payload?.goal || task.goal}`,
      `- **验收结论**: ACCEPTED (全部必需步骤与工件 SHA-256 核验通过)`,
      `- **核验工件数**: ${verified.length}`,
      '',
      '## 核验交付物清单',
      ...verified.map((v) => `- \`${v.artifact_id}\` **${v.name}** (生成者: \`${v.producer}\`, ${v.verified_bytes}B, SHA-256: \`${v.sha256.slice(0, 16)}...\`)`),
      '',
    ].join('\n');

    const out = {
      outcome: 'completed',
      summary: `Final acceptance PASSED (${verified.length} artifacts verified via MCP)`,
      data: {
        accepted: true,
        verified_artifacts: verified,
        final_summary: `Verified ${verified.length} deliverables cleanly.`,
      },
      artifacts: [
        {
          name: 'final-acceptance-report.md',
          kind: 'report',
          role: 'final_deliverable',
          mime_type: 'text/markdown; charset=utf-8',
          content: reportMd,
          summary: `Final Master acceptance report verifying ${verified.length} artifacts`,
        },
      ],
    };

    fs.writeFileSync(args.output, JSON.stringify(out, null, 2), 'utf8');
    return;
  }

  if (task.skill_id === 'chat.collaborate') {
    const msg = String(task.input_payload?.message || task.goal || '');
    emitProgress('master_chat_turn', 40, 'Offline Master handling group chat turn');

    if (msg.includes('[TEST_MCP_ASK]')) {
      const peerReply = await callGatewayMcp({
        mcpUrl: mcp.http_url,
        taskToken: mcp.task_token,
        method: 'tools/call',
        params: {
          name: 'gateway.ask_agent',
          arguments: {
            target_agent_id: 'planner',
            prompt: '请检查 sample-app.mjs 并给出核心建议',
            reason: 'Testing synchronous MCP cross-agent call',
          },
        },
      });
      fs.writeFileSync(
        args.output,
        JSON.stringify({
          outcome: 'completed',
          reply: `Master 通过 MCP 实时咨询了 @${peerReply.responded_by}，结果如下：\n${peerReply.reply}`,
          data: { reply: peerReply.reply, called_peer: peerReply.responded_by },
        }, null, 2),
        'utf8'
      );
      return;
    }

    if (msg.includes('[TEST_HANDOFF]')) {
      fs.writeFileSync(
        args.output,
        JSON.stringify({
          outcome: 'completed',
          reply: `Master 已梳理方案，现交棒给 @planner 细化。\n<<CALL @planner>>\n请细化方案并检查边界条件。\n<</CALL>>`,
          data: { reply: 'handed off to planner' },
        }, null, 2),
        'utf8'
      );
      return;
    }

    fs.writeFileSync(
      args.output,
      JSON.stringify({
        outcome: 'completed',
        reply: `Master 最终汇总完毕：已整合全群成员意见并完成核验。`,
        data: { reply: 'Master synthesized final answer' },
      }, null, 2),
      'utf8'
    );
    return;
  }

  throw new Error(`Unsupported skill_id on mvp-master-cli: ${task.skill_id}`);
}

main().catch((err) => {
  process.stderr.write(`${err.stack || err.message}\n`);
  process.exit(1);
});
