import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const SKILL_HUB_AGENTS = ['claude', 'codex', 'agy', 'copilot', 'dsh'];

function sanitizeSlug(raw) {
  return String(raw || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64);
}

function parseSkillFrontmatter(skillMdPath) {
  let name = '';
  let description = '';
  try {
    const raw = fs.readFileSync(skillMdPath, 'utf8').slice(0, 4096);
    const fm = raw.match(/^---\r?\n([\s\S]*?)\r?\n---/);
    if (fm) {
      const nm = fm[1].match(/^name:\s*["']?(.+?)["']?\s*$/m);
      const dm = fm[1].match(/^description:\s*["']?(.+?)["']?\s*$/m);
      if (nm) name = nm[1].trim();
      if (dm) description = dm[1].trim();
    }
    if (!description) {
      const firstLine = raw.replace(/^---[\s\S]*?---/, '').split(/\r?\n/).map((l) => l.trim()).find((l) => l && !l.startsWith('#'));
      if (firstLine) description = firstLine.slice(0, 140);
    }
  } catch { /* ignore */ }
  return { name, description };
}

/**
 * SkillHubService:
 * 100% standalone unified Skill manager & cross-Agent synchronizer across ALL 5 native Windows CLI directories:
 *  - Claude:  ~/.claude/skills
 *  - Codex:   ~/.codex/skills
 *  - Agy:     ~/.gemini/config/skills
 *  - Copilot: ~/.copilot/skills
 *  - DSH:     $DSH_HOME/skills (default ~/.dsh/skills)
 */
export class SkillHubService {
  constructor({ logger = null } = {}) {
    this.logger = logger;
  }

  getRoots() {
    const home = process.env.USERPROFILE || os.homedir();
    const dshHome = process.env.DSH_HOME && fs.existsSync(process.env.DSH_HOME)
      ? process.env.DSH_HOME
      : path.win32.join(home, '.dsh');
    return {
      claude: path.win32.join(home, '.claude', 'skills'),
      codex: path.win32.join(home, '.codex', 'skills'),
      agy: path.win32.join(home, '.gemini', 'config', 'skills'),
      copilot: path.win32.join(home, '.copilot', 'skills'),
      dsh: path.win32.join(dshHome, 'skills'),
    };
  }

  listUnifiedSkills() {
    const roots = this.getRoots();
    const map = new Map(); // slug -> record

    const scanRoot = (sourceKey, dirPath) => {
      if (!fs.existsSync(dirPath)) return;
      let entries;
      try { entries = fs.readdirSync(dirPath, { withFileTypes: true }); } catch { return; }
      for (const ent of entries) {
        if (ent.name.startsWith('.')) continue;
        const full = path.win32.join(dirPath, ent.name);
        let st;
        try { st = fs.statSync(full); } catch { continue; }
        if (!st.isDirectory()) continue;
        const skillMd = path.win32.join(full, 'SKILL.md');
        if (!fs.existsSync(skillMd)) continue;

        const slug = ent.name;
        const meta = parseSkillFrontmatter(skillMd);
        let rec = map.get(slug);
        if (!rec) {
          rec = {
            slug,
            name: meta.name || slug,
            description: meta.description || '',
            installed: Object.fromEntries(SKILL_HUB_AGENTS.map((a) => [a, false])),
            paths: {},
            primary_path: full,
            has_references: fs.existsSync(path.win32.join(full, 'references')),
            has_scripts: fs.existsSync(path.win32.join(full, 'scripts')),
          };
          map.set(slug, rec);
        }
        rec.installed[sourceKey] = true;
        rec.paths[sourceKey] = full;
        if (!rec.description && meta.description) rec.description = meta.description;
      }
    };

    for (const aid of SKILL_HUB_AGENTS) {
      scanRoot(aid, roots[aid]);
    }

    const skills = [...map.values()].sort((a, b) => a.slug.localeCompare(b.slug));
    return {
      agents: [...SKILL_HUB_AGENTS],
      roots,
      total: skills.length,
      skills,
    };
  }

  syncSkillToTargets(slug, targets = SKILL_HUB_AGENTS) {
    const cleanSlug = sanitizeSlug(slug);
    if (!cleanSlug) throw Object.assign(new Error('Invalid skill slug'), { status: 400 });
    const listing = this.listUnifiedSkills();
    const rec = listing.skills.find((s) => s.slug.toLowerCase() === cleanSlug || s.slug === slug);
    if (!rec || !rec.primary_path || !fs.existsSync(rec.primary_path)) {
      throw Object.assign(new Error(`Skill not found: ${slug}`), { status: 404 });
    }

    const roots = this.getRoots();
    const validTargets = (Array.isArray(targets) && targets.length > 0 ? targets : SKILL_HUB_AGENTS)
      .filter((t) => SKILL_HUB_AGENTS.includes(t));

    const synced = [];
    for (const agentId of validTargets) {
      const targetRoot = roots[agentId];
      fs.mkdirSync(targetRoot, { recursive: true });
      const destDir = path.win32.join(targetRoot, rec.slug);
      if (path.win32.resolve(destDir).toLowerCase() === path.win32.resolve(rec.primary_path).toLowerCase()) {
        synced.push({ agent_id: agentId, status: 'source', path: destDir });
        continue;
      }
      fs.cpSync(rec.primary_path, destDir, { recursive: true, force: true, dereference: true });
      synced.push({ agent_id: agentId, status: 'synced', path: destDir });
    }

    return { ok: true, slug: rec.slug, synced, listing: this.listUnifiedSkills() };
  }

  toggleSkillOnAgent(slug, agentId, enabled) {
    if (!SKILL_HUB_AGENTS.includes(agentId)) {
      throw Object.assign(new Error(`Unsupported target agent: ${agentId}`), { status: 400 });
    }
    if (enabled) {
      return this.syncSkillToTargets(slug, [agentId]);
    }

    const listing = this.listUnifiedSkills();
    const rec = listing.skills.find((s) => s.slug === slug);
    if (!rec) throw Object.assign(new Error(`Skill not found: ${slug}`), { status: 404 });

    const activeCount = SKILL_HUB_AGENTS.filter((k) => rec.installed[k]).length;
    if (activeCount <= 1) {
      throw Object.assign(new Error('这是该 Skill 在本机的唯一副本，为防止数据丢失已阻止移除'), { status: 400 });
    }

    const targetPath = rec.paths[agentId];
    if (targetPath && fs.existsSync(targetPath)) {
      fs.rmSync(targetPath, { recursive: true, force: true });
    }
    return { ok: true, slug, agent_id: agentId, enabled: false, listing: this.listUnifiedSkills() };
  }

  createUnifiedSkill({ slug, name = '', description = '', instructions = '', targets = SKILL_HUB_AGENTS }) {
    const cleanSlug = sanitizeSlug(slug || name);
    if (!cleanSlug) throw Object.assign(new Error('Skill 标识不能为空（支持字母、数字、短横线）'), { status: 400 });
    const cleanDesc = String(description || `${cleanSlug} custom local skill`).trim().slice(0, 240);
    const cleanBody = String(instructions || `# ${name || cleanSlug}\n\n${cleanDesc}\n`).trim();

    const md = [
      '---',
      `name: ${name || cleanSlug}`,
      `description: ${cleanDesc}`,
      '---',
      '',
      cleanBody,
      '',
    ].join('\n');

    const roots = this.getRoots();
    const validTargets = (Array.isArray(targets) && targets.length > 0 ? targets : SKILL_HUB_AGENTS)
      .filter((t) => SKILL_HUB_AGENTS.includes(t));

    const createdPaths = [];
    for (const agentId of validTargets) {
      const destDir = path.win32.join(roots[agentId], cleanSlug);
      fs.mkdirSync(destDir, { recursive: true });
      fs.writeFileSync(path.win32.join(destDir, 'SKILL.md'), md, 'utf8');
      createdPaths.push(destDir);
    }

    return { ok: true, slug: cleanSlug, created_paths: createdPaths, listing: this.listUnifiedSkills() };
  }
}
