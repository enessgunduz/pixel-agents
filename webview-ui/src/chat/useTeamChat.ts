import { useCallback, useEffect, useState } from 'react';

import { MOBILE_MEDIA_QUERY } from '../constants.js';
import { transport } from '../transport/index.js';
import { applyChatMessage, type ChatState } from './chatState.js';

export interface TeamChatControl {
  /** Null when this office has no team chat. */
  chat: ChatState | null;
  open: boolean;
  toggle: () => void;
  /** Whose side of the chat shows; null = everyone's. */
  agent: string | null;
  /** Open the chat on one agent (null = everyone). */
  show: (agent: string | null) => void;
  /** Approvals waiting for an answer. */
  waiting: number;
}

export function useTeamChat(): TeamChatControl {
  const [chat, setChat] = useState<ChatState | null>(null);
  const [open, setOpen] = useState(() => !window.matchMedia(MOBILE_MEDIA_QUERY).matches);
  const [agent, setAgent] = useState<string | null>(null);

  useEffect(
    () => transport.onMessage((msg) => setChat((state) => applyChatMessage(state, msg))),
    [],
  );

  const show = useCallback((name: string | null) => {
    setAgent(name);
    setOpen(true);
  }, []);

  return {
    chat,
    open: open && chat !== null,
    toggle: useCallback(() => setOpen((v) => !v), []),
    agent,
    show,
    waiting: chat?.entries.filter((e) => e.status === 'pending').length ?? 0,
  };
}
