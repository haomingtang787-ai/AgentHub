import http from 'node:http';

/**
 * Minimal JSON-RPC 2.0 MCP client over local 127.0.0.1 HTTP used by local CLI workers.
 * Strictly bypasses system proxies by connecting directly to 127.0.0.1.
 */
export function callGatewayMcp({ mcpUrl, taskToken, method, params = {}, id = 1 }) {
  const u = new URL(mcpUrl);
  const body = Buffer.from(JSON.stringify({ jsonrpc: '2.0', id, method, params }), 'utf8');

  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port: Number(u.port || 18791),
        path: u.pathname,
        method: 'POST',
        headers: {
          'Content-Type': 'application/json; charset=utf-8',
          'Content-Length': body.length,
          'X-LAG-Task-Token': taskToken,
        },
        timeout: 10000,
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          try {
            const parsed = JSON.parse(text);
            if (parsed.error) {
              reject(new Error(`MCP_RPC_ERROR(${parsed.error.code}): ${parsed.error.message}`));
              return;
            }
            if (parsed.result?.isError) {
              reject(new Error(`MCP_TOOL_ERROR: ${parsed.result.content?.[0]?.text || 'unknown'}`));
              return;
            }
            resolve(parsed.result?.structuredContent ?? parsed.result);
          } catch (err) {
            reject(err);
          }
        });
      }
    );
    req.on('error', reject);
    req.on('timeout', () => req.destroy(new Error('MCP call timeout')));
    req.write(body);
    req.end();
  });
}

export function emitProgress(stepName, progressPct, detail = '') {
  process.stdout.write(`${JSON.stringify({ type: 'progress', step_name: stepName, progress_pct: progressPct, detail })}\n`);
}

export function parseWorkerArgs(argv) {
  const out = { version: false, input: null, output: null };
  for (let i = 2; i < argv.length; i += 1) {
    if (argv[i] === '--version' || argv[i] === '-v') out.version = true;
    else if (argv[i] === '--input') out.input = argv[++i];
    else if (argv[i] === '--output') out.output = argv[++i];
  }
  return out;
}
