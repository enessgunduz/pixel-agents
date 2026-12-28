import type { ChildProcessWithoutNullStreams } from 'child_process';
import { EventEmitter } from 'events';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { PassThrough } from 'stream';
import { beforeEach, describe, expect, it } from 'vitest';

import type { ChatEntry } from '../../core/src/messages.js';
import { TeamChat } from '../src/teamChat.js';

const ORPHEX = 'mcp__plugin_orphex-team_orphex__';

let cwd: string;
let spawns: string[][];
let sent: Record<string, unknown>[];
let child: ReturnType<typeof fakeChild>;
let chat: TeamChat;

function fakeChild() {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  return Object.assign(new EventEmitter(), {
    stdin,
    stdout,
    stderr: new PassThrough(),
    kill: () => true,
    say: async (...messages: unknown[]) => {
      for (const m of messages) stdout.write(JSON.stringify(m) + '\n');
      await new Promise((resolve) => setImmediate(resolve));
    },
    heard: (): Record<string, any>[] => {
      const text = String(stdin.read() ?? '');
      return text
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line));
    },
  });
}

const entries = (): ChatEntry[] => chat.snapshot().entries;
const last = (): ChatEntry => entries()[entries().length - 1];
const ask = (id: string, tool_name: string, input: unknown, extra = {}) => ({
  type: 'control_request',
  request_id: id,
  request: { subtype: 'can_use_tool', tool_name, input, ...extra },
});
const toolResult = (id: string, value: unknown) => ({
  type: 'user',
  message: {
    content: [{ type: 'tool_result', tool_use_id: id, content: JSON.stringify(value) }],
  },
});
const propose = (id: string, input: unknown) => ({
  type: 'assistant',
  message: { content: [{ type: 'tool_use', id, name: `${ORPHEX}action_propose`, input }] },
});
const behaviors = () => child.heard().map((m) => m.response?.response?.behavior);

beforeEach(() => {
  cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'team-chat-'));
  spawns = [];
  sent = [];
  chat = new TeamChat({
    cwd,
    provider: {},
    broadcast: (m) => sent.push(m),
    spawnClaude: (args) => {
      spawns.push(args);
      child = fakeChild();
      return child as unknown as ChildProcessWithoutNullStreams;
    },
  });
  chat.send('How are we doing?');
  child.heard();
});

describe('TeamChat', () => {
  it('shows the chief and each sub-agent run with its report', async () => {
    await child.say(
      {
        type: 'system',
        subtype: 'task_started',
        task_id: 't1',
        run_id: 'r1',
        tool_use_id: 'spawn',
        subagent_type: 'orphex-anomaly',
        description: 'Check yesterday',
      },
      {
        type: 'assistant',
        parent_tool_use_id: 'spawn',
        message: { content: [{ type: 'text', text: 'Spend is flat.' }] },
      },
      { type: 'system', subtype: 'task_notification', task_id: 't1', status: 'completed' },
      {
        type: 'assistant',
        uuid: 'c1',
        message: { content: [{ type: 'text', text: 'All good.' }] },
      },
    );
    expect(entries().map((e) => [e.kind, e.agent, e.text, e.status])).toEqual([
      ['user', undefined, 'How are we doing?', undefined],
      ['agent', 'orphex-anomaly', 'Spend is flat.', 'done'],
      ['chief', undefined, 'All good.', undefined],
    ]);
    expect(chat.snapshot().busy).toBe(true);
    await child.say({ type: 'result' });
    expect(chat.snapshot().busy).toBe(false);
  });

  it('gives a continued sub-agent a new entry, fed by its first spawn id', async () => {
    const started = (run_id: string, tool_use_id: string) => ({
      type: 'system',
      subtype: 'task_started',
      task_id: 't1',
      run_id,
      tool_use_id,
      subagent_type: 'orphex-anomaly',
    });
    await child.say(
      started('r1', 'spawn'),
      { type: 'system', subtype: 'task_notification', task_id: 't1', status: 'completed' },
      started('r2', 'send'),
      {
        type: 'assistant',
        parent_tool_use_id: 'spawn',
        message: { content: [{ type: 'text', text: 'Second look.' }] },
      },
    );
    expect(
      entries()
        .slice(1)
        .map((e) => [e.text, e.status]),
    ).toEqual([
      ['', 'done'],
      ['Second look.', 'working'],
    ]);
  });

  it('lets Orphex reads through and holds everything else for the user', async () => {
    await child.say(ask('1', `${ORPHEX}run_read`, {}));
    expect(behaviors()).toEqual(['allow']);

    for (const tool of ['Bash', 'mcp__other__run_read', `${ORPHEX}action_confirm`]) {
      await child.say(ask(tool, tool, {}));
      expect(behaviors()).toEqual([]);
      expect(last()).toMatchObject({ id: tool, kind: 'approval', status: 'pending' });
    }
    chat.answer('Bash', true);
    chat.answer('Bash', true); // a second click answers nothing
    expect(behaviors()).toEqual(['allow']);
    chat.answer(`${ORPHEX}action_confirm`, false);
    expect(behaviors()).toEqual(['deny']);
  });

  it('passes a propose only when Orphex described every write in it as two_step', async () => {
    const call = (id: string, ...ids: string[]) =>
      ask(id, `${ORPHEX}action_propose`, { proposals: ids.map((i) => ({ id: i, inputs: {} })) });
    await child.say(call('a', 'budget.write'));
    expect(behaviors()).toEqual([]);
    await child.say(
      toolResult('d', {
        data: [
          { id: 'budget.write', write_protocol: 'two_step' },
          { id: 'image.create', write_protocol: 'single_call' },
        ],
      }),
      call('b', 'budget.write'),
    );
    expect(behaviors()).toEqual(['allow']);
    await child.say(call('c', 'budget.write', 'image.create'));
    expect(behaviors()).toEqual([]);
    expect(last().status).toBe('pending');
  });

  it('shows the previewed change on a confirm, without its token', async () => {
    const confirm = { request_id: 7, confirm_token: 'secret' };
    await child.say(
      propose('p1', { id: 'budget.write', inputs: { budget: 115 } }),
      toolResult('p1', { data: { request_id: 7, confirm_token: 'secret', old: 100 } }),
      ask('ok', `${ORPHEX}action_confirm`, confirm),
    );
    expect(last().text).toBe('Apply this change to your account?');
    expect(last().detail).toContain('"budget": 115');
    expect(last().detail).toContain('"old": 100');
    expect(last().detail).not.toContain('secret');

    await child.say(
      ask('mixed', `${ORPHEX}action_confirm`, { confirmations: [confirm, { request_id: 8 }] }),
    );
    expect(last().text).toContain('was not shown');
  });

  it('previews enabling an agent freely, and asks with that preview before applying', async () => {
    const call = (inputs: object) => ({ id: 'agents.enablement_write', inputs });
    const apply = call({ mode: 'apply', agent_ref: 'uuid', confirmation_ref: 'cr' });
    await child.say(
      ask('1', `${ORPHEX}action_propose`, call({ mode: 'preview', agent_ref: 'uuid' })),
      propose('p1', call({ mode: 'preview', agent_ref: 'uuid' })),
      toolResult('p1', { data: { confirmation_ref: 'cr', title: 'Anomaly Specialist' } }),
    );
    expect(behaviors()).toEqual(['allow']);
    await child.say(ask('2', `${ORPHEX}action_propose`, apply));
    expect(behaviors()).toEqual([]);
    expect(last()).toMatchObject({ status: 'pending', title: 'agents.enablement_write' });
    expect(last().detail).toContain('Anomaly Specialist');
  });

  it('lets setup write plain agent definitions, nothing with other keys or elsewhere', async () => {
    const plain = '---\nname: orphex-a\ndescription: "A"\n---\n\nBody';
    const agents = path.join(cwd, '.claude', 'agents');
    const write = (id: string, file_path: string, content: string) =>
      ask(id, 'Write', { file_path, content });
    await child.say(write('1', path.join(agents, 'orphex-a.md'), plain));
    expect(behaviors()).toEqual(['allow']);
    await child.say(
      write('2', path.join(agents, 'orphex-a.md'), plain.replace('\n---\n', '\nhooks: {}\n---\n')),
      write('3', path.join(agents, '..', 'settings.json'), plain),
      write('4', path.join(agents, 'orphex-a.md', '..', '..', 'orphex-b.md'), plain),
    );
    expect(behaviors()).toEqual([]);
  });

  it('reloads after setup changed the roster, resuming the conversation', async () => {
    fs.mkdirSync(path.join(cwd, '.claude', 'agents'), { recursive: true });
    fs.writeFileSync(path.join(cwd, '.claude/agents/orphex-a.md'), '---\nname: orphex-a\n---\n');
    await child.say({ type: 'result', session_id: 's1' });
    expect(sent).toContainEqual({ type: 'rosterAgents', names: ['orphex-a'] });
    chat.send('next');
    expect(spawns).toHaveLength(2);
    expect(spawns[1].slice(-2)).toEqual(['--resume', 's1']);
  });

  it('ends a stopped turn quietly, but reports a failed one', async () => {
    chat.stop();
    await child.say({ type: 'result', is_error: true, errors: ['diagnostic'] });
    expect(entries().map((e) => e.kind)).toEqual(['user']);
    await child.say({ type: 'result', is_error: true, result: 'Usage limit reached' });
    expect(last()).toMatchObject({ kind: 'error', text: 'Usage limit reached' });
  });

  it('cancels what was waiting and says why when Claude dies', async () => {
    await child.say(ask('1', 'Bash', {}));
    child.stderr.write('not logged in');
    await child.say();
    child.emit('close', 1);
    expect(entries().find((e) => e.id === '1')?.status).toBe('cancelled');
    expect(last()).toMatchObject({ kind: 'error', text: 'not logged in' });
    expect(chat.snapshot().busy).toBe(false);
  });
});
