import { describe, expect, it } from 'vitest';

import type { ChatEntry } from '../../core/src/messages.js';
import { addressedTo, agentLabel, applyChatMessage, entriesOf } from '../src/chat/chatState.js';

const entry = (id: string, patch: Partial<ChatEntry> = {}): ChatEntry => ({
  id,
  kind: 'chief',
  text: id,
  ...patch,
});

describe('team chat state', () => {
  it('stays absent until the server offers a chat', () => {
    expect(applyChatMessage(null, { type: 'teamChatBusy', busy: true })).toBeNull();
  });

  it('adds new entries and replaces changed ones in place', () => {
    let state = applyChatMessage(null, { type: 'teamChat', entries: [entry('a')], busy: false });
    state = applyChatMessage(state, { type: 'teamChatEntry', entry: entry('b'), busy: true });
    const changed = entry('a', { text: 'new' });
    state = applyChatMessage(state, { type: 'teamChatEntry', entry: changed, busy: true });
    expect(state).toEqual({ entries: [changed, entry('b')], busy: true });
  });

  it("shows one agent's work and what was written to it", () => {
    const mine = entry('1', { kind: 'agent', agent: 'orphex-a' });
    const told = entry('2', { kind: 'user', text: addressedTo('orphex-a', 'hi') });
    const other = entry('3', { kind: 'user', text: addressedTo('orphex-ab', 'hi') });
    expect(entriesOf([mine, told, other, entry('4')], 'orphex-a')).toEqual([mine, told]);
  });

  it('labels agents by their short name', () => {
    expect(agentLabel('orphex-budget-return')).toBe('Budget Return');
  });
});
