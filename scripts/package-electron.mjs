import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { packager } from '@electron/packager';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.win32.dirname(__filename);
const root = path.win32.resolve(__dirname, '..');
const outDir = path.win32.join(root, 'dist');
const pkg = JSON.parse(fs.readFileSync(path.win32.join(root, 'package.json'), 'utf8'));
const appVersion = String(pkg.version || '1.0.0').trim();
const electronVersion = '37.10.3';

// Auto-use local Electron zip cache when available so packaging succeeds 100% offline!
function findCachedElectronZipDir(ver) {
  const localAppData = process.env.LOCALAPPDATA || path.win32.join(process.env.USERPROFILE || os.homedir(), 'AppData', 'Local');
  const cacheRoot = path.win32.join(localAppData, 'electron', 'Cache');
  const targetName = `electron-v${ver}-win32-x64.zip`;
  if (!fs.existsSync(cacheRoot)) return null;
  if (fs.existsSync(path.win32.join(cacheRoot, targetName))) return cacheRoot;
  try {
    for (const ent of fs.readdirSync(cacheRoot, { withFileTypes: true })) {
      if (!ent.isDirectory()) continue;
      const sub = path.win32.join(cacheRoot, ent.name);
      if (fs.existsSync(path.win32.join(sub, targetName))) return sub;
    }
  } catch { /* ignore */ }
  return null;
}

const cachedZipDir = findCachedElectronZipDir(electronVersion);

const appPaths = await packager({
  dir: root,
  name: 'AgentHub',
  platform: 'win32',
  arch: 'x64',
  electronVersion,
  ...(cachedZipDir ? { electronZipDir: cachedZipDir } : {}),
  out: outDir,
  overwrite: true,
  asar: false, // Keep src/mcp/mcp-stdio-server.mjs directly executable by external Claude/Codex CLIs!
  prune: true,
  icon: path.win32.join(root, 'desktop', 'icon.ico'),
  appVersion,
  win32metadata: {
    CompanyName: 'AgentHub',
    FileDescription: 'AgentHub - Windows Native Multi-Agent Collaboration Desktop',
    ProductName: 'AgentHub',
  },
  ignore: [
    /^\/dist($|\/)/,
    /^\/data($|\/)/,
    /^\/data-verify.*($|\/)/,
    /^\/\.git($|\/)/,
    /^\/docs($|\/)/,
    /^\/启动群聊网关\.cmd$/,
    /^\/停止群聊网关\.cmd$/,
  ],
});

const builtDir = appPaths[0];
const exePath = path.win32.join(builtDir, 'AgentHub.exe');
console.log(JSON.stringify({
  ok: fs.existsSync(exePath),
  version: appVersion,
  built_dir: builtDir,
  exe_path: exePath,
}, null, 2));
