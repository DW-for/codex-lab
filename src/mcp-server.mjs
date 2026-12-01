#!/usr/bin/env node
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  appendExperimentJournal,
  computePlanSummary,
  generateId,
  listJobs,
  listPlans,
  loadConfig,
  readJob,
  readJobEvents,
  readPlan,
  saveConfig,
  savePlan,
  validateAuthorizedDir,
  PLUGIN_NAME,
  PLUGIN_VERSION,
} from './store.mjs';
import { cancelCodexJob, getHealthInfo, handoffCodexJob, startCodexJob } from './runner.mjs';
import { clearProviderCooldown } from './providers.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WAIT_SCRIPT_PATH = path.join(__dirname, 'wait-job.mjs').replace(/\\/g, '/');

function buildWaitCommand(jobId) {
  const cfg = loadConfig();
  const staleMin = Math.max(0, Number(cfg.staleWarnMin ?? 30));
  const staleFlag = staleMin > 0 ? ` --stale-warn ${staleMin}m` : '';
  return `node "${WAIT_SCRIPT_PATH}" ${jobId} --timeout 21600${staleFlag}`;
}

const TOOLS = [
  {
    name: 'codex_start',
    description:
      'Start an asynchronous Codex CLI job hosted safely inside the persistent MCP server. Supports automatic same-model provider failover (prefers Account A, instantly switches to fallback relay Provider B on capacity/quota limits without changing the model), strict local authorized directory boundaries (workspace-write / read-only), remote SSH/tmux experiments, token tracking, and plot artifact discovery.',
    inputSchema: {
      type: 'object',
      properties: {
        mode: {
          type: 'string',
          enum: ['execute', 'review', 'plot', 'paper_review'],
          description:
            'execute = run experiment/code task (writable within cwd/add_dirs + remote SSH); review = read-only independent code/analysis audit; plot = publication figure generation (writable, auto-previews generated images); paper_review = read-only blind peer review.',
        },
        title: {
          type: 'string',
          description: 'Short human-readable task title shown in the Codex Lab sidebar monitor.',
        },
        prompt: {
          type: 'string',
          description: 'Complete self-contained task instructions for Codex.',
        },
        cwd: {
          type: 'string',
          description: 'REQUIRED. Explicit local project directory authorized by Antigravity. Codex cannot write outside cwd + add_dirs.',
        },
        add_dirs: {
          type: 'array',
          items: { type: 'string' },
          description: 'Optional extra local directories explicitly authorized for writing (ignored in read-only modes).',
        },
        remote_target: {
          type: 'string',
          description: 'Optional rented remote server target description (e.g. "ssh -p 12345 root@your-gpu-server.example.com, workdir /root/exp1"). Long runs automatically enforce tmux/nohup anti-disconnect.',
        },
        plan_id: {
          type: 'string',
          description: 'Optional experiment plan ID to link this job to.',
        },
        step_id: {
          type: 'string',
          description: 'Optional experiment step ID (e.g. "E1") inside plan_id. Status auto-syncs to the plan and sidebar.',
        },
        model: {
          type: 'string',
          description: 'Optional Codex model override (omit to use live ~/.codex/config.toml model; locked identically across A->B provider failover).',
        },
        effort: {
          type: 'string',
          enum: ['inherit', 'low', 'medium', 'high', 'xhigh', 'ultra', 'max'],
          description: 'Optional reasoning effort (default: inherit from ~/.codex/config.toml or codex-lab settings).',
        },
        provider: {
          type: 'string',
          description: 'Optional provider override ("auto" = default priority A->B failover; or specify a cc-switch provider name/id such as "OpenAI Official" or a configured relay provider).',
        },
        sandbox: {
          type: 'string',
          enum: ['workspace-write', 'read-only', 'remote-ssh'],
          description: 'Default workspace-write (OS sandbox confined to cwd/add_dirs with network enabled) or read-only for audits. Use remote-ssh only if Windows elevated sandbox blocks ~/.ssh key ACLs.',
        },
      },
      required: ['mode', 'prompt', 'cwd'],
    },
  },
  {
    name: 'codex_continue',
    description:
      'Resume an existing Codex session (after a BLOCKED report or follow-up adjustment) on the same provider with Antigravity Brain decision or delta instructions. Returns immediately with linked job_id and wait_command.',
    inputSchema: {
      type: 'object',
      properties: {
        job_id: {
          type: 'string',
          description: 'Previous Codex Lab job_id whose Codex session should be continued.',
        },
        prompt: {
          type: 'string',
          description: 'Antigravity Brain decision or follow-up instructions for Codex.',
        },
        title: {
          type: 'string',
          description: 'Optional short title for this continued turn.',
        },
        model: { type: 'string' },
        effort: {
          type: 'string',
          enum: ['inherit', 'low', 'medium', 'high', 'xhigh', 'ultra', 'max'],
        },
        sandbox: {
          type: 'string',
          enum: ['workspace-write', 'read-only', 'remote-ssh'],
        },
      },
      required: ['job_id', 'prompt'],
    },
  },
  {
    name: 'codex_handoff',
    description:
      'Seamlessly hand off an interrupted, failed, blocked, or canceled job to a different provider and/or a temporary alternative model (e.g. gpt-6.2-astra) without changing global default settings. Automatically packs all executed commands, touched files, and progress notes into a continuation ledger so Codex finishes the remaining work without redoing completed steps.',
    inputSchema: {
      type: 'object',
      properties: {
        job_id: {
          type: 'string',
          description: 'Interrupted/failed/blocked/canceled job_id to continue from.',
        },
        provider: {
          type: 'string',
          description: 'Optional target provider ("auto" = follow A->B priority/quota routing, or a specific cc-switch provider name/id).',
        },
        model: {
          type: 'string',
          description: 'Optional temporary model override for this handoff only (omit to keep the exact same model as the interrupted job).',
        },
        effort: {
          type: 'string',
          enum: ['inherit', 'low', 'medium', 'high', 'xhigh', 'ultra', 'max'],
        },
        extra_instructions: {
          type: 'string',
          description: 'Optional extra guidance from Antigravity Brain or the user for resuming unfinished work.',
        },
        title: { type: 'string' },
      },
      required: ['job_id'],
    },
  },
  {
    name: 'codex_status',
    description:
      'Check status, provider failover history, token usage, artifacts, and result of a specific Codex job (pass job_id) or list recent jobs (pass plan_id / workspace / limit).',
    inputSchema: {
      type: 'object',
      properties: {
        job_id: { type: 'string', description: 'Specific job ID to inspect in full detail.' },
        plan_id: { type: 'string', description: 'Filter list by experiment plan ID.' },
        workspace: { type: 'string', description: 'Optional local workspace path filter.' },
        limit: { type: 'integer', description: 'Max jobs to return when listing (default 15).' },
      },
    },
  },
  {
    name: 'codex_log',
    description: 'Read recent live events (provider failovers, commands executed, outputs, reasoning, errors) of a Codex job.',
    inputSchema: {
      type: 'object',
      properties: {
        job_id: { type: 'string', description: 'Job ID to read events from.' },
        tail_lines: { type: 'integer', description: 'Number of latest events to return (default 40).' },
      },
      required: ['job_id'],
    },
  },
  {
    name: 'codex_cancel',
    description: 'Terminate a currently running Codex job.',
    inputSchema: {
      type: 'object',
      properties: {
        job_id: { type: 'string', description: 'Running job ID to cancel.' },
      },
      required: ['job_id'],
    },
  },
  {
    name: 'plan_create',
    description:
      'Create a structured multi-hour experiment plan tracked in the Codex Lab sidebar and optionally synced to EXPERIMENT_STATUS.md inside the authorized workspace.',
    inputSchema: {
      type: 'object',
      properties: {
        title: { type: 'string', description: 'Experiment plan title.' },
        workspace: { type: 'string', description: 'Authorized local workspace directory.' },
        goal: { type: 'string', description: 'Research objective and success criteria.' },
        remote_target: { type: 'string', description: 'Optional rented GPU server details.' },
        write_workspace_docs: {
          type: 'boolean',
          description: 'If true (default), auto-sync EXPERIMENT_STATUS.md and DECISIONS_NEEDED.md in workspace.',
        },
        steps: {
          type: 'array',
          description: 'Ordered list of experiment steps.',
          items: {
            type: 'object',
            properties: {
              id: { type: 'string', description: 'Short step ID like E1, E2, E3.' },
              title: { type: 'string', description: 'Step title.' },
              instructions: { type: 'string', description: 'Detailed execution steps.' },
              acceptance: { type: 'string', description: 'Objective completion/metric criteria.' },
              red_lines: { type: 'string', description: 'Things Codex must NOT alter without Brain approval.' },
              depends_on: {
                type: 'array',
                items: { type: 'string' },
                description: 'Step IDs that must finish before this step.',
              },
            },
            required: ['id', 'title'],
          },
        },
      },
      required: ['title', 'workspace', 'steps'],
    },
  },
  {
    name: 'plan_add_steps',
    description:
      'Dynamically append or insert new diagnostic/follow-up experiment steps into an existing plan without resetting completed steps. Auto-syncs EXPERIMENT_STATUS.md and sidebar.',
    inputSchema: {
      type: 'object',
      properties: {
        plan_id: { type: 'string', description: 'Existing experiment plan ID.' },
        insert_after: {
          type: 'string',
          description: 'Optional existing step ID after which to insert the new steps (appends to the end if omitted).',
        },
        steps: {
          type: 'array',
          description: 'One or more new steps to add.',
          items: {
            type: 'object',
            properties: {
              id: { type: 'string', description: 'Unique step ID such as E2b or E5.' },
              title: { type: 'string', description: 'Step title.' },
              instructions: { type: 'string', description: 'Detailed execution instructions.' },
              acceptance: { type: 'string', description: 'Objective completion criteria.' },
              red_lines: { type: 'string', description: 'Things Codex must NOT alter.' },
              depends_on: {
                type: 'array',
                items: { type: 'string' },
                description: 'Step IDs that must finish before this step.',
              },
            },
            required: ['id', 'title'],
          },
        },
      },
      required: ['plan_id', 'steps'],
    },
  },
  {
    name: 'plan_update_step',
    description:
      'Update an experiment step state (e.g. mark done with metrics, record Brain decision, or mark skipped_human with human_question & human_options when neither Codex nor Antigravity can decide).',
    inputSchema: {
      type: 'object',
      properties: {
        plan_id: { type: 'string' },
        step_id: { type: 'string' },
        status: {
          type: 'string',
          enum: ['pending', 'running', 'monitoring', 'done', 'blocked', 'skipped_human', 'failed'],
        },
        job_id: { type: 'string' },
        metrics: { type: 'string', description: 'Observed quantitative metrics or artifact summary.' },
        decision_note: { type: 'string', description: 'Antigravity Brain decision or status note.' },
        next_check_at: { type: 'string', description: 'Optional ISO timestamp for the next scheduled check-in when status=monitoring.' },
        estimated_min: { type: 'integer', description: 'Optional estimated remaining minutes for a detached long remote run.' },
        human_question: {
          type: 'string',
          description: 'Question deferred to the human when status=skipped_human.',
        },
        human_options: {
          type: 'array',
          items: { type: 'string' },
          description: 'Candidate choices presented to the human when status=skipped_human.',
        },
      },
      required: ['plan_id', 'step_id', 'status'],
    },
  },
  {
    name: 'plan_get',
    description:
      'Inspect an experiment plan (or list all plans if plan_id is omitted), including next runnable steps (auto-skipping steps blocked by skipped_human/failed dependencies) and pending human decisions.',
    inputSchema: {
      type: 'object',
      properties: {
        plan_id: { type: 'string', description: 'Plan ID to inspect (omit to list recent plans).' },
        workspace: { type: 'string', description: 'Optional workspace filter when listing plans.' },
      },
    },
  },
  {
    name: 'codex_health',
    description:
      'Run environment preflight (Codex CLI, Windows sandbox service, SSH/keys, optional workspace writability), inspect live cc-switch provider routing & cooldowns, optionally reset provider cooldowns, or update codex-lab config (failoverEnabled, primaryProviderId, fallbackProviderIds, capacityCooldownMin, quotaCooldownMin, defaultModel, defaultEffort, reviewEffort, defaultSandbox).',
    inputSchema: {
      type: 'object',
      properties: {
        workspace: {
          type: 'string',
          description: 'Optional local workspace directory to run write-access & sandbox preflight check against.',
        },
        reset_cooldown: {
          type: 'boolean',
          description: 'If true, immediately clears all active provider cooldowns so Account A is retried first on the next task.',
        },
        update_config: {
          type: 'object',
          description: 'Optional config patch (failoverEnabled, primaryProviderId, fallbackProviderIds, capacityCooldownMin, quotaCooldownMin, defaultModel, defaultEffort, reviewEffort, defaultSandbox, codexBin).',
        },
      },
    },
  },
];

function okText(obj) {
  return {
    content: [{ type: 'text', text: typeof obj === 'string' ? obj : JSON.stringify(obj, null, 2) }],
  };
}

function errText(msg) {
  return {
    isError: true,
    content: [{ type: 'text', text: String(msg) }],
  };
}

function handleToolCall(name, args = {}) {
  try {
    if (name === 'codex_start') {
      const job = startCodexJob({
        mode: args.mode,
        title: args.title,
        prompt: args.prompt,
        cwd: args.cwd,
        addDirs: args.add_dirs || [],
        remoteTarget: args.remote_target || '',
        planId: args.plan_id || null,
        stepId: args.step_id || null,
        model: args.model || '',
        effort: args.effort || '',
        provider: args.provider || '',
        sandbox: args.sandbox || '',
      });
      return okText({
        job_id: job.job_id,
        status: job.status,
        mode: job.mode,
        sandbox: job.sandbox,
        cwd: job.cwd,
        add_dirs: job.add_dirs,
        remote_target: job.remote_target || null,
        model: job.model,
        effort: job.effort,
        provider: job.provider_name,
        provider_chain: job.provider_chain,
        skipped_primary: job.skipped_primary || null,
        wait_command: buildWaitCommand(job.job_id),
        hint: 'Run wait_command via run_command (WaitMsBeforeAsync: 500) and end your turn to wake up automatically with zero polling when Codex finishes or hits BLOCKED.',
      });
    }

    if (name === 'codex_continue') {
      const job = startCodexJob({
        resumeFromJobId: args.job_id,
        prompt: args.prompt,
        title: args.title || '',
        model: args.model || '',
        effort: args.effort || '',
        sandbox: args.sandbox || '',
      });
      return okText({
        job_id: job.job_id,
        parent_job_id: job.parent_job_id,
        session_id: job.session_id,
        provider: job.provider_name,
        model: job.model,
        status: job.status,
        wait_command: buildWaitCommand(job.job_id),
      });
    }

    if (name === 'codex_handoff') {
      const job = handoffCodexJob({
        jobId: args.job_id,
        provider: args.provider || 'auto',
        model: args.model || '',
        effort: args.effort || '',
        extraInstructions: args.extra_instructions || '',
        title: args.title || '',
      });
      return okText({
        job_id: job.job_id,
        handoff_from_job_id: job.handoff_from_job_id,
        provider: job.provider_name,
        provider_chain: job.provider_chain,
        model: job.model,
        status: job.status,
        wait_command: buildWaitCommand(job.job_id),
      });
    }

    if (name === 'codex_status') {
      if (args.job_id) {
        const job = readJob(args.job_id);
        if (!job) return errText(`Job not found: ${args.job_id}`);
        const elapsedSec = job.status === 'running'
          ? Math.max(0, Math.round((Date.now() - Date.parse(job.started_at)) / 1000))
          : job.duration_sec;
        const staleSec = job.status === 'running'
          ? Math.max(0, Math.round((Date.now() - Date.parse(job.last_event_at || job.updated_at || job.started_at)) / 1000))
          : 0;
        return okText({
          ...job,
          elapsed_sec: elapsedSec,
          stale_sec: staleSec,
          result_text: job.result_text && job.result_text.length > 10000
            ? `...(truncated)...\n` + job.result_text.slice(-10000)
            : job.result_text,
          wait_command: job.status === 'running' ? buildWaitCommand(job.job_id) : null,
        });
      }
      const jobs = listJobs({
        workspace: args.workspace || null,
        planId: args.plan_id || null,
        limit: args.limit || 15,
      }).map(j => ({
        job_id: j.job_id,
        title: j.title,
        mode: j.mode,
        status: j.status,
        provider: j.provider_name || null,
        model: j.model,
        failovers: (j.failover_history || []).length,
        sandbox: j.sandbox,
        cwd: j.cwd,
        remote_target: j.remote_target || null,
        remote_sessions: j.remote_sessions || [],
        remote_exit_file: j.remote_exit_file || null,
        estimated_min: j.estimated_min || null,
        check_after_min: j.check_after_min || null,
        next_check_at: j.next_check_at || null,
        plan_id: j.plan_id,
        step_id: j.step_id,
        elapsed_sec: j.status === 'running'
          ? Math.max(0, Math.round((Date.now() - Date.parse(j.started_at)) / 1000))
          : j.duration_sec,
        stale_sec: j.status === 'running'
          ? Math.max(0, Math.round((Date.now() - Date.parse(j.last_event_at || j.updated_at || j.started_at)) / 1000))
          : 0,
        commands: j.command_count || 0,
        usage: j.usage || null,
        artifacts_count: (j.artifacts || []).length,
        local_changes_count: (j.local_changes || []).length,
        last_activity: j.last_activity,
        started_at: j.started_at,
      }));
      return okText({ count: jobs.length, jobs });
    }

    if (name === 'codex_log') {
      const job = readJob(args.job_id);
      if (!job) return errText(`Job not found: ${args.job_id}`);
      const events = readJobEvents(args.job_id, args.tail_lines || 40);
      const staleSec = job.status === 'running'
        ? Math.max(0, Math.round((Date.now() - Date.parse(job.last_event_at || job.updated_at || job.started_at)) / 1000))
        : 0;
      return okText({
        job_id: job.job_id,
        status: job.status,
        provider: job.provider_name || null,
        model: job.model,
        stale_sec: staleSec,
        remote_sessions: job.remote_sessions || [],
        failover_history: job.failover_history || [],
        last_activity: job.last_activity,
        events,
      });
    }

    if (name === 'codex_cancel') {
      const res = cancelCodexJob(args.job_id);
      return okText({
        job_id: args.job_id,
        canceled: res.canceled,
        status: res.job?.status,
        reason: res.reason || null,
      });
    }

    if (name === 'plan_create') {
      const canonWs = validateAuthorizedDir(args.workspace, 'workspace');
      const planId = generateId('plan');
      const now = new Date().toISOString();
      const steps = (args.steps || []).map((s, idx) => ({
        id: String(s.id || `E${idx + 1}`),
        title: String(s.title || `Step ${idx + 1}`),
        instructions: String(s.instructions || ''),
        acceptance: String(s.acceptance || ''),
        red_lines: String(s.red_lines || ''),
        depends_on: Array.isArray(s.depends_on) ? s.depends_on.map(String) : [],
        status: 'pending',
        job_id: null,
        remote_sessions: [],
        metrics: '',
        decision_note: '',
        human_question: '',
        human_options: [],
        updated_at: now,
      }));

      const plan = {
        plan_id: planId,
        title: String(args.title || 'Experiment Plan'),
        workspace: canonWs,
        goal: String(args.goal || ''),
        remote_target: String(args.remote_target || ''),
        write_workspace_docs: args.write_workspace_docs !== false,
        created_at: now,
        updated_at: now,
        steps,
      };
      savePlan(plan);
      const summary = computePlanSummary(plan);
      return okText({
        plan_id: plan.plan_id,
        workspace: plan.workspace,
        counts: summary.counts,
        next_runnable: summary.nextRunnable,
        workspace_doc: plan.write_workspace_docs ? path.join(plan.workspace, 'EXPERIMENT_STATUS.md') : null,
      });
    }

    if (name === 'plan_add_steps') {
      const plan = readPlan(args.plan_id);
      if (!plan) return errText(`Plan not found: ${args.plan_id}`);
      const incoming = Array.isArray(args.steps) ? args.steps : [];
      if (incoming.length === 0) return errText('steps must be a non-empty array.');

      const existingIds = new Set((plan.steps || []).map(s => s.id));
      const now = new Date().toISOString();
      const newSteps = [];
      for (const s of incoming) {
        const sid = String(s.id || '').trim();
        if (!sid) return errText('Every added step must have a non-empty id.');
        if (existingIds.has(sid)) return errText(`Step id "${sid}" already exists in plan ${plan.plan_id}.`);
        existingIds.add(sid);
        newSteps.push({
          id: sid,
          title: String(s.title || sid),
          instructions: String(s.instructions || ''),
          acceptance: String(s.acceptance || ''),
          red_lines: String(s.red_lines || ''),
          depends_on: Array.isArray(s.depends_on) ? s.depends_on.map(String) : [],
          status: 'pending',
          job_id: null,
          remote_sessions: [],
          metrics: '',
          decision_note: '',
          human_question: '',
          human_options: [],
          updated_at: now,
        });
      }

      if (args.insert_after) {
        const idx = (plan.steps || []).findIndex(s => s.id === args.insert_after);
        if (idx >= 0) {
          plan.steps.splice(idx + 1, 0, ...newSteps);
        } else {
          plan.steps.push(...newSteps);
        }
      } else {
        plan.steps.push(...newSteps);
      }

      savePlan(plan);
      const summary = computePlanSummary(plan);
      return okText({
        plan_id: plan.plan_id,
        added_step_ids: newSteps.map(s => s.id),
        counts: summary.counts,
        next_runnable: summary.nextRunnable,
      });
    }

    if (name === 'plan_update_step') {
      const plan = readPlan(args.plan_id);
      if (!plan) return errText(`Plan not found: ${args.plan_id}`);
      const step = (plan.steps || []).find(s => s.id === args.step_id);
      if (!step) return errText(`Step ${args.step_id} not found in plan ${args.plan_id}`);

      step.status = args.status;
      if (args.job_id !== undefined) step.job_id = args.job_id;
      if (args.metrics !== undefined) step.metrics = String(args.metrics);
      if (args.decision_note !== undefined) step.decision_note = String(args.decision_note);
      if (args.next_check_at !== undefined) step.next_check_at = args.next_check_at ? String(args.next_check_at) : null;
      if (args.estimated_min !== undefined) step.estimated_min = args.estimated_min ? Number(args.estimated_min) : null;
      if (args.human_question !== undefined) step.human_question = String(args.human_question);
      if (Array.isArray(args.human_options)) step.human_options = args.human_options.map(String);
      step.updated_at = new Date().toISOString();

      savePlan(plan);
      if (['done', 'skipped_human', 'failed', 'blocked'].includes(step.status) || args.decision_note) {
        const linkedJob = step.job_id ? readJob(step.job_id) : null;
        appendExperimentJournal(plan, step, { job: linkedJob });
      }
      const summary = computePlanSummary(plan);
      return okText({
        plan_id: plan.plan_id,
        step_id: step.id,
        status: step.status,
        counts: summary.counts,
        next_runnable: summary.nextRunnable,
        blocked_by_dependency: summary.blockedByDep,
        pending_human_decisions: summary.pendingHumanDecisions.length,
      });
    }

    if (name === 'plan_get') {
      if (args.plan_id) {
        const plan = readPlan(args.plan_id);
        if (!plan) return errText(`Plan not found: ${args.plan_id}`);
        return okText({ plan, ...computePlanSummary(plan) });
      }
      const plans = listPlans({ workspace: args.workspace || null, limit: 15 }).map(p => ({
        plan_id: p.plan_id,
        title: p.title,
        workspace: p.workspace,
        remote_target: p.remote_target || null,
        updated_at: p.updated_at,
        ...computePlanSummary(p),
      }));
      return okText({ count: plans.length, plans });
    }

    if (name === 'codex_health') {
      if (args.reset_cooldown) {
        clearProviderCooldown(null);
      }
      if (args.update_config && typeof args.update_config === 'object') {
        const allowed = [
          'codexBin',
          'defaultModel',
          'defaultEffort',
          'reviewEffort',
          'defaultSandbox',
          'disableDesktopMcps',
          'networkAccessInSandbox',
          'failoverEnabled',
          'midTaskFailoverEnabled',
          'primaryProviderId',
          'fallbackProviderIds',
          'capacityCooldownMin',
          'quotaCooldownMin',
          'quotaReservePrimaryPct',
          'quotaReserveWeeklyPct',
          'autoFallbackModelOnExhausted',
          'fallbackModel',
          'fallbackModels',
          'staleWarnMin',
          'enableLocalChangeAudit',
          'proxyUrl',
          'proxyBypass',
          'proxyOnlyForOfficial',
          'proxyForceHttp1',
          'updateRepo',
          'autoCheckUpdates',
          'detachLongRemoteRuns',
          'detachThresholdMin',
        ];
        const patch = {};
        for (const k of allowed) {
          if (Object.prototype.hasOwnProperty.call(args.update_config, k)) patch[k] = args.update_config[k];
        }
        saveConfig(patch);
      }
      return okText({
        plugin: PLUGIN_NAME,
        version: PLUGIN_VERSION,
        ...getHealthInfo({ workspace: args.workspace || '' }),
        config: loadConfig(),
        wait_script: WAIT_SCRIPT_PATH,
      });
    }

    return errText(`Unknown tool: ${name}`);
  } catch (err) {
    return errText(err?.message || String(err));
  }
}

// --- JSON-RPC 2.0 MCP Stdio Transport (supports both NDJSON and Content-Length framing) ---

let detectedContentLength = false;

function writeMessage(msg) {
  const json = JSON.stringify(msg);
  if (detectedContentLength) {
    const byteLen = Buffer.byteLength(json, 'utf8');
    process.stdout.write(`Content-Length: ${byteLen}\r\n\r\n${json}`);
  } else {
    process.stdout.write(json + '\n');
  }
}

function handleRpcMessage(msg) {
  if (!msg || typeof msg !== 'object') return;
  const { id, method, params } = msg;

  if (id === undefined || id === null) return;

  if (method === 'initialize') {
    const clientVersion = params?.protocolVersion || '2024-11-05';
    writeMessage({
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion: clientVersion,
        capabilities: { tools: {} },
        serverInfo: { name: PLUGIN_NAME, version: PLUGIN_VERSION },
      },
    });
    return;
  }

  if (method === 'ping') {
    writeMessage({ jsonrpc: '2.0', id, result: {} });
    return;
  }

  if (method === 'tools/list') {
    writeMessage({ jsonrpc: '2.0', id, result: { tools: TOOLS } });
    return;
  }

  if (method === 'resources/list') {
    writeMessage({ jsonrpc: '2.0', id, result: { resources: [] } });
    return;
  }

  if (method === 'resources/templates/list') {
    writeMessage({ jsonrpc: '2.0', id, result: { resourceTemplates: [] } });
    return;
  }

  if (method === 'prompts/list') {
    writeMessage({ jsonrpc: '2.0', id, result: { prompts: [] } });
    return;
  }

  if (method === 'tools/call') {
    const result = handleToolCall(params?.name, params?.arguments || {});
    writeMessage({ jsonrpc: '2.0', id, result });
    return;
  }

  writeMessage({
    jsonrpc: '2.0',
    id,
    error: { code: -32601, message: `Method not found: ${method}` },
  });
}

let rawBuf = Buffer.alloc(0);

function processBuffer() {
  while (rawBuf.length > 0) {
    let start = 0;
    while (start < rawBuf.length && (rawBuf[start] === 0x0d || rawBuf[start] === 0x0a)) start += 1;
    if (start > 0) rawBuf = rawBuf.subarray(start);
    if (rawBuf.length === 0) break;

    const headSample = rawBuf.subarray(0, Math.min(32, rawBuf.length)).toString('ascii');
    if (/^Content-Length:/i.test(headSample)) {
      detectedContentLength = true;
      const sepIdx = rawBuf.indexOf('\r\n\r\n');
      const altSepIdx = sepIdx >= 0 ? sepIdx : rawBuf.indexOf('\n\n');
      if (altSepIdx < 0) break;
      const sepLen = sepIdx >= 0 ? 4 : 2;
      const headerText = rawBuf.subarray(0, altSepIdx).toString('ascii');
      const m = /Content-Length:\s*(\d+)/i.exec(headerText);
      if (!m) {
        rawBuf = rawBuf.subarray(altSepIdx + sepLen);
        continue;
      }
      const len = Number(m[1]);
      const bodyStart = altSepIdx + sepLen;
      if (rawBuf.length < bodyStart + len) break;
      const bodyStr = rawBuf.subarray(bodyStart, bodyStart + len).toString('utf8');
      rawBuf = rawBuf.subarray(bodyStart + len);
      try {
        handleRpcMessage(JSON.parse(bodyStr));
      } catch { /* ignore */ }
    } else {
      const nlIdx = rawBuf.indexOf(0x0a);
      if (nlIdx < 0) break;
      const lineStr = rawBuf.subarray(0, nlIdx).toString('utf8').trim();
      rawBuf = rawBuf.subarray(nlIdx + 1);
      if (!lineStr) continue;
      try {
        handleRpcMessage(JSON.parse(lineStr));
      } catch { /* ignore */ }
    }
  }
}

process.stdin.on('data', (chunk) => {
  rawBuf = Buffer.concat([rawBuf, Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)]);
  processBuffer();
});

process.stdin.on('end', () => {
  process.exit(0);
});

process.on('SIGINT', () => process.exit(0));
process.on('SIGTERM', () => process.exit(0));
