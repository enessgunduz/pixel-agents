/**
 * Team chat: talk to the start Directory's team from the office itself.
 *
 * One Claude session runs headless in the server's start Directory (so it gets
 * that Directory's `agent` setting and sub-agents) and speaks stream-json over
 * its pipes. What it and its sub-agents say becomes chat entries; every tool
 * call Claude would ask about becomes an approval entry the user answers in the
 * office. Nothing is approved on the user's behalf except the calls listed in
 * `autoAllowed`, none of which change an account.
 */

import type { ChildProcessWithoutNullStreams } from 'child_process';
import { spawn } from 'child_process';
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';

import { isRecord } from '../../core/src/isRecord.js';
import type { ChatEntry } from '../../core/src/messages.js';
import type { HookProvider } from '../../core/src/provider.js';
import { MAX_CHAT_ENTRIES, MAX_CHAT_STDERR_CHARS } from './constants.js';
import { isRosterAgent, rosterNames } from './roster.js';
import { inheritedEnv } from './terminal/terminalEnv.js';

type Json = Record<string, unknown>;

/** The Orphex MCP server, as the plugin or a claude.ai connector names it. */
const ORPHEX_TOOL = /^mcp__(?:plugin_orphex-team_orphex|claude_ai_Orphex)__(\w+)$/;
const ORPHEX_READS: ReadonlySet<string> = new Set([
  'capability_search',
  'capability_describe',
  'run_read',
  'run_read_chart',
  'pending_actions',
  'skill_catalog',
  'skill_read',
  'workspace_connect_link',
]);
const ORPHEX_WRITES = ['action_propose', 'action_confirm', 'action_decide'];
/** Asked about even when the user's own settings allow them. */
const ALWAYS_ASK = ['mcp__plugin_orphex-team_orphex__', 'mcp__claude_ai_Orphex__'].flatMap(
  (prefix) => ORPHEX_WRITES.map((tool) => prefix + tool),
);

/** Left out of an approval card: secrets and call plumbing, never the change. */
const UNREADABLE_KEYS: ReadonlySet<string> = new Set([
  'confirm_token',
  'confirmation_ref',
  'contract_ref',
  'catalog_revision',
]);

const OFFICE_PROMPT = `The user talks to you from the Pixel Agents office in their browser, not from a terminal.
- Every account change you confirm shows the user a card with its preview and Approve / Decline buttons. When the user asked for a change to be made, that card is their approval: call the confirm tool without asking for a yes in text first. When they only asked for advice, describe the change and let them ask for it.
- Dialog commands such as /mcp do not work here. If Orphex needs a sign-in, run \`claude mcp login plugin:orphex-team:orphex\` with Bash (it opens the user's browser), then ask them to press "New chat".
- New or removed agents load by themselves: never tell the user to start a new session.`;

/** A sub-agent definition holding only a name and a description. Any other key
 *  (hooks, permissionMode, tools, …) could widen what it may do, so it asks. */
const PLAIN_DEFINITION = /^---\nname: [\w-]+\ndescription: [^\n]+\n---\n/;

export interface TeamChatDeps {
  cwd: string;
  provider: Pick<HookProvider, 'isInheritedSessionEnv'>;
  broadcast: (message: Record<string, unknown>) => void;
  /** Injected by tests. */
  spawnClaude?: (args: string[]) => ChildProcessWithoutNullStreams;
}

export class TeamChat {
  private entries: ChatEntry[] = [];
  private child: ChildProcessWithoutNullStreams | null = null;
  private sessionId: string | null = null;
  private turnActive = false;
  /** The user pressed Stop: the turn's error result is that, not a failure. */
  private stopping = false;
  private stderr = '';
  /** The roster the running session loaded: a changed one needs a new process. */
  private loadedRoster = '';
  /** Approval entry id → the tool input Claude is waiting to run. */
  private readonly pending = new Map<string, Json>();
  /** Sub-agent task id → its current run's entry. */
  private readonly runs = new Map<string, ChatEntry>();
  /** The spawn call's tool id → task id (a continued sub-agent keeps the first). */
  private readonly taskOfSpawn = new Map<string, string>();
  /** Orphex capability id → how its write runs, as Orphex itself described it. */
  private readonly writeProtocols = new Map<string, string>();
  /** Propose call's tool id → its input, until its preview comes back. */
  private readonly proposeInputs = new Map<string, Json>();
  /** Every preview seen: what a later confirm would execute. */
  private readonly previews: { input: Json; result: string }[] = [];

  constructor(private readonly deps: TeamChatDeps) {}

  snapshot() {
    return { type: 'teamChat', entries: this.entries, busy: this.busy() } as const;
  }

  send(text: string): void {
    const trimmed = text.trim();
    if (!trimmed) return;
    this.put({ id: crypto.randomUUID(), kind: 'user', text: trimmed });
    this.turnActive = true;
    this.write({ type: 'user', message: { role: 'user', content: trimmed } });
    this.announceBusy();
  }

  answer(id: string, approve: boolean): void {
    const input = this.pending.get(id);
    const entry = this.entries.find((e) => e.id === id);
    if (!input || !entry) return;
    this.pending.delete(id);
    this.respond(id, input, approve);
    this.put({ ...entry, status: approve ? 'approved' : 'denied' });
  }

  /** Interrupt the current turn, keeping the conversation. */
  stop(): void {
    if (!this.child) return;
    this.stopping = true;
    for (const id of [...this.pending.keys()]) this.answer(id, false);
    this.write({
      type: 'control_request',
      request_id: crypto.randomUUID(),
      request: { subtype: 'interrupt' },
    });
  }

  /** Forget the conversation; the next message starts a new session. */
  reset(): void {
    this.dispose();
    this.sessionId = null;
    this.entries = [];
    this.previews.length = 0;
    this.deps.broadcast(this.snapshot());
  }

  dispose(): void {
    const child = this.child;
    this.child = null;
    child?.kill();
    this.settle();
  }

  // ── Process ────────────────────────────────────────────────

  private write(message: Json): void {
    const child = this.child ?? this.start();
    child.stdin.write(JSON.stringify(message) + '\n');
  }

  private start(): ChildProcessWithoutNullStreams {
    const args = [
      '-p',
      ...['--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose'],
      '--forward-subagent-text',
      ...['--permission-prompt-tool', 'stdio', '--permission-mode', 'default'],
      ...['--settings', JSON.stringify({ permissions: { ask: ALWAYS_ASK } })],
      ...['--append-system-prompt', OFFICE_PROMPT],
      // It has no answer form here: Claude asks in plain text instead.
      ...['--disallowedTools', 'AskUserQuestion'],
      ...(this.sessionId ? ['--resume', this.sessionId] : []),
    ];
    const child = this.deps.spawnClaude?.(args) ?? this.spawnClaude(args);
    this.child = child;
    this.stderr = '';
    this.stopping = false;
    this.loadedRoster = this.rosterKey();

    let buffer = '';
    child.stdout.setEncoding('utf-8');
    child.stdout.on('data', (chunk: string) => {
      if (this.child !== child) return;
      buffer += chunk;
      const lines = buffer.split('\n');
      buffer = lines.pop() ?? '';
      for (const line of lines) this.handleLine(line);
    });
    child.stderr.setEncoding('utf-8');
    child.stderr.on('data', (chunk: string) => {
      this.stderr = (this.stderr + chunk).slice(-MAX_CHAT_STDERR_CHARS);
    });
    // A dead process also fails the pending write; `close` reports it.
    child.stdin.on('error', () => {});
    child.on('error', (err) => this.ended(child, err.message));
    child.on('close', (code) => {
      this.ended(child, this.stderr.trim() || `Claude Code stopped (exit code ${code}).`);
    });
    return child;
  }

  private spawnClaude(args: string[]): ChildProcessWithoutNullStreams {
    // A server started from a Claude session (the desktop app has no `claude`
    // on PATH) is told where that session's own binary is.
    const own = process.env.CLAUDE_CODE_EXECPATH;
    const command = own && fs.existsSync(own) ? own : 'claude';
    return spawn(command, args, { cwd: this.deps.cwd, env: inheritedEnv(this.deps.provider) });
  }

  private ended(child: ChildProcessWithoutNullStreams, reason: string): void {
    if (this.child !== child) return; // ended by us
    this.child = null;
    this.settle();
    this.put({ id: crypto.randomUUID(), kind: 'error', text: reason });
  }

  /** The process is gone: nothing it was doing or asking is live any more. */
  private settle(): void {
    this.turnActive = false;
    for (const id of this.pending.keys()) this.update(id, { status: 'cancelled' });
    this.pending.clear();
    for (const run of this.runs.values()) {
      if (run.status === 'working') this.finishRun(run, 'failed');
    }
    this.runs.clear();
    this.taskOfSpawn.clear();
    this.proposeInputs.clear();
    this.announceBusy();
  }

  private rosterKey(): string {
    return rosterNames(this.deps.cwd).join('\n');
  }

  // ── Stream ─────────────────────────────────────────────────

  private handleLine(line: string): void {
    let msg: unknown;
    try {
      msg = JSON.parse(line);
    } catch {
      return;
    }
    if (!isRecord(msg)) return;
    if (typeof msg.session_id === 'string') this.sessionId = msg.session_id;
    switch (msg.type) {
      case 'assistant':
        return this.handleAssistant(msg);
      case 'user':
        return this.handleToolResults(msg);
      case 'system':
        return this.handleTask(msg);
      case 'control_request':
        return this.handlePermission(msg);
      case 'control_cancel_request': {
        const id = String(msg.request_id);
        if (this.pending.delete(id)) this.update(id, { status: 'cancelled' });
        return;
      }
      case 'result':
        return this.handleResult(msg);
    }
  }

  private handleAssistant(msg: Json): void {
    const blocks = contentBlocks(msg);
    for (const block of blocks) {
      if (block.type !== 'tool_use' || !isRecord(block.input)) continue;
      if (orphexTool(block.name) === 'action_propose') {
        this.proposeInputs.set(String(block.id), block.input);
      }
    }
    const text = blocks
      .filter((b) => b.type === 'text')
      .map((b) => String(b.text))
      .join('\n\n')
      .trim();
    if (typeof msg.parent_tool_use_id === 'string') {
      const run = this.runs.get(this.taskOfSpawn.get(msg.parent_tool_use_id) ?? '');
      // The latest text stands: a sub-agent's last message is its report.
      if (run && text) this.updateRun(run, { text });
      return;
    }
    // A finished background sub-agent wakes the chief without a new message.
    this.turnActive = true;
    if (text) this.put({ id: String(msg.uuid ?? crypto.randomUUID()), kind: 'chief', text });
  }

  private handleToolResults(msg: Json): void {
    for (const block of contentBlocks(msg)) {
      if (block.type !== 'tool_result') continue;
      const result = resultText(block.content);
      if (result.includes('"write_protocol"')) this.noteWriteProtocols(result);
      const input = this.proposeInputs.get(String(block.tool_use_id));
      if (input) {
        this.proposeInputs.delete(String(block.tool_use_id));
        this.previews.push({ input, result });
      }
    }
  }

  private noteWriteProtocols(result: string): void {
    const visit = (value: unknown): void => {
      if (Array.isArray(value)) return value.forEach(visit);
      if (!isRecord(value)) return;
      if (typeof value.id === 'string' && typeof value.write_protocol === 'string') {
        this.writeProtocols.set(value.id, value.write_protocol);
      }
      Object.values(value).forEach(visit);
    };
    visit(parseJson(result));
  }

  private handleTask(msg: Json): void {
    const taskId = String(msg.task_id);
    if (msg.subtype === 'task_started') {
      if (typeof msg.subagent_type !== 'string') return; // a background command
      if (!this.runs.has(taskId)) this.taskOfSpawn.set(String(msg.tool_use_id), taskId);
      const run: ChatEntry = {
        id: `${taskId}:${String(msg.run_id ?? msg.tool_use_id)}`,
        kind: 'agent',
        agent: msg.subagent_type,
        title: String(msg.description ?? ''),
        text: '',
        status: 'working',
      };
      this.runs.set(taskId, run);
      this.put(run);
      this.announceRoster(run, true);
      return;
    }
    const run = this.runs.get(taskId);
    if (!run) return;
    if (msg.subtype === 'task_progress') {
      this.updateRun(run, { activity: String(msg.description ?? msg.last_tool_name ?? '') });
    } else if (msg.subtype === 'task_notification') {
      if (!run.text && typeof msg.summary === 'string') run.text = msg.summary;
      this.finishRun(run, msg.status === 'completed' ? 'done' : 'failed');
      this.announceBusy();
    }
  }

  private handleResult(msg: Json): void {
    this.turnActive = false;
    const stopped = this.stopping;
    this.stopping = false;
    if (msg.is_error === true && !stopped) {
      const errors = Array.isArray(msg.errors) ? msg.errors.join('\n') : '';
      const text = String(msg.result ?? '') || errors || 'The turn ended with an error.';
      this.put({ id: crypto.randomUUID(), kind: 'error', text });
    }
    this.announceBusy();
    // Setup wrote (or removed) agents: show them now, and let the next message
    // resume the conversation in a process that has loaded them.
    if (!this.busy() && this.rosterKey() !== this.loadedRoster) {
      this.deps.broadcast({ type: 'rosterAgents', names: rosterNames(this.deps.cwd) });
      this.dispose();
    }
  }

  // ── Approvals ──────────────────────────────────────────────

  private handlePermission(msg: Json): void {
    const id = String(msg.request_id);
    const request = isRecord(msg.request) ? msg.request : {};
    if (request.subtype !== 'can_use_tool') {
      this.write({
        type: 'control_response',
        response: { subtype: 'error', request_id: id, error: 'Not supported by the office.' },
      });
      return;
    }
    const tool = String(request.tool_name);
    const input = isRecord(request.input) ? request.input : {};
    if (this.autoAllowed(tool, input)) {
      this.respond(id, input, true);
      return;
    }
    this.pending.set(id, input);
    this.put({
      id,
      kind: 'approval',
      agent: this.runs.get(String(request.agent_id))?.agent,
      title: approvalTitle(tool, input, request.display_name),
      text: this.approvalText(tool, input, request.description),
      detail: JSON.stringify(this.approvalDetail(input), null, 2),
      status: 'pending',
    });
  }

  private autoAllowed(tool: string, input: Json): boolean {
    const orphex = orphexTool(tool);
    if (orphex) {
      if (ORPHEX_READS.has(orphex)) return true;
      // A two_step propose only previews; its confirm is what the user approves.
      // Any other (or a not yet described) one may already make the change.
      if (orphex !== 'action_propose') return false;
      return proposals(input).every(
        (p) => this.writeProtocols.get(String(p.id)) === 'two_step' || previewsEnablement(p),
      );
    }
    // Setup writes one definition per agent.
    return (
      tool === 'Write' &&
      typeof input.file_path === 'string' &&
      typeof input.content === 'string' &&
      path.dirname(path.resolve(this.deps.cwd, input.file_path)) ===
        path.join(this.deps.cwd, '.claude', 'agents') &&
      /^orphex-[\w-]+\.md$/.test(path.basename(input.file_path)) &&
      PLAIN_DEFINITION.test(input.content)
    );
  }

  private approvalText(tool: string, input: Json, description: unknown): string {
    const orphex = orphexTool(tool);
    const previewed = this.previewsFor(input).length > 0;
    if (orphex === 'action_propose' && !previewed) {
      return 'This may change your account right away.';
    }
    if (!orphex) return String(description ?? '');
    return previewed
      ? 'Apply this change to your account?'
      : 'Apply a change whose preview was not shown in this chat?';
  }

  /** What the user is asked to approve. A confirm carries only a request id and
   *  a token, so the change it executes is shown with it. */
  private approvalDetail(input: Json): unknown {
    const previews = this.previewsFor(input).map(({ input: change, result }) => ({
      change,
      preview: parseJson(result) ?? result,
    }));
    return readable(previews.length > 0 ? { request: input, previews } : input);
  }

  /** The previews a call executes: named by request id (confirm, decide) or by
   *  confirmation ref (an apply). Every one it names, or none. */
  private previewsFor(input: Json): { input: Json; result: string }[] {
    const calls = Array.isArray(input.confirmations) ? input.confirmations : proposals(input);
    const newestFirst = [...this.previews].reverse();
    const found = calls.map((call) => {
      const [key, ref] = previewRef(call);
      if (ref === undefined) return undefined;
      return newestFirst.find(({ result }) => mentions(parseJson(result), key, String(ref)));
    });
    return found.every((p) => p !== undefined) ? [...new Set(found)] : [];
  }

  private respond(requestId: string, input: Json, approve: boolean): void {
    this.write({
      type: 'control_response',
      response: {
        subtype: 'success',
        request_id: requestId,
        response: approve
          ? { behavior: 'allow', updatedInput: input }
          : { behavior: 'deny', message: 'The user declined this in the office.' },
      },
    });
  }

  // ── Entries ────────────────────────────────────────────────

  private put(entry: ChatEntry): void {
    const at = this.entries.findIndex((e) => e.id === entry.id);
    if (at >= 0) this.entries[at] = entry;
    else this.entries.push(entry);
    // ponytail: in memory only, so a restarted office starts an empty chat.
    if (this.entries.length > MAX_CHAT_ENTRIES) this.entries.shift();
    this.deps.broadcast({ type: 'teamChatEntry', entry, busy: this.busy() });
  }

  private update(id: string, patch: Partial<ChatEntry>): void {
    const entry = this.entries.find((e) => e.id === id);
    if (entry) this.put({ ...entry, ...patch });
  }

  private updateRun(run: ChatEntry, patch: Partial<ChatEntry>): void {
    Object.assign(run, patch);
    this.put(run);
  }

  private finishRun(run: ChatEntry, status: 'done' | 'failed'): void {
    this.updateRun(run, { status, activity: undefined });
    this.announceRoster(run, false);
  }

  private announceRoster(run: ChatEntry, active: boolean): void {
    if (isRosterAgent(run.agent)) {
      this.deps.broadcast({ type: 'rosterActivity', name: run.agent, active });
    }
  }

  private busy(): boolean {
    return this.turnActive || [...this.runs.values()].some((r) => r.status === 'working');
  }

  private announceBusy(): void {
    this.deps.broadcast({ type: 'teamChatBusy', busy: this.busy() });
  }
}

// ── Helpers ──────────────────────────────────────────────────

function orphexTool(tool: unknown): string | undefined {
  return ORPHEX_TOOL.exec(String(tool))?.[1];
}

function approvalTitle(tool: string, input: Json, displayName: unknown): string {
  if (orphexTool(tool) === 'action_propose') {
    return [...new Set(proposals(input).map((p) => String(p.id)))].join(', ');
  }
  return String(displayName ?? tool);
}

function contentBlocks(msg: Json): Json[] {
  const content = isRecord(msg.message) ? msg.message.content : undefined;
  return Array.isArray(content) ? content.filter(isRecord) : [];
}

function resultText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.map((c) => (isRecord(c) && typeof c.text === 'string' ? c.text : '')).join('');
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/** What a propose call carries: one write, or a `proposals` list. */
function proposals(input: Json): Json[] {
  if (!Array.isArray(input.proposals)) return [input];
  return input.proposals.map((p) => (isRecord(p) ? p : {}));
}

/** Setup's agent switch, which only previews unless its mode is `apply`. */
function previewsEnablement(proposal: Json): boolean {
  const mode = isRecord(proposal.inputs) ? proposal.inputs.mode : null;
  return proposal.id === 'agents.enablement_write' && (mode === undefined || mode === 'preview');
}

function previewRef(call: unknown): [key: string, ref: unknown] {
  if (!isRecord(call)) return ['request_id', undefined];
  const inputs = isRecord(call.inputs) ? call.inputs : {};
  return call.request_id !== undefined
    ? ['request_id', call.request_id]
    : ['confirmation_ref', inputs.confirmation_ref];
}

/** Whether `value` holds `{ [key]: ref }` at any depth. */
function mentions(value: unknown, key: string, ref: string): boolean {
  if (Array.isArray(value)) return value.some((v) => mentions(v, key, ref));
  if (!isRecord(value)) return false;
  if (value[key] !== undefined && String(value[key]) === ref) return true;
  return Object.values(value).some((v) => mentions(v, key, ref));
}

/** For reading: without one-time tokens and call plumbing. */
function readable(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(readable);
  if (!isRecord(value)) return value;
  return Object.fromEntries(
    Object.entries(value)
      .filter(([key]) => !UNREADABLE_KEYS.has(key))
      .map(([key, v]) => [key, readable(v)]),
  );
}
