import http from 'node:http';
import { safeJsonParse } from '../core/ids.mjs';

/**
 * Localhost-only (127.0.0.1) Streamable HTTP MCP JSON-RPC 2.0 Server.
 */
export class McpHttpServer {
  constructor({ config, mcpToolHub, logger }) {
    this.config = config;
    this.mcpToolHub = mcpToolHub;
    this.logger = logger;
    this.server = null;
  }

  start() {
    return new Promise((resolve, reject) => {
      this.server = http.createServer((req, res) => {
        const sendJson = (statusCode, payload) => {
          if (res.headersSent || res.destroyed || res.writableEnded) return;
          try {
            res.writeHead(statusCode, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify(payload));
          } catch { /* socket closed mid-response */ }
        };

        res.on('error', (err) => {
          this.logger?.warn?.(`MCP HTTP response stream error: ${err?.message || err}`);
        });

        try {
          if (req.method === 'GET' && req.url === '/health') {
            sendJson(200, { ok: true, service: 'local-agent-gateway-mcp' });
            return;
          }

          if (req.method !== 'POST' || req.url !== '/mcp') {
            sendJson(404, { error: 'Not Found' });
            return;
          }

          const chunks = [];
          let total = 0;
          let aborted = false;

          req.on('error', (err) => {
            aborted = true;
            this.logger?.warn?.(`MCP HTTP request stream error: ${err?.message || err}`);
            sendJson(400, { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Request stream error' } });
          });

          req.on('data', (c) => {
            if (aborted) return;
            total += c.length;
            if (total <= 1024 * 1024) {
              chunks.push(c);
            } else {
              aborted = true;
              sendJson(413, { error: 'Payload too large' });
              req.destroy();
            }
          });

          req.on('end', () => {
            if (aborted) return;
            (async () => {
              try {
                if (total > 1024 * 1024) {
                  sendJson(413, { error: 'Payload too large' });
                  return;
                }
                const raw = Buffer.concat(chunks).toString('utf8');
                const msg = safeJsonParse(raw, null);
                const token = req.headers['x-lag-task-token'] || null;

                const reply = await this.mcpToolHub.handleJsonRpc(msg, token);
                if (reply === null) {
                  if (!res.headersSent && !res.destroyed && !res.writableEnded) {
                    res.writeHead(204);
                    res.end();
                  }
                  return;
                }
                sendJson(200, reply);
              } catch (err) {
                this.logger?.error?.(`MCP HTTP handler error: ${err?.stack || err?.message || err}`);
                sendJson(500, {
                  jsonrpc: '2.0',
                  id: null,
                  error: { code: -32603, message: 'Internal MCP server error' },
                });
              }
            })();
          });
        } catch (err) {
          this.logger?.error?.(`MCP HTTP outer dispatch error: ${err?.stack || err?.message || err}`);
          sendJson(500, {
            jsonrpc: '2.0',
            id: null,
            error: { code: -32603, message: 'Internal MCP server error' },
          });
        }
      });

      // Disable Node's default 5-min requestTimeout so long-running cross-agent MCP `gateway_ask_agent` calls never drop prematurely
      this.server.requestTimeout = 0;
      this.server.headersTimeout = 60000;
      this.server.keepAliveTimeout = 65000;
      this.server.on('error', reject);
      this.server.listen(this.config.bind.mcp_http_port, '127.0.0.1', () => {
        this.logger.info(`Local MCP HTTP server listening on http://127.0.0.1:${this.config.bind.mcp_http_port}/mcp`);
        resolve();
      });
    });
  }

  stop() {
    return new Promise((resolve) => {
      if (!this.server) return resolve();
      this.server.closeAllConnections?.();
      this.server.close(() => resolve());
    });
  }
}
