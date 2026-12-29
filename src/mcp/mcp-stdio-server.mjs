#!/usr/bin/env node
/**
 * Standalone Windows-native MCP stdio bridge.
 * Connects external MCP-capable local CLI agents (such as `claude --mcp-config`)
 * to the running Gateway MCP HTTP endpoint on 127.0.0.1 without exposing SQLite directly.
 */
import http from 'node:http';
import readline from 'node:readline';

const mcpUrl = new URL(process.env.LAG_MCP_URL || 'http://127.0.0.1:18791/mcp');
if (mcpUrl.hostname !== '127.0.0.1' && mcpUrl.hostname !== 'localhost') {
  process.stderr.write('SECURITY_ERROR: LAG_MCP_URL must target local loopback\n');
  process.exit(1);
}

const taskToken = process.env.LAG_TASK_TOKEN || '';

function postJsonRpc(line) {
  return new Promise((resolve, reject) => {
    const body = Buffer.from(line, 'utf8');
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port: Number(mcpUrl.port || 18791),
        path: mcpUrl.pathname,
        method: 'POST',
        headers: {
          'Content-Type': 'application/json; charset=utf-8',
          'Content-Length': body.length,
          'X-LAG-Task-Token': taskToken,
        },
        timeout: 1800000,
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          if (res.statusCode === 204) return resolve(null);
          resolve(Buffer.concat(chunks).toString('utf8'));
        });
      }
    );
    req.on('error', reject);
    req.on('timeout', () => req.destroy(new Error('MCP bridge request timeout')));
    req.write(body);
    req.end();
  });
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', async (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  try {
    const reply = await postJsonRpc(trimmed);
    if (reply) {
      process.stdout.write(`${reply}\n`);
    }
  } catch (err) {
    let id = null;
    try { id = JSON.parse(trimmed).id ?? null; } catch { /* ignore */ }
    process.stdout.write(
      `${JSON.stringify({ jsonrpc: '2.0', id, error: { code: -32000, message: err.message } })}\n`
    );
  }
});
