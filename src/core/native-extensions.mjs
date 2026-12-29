import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

function parseSkillFrontmatter(skillMdPath) {
  try {
    const raw = fs.readFileSync(skillMdPath, 'utf8').slice(0, 2000);
    const fm = raw.match(/^---\r?\n([\s\S]*?)\r?\n---/);
    if (!fm) return { description: '' };
    const nameMatch = fm[1].match(/^name:\s*(.+)$/m);
    const descMatch = fm[1].match(/^description:\s*(.+)$/m);
    return {
      name: nameMatch ? nameMatch[1].trim().replace(/^["']|["']$/g, '') : '',
      description: descMatch ? descMatch[1].trim().replace(/^["']|["']$/g, '').slice(0, 160) : '',
    };
  } catch {
    return { description: '' };
  }
}

function scanSkillsDir(dirPath, sourceLabel) {
  const out = [];
  if (!dirPath || !fs.existsSync(dirPath)) return out;
  let entries;
  try {
    entries = fs.readdirSync(dirPath, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const ent of entries) {
    if (!ent.isDirectory() && !ent.isSymbolicLink()) continue;
    if (ent.name.startsWith('.')) continue;
    const skillDir = path.win32.join(dirPath, ent.name);
    const mdPath = path.win32.join(skillDir, 'SKILL.md');
    const meta = fs.existsSync(mdPath) ? parseSkillFrontmatter(mdPath) : { description: '' };
    out.push({
      name: meta.name || ent.name,
      slug: ent.name,
      description: meta.description || `Native local skill (${sourceLabel})`,
      source: sourceLabel,
      available: true,
    });
  }
  return out;
}

function dedupeBySlug(items) {
  const seen = new Set();
  const out = [];
  for (const it of items) {
    const k = String(it.slug || it.name).toLowerCase();
    if (seen.has(k)) continue;
    seen.add(k);
    out.push(it);
  }
  return out;
}

function listSubdirs(dirPath) {
  if (!dirPath || !fs.existsSync(dirPath)) return [];
  try {
    return fs.readdirSync(dirPath, { withFileTypes: true })
      .filter((d) => (d.isDirectory() || d.isSymbolicLink()) && !d.name.startsWith('.'))
      .map((d) => d.name);
  } catch {
    return [];
  }
}

function readJsonKeys(filePath, propPath) {
  if (!filePath || !fs.existsSync(filePath)) return [];
  try {
    let cur = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    for (const seg of propPath) {
      if (!cur || typeof cur !== 'object') return [];
      cur = cur[seg];
    }
    return cur && typeof cur === 'object' ? Object.keys(cur) : [];
  } catch {
    return [];
  }
}

function readCodexTomlMcpNames(tomlPath) {
  if (!tomlPath || !fs.existsSync(tomlPath)) return [];
  try {
    const raw = fs.readFileSync(tomlPath, 'utf8');
    const names = new Set();
    const re = /^\s*\[mcp_servers\.([A-Za-z0-9_-]+)\]/gm;
    let m;
    while ((m = re.exec(raw)) !== null) {
      names.add(m[1]);
    }
    return [...names];
  } catch {
    return [];
  }
}

async function queryClaudeCliPlugins(claudeExe) {
  if (!claudeExe || !fs.existsSync(claudeExe)) return [];
  try {
    const { stdout } = await execFileAsync(claudeExe, ['plugin', 'list', '--json'], {
      encoding: 'utf8',
      timeout: 5000,
      windowsHide: true,
    });
    const parsed = JSON.parse(stdout);
    return Array.isArray(parsed)
      ? parsed
          .filter((p) => p && p.enabled !== false)
          .map((p) => (p.displayName ? `${p.displayName} (${p.id})` : String(p.id || '')))
          .filter(Boolean)
      : [];
  } catch {
    return [];
  }
}

async function queryAgyCliPluginsAndMcps(agyExe) {
  if (!agyExe || !fs.existsSync(agyExe)) return { plugins: [], mcps: [] };
  const [plugRes, mcpRes] = await Promise.all([
    execFileAsync(agyExe, ['plugin', 'list'], { encoding: 'utf8', timeout: 5000, windowsHide: true }).catch(() => ({ stdout: '' })),
    execFileAsync(agyExe, ['mcp', 'list'], { encoding: 'utf8', timeout: 5000, windowsHide: true }).catch(() => ({ stdout: '' })),
  ]);
  const plugins = [];
  for (const line of String(plugRes.stdout || '').split(/\r?\n/)) {
    const m = line.match(/^\s*-\s+([A-Za-z0-9._-]+)\s*\(([^)]*)\)/);
    if (m && !/disabled/i.test(m[2])) plugins.push(m[1]);
  }
  const mcps = [];
  for (const line of String(mcpRes.stdout || '').split(/\r?\n/)) {
    const m = line.match(/^([A-Za-z0-9._-]+)\s+(?:stdio|http|sse)\s+enabled/i);
    if (m) mcps.push(m[1]);
  }
  return { plugins, mcps };
}

function scanCodexPluginsAndSkills(home) {
  const plugins = new Set();
  const skills = [];
  const cacheRoot = path.win32.join(home, '.codex', 'plugins', 'cache');
  // Dynamically scan ALL marketplace buckets under ~/.codex/plugins/cache/*
  for (const bucket of listSubdirs(cacheRoot)) {
    const bucketDir = path.win32.join(cacheRoot, bucket);
    for (const pluginName of listSubdirs(bucketDir)) {
      plugins.add(pluginName);
      const pluginDir = path.win32.join(bucketDir, pluginName);
      const versions = listSubdirs(pluginDir);
      const chosen = versions.includes('latest') ? 'latest' : versions.sort().at(-1);
      if (!chosen) continue;
      skills.push(...scanSkillsDir(path.win32.join(pluginDir, chosen, 'skills'), `plugin:${pluginName}`));
    }
  }
  return { plugins: [...plugins], skills };
}

function scanAgyPluginSkills(home) {
  const out = [];
  const pluginsRoot = path.win32.join(home, '.gemini', 'config', 'plugins');
  for (const pluginName of listSubdirs(pluginsRoot)) {
    out.push(...scanSkillsDir(path.win32.join(pluginsRoot, pluginName, 'skills'), `plugin:${pluginName}`));
  }
  return out;
}

function scanClaudeStorePluginSkills(home) {
  const out = [];
  const storeRoot = path.win32.join(home, '.claude', 'plugins', 'store');
  for (const pluginName of listSubdirs(storeRoot)) {
    out.push(...scanSkillsDir(path.win32.join(storeRoot, pluginName, 'skills'), `plugin:${pluginName}`));
  }
  return out;
}

/**
 * Async startup & rescan discovery of local native Skills, Plugins, and MCP servers
 * across Claude Code, Codex CLI/Desktop, and Antigravity (Agy). Zero hardcoded usernames or secrets.
 */
export async function discoverNativeExtensionsAsync({ workspaceDir = null, discoveredBinaries = {} } = {}) {
  const home = process.env.USERPROFILE || os.homedir();
  const sharedAgentSkills = scanSkillsDir(path.win32.join(home, '.agents', 'skills'), '~/.agents/skills');
  const wsAgentSkills = workspaceDir
    ? scanSkillsDir(path.win32.join(workspaceDir, '.agents', 'skills'), 'workspace/.agents/skills')
    : [];

  const [claudeCliPlugins, agyCliInfo] = await Promise.all([
    queryClaudeCliPlugins(discoveredBinaries.claude || null),
    queryAgyCliPluginsAndMcps(discoveredBinaries.agy || null),
  ]);

  // 1. Claude Code
  const claudeSkills = dedupeBySlug([
    ...scanSkillsDir(path.win32.join(home, '.claude', 'skills'), '~/.claude/skills'),
    ...(workspaceDir ? scanSkillsDir(path.win32.join(workspaceDir, '.claude', 'skills'), 'workspace/.claude/skills') : []),
    ...scanClaudeStorePluginSkills(home),
    ...wsAgentSkills,
    ...sharedAgentSkills,
  ]);
  const claudePlugins = [...new Set([
    ...claudeCliPlugins,
    ...listSubdirs(path.win32.join(home, '.claude', 'plugins', 'store')),
    ...readJsonKeys(path.win32.join(home, '.claude', 'plugins', 'installed_plugins.json'), ['plugins']),
    ...readJsonKeys(path.win32.join(home, '.claude', 'settings.json'), ['enabledPlugins']),
  ])];
  const claudeMcps = [...new Set([
    ...readJsonKeys(path.win32.join(home, '.claude.json'), ['mcpServers']),
    ...readJsonKeys(path.win32.join(home, '.claude', 'settings.json'), ['mcpServers']),
    ...(workspaceDir ? readJsonKeys(path.win32.join(workspaceDir, '.mcp.json'), ['mcpServers']) : []),
    'local_agent_gateway',
  ])];

  // 2. Codex CLI / Desktop
  const codexCache = scanCodexPluginsAndSkills(home);
  const codexSkills = dedupeBySlug([
    ...scanSkillsDir(path.win32.join(home, '.codex', 'skills'), '~/.codex/skills'),
    ...scanSkillsDir(path.win32.join(home, '.codex', 'skills', '.system'), '~/.codex/skills/.system'),
    ...codexCache.skills,
    ...(workspaceDir ? scanSkillsDir(path.win32.join(workspaceDir, '.codex', 'skills'), 'workspace/.codex/skills') : []),
    ...wsAgentSkills,
    ...sharedAgentSkills,
  ]);
  const codexMcps = [...new Set([
    ...readCodexTomlMcpNames(path.win32.join(home, '.codex', 'config.toml')),
    ...(workspaceDir ? readCodexTomlMcpNames(path.win32.join(workspaceDir, '.codex', 'config.toml')) : []),
    'local_agent_gateway',
  ])];

  // 3. Antigravity (Agy)
  const agySkills = dedupeBySlug([
    ...scanSkillsDir(path.win32.join(home, '.gemini', 'config', 'skills'), '~/.gemini/config/skills'),
    ...scanSkillsDir(path.win32.join(home, '.gemini', 'antigravity', 'skills'), '~/.gemini/antigravity/skills'),
    ...scanAgyPluginSkills(home),
    ...wsAgentSkills,
    ...sharedAgentSkills,
  ]);
  const agyPlugins = [...new Set([
    ...agyCliInfo.plugins,
    ...listSubdirs(path.win32.join(home, '.gemini', 'config', 'plugins')),
  ])];
  const agyMcps = [...new Set([
    ...agyCliInfo.mcps,
    ...readJsonKeys(path.win32.join(home, '.gemini', 'antigravity', 'mcp_config.json'), ['mcpServers']),
    ...listSubdirs(path.win32.join(home, '.gemini', 'antigravity', 'mcp')),
  ])];

  // 4. Copilot & DeepSeek Harness (dsh)
  const copilotSkills = dedupeBySlug([
    ...scanSkillsDir(path.win32.join(home, '.copilot', 'skills'), '~/.copilot/skills'),
    ...(workspaceDir ? scanSkillsDir(path.win32.join(workspaceDir, '.github', 'skills'), '<ws>/.github/skills') : []),
    ...wsAgentSkills,
    ...sharedAgentSkills,
  ]);
  const copilotPlugins = listSubdirs(path.win32.join(home, '.copilot', 'installed-plugins'));
  const copilotMcps = [...new Set([
    ...readJsonKeys(path.win32.join(home, '.copilot', 'mcp-config.json'), ['mcpServers']),
    ...(workspaceDir ? readJsonKeys(path.win32.join(workspaceDir, '.vscode', 'mcp.json'), ['servers', 'mcpServers']) : []),
  ])];

  const dshHome = process.env.DSH_HOME && fs.existsSync(process.env.DSH_HOME)
    ? process.env.DSH_HOME
    : path.win32.join(home, '.dsh');
  const dshSkills = dedupeBySlug([
    ...scanSkillsDir(path.win32.join(dshHome, 'skills'), '~/.dsh/skills'),
    ...(workspaceDir ? scanSkillsDir(path.win32.join(workspaceDir, '.dsh', 'skills'), '<ws>/.dsh/skills') : []),
    ...wsAgentSkills,
    ...sharedAgentSkills,
  ]);
  const dshProfiles = listSubdirs(path.win32.join(dshHome, 'profiles'));
  const dshMcpSet = new Set();
  for (const prof of dshProfiles) {
    const patchPath = path.win32.join(dshHome, 'profiles', prof, 'cordis.patch.yml');
    if (!fs.existsSync(patchPath)) continue;
    try {
      const txt = fs.readFileSync(patchPath, 'utf8');
      for (const m of txt.matchAll(/serverName\s*:\s*['"]?([A-Za-z0-9_.-]+)['"]?/g)) {
        if (m[1]) dshMcpSet.add(m[1]);
      }
    } catch { /* ignore */ }
  }
  const dshMcps = [...dshMcpSet];

  return {
    claude: {
      skills: claudeSkills,
      plugins: claudePlugins,
      mcp_servers: claudeMcps,
      mode: '原生融合 (--mcp-config 增量叠加，保留本机全部 Skills / 插件 / MCP)',
    },
    codex: {
      skills: codexSkills,
      plugins: codexCache.plugins,
      mcp_servers: codexMcps,
      mode: '原生融合 (沿用 ~/.codex/config.toml 并增量挂载群聊 MCP)',
    },
    agy: {
      skills: agySkills,
      plugins: agyPlugins,
      mcp_servers: agyMcps,
      mode: '原生直连 (完整保留 Antigravity Skills / 插件 / MCP)',
    },
    copilot: {
      skills: copilotSkills,
      plugins: copilotPlugins,
      mcp_servers: copilotMcps,
      mode: '原生融合 (--additional-mcp-config 增量挂载群聊 MCP · 支持 -C / --add-dir / 模型与思考强度，默认静音按需启用)',
    },
    dsh: {
      skills: dshSkills,
      plugins: dshProfiles.map((p) => `profile:${p}`),
      mcp_servers: dshMcps,
      mode: '原生融合 (`dsh --profile headless --patch` 增量挂载群聊 MCP 与模型/账号路由，保留 ~/.dsh/skills，默认静音按需启用)',
    },
  };
}
