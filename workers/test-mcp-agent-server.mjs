#!/usr/bin/env node
/**
 * Minimal real MCP JSON-RPC 2.0 stdio server used to verify McpAgentAdapter on Windows.
 */
import readline from 'node:readline';

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let msg;
  try { msg = JSON.parse(trimmed); } catch { return; }

  const reply = (result) => {
    process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result })}\n`);
  };

  if (msg.method === 'initialize') {
    return reply({
      protocolVersion: '2025-03-26',
      capabilities: { tools: { listChanged: false } },
      serverInfo: { name: 'test-mcp-agent-server', version: '1.0.0' },
    });
  }
  if (msg.method === 'notifications/initialized') return;
  if (msg.method === 'tools/list') {
    return reply({
      tools: [
        {
          name: 'mcp.analyze',
          description: 'Echoes structured analysis via MCP stdio',
          inputSchema: { type: 'object', properties: { goal: { type: 'string' } } },
        },
      ],
    });
  }
  if (msg.method === 'tools/call') {
    // Emit live MCP progress notification before final reply
    process.stdout.write(`${JSON.stringify({
      jsonrpc: '2.0',
      method: 'notifications/progress',
      params: { progress: 1, total: 2, message: 'Analyzing via stdio MCP' },
    })}\n`);

    const data = {
      reply: `MCP stdio analyzed: ${msg.params?.arguments?.goal || 'ok'}`,
      verdict: 'analyzed',
      received_task_id: msg.params?.arguments?.task_id || null,
    };
    return reply({
      content: [{ type: 'text', text: JSON.stringify(data) }],
      structuredContent: data,
      isError: false,
    });
  }
});
