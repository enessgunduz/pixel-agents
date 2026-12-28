import type { ChatEntry, ServerMessage } from '../../../core/src/messages.js';

export interface ChatState {
  entries: ChatEntry[];
  busy: boolean;
}

/** The chat after a server message; the same object when it isn't about the
 *  chat. Null until the server offers one (a `teamChat` snapshot). */
export function applyChatMessage(state: ChatState | null, msg: ServerMessage): ChatState | null {
  if (msg.type === 'teamChat') return { entries: msg.entries, busy: msg.busy };
  if (!state) return state;
  if (msg.type === 'teamChatBusy') return { ...state, busy: msg.busy };
  if (msg.type !== 'teamChatEntry') return state;
  const known = state.entries.some((e) => e.id === msg.entry.id);
  return {
    busy: msg.busy,
    entries: known
      ? state.entries.map((e) => (e.id === msg.entry.id ? msg.entry : e))
      : [...state.entries, msg.entry],
  };
}

/** A message to one agent starts with its name; the chief passes it on. */
export const addressedTo = (agent: string, text: string): string => `@${agent} ${text}`;

/** One agent's side of the chat: its work, what it asks, what it was told. */
export function entriesOf(entries: ChatEntry[], agent: string | null): ChatEntry[] {
  if (agent === null) return entries;
  return entries.filter((e) =>
    e.kind === 'user' ? e.text.startsWith(`@${agent} `) : e.agent === agent,
  );
}

/** "orphex-budget-return" → "Budget Return". */
export function agentLabel(name: string): string {
  return name
    .replace(/^orphex-/, '')
    .split('-')
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
    .join(' ');
}
