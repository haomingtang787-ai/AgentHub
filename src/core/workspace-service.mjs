import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { newId } from './ids.mjs';

const execFileAsync = promisify(execFile);

const SKIP_DIRS = new Set([
  '.git', 'node_modules', 'dist', 'build', 'out', '.next', '.nuxt',
  'coverage', '.cache', '__pycache__', '.venv', 'venv', 'target',
  '.idea', '.vs', 'data',
]);

const IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif', '.bmp']);

function sanitizeFilename(raw, fallback = 'attachment.bin') {
  const cleaned = String(raw || '')
    .replace(/[<>:"/\\|?*\x00-\x1f]+/g, '_')
    .replace(/^\.+/, '')
    .trim()
    .slice(0, 120);
  return cleaned || fallback;
}

function resolveInsideWorkspace(workspaceDir, relPath) {
  const root = path.win32.resolve(workspaceDir);
  const full = path.win32.resolve(root, String(relPath || ''));
  const rootNorm = root.replace(/[\\]+$/, '').toLowerCase();
  const fullNorm = full.toLowerCase();
  if (fullNorm !== rootNorm && !fullNorm.startsWith(`${rootNorm}\\`)) {
    throw Object.assign(new Error('Path escapes bound workspace directory'), { status: 403, code: 'PATH_OUTSIDE_WORKSPACE' });
  }
  // Reject symlinks/NTFS junctions escaping workspace
  if (fs.existsSync(full) && fs.existsSync(root)) {
    try {
      const realRoot = fs.realpathSync(root).replace(/[\\]+$/, '').toLowerCase();
      const realFull = fs.realpathSync(full).toLowerCase();
      if (realFull !== realRoot && !realFull.startsWith(`${realRoot}\\`)) {
        throw Object.assign(new Error('Symlink escapes bound workspace directory'), { status: 403, code: 'SYMLINK_OUTSIDE_WORKSPACE' });
      }
    } catch (err) {
      if (err?.status === 403) throw err;
    }
  }
  return full;
}

async function runGit(cwd, args, timeoutMs = 4000) {
  try {
    const { stdout } = await execFileAsync('git.exe', ['-c', 'core.quotepath=false', ...args], {
      cwd,
      timeout: timeoutMs,
      maxBuffer: 4 * 1024 * 1024,
      windowsHide: true,
      env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' },
    });
    return { ok: true, stdout: String(stdout || '') };
  } catch (err) {
    return { ok: false, stdout: String(err?.stdout || ''), error: err?.message || 'git failed' };
  }
}

export class WorkspaceService {
  constructor({ config, logger }) {
    this.config = config;
    this.logger = logger;
  }

  async getWorkspaceStatus(workspaceDir) {
    const root = path.win32.resolve(workspaceDir || this.config.workspace_root);
    if (!fs.existsSync(root)) {
      return { workspace_dir: root, exists: false, is_git: false, branch: null, dirty_count: 0, files: [] };
    }

    const inside = await runGit(root, ['rev-parse', '--is-inside-work-tree']);
    if (!inside.ok || inside.stdout.trim() !== 'true') {
      return { workspace_dir: root, exists: true, is_git: false, branch: null, dirty_count: 0, files: [] };
    }

    const [branchRes, statusRes] = await Promise.all([
      runGit(root, ['rev-parse', '--abbrev-ref', 'HEAD']),
      runGit(root, ['status', '--porcelain=v1', '-uall', '-z']),
    ]);

    const branch = branchRes.ok ? branchRes.stdout.trim() : null;
    const files = [];
    const tokens = statusRes.stdout.split('\0');
    for (let i = 0; i < tokens.length; i += 1) {
      const entry = tokens[i];
      if (!entry || entry.length < 4) continue;
      const code = entry.slice(0, 2);
      let rel = entry.slice(3);
      if (code[0] === 'R' || code[0] === 'C') {
        // Under -z, rename/copy format emits "XY new\0old\0" — consume the old path token
        i += 1;
      }
      if (!rel) continue;
      const absPath = path.win32.resolve(root, rel.replace(/\//g, '\\'));
      files.push({
        status: code.trim() || 'M',
        code,
        path: rel.replace(/\\/g, '/'),
        abs_path: absPath,
        untracked: code === '??',
        staged: code[0] !== ' ' && code[0] !== '?',
      });
      if (files.length >= 120) break;
    }

    return {
      workspace_dir: root,
      exists: true,
      is_git: true,
      branch,
      dirty_count: files.length,
      files,
    };
  }

  async getWorkspaceDiff(workspaceDir, relPath = null) {
    const root = path.win32.resolve(workspaceDir || this.config.workspace_root);
    if (!fs.existsSync(root)) {
      throw Object.assign(new Error('Workspace directory not found'), { status: 404 });
    }

    if (relPath) {
      const full = resolveInsideWorkspace(root, relPath);
      const gitRel = path.win32.relative(root, full).replace(/\\/g, '/');
      let diffOut = '';
      const unstaged = await runGit(root, ['diff', '--', gitRel], 5000);
      const staged = await runGit(root, ['diff', '--cached', '--', gitRel], 5000);
      diffOut = [staged.stdout.trim(), unstaged.stdout.trim()].filter(Boolean).join('\n\n');

      // If file is untracked, return a bounded synthetic unified-style preview (avoid OOM on huge/binary files)
      if (!diffOut && fs.existsSync(full) && fs.statSync(full).isFile()) {
        const st = fs.statSync(full);
        const cap = Math.min(st.size, 256 * 1024);
        const fd = fs.openSync(full, 'r');
        const buf = Buffer.allocUnsafe(cap);
        let bytesRead = 0;
        try {
          bytesRead = fs.readSync(fd, buf, 0, cap, 0);
        } finally {
          fs.closeSync(fd);
        }
        const slice = buf.subarray(0, bytesRead);
        const isBinary = buf.subarray(0, 1024).includes(0);
        if (isBinary) {
          diffOut = `--- /dev/null\n+++ b/${gitRel}\n@@ Binary file (${buf.length} bytes) @@`;
        } else {
          const text = buf.subarray(0, 100000).toString('utf8');
          const lines = text.split(/\r?\n/).slice(0, 400);
          diffOut = `--- /dev/null\n+++ b/${gitRel}\n@@ -0,0 +1,${lines.length} @@\n` + lines.map((l) => `+${l}`).join('\n');
        }
      }
      const truncated = diffOut.length > 120000;
      return {
        path: gitRel,
        abs_path: full,
        diff: truncated ? `${diffOut.slice(0, 120000)}\n... [truncated]` : (diffOut || '(当前文件无文本 Diff 差异)'),
        truncated,
      };
    }

    const res = await runGit(root, ['diff', '--stat'], 5000);
    return {
      path: null,
      diff: res.stdout || '(工作区暂无未提交差异)',
      truncated: false,
    };
  }

  listWorkspaceFiles(workspaceDir, { query = '', limit = 40 } = {}) {
    const root = path.win32.resolve(workspaceDir || this.config.workspace_root);
    if (!fs.existsSync(root)) return { workspace_dir: root, files: [] };

    const q = String(query || '').trim().toLowerCase().replace(/\\/g, '/');
    const maxItems = Math.min(100, Math.max(5, Number(limit) || 40));
    const matches = [];
    let visited = 0;
    const maxVisited = 2200;

    const walk = (dir, relBase, depth) => {
      if (depth > 5 || visited >= maxVisited || matches.length >= maxItems * 3) return;
      let entries;
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const ent of entries) {
        if (visited >= maxVisited) break;
        visited += 1;
        const name = ent.name;
        if (ent.isDirectory()) {
          if (SKIP_DIRS.has(name.toLowerCase()) || (name.startsWith('.') && name !== '.github')) continue;
          const relDir = relBase ? `${relBase}/${name}` : name;
          const absDir = path.win32.join(dir, name);
          if (!q || relDir.toLowerCase().includes(q)) {
            matches.push({
              path: `${relDir}/`,
              name,
              kind: 'folder',
              abs_path: absDir,
            });
          }
          walk(absDir, relDir, depth + 1);
        } else if (ent.isFile()) {
          const rel = relBase ? `${relBase}/${name}` : name;
          if (!q || rel.toLowerCase().includes(q)) {
            matches.push({
              path: rel,
              name,
              kind: 'file',
              abs_path: path.win32.join(dir, name),
            });
          }
        }
      }
    };

    walk(root, '', 0);
    matches.sort((a, b) => {
      const aBase = a.name.toLowerCase().startsWith(q) ? 0 : 1;
      const bBase = b.name.toLowerCase().startsWith(q) ? 0 : 1;
      if (aBase !== bBase) return aBase - bBase;
      if (a.kind !== b.kind && !q) return a.kind === 'folder' ? -1 : 1;
      return a.path.length - b.path.length;
    });

    return { workspace_dir: root, files: matches.slice(0, maxItems) };
  }

  readWorkspaceFilePreview(workspaceDir, relPath) {
    const root = path.win32.resolve(workspaceDir || this.config.workspace_root);
    const full = resolveInsideWorkspace(root, relPath);
    if (!fs.existsSync(full) || !fs.statSync(full).isFile()) {
      throw Object.assign(new Error(`File not found: ${relPath}`), { status: 404 });
    }
    const st = fs.statSync(full);
    const ext = path.win32.extname(full).toLowerCase();
    const maxRead = 120 * 1024;
    const fd = fs.openSync(full, 'r');
    let buf;
    try {
      const len = Math.min(st.size, maxRead);
      buf = Buffer.alloc(len);
      fs.readSync(fd, buf, 0, len, 0);
    } finally {
      fs.closeSync(fd);
    }
    const isBinary = buf.subarray(0, 1024).includes(0);
    return {
      path: path.win32.relative(root, full).replace(/\\/g, '/'),
      abs_path: full,
      name: path.win32.basename(full),
      ext,
      byte_size: st.size,
      is_binary: isBinary,
      truncated: st.size > maxRead,
      content: isBinary ? '(二进制文件，请使用「在资源管理器中定位」查看)' : buf.toString('utf8'),
    };
  }

  saveAttachment({ roomId, filename, mimeType = 'application/octet-stream', base64Data }) {
    const safeRoom = sanitizeFilename(roomId || 'room_default', 'room_default');
    const cleanName = sanitizeFilename(filename || 'paste.png', 'paste.png');
    const rawB64 = String(base64Data || '').replace(/^data:[^;]+;base64,/, '');
    const buf = Buffer.from(rawB64, 'base64');
    if (buf.length === 0) {
      throw Object.assign(new Error('Attachment data is empty'), { status: 400 });
    }
    if (buf.length > 10 * 1024 * 1024) {
      throw Object.assign(new Error('Attachment exceeds 10MB limit'), { status: 413 });
    }
    const attachDir = path.win32.join(this.config.storage.data_dir, 'attachments', safeRoom);
    fs.mkdirSync(attachDir, { recursive: true });
    const attId = newId('attf');
    const finalPath = path.win32.join(attachDir, `${attId}_${cleanName}`);
    fs.writeFileSync(finalPath, buf);
    const ext = path.win32.extname(cleanName).toLowerCase();
    return {
      attachment_id: attId,
      name: cleanName,
      path: finalPath,
      mime_type: mimeType,
      byte_size: buf.length,
      kind: IMAGE_EXTS.has(ext) || String(mimeType).startsWith('image/') ? 'image' : 'file',
    };
  }
}
