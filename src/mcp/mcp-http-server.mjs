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
      this.server = http.createServer(async (req, res) => {
        if (req.method === 'GET' && req.url === '/health') {
          res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ ok: true, service: 'local-agent-gateway-mcp' }));
          return;
        }

        if (req.method !== 'POST' || req.url !== '/mcp') {
          res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ error: 'Not Found' }));
          return;
        }

        const chunks = [];
        let total = 0;
        req.on('data', (c) => {
          total += c.length;
          if (total <= 1024 * 1024) chunks.push(c);
        });
        req.on('end', async () => {
          if (total > 1024 * 1024) {
            res.writeHead(413, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ error: 'Payload too large' }));
            return;
          }
          const raw = Buffer.concat(chunks).toString('utf8');
          const msg = safeJsonParse(raw, null);
          const token = req.headers['x-lag-task-token'] || null;

          const reply = await this.mcpToolHub.handleJsonRpc(msg, token);
          if (reply === null) {
            res.writeHead(204);
            res.end();
            return;
          }
          res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify(reply));
        });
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
      this.server.close(() => resolve());
    });
  }
}
