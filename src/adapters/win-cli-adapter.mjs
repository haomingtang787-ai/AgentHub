import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { safeJsonParse } from '../core/ids.mjs';
import {
  buildSanitizedWindowsEnv,
  decodeWindowsBytes,
  getWindowsProcessInfo,
  isSameWindowsProcessAlive,
  killWindowsProcessTree,
  runProbeCommand,
} from './windows-process.mjs';

/**
 * Windows Native A2A-Style CLI Adapter (`win-cli`).
 * Verified on local Windows 11 with:
 *  - `claude-cli`: C:\...\@anthropic-ai\claude-code\bin\claude.exe (2.1.358)
 *  - `codex-cli`:  node.exe C:\...\@openai\codex\bin\codex.js (0.180.0)
 *  - `agy-cli`:    C:\Users\...\AppData\Local\agy\bin\agy.exe (1.6.4)
 *  - `lag-stdio-json`: Local deterministic JSON-stdio CLI workers (for zero-cost offline tests)
 */
export class WinCliAdapter {
  constructor({ config, logger, permissionService }) {
    this.config = config;
    this.logger = logger;
    this.permissionService = permissionService;
    this.activeHandles = new Map(); // taskId -> { pid, cancel }
  }

  getProtocol(agentCard) {
    return agentCard.metadata?.cli_protocol || 'lag-stdio-json';
  }

  async healthCheck(agentCard) {
    const exe = agentCard.location?.executable_path || agentCard.startup?.command;
    if (!exe || !fs.existsSync(exe)) {
      return { status: 'unhealthy', detail: `Executable not found: ${exe || '(empty)'}` };
    }

    const workDir = agentCard.location?.working_dir || this.config.workspace_root;
    if (!fs.existsSync(workDir)) {
      return { status: 'unhealthy', detail: `Working directory not found: ${workDir}` };
    }

    const ready = agentCard.startup?.ready_check;
    const protocol = this.getProtocol(agentCard);
    const probeArgs = [];

    if (Array.isArray(agentCard.metadata?.probe_args)) {
      probeArgs.push(...agentCard.metadata.probe_args);
    } else if (protocol === 'lag-stdio-json' && Array.isArray(agentCard.startup?.args) && agentCard.startup.args.length > 0) {
      probeArgs.push(agentCard.startup.args[0], '--version');
    } else if (ready?.target) {
      probeArgs.push(...String(ready.target).split(/\s+/).filter(Boolean));
    } else {
      probeArgs.push('--version');
    }

    const env = buildSanitizedWindowsEnv({
      allowlist: agentCard.startup?.env_allowlist || this.config.windows?.default_env_allowlist,
      forceUtf8Env: this.config.windows?.force_utf8_env || {},
      agentOverrides: agentCard.startup?.env_overrides || {},
    });

    const probe = await runProbeCommand({
      executable: exe,
      args: probeArgs,
      cwd: workDir,
      env,
      timeoutMs: ready?.timeout_ms || 8000,
      encoding: agentCard.startup?.encoding || 'utf-8',
    });

    return {
      status: probe.ok ? 'healthy' : 'unhealthy',
      detail: probe.ok
        ? `OK (${probe.durationMs}ms): ${probe.output || 'ready'}`
        : `Probe failed (code=${probe.exitCode}): ${probe.output}`,
    };
  }

  hasStrictSchema(skill) {
    return Array.isArray(skill?.output_schema?.required) && skill.output_schema.required.length > 0;
  }

  buildPromptText({ task, contextPack }) {
    if (task.input_payload?.rendered_prompt && typeof task.input_payload.rendered_prompt === 'string') {
      return task.input_payload.rendered_prompt;
    }
    const lines = [
      `[Task ${task.task_id} | Skill ${task.skill_id}]`,
      contextPack.summary_text,
      contextPack.included_refs.length > 0
        ? `Referenced Artifacts:\n${JSON.stringify(contextPack.included_refs, null, 2)}`
        : '',
      task.input_payload ? `Input Payload:\n${JSON.stringify(task.input_payload, null, 2)}` : '',
    ].filter(Boolean);
    return lines.join('\n\n');
  }

  buildInvocation({ agentCard, skill, task, contextPack, stagingDir, mcpInfo }) {
    const protocol = this.getProtocol(agentCard);
    const exe = agentCard.startup?.command || agentCard.location?.executable_path;
    const baseArgs = [...(agentCard.startup?.args || [])];

    const inputFile = path.win32.join(stagingDir, 'input.json');
    const outputFile = path.win32.join(stagingDir, 'output.json');
    const schemaFile = path.win32.join(stagingDir, 'output.schema.json');

    const bundle = {
      schema_version: '1.0.0',
      task: {
        task_id: task.task_id,
        parent_task_id: task.parent_task_id,
        root_task_id: task.root_task_id,
        trace_id: task.trace_id,
        goal: task.goal,
        skill_id: task.skill_id,
        acceptance_criteria: task.acceptance_criteria,
        input_payload: task.input_payload,
        required_permissions: task.required_permissions,
        checkpoint: task.checkpoint_json,
        attempt_count: task.attempt_count,
      },
      context_pack: contextPack,
      mcp: mcpInfo,
      staging_dir: stagingDir,
    };
    fs.writeFileSync(inputFile, JSON.stringify(bundle, null, 2), 'utf8');
    if (this.hasStrictSchema(skill)) {
      fs.writeFileSync(schemaFile, JSON.stringify(skill.output_schema, null, 2), 'utf8');
    }

    if (protocol === 'lag-stdio-json') {
      return {
        executable: exe,
        args: [...baseArgs, '--input', inputFile, '--output', outputFile],
        stdinText: null,
        outputFile,
        protocol,
      };
    }

    const promptText = this.buildPromptText({ task, contextPack });

    const effectiveWorkDir = task.input_payload?.workspace_dir || agentCard.location?.working_dir || this.config.workspace_root;
    const rawExtraDirs = Array.isArray(task.input_payload?.extra_dirs) ? task.input_payload.extra_dirs : [];
    const extraDirs = [];
    const seenExtra = new Set([path.win32.resolve(effectiveWorkDir).toLowerCase()]);
    for (const d of rawExtraDirs.slice(0, 8)) {
      if (!d || typeof d !== 'string') continue;
      const resolved = path.win32.resolve(d);
      const key = resolved.toLowerCase();
      if (seenExtra.has(key)) continue;
      try {
        if (fs.existsSync(resolved) && fs.statSync(resolved).isDirectory()) {
          seenExtra.add(key);
          extraDirs.push(resolved);
        }
      } catch { /* ignore */ }
    }
    const permMode = ['review', 'auto', 'turbo'].includes(task.input_payload?.permission_mode)
      ? task.input_payload.permission_mode
      : 'auto';
    const modelOverride = String(task.input_payload?.model_override || '').trim();
    const effortLevel = String(task.input_payload?.effort_level || '').trim().toLowerCase();

    if (permMode === 'turbo') {
      this.permissionService?.audit({
        traceId: task.trace_id,
        taskId: task.task_id,
        actorId: agentCard.agent_id,
        action: 'permission.turbo_exec',
        resource: effectiveWorkDir,
        decision: 'allow',
        reason: 'User explicitly enabled 极速 (turbo / unrestricted) local permission mode for this room',
      });
    }

    if (protocol === 'claude-cli') {
      const mcpConfigFile = path.win32.join(stagingDir, 'mcp-config.json');
      const mcpCfg = {
        mcpServers: {
          local_agent_gateway: {
            command: process.execPath,
            args: [path.win32.join(this.config.workspace_root, 'src', 'mcp', 'mcp-stdio-server.mjs')],
            env: {
              LAG_MCP_URL: mcpInfo.http_url,
              LAG_TASK_ID: task.task_id,
              LAG_AGENT_ID: agentCard.agent_id,
              LAG_TASK_TOKEN: mcpInfo.task_token,
              NO_PROXY: '127.0.0.1,localhost,::1',
            },
          },
        },
      };
      fs.writeFileSync(mcpConfigFile, JSON.stringify(mcpCfg, null, 2), 'utf8');

      // Non-invasive mode: NEVER pass --strict-mcp-config or --disallowedTools or --bare!
      // Preserves ALL of the user's native Claude skills, installed plugins, hooks, and MCP servers,
      // while merging local_agent_gateway MCP alongside them cleanly.
      const strictSchema = this.hasStrictSchema(skill);
      const mcpAllowedTools = (mcpInfo.allowed_tools || []).map((t) => `mcp__local_agent_gateway__${t}`);
      const claudePermArgs = permMode === 'review'
        ? [
            '--permission-mode', 'plan',
            '--allowedTools', ['Skill', 'Read', 'Glob', 'Grep', 'mcp__local_agent_gateway', ...mcpAllowedTools].join(','),
          ]
        : permMode === 'turbo'
          ? ['--permission-mode', 'bypassPermissions', '--dangerously-skip-permissions']
          : [
              '--permission-mode', 'acceptEdits',
              '--allowedTools', ['Skill', 'Read', 'Edit', 'Write', 'Glob', 'Grep', 'Bash', 'mcp__local_agent_gateway', ...mcpAllowedTools].join(','),
            ];
      const args = [
        ...baseArgs,
        '-p',
        ...(strictSchema
          ? ['--output-format', 'json']
          : ['--verbose', '--output-format', 'stream-json', '--include-partial-messages']),
        '--no-session-persistence',
        '--mcp-config', mcpConfigFile,
        ...claudePermArgs,
        ...extraDirs.flatMap((d) => ['--add-dir', d]),
      ];
      if (modelOverride) args.push('--model', modelOverride);
      if (effortLevel && ['low', 'medium', 'high', 'xhigh', 'max'].includes(effortLevel)) {
        args.push('--effort', effortLevel);
      }
      if (strictSchema) {
        args.push('--json-schema', JSON.stringify(skill.output_schema));
      }
      return { executable: exe, args, stdinText: promptText, outputFile: null, protocol, cwd: effectiveWorkDir };
    }

    if (protocol === 'codex-cli') {
      const stdioBridgePath = path.win32.join(this.config.workspace_root, 'src', 'mcp', 'mcp-stdio-server.mjs');
      const tomlStr = (s) => JSON.stringify(String(s));
      const codexPermArgs = permMode === 'review'
        ? ['-s', 'read-only', '-c', 'approval_policy="never"']
        : permMode === 'turbo'
          ? ['--dangerously-bypass-approvals-and-sandbox']
          : ['-s', 'workspace-write', '-c', 'approval_policy="never"'];
      // Non-invasive mode: preserves user's ~/.codex/config.toml (skills, bundled plugins, rea/node_repl MCPs)
      // while additively merging local_agent_gateway MCP!
      const args = [
        ...baseArgs,
        'exec',
        '--json',
        '--skip-git-repo-check',
        '--ephemeral',
        ...codexPermArgs,
        '-C', effectiveWorkDir,
        ...extraDirs.flatMap((d) => ['--add-dir', d]),
        '-o', outputFile,
        '-c', `mcp_servers.local_agent_gateway.command=${tomlStr(process.execPath)}`,
        '-c', `mcp_servers.local_agent_gateway.args=[${tomlStr(stdioBridgePath)}]`,
        '-c', `mcp_servers.local_agent_gateway.env_vars=["LAG_MCP_URL","LAG_TASK_ID","LAG_AGENT_ID","LAG_TASK_TOKEN","NO_PROXY"]`,
      ];
      if (modelOverride) args.push('-m', modelOverride);
      if (effortLevel && ['low', 'medium', 'high', 'xhigh'].includes(effortLevel)) {
        args.push('--effort', effortLevel);
      }
      if (this.hasStrictSchema(skill)) {
        args.push('--output-schema', schemaFile);
      }
      args.push('-'); // Read prompt from stdin
      return { executable: exe, args, stdinText: promptText, outputFile, protocol, cwd: effectiveWorkDir };
    }

    if (protocol === 'agy-cli') {
      // Non-invasive mode: preserves ALL native Antigravity skills, installed plugins, and MCP servers!
      // Go CLI flag `-p=<prompt>` must attach prompt directly (passing bare `-p` consumes the next flag).
      const strictSchema = this.hasStrictSchema(skill);
      const MAX_WIN_PROMPT = 22000;
      const agyPrompt = promptText.length > MAX_WIN_PROMPT
        ? `${promptText.slice(0, 4000)}\n...\n[older room history trimmed to fit Windows argv limit]\n...\n${promptText.slice(-17500)}`
        : promptText;
      const agyPermArgs = permMode === 'review'
        ? ['--mode', 'plan', '--sandbox']
        : permMode === 'turbo'
          ? ['--mode', 'auto', '--dangerously-skip-permissions']
          : ['--mode', 'auto'];
      const args = [
        ...baseArgs,
        '--output-format', strictSchema ? 'json' : 'stream-json',
        '--no-server',
        ...agyPermArgs,
        '--add-dir', effectiveWorkDir,
        ...extraDirs.flatMap((d) => ['--add-dir', d]),
      ];
      // Agy model IDs (e.g. gemini-4-neon-high / claude-opus-5-5-low) already bake their thinking level;
      // passing both --model and --effort causes agy.exe to reject with a conflict error.
      if (modelOverride) {
        args.push('--model', modelOverride);
      } else if (effortLevel && ['none', 'low', 'medium', 'high', 'xhigh', 'max'].includes(effortLevel)) {
        args.push('--effort', effortLevel);
      }
      args.push(`-p=${agyPrompt}`);
      if (strictSchema) {
        args.push('--json-schema', schemaFile);
      }
      return { executable: exe, args, stdinText: null, outputFile: null, protocol, cwd: effectiveWorkDir };
    }

    if (protocol === 'copilot-cli') {
      // Mount local_agent_gateway MCP additively via `--additional-mcp-config @<file>`
      const mcpConfigFile = path.win32.join(stagingDir, 'copilot-mcp-config.json');
      const mcpCfg = {
        mcpServers: {
          local_agent_gateway: {
            type: 'local',
            command: process.execPath,
            args: [path.win32.join(this.config.workspace_root, 'src', 'mcp', 'mcp-stdio-server.mjs')],
            tools: ['*'],
            env: {
              LAG_MCP_URL: mcpInfo.http_url,
              LAG_TASK_ID: task.task_id,
              LAG_AGENT_ID: agentCard.agent_id,
              LAG_TASK_TOKEN: mcpInfo.task_token,
              NO_PROXY: '127.0.0.1,localhost,::1',
            },
          },
        },
      };
      fs.writeFileSync(mcpConfigFile, JSON.stringify(mcpCfg, null, 2), 'utf8');

      // Concise instruction in -p while full context & user prompt flow once via stdin (zero duplication!)
      const copilotPermArgs = permMode === 'review'
        ? ['--mode', 'plan']
        : permMode === 'turbo'
          ? ['--allow-all']
          : ['--allow-all-tools'];
      const args = [
        ...baseArgs,
        '-C', effectiveWorkDir,
        ...extraDirs.flatMap((d) => ['--add-dir', d]),
        '--additional-mcp-config', `@${mcpConfigFile}`,
        ...copilotPermArgs,
        ...(modelOverride ? ['--model', modelOverride] : []),
        ...(effortLevel && ['none', 'low', 'medium', 'high', 'xhigh', 'max'].includes(effortLevel)
          ? ['--reasoning-effort', effortLevel]
          : []),
        '-p', '请严格遵循标准输入中的群聊协作上下文与职责要求，直接给出回应。',
        '--output-format', 'json',
        '--silent',
      ];
      return { executable: exe, args, stdinText: promptText, outputFile: null, protocol, cwd: effectiveWorkDir };
    }

    if (protocol === 'dsh-cli') {
      // Headless DSH uses official deepseek-official API key provider (Desktop OAuth account
      // login is restricted by DSH to the Electron desktop profile).
      const dshProvider = 'deepseek-official';
      const dshModel = modelOverride || 'deepseek-flash';
      const stdioBridgePath = path.win32.join(this.config.workspace_root, 'src', 'mcp', 'mcp-stdio-server.mjs');
      const overlayFile = path.win32.join(stagingDir, 'dsh-overlay.yml');
      const yamlLines = [
        '- id: agent-default-model',
        '  name: "@deepseek-ai/dsh-agent-default-model"',
        '  config:',
        `    provider: ${JSON.stringify(dshProvider)}`,
        `    model: ${JSON.stringify(dshModel)}`,
        '- insert:',
        '  - id: agenthub-mcp-gateway',
        '    name: "@deepseek-ai/dsh-mcp-client"',
        '    config:',
        `      command: ${JSON.stringify(process.execPath)}`,
        '      args:',
        `      - ${JSON.stringify(stdioBridgePath)}`,
        '      serverName: local_agent_gateway',
        '      transport: stdio',
        '',
      ];
      fs.writeFileSync(overlayFile, yamlLines.join('\n'), 'utf8');

      const dshPerm = permMode === 'review'
        ? 'read-only'
        : permMode === 'turbo'
          ? 'danger-full-access'
          : 'workspace-write';
      const args = [
        ...baseArgs,
        '--profile', 'headless',
        '--patch', overlayFile,
        '--json',
        '--permission-mode', dshPerm,
        '--approval-policy', 'never',
        ...extraDirs.flatMap((d) => ['--add-dir', d]),
        '-',
      ];
      return { executable: exe, args, stdinText: promptText, outputFile: null, protocol, cwd: effectiveWorkDir };
    }

    throw new Error(`Unsupported win-cli protocol: ${protocol}`);
  }

  /**
   * Parses real stdout/outputFile payloads for each verified Windows CLI protocol.
   */
  parseProtocolOutput({ protocol, stdoutText, stderrText, outputFile, exitCode, durationMs, agentCard, skill, streamedText = '', permMode = 'auto' }) {
    const jsonLines = stdoutText
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l.startsWith('{'))
      .map((l) => safeJsonParse(l, null))
      .filter(Boolean);

    if (protocol === 'claude-cli') {
      // Find the canonical `{"type":"result",...}` JSON line (ignoring non-JSON diagnostic lines)
      const resultLine = [...jsonLines].reverse().find((o) => o.type === 'result');
      if (resultLine) {
        const usage = resultLine.usage
          ? {
              input_tokens: resultLine.usage.input_tokens ?? 0,
              cache_read_tokens: resultLine.usage.cache_read_input_tokens ?? 0,
              cache_creation_tokens: resultLine.usage.cache_creation_input_tokens ?? 0,
              output_tokens: resultLine.usage.output_tokens ?? 0,
              cost_usd: resultLine.total_cost_usd ?? null,
              num_turns: resultLine.num_turns ?? 1,
              input_token_semantics: 'anthropic',
              cli_reported_models: resultLine.modelUsage ? Object.keys(resultLine.modelUsage) : [],
            }
          : null;
        if (resultLine.is_error || exitCode !== 0) {
          return {
            outcome: 'failed',
            errorCode: 'CLAUDE_CLI_ERROR',
            category: 'transient',
            retryable: true,
            message: String(resultLine.result || stderrText || `Claude exited with code ${exitCode}`).slice(0, 800),
            exitCode,
            durationMs,
            stdoutText,
            stderrText,
          };
        }
        const replyText = String(resultLine.result ?? '').trim();
        return {
          outcome: 'completed',
          summary: `Claude replied (${replyText.length} chars, ${durationMs}ms)`,
          replyText,
          usage,
          data: { reply: replyText, session_id: resultLine.session_id || null, usage },
          artifacts: [],
          exitCode,
          durationMs,
          stdoutText,
          stderrText,
        };
      }
    }

    if (protocol === 'codex-cli') {
      let replyText = '';
      if (outputFile && fs.existsSync(outputFile)) {
        replyText = fs.readFileSync(outputFile, 'utf8').trim();
      }
      if (!replyText) {
        const agentMsgs = jsonLines
          .filter((o) => o.type === 'item.completed' && o.item?.type === 'agent_message' && o.item?.text)
          .map((o) => o.item.text);
        replyText = agentMsgs.join('\n\n').trim();
      }
      const turnDoneLines = jsonLines.filter((o) => o.type === 'turn.completed' && o.usage);
      let usage = null;
      if (turnDoneLines.length > 0) {
        let inSum = 0;
        let cacheSum = 0;
        let outSum = 0;
        for (const td of turnDoneLines) {
          inSum += Number(td.usage.input_tokens ?? 0);
          cacheSum += Number(td.usage.cached_input_tokens ?? 0);
          outSum += Number(td.usage.output_tokens ?? 0);
        }
        usage = {
          input_tokens: inSum,
          cache_read_tokens: cacheSum,
          cached_input_tokens: cacheSum,
          output_tokens: outSum,
          input_token_semantics: 'openai',
        };
      }

      const lastCodexError = [...jsonLines].reverse().find(
        (o) => o.type === 'error' || o.type === 'turn.failed'
      );
      const codexErrMsg = String(
        lastCodexError?.message || lastCodexError?.error?.message || stderrText || ''
      ).trim();

      if (!replyText && (exitCode !== 0 || codexErrMsg)) {
        return {
          outcome: 'failed',
          errorCode: 'CODEX_CLI_ERROR',
          category: 'transient',
          retryable: true,
          message: (codexErrMsg || stdoutText || `Codex exited with code ${exitCode}`).slice(0, 800),
          exitCode,
          durationMs,
          stdoutText,
          stderrText,
        };
      }

      return {
        outcome: 'completed',
        summary: `Codex replied (${replyText.length} chars, ${durationMs}ms)`,
        replyText,
        usage,
        data: { reply: replyText, usage },
        artifacts: [],
        exitCode,
        durationMs,
        stdoutText,
        stderrText,
      };
    }

    if (protocol === 'agy-cli') {
      const rawResultObj =
        [...jsonLines].reverse().find((o) => o.event === 'result' && o.result && typeof o.result === 'object') ||
        [...jsonLines].reverse().find((o) => typeof o.response === 'string' || o.status === 'SUCCESS' || o.status === 'ERROR') ||
        safeJsonParse(stdoutText.trim(), null);
      const resultLine = rawResultObj?.event === 'result' && rawResultObj.result ? rawResultObj.result : rawResultObj;
      if (resultLine && (typeof resultLine.response === 'string' || resultLine.status)) {
        const isOk = resultLine.status === 'SUCCESS' || (exitCode === 0 && typeof resultLine.response === 'string');
        if (!isOk) {
          return {
            outcome: 'failed',
            errorCode: 'AGY_CLI_ERROR',
            category: 'transient',
            retryable: true,
            message: String(resultLine.error || resultLine.message || stderrText || `Agy exited with code ${exitCode}`).slice(0, 800),
            exitCode,
            durationMs,
            stdoutText,
            stderrText,
          };
        }
        const replyText = String(resultLine.response ?? '').trim() || String(streamedText || '').trim();
        const deniedActions = Array.isArray(resultLine.denied_actions) ? resultLine.denied_actions : [];
        if (!replyText && (deniedActions.length > 0 || /no output produced|auto-denied/i.test(stderrText || ''))) {
          const deniedLabels = deniedActions
            .map((a) => a?.display_name || a?.action)
            .filter(Boolean)
            .join('、') || '受限工具';
          return {
            outcome: 'failed',
            errorCode: 'AGY_PERMISSION_DENIED',
            category: 'permission',
            retryable: false,
            message: `Agy 尝试调用「${deniedLabels}」但在当前「${permMode}」权限模式下被无头 CLI 自动拦截，导致未生成回复；请将底部权限切换为「自动」或「极速」后重试。`,
            exitCode,
            durationMs,
            stdoutText,
            stderrText,
          };
        }
        const usage = resultLine.usage
          ? {
              input_tokens: resultLine.usage.input_tokens ?? 0,
              cache_read_tokens: resultLine.usage.cache_read_tokens ?? 0,
              output_tokens: resultLine.usage.output_tokens ?? 0,
              thinking_tokens: resultLine.usage.thinking_tokens ?? 0,
              input_token_semantics: 'anthropic',
            }
          : null;
        return {
          outcome: 'completed',
          summary: `Agy replied (${replyText.length} chars, ${durationMs}ms)`,
          replyText,
          usage,
          data: { reply: replyText, conversation_id: resultLine.conversation_id || null, usage },
          artifacts: [],
          exitCode,
          durationMs,
          stdoutText,
          stderrText,
        };
      }
      if (exitCode !== 0) {
        return {
          outcome: 'failed',
          errorCode: 'AGY_CLI_ERROR',
          category: 'transient',
          retryable: true,
          message: String(stderrText || stdoutText || `Agy exited with code ${exitCode}`).slice(0, 800),
          exitCode,
          durationMs,
          stdoutText,
          stderrText,
        };
      }
    }

    if (protocol === 'copilot-cli') {
      const resultLine = [...jsonLines].reverse().find((o) => o.type === 'result');
      const effectiveExit = resultLine?.exitCode ?? exitCode;
      if (effectiveExit !== 0) {
        return {
          outcome: 'failed',
          errorCode: 'COPILOT_CLI_ERROR',
          category: 'transient',
          retryable: false,
          message: String(stderrText || `Copilot exited with code ${effectiveExit}`).slice(0, 800),
          exitCode: effectiveExit,
          durationMs,
          stdoutText,
          stderrText,
        };
      }

      // Extract assistant text & normalized usage from Copilot JSONL stream
      const textParts = [];
      let rawUsage = resultLine?.usage || null;
      for (const obj of jsonLines) {
        if (obj.type === 'session.usage_record' && obj.data?.usage) {
          rawUsage = obj.data.usage;
        }
        if (obj.type === 'result') continue;
        if (obj.type === 'assistant.message' && typeof obj.data?.content === 'string') {
          textParts.push(obj.data.content);
        } else if (typeof obj.content === 'string') {
          textParts.push(obj.content);
        } else if (typeof obj.data?.content === 'string' && obj.type !== 'user.message') {
          textParts.push(obj.data.content);
        } else if (typeof obj.message?.content === 'string') {
          textParts.push(obj.message.content);
        } else if (typeof obj.text === 'string') {
          textParts.push(obj.text);
        }
      }
      const usage = rawUsage
        ? {
            input_tokens: rawUsage.input_tokens ?? rawUsage.inputTokens ?? 0,
            cache_read_tokens: rawUsage.cache_read_tokens ?? rawUsage.cacheReadTokens ?? 0,
            cache_creation_tokens: rawUsage.cache_creation_tokens ?? rawUsage.cacheWriteTokens ?? 0,
            output_tokens: rawUsage.output_tokens ?? rawUsage.outputTokens ?? 0,
            thinking_tokens: rawUsage.reasoning_tokens ?? rawUsage.reasoningTokens ?? 0,
            input_token_semantics: 'copilot',
          }
        : null;
      const replyText = (textParts.join('\n').trim() || String(streamedText || '').trim() || stdoutText.trim());
      return {
        outcome: 'completed',
        summary: `Copilot replied (${replyText.length} chars, ${durationMs}ms)`,
        replyText,
        usage,
        data: { reply: replyText, usage },
        artifacts: [],
        exitCode: effectiveExit,
        durationMs,
        stdoutText,
        stderrText,
      };
    }

    if (protocol === 'dsh-cli') {
      const finalLine = [...jsonLines].reverse().find((o) => o.type === 'final');
      const errObj = finalLine?.reason?.kind === 'error'
        ? finalLine.reason.error
        : [...jsonLines].reverse().find((o) => o.reason?.kind === 'error')?.reason?.error;
      const replyText = String(finalLine?.text ?? '').trim() || String(streamedText || '').trim();
      if ((errObj || exitCode !== 0) && !replyText) {
        return {
          outcome: 'failed',
          errorCode: errObj?.code || 'DSH_CLI_ERROR',
          category: 'transient',
          retryable: false,
          message: String(errObj?.message || stderrText || `dsh exited with code ${exitCode}`).slice(0, 800),
          exitCode,
          durationMs,
          stdoutText,
          stderrText,
        };
      }
      const rawUsage = finalLine?.usage || null;
      const usage = rawUsage
        ? {
            input_tokens: rawUsage.input_tokens ?? rawUsage.inputTokens ?? rawUsage.prompt_tokens ?? 0,
            cache_read_tokens: rawUsage.cache_read_tokens ?? rawUsage.cacheReadTokens ?? rawUsage.prompt_cache_hit_tokens ?? 0,
            cache_creation_tokens: rawUsage.cache_creation_tokens ?? rawUsage.cacheWriteTokens ?? 0,
            output_tokens: rawUsage.output_tokens ?? rawUsage.outputTokens ?? rawUsage.completion_tokens ?? 0,
            input_token_semantics: 'anthropic',
          }
        : null;
      return {
        outcome: 'completed',
        summary: `DSH replied (${replyText.length} chars, ${durationMs}ms)`,
        replyText,
        usage,
        data: { reply: replyText, session_id: finalLine?.sessionId || null, usage },
        artifacts: [],
        exitCode,
        durationMs,
        stdoutText,
        stderrText,
      };
    }

    // Default: `lag-stdio-json` protocol
    let parsedResult = null;
    if (outputFile && fs.existsSync(outputFile)) {
      parsedResult = safeJsonParse(fs.readFileSync(outputFile, 'utf8'), null);
    }
    if (!parsedResult) {
      parsedResult = safeJsonParse(stdoutText.trim(), null) || jsonLines[jsonLines.length - 1] || null;
    }

    if (parsedResult && typeof parsedResult === 'object') {
      if (parsedResult.outcome === 'input-required') {
        return {
          outcome: 'input-required',
          question: parsedResult.question || 'Additional input required',
          missingFields: parsedResult.missing_fields || [],
          checkpoint: parsedResult.checkpoint || null,
          exitCode,
          durationMs,
          stdoutText,
          stderrText,
        };
      }
      if (parsedResult.outcome === 'approval-required') {
        return {
          outcome: 'approval-required',
          dangerLevel: parsedResult.danger_level || 'L2_EXEC_LOCAL',
          actionSummary: parsedResult.action_summary || 'High-risk operation requires approval',
          requestedPermissions: parsedResult.requested_permissions || {},
          previewContent: parsedResult.preview_content || null,
          exitCode,
          durationMs,
          stdoutText,
          stderrText,
        };
      }
      if (parsedResult.outcome === 'failed') {
        return {
          outcome: 'failed',
          errorCode: parsedResult.error_code || 'WORKER_ERROR',
          category: parsedResult.category || 'permanent',
          retryable: Boolean(parsedResult.retryable),
          message: parsedResult.message || 'Worker reported failure',
          exitCode,
          durationMs,
          stdoutText,
          stderrText,
        };
      }
    }

    if (exitCode !== 0) {
      return {
        outcome: 'failed',
        errorCode: 'NON_ZERO_EXIT',
        category: 'crash',
        retryable: Boolean(skill?.idempotent),
        message: `CLI exited with code ${exitCode}: ${stderrText.slice(0, 400) || stdoutText.slice(0, 400)}`,
        exitCode,
        durationMs,
        stdoutText,
        stderrText,
      };
    }

    const data = parsedResult?.data ?? parsedResult?.result ?? parsedResult ?? { raw_text: stdoutText.trim() };
    const artifacts = Array.isArray(parsedResult?.artifacts) ? parsedResult.artifacts : [];
    const summary = parsedResult?.summary || `Completed by ${agentCard.agent_id} in ${durationMs}ms`;
    const replyText = typeof parsedResult?.reply === 'string'
      ? parsedResult.reply
      : typeof data?.reply === 'string'
        ? data.reply
        : summary;

    return {
      outcome: 'completed',
      summary,
      replyText,
      usage: parsedResult?.usage || null,
      data,
      artifacts,
      planSteps: Array.isArray(parsedResult?.plan_steps) ? parsedResult.plan_steps : null,
      exitCode,
      durationMs,
      stdoutText,
      stderrText,
    };
  }

  async execute({
    task,
    agentCard,
    skill,
    contextPack,
    mcpInfo,
    timeoutMs,
    onProcessStarted,
    onProgress,
    onStream,
  }) {
    const stagingDir = path.win32.join(this.config.storage.staging_dir, task.task_id);
    fs.mkdirSync(stagingDir, { recursive: true });

    const invocation = this.buildInvocation({ agentCard, skill, task, contextPack, stagingDir, mcpInfo });
    const encoding = agentCard.startup?.encoding || 'utf-8';
    const graceMs = Math.min(agentCard.startup?.shutdown_grace_ms ?? 3000, 10000);

    const env = buildSanitizedWindowsEnv({
      allowlist: agentCard.startup?.env_allowlist || this.config.windows?.default_env_allowlist,
      inheritUserEnv: Boolean(agentCard.metadata?.inherit_user_env),
      forceUtf8Env: this.config.windows?.force_utf8_env || {},
      agentOverrides: agentCard.startup?.env_overrides || {},
      credentialRef: agentCard.auth?.type === 'bearer-env' ? agentCard.auth.credential_ref : null,
      taskRuntimeEnv: {
        LAG_TASK_ID: task.task_id,
        LAG_TRACE_ID: task.trace_id,
        LAG_AGENT_ID: agentCard.agent_id,
        LAG_MCP_URL: mcpInfo.http_url,
        LAG_TASK_TOKEN: mcpInfo.task_token,
        LAG_STAGING_DIR: stagingDir,
      },
    });

    return new Promise((resolve) => {
      let settled = false;
      let timedOut = false;
      let canceled = false;
      let cancelKillPromise = null;
      const startTs = Date.now();
      const stdoutChunks = [];
      const stderrChunks = [];
      let lineBuf = '';

      let child;
      try {
        child = spawn(invocation.executable, invocation.args, {
          cwd: invocation.cwd || agentCard.location?.working_dir || this.config.workspace_root,
          env,
          shell: false,
          windowsHide: true,
          stdio: ['pipe', 'pipe', 'pipe'],
        });
      } catch (err) {
        resolve({
          outcome: 'failed',
          errorCode: 'SPAWN_FAILED',
          category: 'crash',
          retryable: false,
          message: `Failed to spawn ${invocation.executable}: ${err.message}`,
          exitCode: null,
          durationMs: Date.now() - startTs,
        });
        return;
      }

      const pid = child.pid;
      const cancelSentinel = path.win32.join(stagingDir, '.cancel');

      const triggerStop = async (reason, immediate = false) => {
        if (cancelKillPromise) return cancelKillPromise;
        cancelKillPromise = (async () => {
          try { fs.writeFileSync(cancelSentinel, reason, 'utf8'); } catch { /* ignore */ }
          try { child.stdin?.end(); } catch { /* ignore */ }
          await new Promise((r) => setTimeout(r, immediate ? 120 : Math.min(graceMs, 1200)));
          if (!settled && pid) {
            const killRes = await killWindowsProcessTree(pid);
            this.permissionService.audit({
              traceId: task.trace_id,
              taskId: task.task_id,
              actorId: 'win_cli_adapter',
              action: 'process.kill_tree',
              resource: `pid:${pid}`,
              decision: 'killed',
              reason: `${reason} (${killRes.reason})`,
            });
          }
        })();
        return cancelKillPromise;
      };

      const isInteractiveCli = ['claude-cli', 'codex-cli', 'agy-cli', 'copilot-cli', 'dsh-cli'].includes(invocation.protocol);
      const maxAllowedMs = Math.max(timeoutMs, agentCard.timeouts?.max_task_timeout_ms ?? (isInteractiveCli ? 1800000 : 600000));
      const idleGrantMs = isInteractiveCli ? Math.min(360000, Math.max(timeoutMs, 300000)) : 0;
      let deadlineTs = startTs + timeoutMs;
      let lastActivityTs = startTs;
      let timeoutTimer = null;

      const scheduleTimeoutCheck = () => {
        if (timeoutTimer) clearTimeout(timeoutTimer);
        if (settled) return;
        const remaining = Math.max(1000, deadlineTs - Date.now());
        timeoutTimer = setTimeout(async () => {
          if (settled) return;
          if (Date.now() + 250 < deadlineTs) {
            scheduleTimeoutCheck();
            return;
          }
          timedOut = true;
          const totalSec = Math.round((Date.now() - startTs) / 1000);
          const idleSec = Math.round((Date.now() - lastActivityTs) / 1000);
          await triggerStop(`timeout_${totalSec}s_idle_${idleSec}s`);
        }, remaining);
      };

      const extendDeadline = (extraMs) => {
        if (settled) return;
        lastActivityTs = Date.now();
        const capTs = startTs + maxAllowedMs;
        const nextTs = Math.min(capTs, Math.max(deadlineTs, Date.now() + extraMs));
        if (nextTs > deadlineTs + 2000) {
          deadlineTs = nextTs;
          scheduleTimeoutCheck();
        }
      };

      const touchActivity = (extraMs = idleGrantMs) => {
        if (!isInteractiveCli || settled) return;
        lastActivityTs = Date.now();
        if (extraMs > 0) extendDeadline(extraMs);
      };

      this.activeHandles.set(task.task_id, {
        pid,
        extendDeadline,
        cancel: async (reason = 'canceled') => {
          canceled = true;
          await triggerStop(reason, true);
        },
      });

      if (onProcessStarted && pid) {
        onProcessStarted({ pid, creationTime: null });
        getWindowsProcessInfo(pid).then((info) => {
          if (!settled && info?.creation && onProcessStarted) {
            onProcessStarted({ pid, creationTime: info.creation });
          }
        }).catch(() => {});
      }

      child.stdin.on('error', () => {});
      child.stdout.on('error', () => {});
      child.stderr.on('error', () => {});
      try {
        if (invocation.stdinText !== null && !child.stdin.destroyed) {
          child.stdin.write(invocation.stdinText, 'utf8');
        }
        if (!child.stdin.destroyed) child.stdin.end();
      } catch { /* child exited early before stdin drained */ }

      scheduleTimeoutCheck();

      // Periodic heartbeat renewer while long-running real CLI thinks (prevents false lease expiry!)
      const heartbeatTimer = setInterval(() => {
        if (!settled && onProgress) {
          onProgress({
            stepName: 'thinking',
            progressPct: 45,
            detail: `${agentCard.agent_id} running (${Math.round((Date.now() - startTs) / 1000)}s)`,
          });
        }
      }, Math.min(agentCard.timeouts?.heartbeat_interval_ms ?? 10000, 12000));

      let claudeHadToolUse = false;
      let claudeStreamedChars = 0;
      let claudeCurTool = null; // { name, inputJson }
      const claudeStreamUsageByMsg = new Map();
      let claudeStreamUsageSeq = 0;
      let streamedReplyText = '';
      const codexAgentTexts = new Map();
      let codexHadOutput = false;
      let codexNetErrCount = 0;
      let codexFastFailMsg = null;
      let firstTokenMs = null;
      let firstTextTs = null;
      let estStreamTokens = 0;

      const estimateTokens = (txt) => {
        if (!txt) return 0;
        let cjk = 0;
        for (let i = 0; i < txt.length; i += 1) {
          if (txt.charCodeAt(i) > 0x2e7f) cjk += 1;
        }
        return cjk * 0.72 + (txt.length - cjk) * 0.28;
      };

      const markFirstToken = (deltaText = '', isFullReplace = false) => {
        const now = Date.now();
        if (firstTokenMs === null) {
          firstTokenMs = Math.max(1, now - startTs);
          firstTextTs = now;
        }
        if (deltaText) {
          if (isFullReplace) estStreamTokens = estimateTokens(deltaText);
          else estStreamTokens += estimateTokens(deltaText);
        }
        const genSec = Math.max(0.25, (now - (firstTextTs || startTs)) / 1000);
        const liveTokPerSec = estStreamTokens >= 3 ? Number((estStreamTokens / genSec).toFixed(1)) : null;
        return { ttftMs: firstTokenMs, liveTokPerSec };
      };

      const shortPath = (p) => {
        if (!p) return '';
        const clean = String(p).replace(/\\/g, '/');
        const parts = clean.split('/').filter(Boolean);
        return parts.length <= 2 ? clean : parts.slice(-2).join('/');
      };

      const clipTail = (txt, max = 900) => {
        const s = String(txt ?? '').trim();
        if (s.length <= max) return s;
        return `…${s.slice(-(max - 1))}`;
      };

      const extractResultSnippet = (content, max = 900) => {
        if (typeof content === 'string') return clipTail(content, max);
        if (Array.isArray(content)) {
          const joined = content
            .map((c) => (typeof c === 'string' ? c : (c?.text || c?.content || '')))
            .filter(Boolean)
            .join('\n');
          return clipTail(joined, max);
        }
        if (content && typeof content === 'object') {
          return clipTail(content.text || content.output || content.stdout || JSON.stringify(content), max);
        }
        return '';
      };

      const summarizeArgsDetail = (obj, max = 700) => {
        if (!obj || typeof obj !== 'object') return '';
        const cmd = obj.command || obj.CommandLine || obj.cmd;
        if (cmd) return clipTail(String(cmd), max);
        const fp = obj.file_path || obj.path || obj.Path || obj.TargetFile || obj.AbsolutePath;
        const pat = obj.pattern || obj.Query || obj.query;
        if (pat && fp) return clipTail(`${pat}  @  ${fp}`, max);
        if (pat) return clipTail(String(pat), max);
        if (fp) return clipTail(String(fp), max);
        if (obj.url || obj.Url) return clipTail(String(obj.url || obj.Url), max);
        if (obj.prompt) return clipTail(String(obj.prompt), max);
        try {
          const s = JSON.stringify(obj);
          return s === '{}' ? '' : clipTail(s, max);
        } catch {
          return '';
        }
      };

      let activitySeq = 0;

      const describeClaudeTool = (rawName, inputObj) => {
        const name = String(rawName || '').replace(/^mcp__local_agent_gateway__/, '');
        if (name === 'ToolSearch') return { status: '准备协作工具...', step: null, kind: 'tool', detail: inputObj?.query || '', touchedFile: null };
        if (name === 'Write') {
          const fp = inputObj?.file_path || inputObj?.path;
          const label = fp ? `写入文件 ${shortPath(fp)}` : '写入文件';
          return { status: `正在${label}...`, step: `✎ ${label}`, kind: 'file', detail: fp || '', touchedFile: fp || null };
        }
        if (name === 'Edit' || name === 'MultiEdit') {
          const fp = inputObj?.file_path || inputObj?.path;
          const label = fp ? `编辑文件 ${shortPath(fp)}` : '编辑文件';
          return { status: `正在${label}...`, step: `✎ ${label}`, kind: 'file', detail: fp || '', touchedFile: fp || null };
        }
        if (name === 'Read') {
          const fp = inputObj?.file_path || inputObj?.path;
          const label = fp ? `读取文件 ${shortPath(fp)}` : '读取文件';
          return { status: `正在${label}...`, step: `📖 ${label}`, kind: 'read', detail: fp || '', touchedFile: null };
        }
        if (name === 'Grep' || name === 'Glob') {
          const pat = inputObj?.pattern || '';
          const fp = inputObj?.path || '';
          const label = pat ? `搜索 ${String(pat).slice(0, 36)}` : `检索工作区 (${name})`;
          return { status: `正在${label}...`, step: `🔎 ${label}`, kind: 'search', detail: [pat && `模式: ${pat}`, fp && `目录: ${fp}`].filter(Boolean).join(' · '), touchedFile: null };
        }
        if (name === 'Bash') {
          const fullCmd = String(inputObj?.command || '').trim();
          const cmd = fullCmd.replace(/\s+/g, ' ').slice(0, 56);
          const label = cmd ? `执行命令: ${cmd}` : '执行命令';
          return { status: `正在${label}...`, step: `⌘ ${label}`, kind: 'command', detail: fullCmd ? clipTail(fullCmd, 700) : '', touchedFile: null };
        }
        if (name === 'gateway_ask_agent') {
          const tgt = inputObj?.target_agent_id ? `@${inputObj.target_agent_id}` : '其他成员';
          return { status: `正在呼叫 ${tgt} 协作...`, step: `⇄ 呼叫 ${tgt} 协作`, kind: 'mcp', detail: inputObj?.prompt ? clipTail(inputObj.prompt, 500) : '', touchedFile: null };
        }
        if (name === 'gateway_ask_agents') {
          const tgts = Array.isArray(inputObj?.calls)
            ? inputObj.calls.map((c) => `@${c.target_agent_id}`).join('、')
            : '多位成员';
          const detail = Array.isArray(inputObj?.calls)
            ? inputObj.calls.map((c) => `@${c.target_agent_id}: ${String(c.prompt || '').slice(0, 120)}`).join('\n')
            : '';
          return { status: `正在并行呼叫 ${tgts}...`, step: `⇄ 并行呼叫 ${tgts}`, kind: 'mcp', detail: clipTail(detail, 600), touchedFile: null };
        }
        if (name === 'gateway_set_team_roles') {
          return { status: '正在写入团队分工与目录归属...', step: '📋 锁定团队分工与目录边界', kind: 'mcp', detail: summarizeArgsDetail(inputObj, 400), touchedFile: null };
        }
        if (name === 'gateway_update_project_charter') {
          return { status: '正在更新项目章程（目标/技术栈/边界）...', step: '📌 更新项目章程契约', kind: 'mcp', detail: summarizeArgsDetail(inputObj, 400), touchedFile: null };
        }
        if (name === 'gateway_manage_milestones') {
          return { status: '正在更新项目里程碑任务板...', step: '☑ 更新里程碑任务板', kind: 'mcp', detail: summarizeArgsDetail(inputObj, 400), touchedFile: null };
        }
        if (name === 'gateway_browser_open') {
          const u = inputObj?.url ? String(inputObj.url).slice(0, 56) : '';
          return { status: `正在内置浏览器打开 ${u || '页面'}...`, step: `🌐 打开网页 ${u}`, kind: 'mcp', detail: inputObj?.url || '', touchedFile: null };
        }
        if (name === 'gateway_browser_inspect') {
          return { status: '正在读取内置浏览器页面结构与报错...', step: '🌐 检查内置浏览器页面', kind: 'mcp', detail: summarizeArgsDetail(inputObj, 300), touchedFile: null };
        }
        if (name === 'gateway_browser_screenshot') {
          return { status: '正在截取内置浏览器画面...', step: '📸 内置浏览器截图', kind: 'mcp', detail: inputObj?.name || '', touchedFile: null };
        }
        if (name === 'gateway_browser_interact') {
          const act = inputObj?.action || 'interact';
          return { status: `正在操控内置浏览器 (${act})...`, step: `🖱 浏览器交互: ${act}`, kind: 'mcp', detail: summarizeArgsDetail(inputObj, 500), touchedFile: null };
        }
        if (name === 'gateway_browser_console') {
          return { status: '正在读取浏览器控制台日志...', step: '⚠ 读取浏览器控制台日志', kind: 'mcp', detail: summarizeArgsDetail(inputObj, 300), touchedFile: null };
        }
        if (name === 'Skill') {
          const sk = inputObj?.skill || inputObj?.name || '';
          const label = sk ? `调用原生 Skill /${sk}` : '调用原生 Skill';
          return { status: `正在${label}...`, step: `★ ${label}`, kind: 'skill', detail: summarizeArgsDetail(inputObj, 400), touchedFile: null };
        }
        return { status: `正在调用 ${name}...`, step: `⚙ ${name}`, kind: 'tool', detail: summarizeArgsDetail(inputObj, 500), touchedFile: null };
      };

      const describeAgyStep = (st) => {
        const s = String(st || '').toLowerCase();
        if (s.includes('view') || s.includes('read') || s.includes('find') || s.includes('grep') || s.includes('list')) return { status: '正在查看工作区文件...', kind: 'read' };
        if (s.includes('write') || s.includes('replace') || s.includes('edit')) return { status: '正在编写/修改文件...', kind: 'file' };
        if (s.includes('command') || s.includes('run')) return { status: '正在执行命令...', kind: 'command' };
        if (s.includes('search') || s.includes('browser')) return { status: '正在检索信息...', kind: 'search' };
        return { status: '正在思考与处理...', kind: 'tool' };
      };

      const stdoutDecoder = encoding === 'utf-8' ? new TextDecoder('utf-8', { stream: true }) : null;
      let stdoutTotalBytes = 0;
      const MAX_RAW_BUFFER_BYTES = 16 * 1024 * 1024;
      child.stdout.on('data', (chunk) => {
        stdoutTotalBytes += chunk.length;
        if (stdoutTotalBytes <= MAX_RAW_BUFFER_BYTES) stdoutChunks.push(chunk);
        // Any live stdout output from an interactive CLI proves the process is actively working
        if (isInteractiveCli && chunk && chunk.length > 0) {
          touchActivity();
        }
        const text = stdoutDecoder ? stdoutDecoder.decode(chunk, { stream: true }) : decodeWindowsBytes(chunk, encoding);
        lineBuf += text;
        const lines = lineBuf.split(/\r?\n/);
        lineBuf = lines.pop() ?? '';
        for (const rawLine of lines) {
          const trimmed = rawLine.trim();
          if (!trimmed.startsWith('{')) continue;
          const parsed = safeJsonParse(trimmed, null);
          if (!parsed || typeof parsed !== 'object') continue;

          if (parsed.type === 'progress' && onProgress) {
            onProgress({
              stepName: parsed.step_name || 'working',
              progressPct: parsed.progress_pct ?? 50,
              detail: parsed.detail || '',
            });
          }

          if (invocation.protocol === 'claude-cli' && onStream) {
            if (parsed.type === 'system' && parsed.subtype === 'init') {
              onStream({ statusText: '已连接，准备思考...' });
            } else if (parsed.type === 'stream_event' && parsed.event) {
              const ev = parsed.event;
              if (ev.type === 'content_block_start') {
                const bt = ev.content_block?.type;
                if (bt === 'thinking') {
                  onStream({ statusText: '正在思考...' });
                } else if (bt === 'tool_use') {
                  claudeHadToolUse = true;
                  const tid = ev.content_block?.id || `cl_t_${++activitySeq}`;
                  claudeCurTool = { id: tid, name: ev.content_block?.name || '工具', inputJson: '' };
                  const info = describeClaudeTool(claudeCurTool.name, null);
                  onStream({
                    statusText: info.status,
                    activity: info.step ? { id: tid, kind: info.kind, status: 'running', title: info.step, detail: '' } : null,
                  });
                } else if (bt === 'text' && claudeHadToolUse && claudeStreamedChars > 0) {
                  claudeHadToolUse = false;
                  onStream({ delta: '\n\n', statusText: '正在输出...' });
                }
              } else if (ev.type === 'content_block_delta' && ev.delta) {
                if (ev.delta.type === 'text_delta' && typeof ev.delta.text === 'string' && ev.delta.text.length > 0) {
                  claudeStreamedChars += ev.delta.text.length;
                  streamedReplyText += ev.delta.text;
                  extendDeadline(90000);
                  const speed = markFirstToken(ev.delta.text, false);
                  onStream({ delta: ev.delta.text, statusText: '正在输出...', ttftMs: speed.ttftMs, liveTokPerSec: speed.liveTokPerSec });
                } else if (ev.delta.type === 'input_json_delta' && claudeCurTool && typeof ev.delta.partial_json === 'string') {
                  if (claudeCurTool.inputJson.length < 8192) {
                    claudeCurTool.inputJson += ev.delta.partial_json;
                  }
                } else if (ev.delta.type === 'thinking_delta') {
                  const thinkChunk = ev.delta.thinking || '';
                  const speed = markFirstToken(thinkChunk, false);
                  onStream({ statusText: '正在思考...', thinkingDelta: thinkChunk, ttftMs: speed.ttftMs, liveTokPerSec: speed.liveTokPerSec });
                }
              } else if (ev.type === 'content_block_stop' && claudeCurTool) {
                const toolObj = safeJsonParse(claudeCurTool.inputJson, null);
                const info = describeClaudeTool(claudeCurTool.name, toolObj);
                extendDeadline(120000);
                onStream({
                  statusText: info.status,
                  step: info.step,
                  touchedFile: info.touchedFile,
                  activity: info.step
                    ? { id: claudeCurTool.id, kind: info.kind, status: 'running', title: info.step, detail: info.detail || '' }
                    : null,
                });
                claudeCurTool = null;
              }
            } else if (parsed.type === 'user' && Array.isArray(parsed.message?.content)) {
              for (const blk of parsed.message.content) {
                if (blk?.type === 'tool_result' && blk.tool_use_id) {
                  onStream({
                    activity: {
                      id: blk.tool_use_id,
                      status: blk.is_error ? 'error' : 'done',
                      output: extractResultSnippet(blk.content, 900),
                    },
                  });
                }
              }
            } else if (parsed.type === 'assistant' && parsed.message?.usage) {
              const u = parsed.message.usage;
              const mid = parsed.message.id || `__s_${++claudeStreamUsageSeq}`;
              const cand = {
                input_tokens: Number(u.input_tokens || 0),
                cache_read_tokens: Number(u.cache_read_input_tokens || 0),
                cache_creation_tokens: Number(u.cache_creation_input_tokens || 0),
                output_tokens: Number(u.output_tokens || 0),
                thinking_tokens: Number(u.output_tokens_details?.thinking_tokens || 0),
              };
              const prev = claudeStreamUsageByMsg.get(mid);
              if (!prev || cand.output_tokens >= prev.output_tokens) {
                claudeStreamUsageByMsg.set(mid, cand);
              }
            }
          } else if (invocation.protocol === 'agy-cli') {
            if (parsed.event === 'init') {
              onStream?.({ statusText: '已连接，正在思考...' });
            } else if (parsed.event === 'step_update' && parsed.step_update) {
              const su = parsed.step_update;
              if (su.step_type === 'agent_response' && typeof su.text_delta === 'string' && su.text_delta.length > 0) {
                streamedReplyText += su.text_delta;
                extendDeadline(90000);
                const speed = markFirstToken(su.text_delta, false);
                onStream?.({ delta: su.text_delta, statusText: '正在输出...', ttftMs: speed.ttftMs, liveTokPerSec: speed.liveTokPerSec });
              } else if (su.step_type === 'thinking' || typeof su.thinking_delta === 'string' || typeof su.thought === 'string') {
                onStream?.({
                  statusText: '正在深度思考...',
                  thinkingDelta: typeof su.thinking_delta === 'string' ? su.thinking_delta : undefined,
                  thinkingText: typeof su.thought === 'string' ? su.thought : undefined,
                });
              } else if (su.step_type && su.step_type !== 'user_input' && su.step_type !== 'agent_response') {
                const toolName = su.tool_name || su.step_type;
                const desc = describeAgyStep(toolName);
                const touched = su.file_path || su.path || su.arguments?.Path || su.arguments?.TargetFile || su.arguments?.file_path || null;
                const detail = summarizeArgsDetail(su.arguments, 700) || (touched || '');
                const stUpper = String(su.state || '').toUpperCase();
                const actStatus = /ERR|FAIL|DENI/.test(stUpper)
                  ? 'error'
                  : /DONE|COMPLET|SUCC|FINISH/.test(stUpper)
                    ? 'done'
                    : 'running';
                const actId = String(su.id || su.step_id || (su.step_index !== undefined ? `agy_${su.step_index}` : `agy_${toolName}_${++activitySeq}`));
                const cmdBit = su.arguments?.CommandLine ? `: ${String(su.arguments.CommandLine).replace(/\s+/g, ' ').slice(0, 48)}` : (touched ? ` ${shortPath(touched)}` : '');
                const title = `${desc.kind === 'command' ? '⌘' : desc.kind === 'file' ? '✎' : desc.kind === 'read' ? '📖' : '⚙'} ${toolName}${cmdBit}`;
                const output = extractResultSnippet(su.output || su.result || su.error, 800);
                onStream?.({
                  statusText: actStatus === 'running' ? desc.status : undefined,
                  step: actStatus === 'running' ? title : null,
                  touchedFile: touched,
                  activity: { id: actId, kind: desc.kind, status: actStatus, title, detail, output },
                });
              }
            }
          } else if (invocation.protocol === 'copilot-cli') {
            if (parsed.type === 'session.start' || parsed.type === 'session.resume') {
              onStream?.({ statusText: '已连接 GitHub Copilot，准备思考...' });
            } else if (parsed.type === 'assistant.message_delta' && typeof parsed.data?.deltaContent === 'string' && parsed.data.deltaContent.length > 0) {
              streamedReplyText += parsed.data.deltaContent;
              extendDeadline(90000);
              const speed = markFirstToken(parsed.data.deltaContent, false);
              onStream?.({ delta: parsed.data.deltaContent, statusText: '正在输出...', ttftMs: speed.ttftMs, liveTokPerSec: speed.liveTokPerSec });
            } else if (parsed.type === 'assistant.message' && typeof parsed.data?.content === 'string' && parsed.data.content.length > 0) {
              streamedReplyText = parsed.data.content;
              extendDeadline(90000);
              const speed = markFirstToken(parsed.data.content, true);
              onStream?.({ fullText: parsed.data.content, statusText: '正在输出...', ttftMs: speed.ttftMs, liveTokPerSec: speed.liveTokPerSec });
            } else if (parsed.type === 'assistant.reasoning_delta' && typeof parsed.data?.deltaContent === 'string') {
              onStream?.({ statusText: '正在推理思考...', thinkingDelta: parsed.data.deltaContent });
            } else if (parsed.type === 'tool.execution_start' || parsed.type === 'tool.call') {
              const tn = parsed.data?.toolName || parsed.toolName || parsed.name || '工具';
              const argsObj = parsed.data?.arguments || parsed.arguments || {};
              const fp = argsObj?.path || argsObj?.file_path || null;
              const cmd = argsObj?.command ? String(argsObj.command).replace(/\s+/g, ' ').slice(0, 52) : '';
              const tid = parsed.data?.toolCallId || parsed.toolCallId || `cop_${++activitySeq}`;
              const isCmd = /bash|shell|powershell|exec|run|terminal/i.test(tn) || Boolean(cmd);
              const title = isCmd ? `⌘ ${tn}${cmd ? `: ${cmd}` : ''}` : `⚙ ${tn}${fp ? ` ${shortPath(fp)}` : ''}`;
              extendDeadline(120000);
              onStream?.({
                statusText: `正在调用 ${tn}...`,
                step: title,
                touchedFile: fp,
                activity: { id: tid, kind: isCmd ? 'command' : 'tool', status: 'running', title, detail: summarizeArgsDetail(argsObj, 700) },
              });
            } else if (parsed.type === 'tool.execution_complete' || parsed.type === 'tool.result') {
              const tid = parsed.data?.toolCallId || parsed.toolCallId;
              if (tid) {
                onStream?.({
                  activity: {
                    id: tid,
                    status: parsed.data?.success === false || parsed.data?.error ? 'error' : 'done',
                    output: extractResultSnippet(parsed.data?.result?.content || parsed.data?.output || parsed.data?.error, 800),
                  },
                });
              }
            }
          } else if (invocation.protocol === 'dsh-cli') {
            if (parsed.type === 'session') {
              onStream?.({ statusText: '已连接 DeepSeek Harness，准备思考...' });
            } else if (parsed.type === 'status') {
              if (parsed.phase === 'turn_start' || parsed.phase === 'step_start') {
                onStream?.({ statusText: '正在思考与处理...' });
              } else if (parsed.reason?.kind === 'error' && parsed.reason?.error?.message) {
                onStream?.({ statusText: `异常：${String(parsed.reason.error.message).slice(0, 72)}` });
              }
            } else if (typeof parsed.delta === 'string' && parsed.delta.length > 0) {
              streamedReplyText += parsed.delta;
              extendDeadline(90000);
              const speed = markFirstToken(parsed.delta, false);
              onStream?.({ delta: parsed.delta, statusText: '正在输出...', ttftMs: speed.ttftMs, liveTokPerSec: speed.liveTokPerSec });
            } else if (typeof parsed.text_delta === 'string' && parsed.text_delta.length > 0) {
              streamedReplyText += parsed.text_delta;
              extendDeadline(90000);
              const speed = markFirstToken(parsed.text_delta, false);
              onStream?.({ delta: parsed.text_delta, statusText: '正在输出...', ttftMs: speed.ttftMs, liveTokPerSec: speed.liveTokPerSec });
            } else if (typeof parsed.thinking_delta === 'string' || typeof parsed.reasoning_delta === 'string') {
              onStream?.({ statusText: '正在思考...', thinkingDelta: parsed.thinking_delta || parsed.reasoning_delta });
            } else if (parsed.type === 'tool_start' || parsed.type === 'tool_call') {
              const tn = parsed.toolName || parsed.name || '工具';
              const argsObj = parsed.args || parsed.input || {};
              const fp = argsObj?.path || argsObj?.file_path || null;
              const cmd = argsObj?.command ? String(argsObj.command).replace(/\s+/g, ' ').slice(0, 52) : '';
              const tid = parsed.callId || parsed.id || `dsh_${++activitySeq}`;
              const isCmd = /bash|shell|exec|cmd/i.test(tn) || Boolean(cmd);
              const title = isCmd ? `⌘ ${tn}${cmd ? `: ${cmd}` : ''}` : `⚙ ${tn}${fp ? ` ${shortPath(fp)}` : ''}`;
              extendDeadline(120000);
              onStream?.({
                statusText: `正在调用 ${tn}...`,
                step: title,
                touchedFile: fp,
                activity: { id: tid, kind: isCmd ? 'command' : 'tool', status: 'running', title, detail: summarizeArgsDetail(argsObj, 700) },
              });
            } else if (parsed.type === 'tool_end' || parsed.type === 'tool_result') {
              const tid = parsed.callId || parsed.id;
              if (tid) {
                onStream?.({
                  activity: {
                    id: tid,
                    status: parsed.isError || parsed.error ? 'error' : 'done',
                    output: extractResultSnippet(parsed.result || parsed.output || parsed.error, 800),
                  },
                });
              }
            }
          } else if (invocation.protocol === 'codex-cli') {
            if (parsed.type === 'thread.started') {
              onStream?.({ statusText: '已连接，准备思考...' });
            } else if (parsed.type === 'turn.started') {
              onProgress?.({ stepName: 'codex_turn_started', progressPct: 30, detail: 'Codex turn started' });
              onStream?.({ statusText: '正在思考...' });
            } else if (parsed.type === 'error' || parsed.type === 'turn.failed') {
              const errMsg = String(parsed.message || parsed.error?.message || 'Codex API error').trim();
              onStream?.({ statusText: `连接异常：${errMsg.slice(0, 72)}`, step: `⚠ ${errMsg.slice(0, 80)}` });
              if (!codexHadOutput && (/Connection failed|Reconnecting|error sending request|timed out/i.test(errMsg) || parsed.type === 'turn.failed')) {
                codexNetErrCount += 1;
                if (parsed.type === 'turn.failed' || codexNetErrCount >= 3) {
                  codexFastFailMsg = `Codex 连接 API 失败（${errMsg}）。请检查网络、代理设置或 ~/.codex/config.toml 中的接口地址与密钥。`;
                  triggerStop('codex_network_error', true);
                }
              }
            } else if (parsed.type === 'item.started' || parsed.type === 'item.updated' || parsed.type === 'item.completed') {
              codexHadOutput = true;
              const it = parsed.item;
              const itId = it?.id || `cx_${it?.type || 'it'}_${++activitySeq}`;
              if (it?.type === 'reasoning') {
                onStream?.({
                  statusText: '正在推理分析...',
                  thinkingText: typeof it.text === 'string' && it.text.trim() ? it.text : undefined,
                });
              } else if (it?.type === 'command_execution') {
                const fullCmd = String(it.command || '').trim();
                const cmd = fullCmd.replace(/\s+/g, ' ').slice(0, 56);
                const label = cmd ? `执行命令: ${cmd}` : '执行命令';
                const done = parsed.type === 'item.completed';
                const isErr = done && Number.isFinite(it.exit_code) && it.exit_code !== 0;
                const exitTag = done && Number.isFinite(it.exit_code) ? ` [exit ${it.exit_code}]` : '';
                onStream?.({
                  statusText: done ? `命令完成: ${cmd || 'command'}` : `正在${label}...`,
                  step: parsed.type === 'item.started' ? `⌘ ${label}` : null,
                  activity: {
                    id: itId,
                    kind: 'command',
                    status: isErr ? 'error' : (done ? 'done' : 'running'),
                    title: `⌘ ${label}${exitTag}`,
                    detail: fullCmd ? clipTail(fullCmd, 700) : '',
                    output: it.aggregated_output ? clipTail(it.aggregated_output, 900) : undefined,
                  },
                });
              } else if (it?.type === 'file_change') {
                const changes = Array.isArray(it.changes) ? it.changes : [];
                const fp = it.path || it.file_path || changes[0]?.path || '';
                const label = fp ? `修改文件 ${shortPath(fp)}` : '修改文件';
                const detail = changes.length > 0
                  ? changes.map((c) => `${c.kind || 'edit'} ${c.path || ''}`).join('\n')
                  : fp;
                const done = parsed.type === 'item.completed';
                onStream?.({
                  statusText: done ? `已完成${label}` : `正在${label}...`,
                  step: done ? `✎ ${label}` : null,
                  touchedFile: fp || null,
                  activity: {
                    id: itId,
                    kind: 'file',
                    status: done ? 'done' : 'running',
                    title: `✎ ${label}`,
                    detail: clipTail(detail, 700),
                  },
                });
              } else if (it?.type === 'mcp_tool_call') {
                const tn = String(it.tool || it.name || 'MCP');
                const done = parsed.type === 'item.completed';
                const isErr = done && Boolean(it.error);
                onStream?.({
                  statusText: done ? `完成调用 ${tn}` : `正在调用 ${tn}...`,
                  step: parsed.type === 'item.started' ? `⇄ 调用 ${tn}` : null,
                  activity: {
                    id: itId,
                    kind: 'mcp',
                    status: isErr ? 'error' : (done ? 'done' : 'running'),
                    title: `⇄ 调用 ${tn}`,
                    detail: summarizeArgsDetail(it.arguments || it.input, 700),
                    output: extractResultSnippet(it.result || it.error, 800),
                  },
                });
              } else if (it?.type === 'agent_message' && typeof it.text === 'string' && it.text.length > 0) {
                codexAgentTexts.set(itId, it.text);
                streamedReplyText = Array.from(codexAgentTexts.values()).join('\n\n');
                extendDeadline(90000);
                const speed = markFirstToken(it.text, true);
                onStream?.({ fullText: it.text, statusText: '正在输出...', ttftMs: speed.ttftMs, liveTokPerSec: speed.liveTokPerSec });
              }
              if (parsed.type === 'item.completed') {
                onProgress?.({ stepName: 'codex_item_completed', progressPct: 75, detail: `Codex completed ${it?.type || 'item'}` });
              }
            }
          }
        }
      });

      child.stderr.on('data', (chunk) => {
        stderrChunks.push(chunk);
        if (isInteractiveCli && chunk && chunk.length > 0) {
          touchActivity();
        }
      });

      const cleanupStagingSecrets = () => {
        for (const secretName of ['mcp-config.json', 'copilot-mcp-config.json', 'dsh-overlay.yml', '.cancel']) {
          try {
            const p = path.win32.join(stagingDir, secretName);
            if (fs.existsSync(p)) fs.unlinkSync(p);
          } catch { /* ignore cleanup race */ }
        }
      };

      child.on('error', (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timeoutTimer);
        clearInterval(heartbeatTimer);
        this.activeHandles.delete(task.task_id);
        cleanupStagingSecrets();
        resolve({
          outcome: 'failed',
          errorCode: 'PROCESS_ERROR',
          category: 'crash',
          retryable: true,
          message: err.message,
          exitCode: null,
          durationMs: Date.now() - startTs,
        });
      });

      child.on('close', (exitCode) => {
        if (settled) return;
        settled = true;
        clearTimeout(timeoutTimer);
        clearInterval(heartbeatTimer);
        this.activeHandles.delete(task.task_id);
        cleanupStagingSecrets();

        const stdoutText = decodeWindowsBytes(Buffer.concat(stdoutChunks), encoding);
        const stderrText = decodeWindowsBytes(Buffer.concat(stderrChunks), encoding);
        const durationMs = Date.now() - startTs;

        if (canceled) {
          resolve({ outcome: 'canceled', exitCode, durationMs, stdoutText, stderrText });
          return;
        }

        if (timedOut) {
          const totalSec = Math.round(durationMs / 1000);
          const idleSec = Math.round((Date.now() - lastActivityTs) / 1000);
          const hitCap = durationMs >= maxAllowedMs - 2000;
          const partialTail = String(streamedReplyText || '').trim();
          const detailMsg = isInteractiveCli
            ? (hitCap
                ? `CLI 执行达到最长上限 ${Math.round(maxAllowedMs / 60000)} 分钟（累计 ${totalSec}s）已自动终止`
                : `CLI 连续 ${idleSec}s 无新输出/事件（总耗时 ${totalSec}s），判定静默超时并已终止进程树`)
            : `CLI process timed out after ${timeoutMs}ms and process tree was terminated`;
          let partialUsage = null;
          if (claudeStreamUsageByMsg.size > 0) {
            let inS = 0, crS = 0, cwS = 0, outS = 0, thS = 0;
            for (const u of claudeStreamUsageByMsg.values()) {
              inS += u.input_tokens; crS += u.cache_read_tokens; cwS += u.cache_creation_tokens;
              outS += u.output_tokens; thS += u.thinking_tokens;
            }
            if (inS || crS || cwS || outS || thS) {
              partialUsage = {
                input_tokens: inS,
                cache_read_tokens: crS,
                cache_creation_tokens: cwS,
                output_tokens: outS,
                thinking_tokens: thS,
                input_token_semantics: 'anthropic',
              };
            }
          }
          resolve({
            outcome: 'failed',
            errorCode: 'TIMEOUT',
            category: 'timeout',
            retryable: true,
            message: partialTail ? `${detailMsg}（已保留截断前部分输出）` : detailMsg,
            partialReplyText: partialTail || null,
            partialUsage,
            exitCode,
            durationMs,
            stdoutText,
            stderrText,
            attemptStatus: 'timed_out',
          });
          return;
        }

        if (codexFastFailMsg) {
          resolve({
            outcome: 'failed',
            errorCode: 'CODEX_NETWORK_ERROR',
            category: 'transient',
            retryable: true,
            message: codexFastFailMsg,
            exitCode,
            durationMs,
            stdoutText,
            stderrText,
          });
          return;
        }

        const parsedOut = this.parseProtocolOutput({
          protocol: invocation.protocol,
          stdoutText,
          stderrText,
          outputFile: invocation.outputFile,
          exitCode,
          durationMs,
          agentCard,
          skill,
          streamedText: streamedReplyText,
          permMode: task.input_payload?.permission_mode || 'auto',
        });
        if (firstTokenMs !== null) parsedOut.ttftMs = firstTokenMs;
        resolve(parsedOut);
      });
    });
  }

  extendTaskTimeout(taskId, extraMs = 120000) {
    const handle = this.activeHandles.get(taskId);
    if (handle?.extendDeadline) {
      handle.extendDeadline(extraMs);
      return true;
    }
    return false;
  }

  async cancelTask(taskId, reason = 'Canceled by user') {
    const handle = this.activeHandles.get(taskId);
    if (!handle) return false;
    await handle.cancel(reason);
    return true;
  }

  async reconcileOrphanAttempt(attempt) {
    if (!attempt?.worker_pid) return { wasAlive: false, killed: false };
    const alive = await isSameWindowsProcessAlive(attempt.worker_pid, attempt.worker_creation_time);
    if (!alive) return { wasAlive: false, killed: false };
    const res = await killWindowsProcessTree(attempt.worker_pid);
    return { wasAlive: true, killed: res.killed, detail: res.reason };
  }
}
