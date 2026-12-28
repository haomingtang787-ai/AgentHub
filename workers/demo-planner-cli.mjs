#!/usr/bin/env node
import fs from 'node:fs';
import { callGatewayMcp, emitProgress, parseWorkerArgs } from './mcp-client-helper.mjs';

const args = parseWorkerArgs(process.argv);
if (args.version) {
  process.stdout.write('mvp-planner-cli 1.0.0 (Windows Native)\n');
  process.exit(0);
}

const bundle = JSON.parse(fs.readFileSync(args.input, 'utf8'));
const { task, mcp } = bundle;

async function main() {
  if (task.skill_id === 'chat.collaborate') {
    emitProgress('planner_chat_turn', 50, 'Offline Planner responding in group chat');
    const msg = String(task.input_payload?.message || task.goal || '');
    const reply = msg.includes('[TEST_LOOP]')
      ? `Planner 尝试无限互踢。\n<<CALL @master>>\n踢回给 master\n<</CALL>>`
      : `Planner 方案建议：对 calculateDiscount 的 price/rate 增加有限非负数与 [0,1] 区间校验。\n\`\`\`diff\n--- a/sample-app.mjs\n+++ b/sample-app.mjs\n@@ -1 +1 @@\n+// add range guards\n\`\`\``;
    fs.writeFileSync(args.output, JSON.stringify({ outcome: 'completed', reply, data: { reply } }, null, 2), 'utf8');
    return;
  }

  const targetFile = task.input_payload?.target_file || 'd:\\Desktop\\学习\\gemini\\workers\\sandbox-demo\\sample-app.mjs';

  emitProgress('reading_workspace_via_mcp', 30, `Calling MCP gateway.workspace_read on ${targetFile}`);
  const fileData = await callGatewayMcp({
    mcpUrl: mcp.http_url,
    taskToken: mcp.task_token,
    method: 'tools/call',
    params: { name: 'gateway.workspace_read', arguments: { path: targetFile } },
  });

  emitProgress('drafting_proposal', 75, `Analyzed ${fileData.byte_size} bytes; drafting structured proposal`);

  const checklist = [
    'Validate `price` is a finite non-negative number in `calculateDiscount(price, rate)`.',
    'Validate `rate` is a finite number in range `[0, 1]` to prevent negative totals or NaN.',
    'Validate `order` object and non-empty `order.id` in `formatOrderSummary(order)`.',
    'Preserve backward-compatible function signatures and produce unified diff patch without overwriting directly.',
  ];

  const proposalMd = [
    `# Agent A 技术方案: ${task.goal}`,
    '',
    `- **目标文件**: \`${fileData.path}\` (${fileData.byte_size} bytes)`,
    `- **执行者**: \`mvp-planner-cli\``,
    '',
    '## 问题诊断',
    '当前 `sample-app.mjs` 缺少对 `price`、`rate` 与 `order` 参数的边界校验，传入负数、超界折扣率或空对象时会产生错误金额或运行时异常。',
    '',
    '## 改造清单',
    ...checklist.map((c, idx) => `${idx + 1}. ${c}`),
    '',
    '## 验收标准建议',
    '- 输出标准 `unified-diff` 代码补丁工件并附带原文件 `expected_base_sha256` 哈希。',
    '- 仅在暂存/工件库落盘，不直接覆写源码文件。',
  ].join('\n');

  const out = {
    outcome: 'completed',
    summary: `Technical proposal generated for ${fileData.path} (${checklist.length} items)`,
    data: {
      proposal_title: `Input Validation & Error Handling Plan for sample-app.mjs`,
      target_file: fileData.path,
      checklist,
    },
    artifacts: [
      {
        name: 'agent-a-proposal.md',
        kind: 'report',
        role: 'proposal',
        mime_type: 'text/markdown; charset=utf-8',
        content: proposalMd,
        summary: `Technical proposal with ${checklist.length} concrete hardening checks`,
      },
    ],
  };

  fs.writeFileSync(args.output, JSON.stringify(out, null, 2), 'utf8');
}

main().catch((err) => {
  process.stderr.write(`${err.stack || err.message}\n`);
  process.exit(1);
});
