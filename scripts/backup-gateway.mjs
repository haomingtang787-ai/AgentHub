import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync, backup } from 'node:sqlite';
import { loadGatewayConfig } from '../src/core/config.mjs';
import { sha256Buffer } from '../src/core/ids.mjs';

async function main() {
  const cfg = loadGatewayConfig();
  const srcPath = cfg.storage.sqlite_path;
  if (!fs.existsSync(srcPath)) {
    throw new Error(`SQLite database not found at ${srcPath}`);
  }

  const backupsDir = path.win32.join(cfg.storage.data_dir, 'backups', 'sqlite');
  fs.mkdirSync(backupsDir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const destPath = path.win32.join(backupsDir, `gateway-${stamp}.sqlite`);

  const sourceDb = new DatabaseSync(srcPath, { readOnly: true });
  try {
    await backup(sourceDb, destPath);
  } finally {
    sourceDb.close();
  }

  // Verify snapshot integrity immediately
  const verifyDb = new DatabaseSync(destPath, { readOnly: true });
  let integrity;
  try {
    integrity = verifyDb.prepare('PRAGMA integrity_check').get();
  } finally {
    verifyDb.close();
  }

  const bytes = fs.readFileSync(destPath);
  const sha = sha256Buffer(bytes);
  console.log(JSON.stringify({
    ok: integrity?.integrity_check === 'ok',
    source: srcPath,
    backup_file: destPath,
    byte_size: bytes.length,
    sha256: sha,
    integrity: integrity?.integrity_check,
  }, null, 2));
}

main().catch((err) => {
  console.error('BACKUP_FAILED:', err.stack || err.message);
  process.exit(1);
});
