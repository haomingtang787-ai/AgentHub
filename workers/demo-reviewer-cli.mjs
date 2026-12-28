#!/usr/bin/env node
import fs from 'node:fs';
import crypto from 'node:crypto';
import { callGatewayMcp, emitProgress, parseWorkerArgs } from './mcp-client-helper.mjs';

const args = parseWorkerArgs(process.argv);
if (args.version) {
  process.stdout.write('mvp-reviewer-cli 1.0.0 (Windows Native)\n');
  process.exit(0);
}

const bundle = JSON.parse(fs.readFileSync(args.input, 'utf8'));
const { task, context_pack: contextPack, mcp } = bundle;

async function main() {
  if (task.skill_id === 'chat.collaborate') {
    emitProgress('reviewer_chat_turn', 50, 'Offline Reviewer responding in group chat');
    const reply = 'Reviewer 补充审查意见：建议在 RangeError 中包含具体非法字段名以便排障。';
    fs.writeFileSync(args.output, JSON.stringify({ outcome: 'completed', reply, data: { reply } }, null, 2), 'utf8');
    return;
  }

  const simulateMode = task.input_payload?.simulate_mode || 'normal';

  // Deterministic simulation hooks for E2E & chaos verification
  if (simulateMode === 'timeout-hang') {
    emitProgress('simulating_hang', 20, 'Simulating unresponsive worker to verify timeout & Windows taskkill /T /F');
    await new Promise((r) => setTimeout(r, 60000));
  }

  if (simulateMode === 'retry' && task.attempt_count === 1) {
    emitProgress('simulating_transient_error', 40, 'Simulating transient failure on attempt #1');
    fs.writeFileSync(
      args.output,
      JSON.stringify({
        outcome: 'failed',
        error_code: 'TRANSIENT_ERROR',
        category: 'transient',
        retryable: true,
        message: 'Simulated transient error on attempt #1 (expected to auto-retry with backoff)',
      }),
      'utf8'
    );
    return;
  }

  if (simulateMode === 'input-required' && !task.input_payload?.user_clarification) {
    emitProgress('checking_requirements', 25, 'Detected missing rounding/strictness preference; pausing for user input');
    fs.writeFileSync(
      args.output,
      JSON.stringify({
        outcome: 'input-required',
        question: '遇到非法折扣率 (rate < 0 或 rate > 1) 时，应抛出 RangeError 还是自动截断到 [0, 1]？',
        missing_fields: ['user_clarification'],
        checkpoint: { stage: 'awaiting_error_policy' },
      }),
      'utf8'
    );
    return;
  }

  if (task.skill_id === 'ops.local_exec_demo') {
    emitProgress('executing_approved_l2_action', 80, 'Running approved L2 local verification step');
    const out = {
      outcome: 'completed',
      summary: 'Approved L2 verification action completed cleanly',
      data: {
        executed: true,
        verdict: 'approved_and_verified',
        approval_proof: task.input_payload?._approval_granted || null,
      },
      artifacts: [
        {
          name: 'agent-b-approved-exec-report.md',
          kind: 'report',
          role: 'review_report',
          mime_type: 'text/markdown; charset=utf-8',
          content: `# L2 审批后执行报告\n\n- Approval: \`${JSON.stringify(task.input_payload?._approval_granted || {})}\`\n- Action: ${task.input_payload?.action_note || task.goal}\n`,
          summary: 'L2 approved verification report',
        },
      ],
    };
    fs.writeFileSync(args.output, JSON.stringify(out, null, 2), 'utf8');
    return;
  }

  // Standard `code.review_and_patch`: read Agent A's proposal via MCP + read target file via MCP
  emitProgress('reading_upstream_proposal', 30, 'Fetching Agent A proposal artifact via Gateway MCP');
  const proposalRef = (contextPack.included_refs || []).find((r) => r.name?.includes('proposal')) || contextPack.included_refs?.[0];
  let proposalText = '(no upstream proposal artifact)';
  if (proposalRef?.artifact_id) {
    const readArt = await callGatewayMcp({
      mcpUrl: mcp.http_url,
      taskToken: mcp.task_token,
      method: 'tools/call',
      params: { name: 'gateway.artifact_read', arguments: { artifact_id: proposalRef.artifact_id } },
    });
    proposalText = readArt.content;
  }

  const targetFile = task.input_payload?.target_file || 'd:\\Desktop\\学习\\gemini\\workers\\sandbox-demo\\sample-app.mjs';
  const sourceRes = await callGatewayMcp({
    mcpUrl: mcp.http_url,
    taskToken: mcp.task_token,
    method: 'tools/call',
    params: { name: 'gateway.workspace_read', arguments: { path: targetFile } },
  });
  const baseSha256 = crypto.createHash('sha256').update(sourceRes.content, 'utf8').digest('hex');

  emitProgress('generating_patch_and_review', 80, `Generating unified diff patch (base sha256=${baseSha256.slice(0, 12)})`);

  const clarificationNote = task.input_payload?.user_clarification || 'Throw RangeError on invalid price/rate';
  const unifiedDiff = [
    '--- a/workers/sandbox-demo/sample-app.mjs',
    '+++ b/workers/sandbox-demo/sample-app.mjs',
    '@@ -4,9 +4,21 @@',
    ' export function calculateDiscount(price, rate) {',
    '+  if (typeof price !== "number" || !Number.isFinite(price) || price < 0) {',
    '+    throw new RangeError("price must be a finite non-negative number");',
    '+  }',
    '+  if (typeof rate !== "number" || !Number.isFinite(rate) || rate < 0 || rate > 1) {',
    '+    throw new RangeError("rate must be a finite number within [0, 1]");',
    '+  }',
    '   return price * (1 - rate);',
    ' }',
    ' ',
    ' export function formatOrderSummary(order) {',
    '+  if (!order || typeof order !== "object" || typeof order.id !== "string" || order.id.trim() === "") {',
    '+    throw new TypeError("order must be an object with a non-empty string id");',
    '+  }',
    '   const total = calculateDiscount(order.price, order.rate);',
    '   return `${order.id}: ${total.toFixed(2)}`;',
    ' }',
  ].join('\n');

  const findings = [
    { severity: 'high', file: 'workers/sandbox-demo/sample-app.mjs', message: 'Missing numeric range guards on price and rate.' },
    { severity: 'medium', file: 'workers/sandbox-demo/sample-app.mjs', message: 'Missing null/shape validation on order argument.' },
    { severity: 'info', file: 'workers/sandbox-demo/sample-app.mjs', message: `Applied policy: ${clarificationNote}` },
  ];

  const reviewMd = [
    '# Agent B 实现与审查报告',
    '',
    `- **依据方案工件**: \`${proposalRef?.artifact_id || 'N/A'}\` (读取长度 ${proposalText.length} chars)`,
    `- **原文件 SHA-256**: \`${baseSha256}\``,
    `- **结论**: \`patched\` (补丁已隔离存放于 Artifact Vault，未直接覆写源码)`,
    `- **补参说明**: ${clarificationNote}`,
    '',
    '## 审查发现',
    ...findings.map((f) => `- **[${f.severity.toUpperCase()}]** \`${f.file}\`: ${f.message}`),
  ].join('\n');

  const out = {
    outcome: 'completed',
    summary: `Generated verified code_patch (base=${baseSha256.slice(0, 10)}) and review report (${findings.length} findings)`,
    data: {
      verdict: 'patched',
      base_sha256: baseSha256,
      findings,
    },
    artifacts: [
      {
        name: 'sample-app.validation.patch',
        kind: 'code_patch',
        role: 'code_patch',
        mime_type: 'text/x-diff; charset=utf-8',
        content: unifiedDiff,
        summary: 'Proposed unified diff adding parameter validation to sample-app.mjs',
        target_files: [{ rel_path: 'workers/sandbox-demo/sample-app.mjs', expected_base_sha256: baseSha256 }],
      },
      {
        name: 'agent-b-review-report.md',
        kind: 'report',
        role: 'review_report',
        mime_type: 'text/markdown; charset=utf-8',
        content: reviewMd,
        summary: 'Structured code review findings referencing Agent A proposal',
      },
    ],
  };

  fs.writeFileSync(args.output, JSON.stringify(out, null, 2), 'utf8');
}

main().catch((err) => {
  process.stderr.write(`${err.stack || err.message}\n`);
  process.exit(1);
});
