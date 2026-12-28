import { estimateTokens, newId, nowIso, sha256Text, safeJsonParse } from './ids.mjs';

export class ContextService {
  constructor({ db, artifactStore, permissionService, eventBus }) {
    this.db = db;
    this.artifactStore = artifactStore;
    this.permissionService = permissionService;
    this.eventBus = eventBus;
  }

  /**
   * Builds a strictly bounded, permission-filtered, redacted Context Pack
   * for a single delegated task and records it in the Context Ledger (`context_packs`).
   */
  buildContextPack({ task, agentCard, upstreamTasks = [], extraNotes = [] }) {
    const budget = agentCard.context_budget || {
      max_input_tokens: 16000,
      max_input_bytes: 65536,
      max_artifact_count: 8,
    };

    const includedRefs = [];
    let totalRedactions = 0;

    // Collect eligible upstream & input artifact references (pass-by-reference, never full raw dump)
    const candidateArtifactIds = new Set();
    for (const ref of task.input_refs || []) {
      if (ref.ref_type === 'artifact' && ref.ref_id) {
        candidateArtifactIds.add(ref.ref_id);
      }
    }
    for (const up of upstreamTasks) {
      for (const artRef of up.output_artifact_refs || []) {
        if (artRef.artifact_id) {
          candidateArtifactIds.add(artRef.artifact_id);
        }
      }
    }

    for (const artId of candidateArtifactIds) {
      if (includedRefs.length >= budget.max_artifact_count) break;
      const meta = this.artifactStore.getMetadata(artId);
      if (!meta) continue;
      if (!this.artifactStore.canRead(meta, { actorId: agentCard.agent_id, actorTraceId: task.trace_id })) {
        this.permissionService.audit({
          traceId: task.trace_id,
          taskId: task.task_id,
          actorId: agentCard.agent_id,
          action: 'context.filter_artifact',
          resource: artId,
          decision: 'deny',
          reason: 'Filtered out artifact outside target agent permission scope',
        });
        continue;
      }

      // Include a short safe preview (<= 600 chars) + pointer; full content fetched via MCP artifact_read
      let excerpt = meta.summary || '';
      if (!excerpt && (meta.mime_type.startsWith('text/') || meta.mime_type.includes('json'))) {
        try {
          const { text } = this.artifactStore.readArtifact(artId, {
            actorId: agentCard.agent_id,
            actorTraceId: task.trace_id,
            taskId: task.task_id,
          });
          excerpt = text.slice(0, 600) + (text.length > 600 ? '\n...[FETCH_FULL_VIA_MCP_ARTIFACT_READ]' : '');
        } catch {
          excerpt = '[excerpt unavailable]';
        }
      }

      const red = this.permissionService.redactText({
        text: excerpt,
        traceId: task.trace_id,
        taskId: task.task_id,
        actorId: 'context_service',
      });
      totalRedactions += red.count;

      includedRefs.push({
        ref_type: 'artifact',
        artifact_id: meta.artifact_id,
        name: meta.name,
        kind: meta.kind,
        mime_type: meta.mime_type,
        byte_size: meta.byte_size,
        sha256: meta.sha256,
        producer_agent_id: meta.producer_agent_id,
        excerpt: red.text,
      });
    }

    // Assemble bounded structured summary text
    const summarySections = [
      `Goal: ${task.goal}`,
      `Skill: ${task.skill_id}`,
      `Acceptance Criteria:\n${(task.acceptance_criteria || []).map((c, i) => `  ${i + 1}. [${c.required ? 'REQUIRED' : 'OPTIONAL'}] ${c.description} (${c.check_type})`).join('\n')}`,
    ];

    if (upstreamTasks.length > 0) {
      summarySections.push(
        'Upstream Completed Tasks:\n' +
          upstreamTasks
            .map((u) => `  - ${u.task_id} (${u.assigned_agent_id}/${u.skill_id}): ${u.goal} -> artifacts=[${(u.output_artifact_refs || []).map((a) => a.artifact_id).join(', ')}]`)
            .join('\n')
      );
    }

    if (extraNotes.length > 0) {
      summarySections.push(`Additional Clarifications:\n${extraNotes.map((n) => `  - ${n}`).join('\n')}`);
    }

    let summaryText = summarySections.join('\n\n');
    const redSummary = this.permissionService.redactText({
      text: summaryText,
      traceId: task.trace_id,
      taskId: task.task_id,
      actorId: 'context_service',
    });
    summaryText = redSummary.text;
    totalRedactions += redSummary.count;

    // Smart deterministic condensation when over byte/token budget (preserves headings, bullets, paths, newest lines)
    const maxBytes = Math.min(budget.max_input_bytes, budget.max_input_tokens * 3);
    const refsJson = JSON.stringify(includedRefs);
    const availableForSummary = Math.max(512, maxBytes - Buffer.byteLength(refsJson, 'utf8'));
    const origBytes = Buffer.byteLength(summaryText, 'utf8');
    if (origBytes > availableForSummary) {
      summaryText = this.condenseStructuredText(summaryText, availableForSummary, origBytes);
    }

    const payloadObj = {
      summary_text: summaryText,
      included_refs: includedRefs,
      input_payload: task.input_payload || null,
    };
    const serialized = JSON.stringify(payloadObj);
    const byteSize = Buffer.byteLength(serialized, 'utf8');
    const estimatedTokens = estimateTokens(byteSize);
    const contentSha = sha256Text(serialized);
    const contextPackId = newId('ctx');
    const createdAt = nowIso();

    this.db.inTransaction(() => {
      this.db.prepare(`
        INSERT INTO context_packs (
          context_pack_id, trace_id, target_task_id, target_agent_id,
          summary_text, included_refs_json, redaction_count, byte_size,
          estimated_tokens, content_sha256, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        contextPackId,
        task.trace_id,
        task.task_id,
        agentCard.agent_id,
        summaryText,
        refsJson,
        totalRedactions,
        byteSize,
        estimatedTokens,
        contentSha,
        createdAt
      );

      this.eventBus.emit({
        traceId: task.trace_id,
        taskId: task.task_id,
        eventType: 'context.packed',
        actorType: 'orchestrator',
        actorId: 'context_service',
        payload: {
          context_pack_id: contextPackId,
          target_agent_id: agentCard.agent_id,
          artifact_ref_count: includedRefs.length,
          byte_size: byteSize,
          estimated_tokens: estimatedTokens,
          redaction_count: totalRedactions,
        },
      });
    });

    return {
      context_pack_id: contextPackId,
      trace_id: task.trace_id,
      target_task_id: task.task_id,
      target_agent_id: agentCard.agent_id,
      summary_text: summaryText,
      included_refs: includedRefs,
      input_payload: task.input_payload || null,
      redaction_count: totalRedactions,
      byte_size: byteSize,
      estimated_tokens: estimatedTokens,
      content_sha256: contentSha,
      created_at: createdAt,
    };
  }

  condenseStructuredText(text, maxBytes, origBytes) {
    const lines = String(text).split(/\r?\n/);
    const highSignal = [];
    const regular = [];
    for (let i = 0; i < lines.length; i += 1) {
      const l = lines[i];
      const isKey =
        i < 4 ||
        i >= lines.length - 6 ||
        /^(#|Goal:|Skill:|Acceptance|Upstream|【|-\s|\d+\.\s|Error|ERROR|SHA|art_|tsk_)/i.test(l.trim());
      if (isKey) highSignal.push(l);
      else regular.push(l);
    }
    const marker = `\n...[CONDENSED_BY_CONTEXT_BUDGET: ${origBytes}B -> <=${maxBytes}B]...\n`;
    const budgetForContent = Math.max(256, maxBytes - Buffer.byteLength(marker, 'utf8'));
    let out = highSignal.join('\n');
    if (Buffer.byteLength(out, 'utf8') > budgetForContent) {
      const headBudget = Math.floor(budgetForContent * 0.6);
      const tailBudget = budgetForContent - headBudget;
      const buf = Buffer.from(out, 'utf8');
      return `${buf.subarray(0, headBudget).toString('utf8')}${marker}${buf.subarray(buf.length - tailBudget).toString('utf8')}`;
    }
    return `${out}${marker}`;
  }

  getContextPack(contextPackId) {
    const row = this.db.prepare('SELECT * FROM context_packs WHERE context_pack_id = ?').get(contextPackId);
    if (!row) return null;
    return {
      ...row,
      included_refs: safeJsonParse(row.included_refs_json, []),
    };
  }
}
