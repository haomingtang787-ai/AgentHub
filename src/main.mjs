import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { loadGatewayConfig } from './core/config.mjs';
import { JsonlLogger } from './core/logger.mjs';
import { GatewayDatabase } from './core/db.mjs';
import { PermissionService } from './core/permission-service.mjs';
import { EventBus } from './core/event-bus.mjs';
import { ArtifactStore } from './core/artifact-store.mjs';
import { ContextService } from './core/context-service.mjs';
import { RegistryService } from './core/registry-service.mjs';
import { TaskService } from './core/task-service.mjs';
import { RoomService } from './core/room-service.mjs';
import { ProjectService } from './core/project-service.mjs';
import { PatchService } from './core/patch-service.mjs';
import { StatsService } from './core/stats-service.mjs';
import { MaintenanceService } from './core/maintenance-service.mjs';
import { LocalDiscoveryService } from './core/local-discovery.mjs';
import { ProviderPricingService } from './core/provider-pricing.mjs';
import { SkillHubService } from './core/skill-hub-service.mjs';
import { CliUpdaterService } from './core/cli-updater-service.mjs';
import { SessionSpendService } from './core/session-spend-service.mjs';
import { AccountBalanceService } from './core/account-balance-service.mjs';
import { AppUpdateService } from './core/app-update-service.mjs';
import { WorkspaceService } from './core/workspace-service.mjs';
import { BrowserBridgeService } from './core/browser-bridge-service.mjs';
import { AdapterManager } from './adapters/adapter-manager.mjs';
import { McpToolHub } from './mcp/mcp-tools.mjs';
import { McpHttpServer } from './mcp/mcp-http-server.mjs';
import { Orchestrator } from './orchestrator/orchestrator.mjs';
import { RoomOrchestrator } from './orchestrator/room-orchestrator.mjs';
import { GatewayHttpServer } from './server/http-server.mjs';
import { newId, nowIso } from './core/ids.mjs';

export async function startGateway({
  configPath = null,
  agentsConfigPath = null,
  mirrorStdout = true,
} = {}) {
  const config = loadGatewayConfig(configPath);
  const logger = new JsonlLogger({
    logsDir: config.storage.logs_dir,
    level: config.logging?.level || 'info',
    maxFileBytes: config.logging?.max_file_bytes || 10485760,
    maxFiles: config.logging?.max_files || 5,
    mirrorStdout,
  });

  const schemaPath = path.win32.join(config.workspace_root, 'contracts', 'sqlite-schema.sql');
  const db = new GatewayDatabase(config.storage.sqlite_path, schemaPath);
  const permissionService = new PermissionService({ db, config, logger });
  const eventBus = new EventBus({ db, logger });
  const artifactStore = new ArtifactStore({ db, config, permissionService, eventBus, logger });
  const contextService = new ContextService({ db, artifactStore, permissionService, eventBus });
  const registryService = new RegistryService({ db, config, eventBus, logger });

  const resolvedAgentsPath = agentsConfigPath
    ? path.win32.resolve(agentsConfigPath)
    : path.win32.join(config.workspace_root, 'config', 'agents.local.json');

  // Startup Local Discovery + Standalone Provider & Real Model Pricing Engine
  const providerPricingService = new ProviderPricingService({ config, logger });
  providerPricingService.refresh();
  const discoveryService = new LocalDiscoveryService({ config, logger, providerPricingService });
  discoveryService.lastAgentsConfigPath = resolvedAgentsPath;
  let cardsHint = [];
  if (fs.existsSync(resolvedAgentsPath)) {
    try {
      cardsHint = JSON.parse(fs.readFileSync(resolvedAgentsPath, 'utf8')).agents || [];
    } catch { /* ignore */ }
  }
  const hasAutoDiscoverCards = cardsHint.some(
    (c) => c.metadata?.auto_discover === true || ['claude-cli', 'codex-cli', 'agy-cli', 'copilot-cli', 'dsh-cli'].includes(c.metadata?.cli_protocol)
  );
  if (hasAutoDiscoverCards) {
    await discoveryService.runDiscovery({ cardsHint });
  }
  registryService.loadFromConfigFile(resolvedAgentsPath, {
    hydrateCards: (cards) => (hasAutoDiscoverCards ? discoveryService.hydrateCards(cards) : cards),
  });

  const taskService = new TaskService({
    db,
    config,
    registryService,
    permissionService,
    eventBus,
    logger,
  });
  const roomService = new RoomService({
    db,
    config,
    registryService,
    eventBus,
    logger,
  });
  roomService.ensureDefaultRoom();
  const projectService = new ProjectService({
    db,
    config,
    registryService,
    roomService,
    eventBus,
    logger,
  });
  const patchService = new PatchService({
    db,
    config,
    artifactStore,
    permissionService,
    eventBus,
    roomService,
    logger,
  });
  const statsService = new StatsService({ db, eventBus });
  const maintenanceService = new MaintenanceService({ db, config, logger, statsService });
  const workspaceService = new WorkspaceService({ config, logger });
  const browserBridgeService = new BrowserBridgeService({
    config,
    artifactStore,
    permissionService,
    logger,
  });
  const skillHubService = new SkillHubService({ logger });
  const cliUpdaterService = new CliUpdaterService({ config, permissionService, logger });
  const sessionSpendService = new SessionSpendService({
    db,
    roomService,
    providerPricingService,
    logger,
  });
  const accountBalanceService = new AccountBalanceService({
    discoveryService,
    providerPricingService,
    logger,
  });
  const appUpdateService = new AppUpdateService({
    config,
    permissionService,
    logger,
  });

  const adapterManager = new AdapterManager({ config, logger, permissionService });
  const mcpToolHub = new McpToolHub({
    registryService,
    taskService,
    artifactStore,
    permissionService,
    eventBus,
    browserBridgeService,
    logger,
  });
  const orchestrator = new Orchestrator({
    db,
    config,
    registryService,
    taskService,
    artifactStore,
    contextService,
    permissionService,
    eventBus,
    adapterManager,
    mcpToolHub,
    logger,
  });
  const roomOrchestrator = new RoomOrchestrator({
    db,
    config,
    roomService,
    projectService,
    registryService,
    taskService,
    artifactStore,
    contextService,
    permissionService,
    eventBus,
    adapterManager,
    mcpToolHub,
    providerPricingService,
    logger,
  });
  orchestrator.setExternalTaskActiveCheck((taskId) => roomOrchestrator.isTaskActive(taskId));

  const mcpHttpServer = new McpHttpServer({ config, mcpToolHub, logger });
  const httpServer = new GatewayHttpServer({
    db,
    config,
    discoveryService,
    providerPricingService,
    skillHubService,
    cliUpdaterService,
    sessionSpendService,
    accountBalanceService,
    appUpdateService,
    maintenanceService,
    workspaceService,
    browserBridgeService,
    registryService,
    taskService,
    roomService,
    projectService,
    roomOrchestrator,
    patchService,
    statsService,
    artifactStore,
    contextService,
    permissionService,
    eventBus,
    orchestrator,
    logger,
  });

  await mcpHttpServer.start();
  await orchestrator.start({ initialDiscoverySnapshot: discoveryService.getSnapshot() });
  maintenanceService.start();
  await httpServer.start();

  const pidRecord = {
    instance_id: newId('gw'),
    pid: process.pid,
    port: config.bind.port,
    mcp_port: config.bind.mcp_http_port,
    started_at: nowIso(),
    sqlite_path: config.storage.sqlite_path,
  };
  fs.writeFileSync(config.storage.pid_file, JSON.stringify(pidRecord, null, 2), 'utf8');

  let stopped = false;
  const stop = async () => {
    if (stopped) return;
    stopped = true;
    logger.info('Stopping Local Multi-Agent Collaboration Gateway...');
    maintenanceService.stop();
    await roomOrchestrator.stop();
    await orchestrator.stop();
    await httpServer.stop();
    await mcpHttpServer.stop();
    db.close();
    try {
      if (fs.existsSync(config.storage.pid_file)) {
        const cur = JSON.parse(fs.readFileSync(config.storage.pid_file, 'utf8'));
        if (cur.pid === process.pid) fs.unlinkSync(config.storage.pid_file);
      }
    } catch {
      // Ignore pid cleanup race
    }
    logger.info('Gateway stopped cleanly.');
  };

  return {
    config,
    logger,
    db,
    permissionService,
    eventBus,
    artifactStore,
    contextService,
    discoveryService,
    providerPricingService,
    skillHubService,
    cliUpdaterService,
    sessionSpendService,
    accountBalanceService,
    appUpdateService,
    registryService,
    taskService,
    roomService,
    projectService,
    patchService,
    statsService,
    maintenanceService,
    adapterManager,
    mcpToolHub,
    orchestrator,
    roomOrchestrator,
    mcpHttpServer,
    httpServer,
    stop,
  };
}

const isEntry = process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isEntry) {
  startGateway()
    .then((gw) => {
      process.on('unhandledRejection', (reason) => {
        gw.logger.error('Unhandled promise rejection (guarded)', {
          error: reason instanceof Error ? reason.stack || reason.message : String(reason),
        });
      });
      process.on('uncaughtException', (err) => {
        gw.logger.error('Uncaught exception (guarded)', { error: err?.stack || err?.message || String(err) });
      });
      const handleSignal = async (sig) => {
        gw.logger.info(`Received ${sig}, shutting down gracefully...`);
        await gw.stop();
        process.exit(0);
      };
      process.on('SIGINT', () => handleSignal('SIGINT'));
      process.on('SIGTERM', () => handleSignal('SIGTERM'));
    })
    .catch((err) => {
      process.stderr.write(`Fatal gateway startup error: ${err.stack || err.message}\n`);
      process.exit(1);
    });
}
