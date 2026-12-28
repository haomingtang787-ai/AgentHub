import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export function getWorkspaceRoot() {
  return path.win32.resolve(path.win32.dirname(fileURLToPath(new URL('../../package.json', import.meta.url))));
}

export function expandWindowsEnvVars(rawPath) {
  if (typeof rawPath !== 'string') return rawPath;
  return rawPath.replace(/%([^%]+)%/g, (_, varName) => {
    const val = process.env[varName] ?? process.env[varName.toUpperCase()];
    return val !== undefined ? val : `%${varName}%`;
  });
}

export function loadGatewayConfig(configPath) {
  const root = getWorkspaceRoot();
  const resolvedPath = configPath
    ? path.win32.resolve(configPath)
    : path.win32.join(root, 'config', 'gateway.local.json');

  if (!fs.existsSync(resolvedPath)) {
    throw new Error(`Gateway config not found: ${resolvedPath}`);
  }

  const raw = JSON.parse(fs.readFileSync(resolvedPath, 'utf8'));

  // Hard security guard: refuse non-loopback bindings unless explicitly unlocked
  const host = String(raw?.bind?.host ?? '127.0.0.1');
  if (raw?.bind?.allow_non_loopback !== true && host !== '127.0.0.1' && host !== 'localhost') {
    throw new Error(`SECURITY_POLICY_VIOLATION: bind.host="${host}" is forbidden while allow_non_loopback=false`);
  }

  const port = Number(process.env.GATEWAY_PORT || raw.bind.port || 18790);
  const mcpHttpPort = Number(process.env.GATEWAY_MCP_PORT || raw.bind.mcp_http_port || 18791);
  if (!Number.isInteger(port) || port < 1024 || port > 65535) {
    throw new Error(`Invalid bind.port: ${port}`);
  }
  if (!Number.isInteger(mcpHttpPort) || mcpHttpPort < 1024 || mcpHttpPort > 65535) {
    throw new Error(`Invalid bind.mcp_http_port: ${mcpHttpPort}`);
  }

  const resolveFromRoot = (rawP) => {
    const expanded = expandWindowsEnvVars(rawP);
    return path.win32.isAbsolute(expanded) ? path.win32.resolve(expanded) : path.win32.resolve(root, expanded);
  };

  const dataDir = process.env.GATEWAY_DATA_DIR
    ? path.win32.resolve(process.env.GATEWAY_DATA_DIR)
    : resolveFromRoot(raw.storage.data_dir);

  const storage = {
    data_dir: dataDir,
    sqlite_path: process.env.GATEWAY_DATA_DIR
      ? path.win32.join(dataDir, 'gateway.sqlite')
      : resolveFromRoot(raw.storage.sqlite_path),
    artifact_vault_dir: process.env.GATEWAY_DATA_DIR
      ? path.win32.join(dataDir, 'artifacts')
      : resolveFromRoot(raw.storage.artifact_vault_dir),
    staging_dir: process.env.GATEWAY_DATA_DIR
      ? path.win32.join(dataDir, 'staging')
      : resolveFromRoot(raw.storage.staging_dir),
    logs_dir: process.env.GATEWAY_DATA_DIR
      ? path.win32.join(dataDir, 'logs')
      : resolveFromRoot(raw.storage.logs_dir),
    pid_file: process.env.GATEWAY_DATA_DIR
      ? path.win32.join(dataDir, 'gateway.pid.json')
      : resolveFromRoot(raw.storage.pid_file),
  };

  for (const dir of [storage.data_dir, storage.artifact_vault_dir, storage.staging_dir, storage.logs_dir]) {
    fs.mkdirSync(dir, { recursive: true });
  }

  return {
    ...raw,
    workspace_root: root,
    config_path: resolvedPath,
    bind: {
      ...raw.bind,
      host: '127.0.0.1',
      port,
      mcp_http_port: mcpHttpPort,
      allow_non_loopback: false,
    },
    storage,
    security: {
      ...raw.security,
      denied_global_paths: (raw.security?.denied_global_paths || []).map((p) =>
        path.win32.resolve(expandWindowsEnvVars(p))
      ),
    },
  };
}
