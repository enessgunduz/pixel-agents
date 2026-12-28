import { type FormEvent, type ReactNode, useEffect, useRef, useState } from 'react';
import Markdown from 'react-markdown';
import remarkGfm from 'remark-gfm';

import type { ChatEntry } from '../../../core/src/messages.js';
import { CharacterMugShot } from '../components/CharacterMugShot.js';
import { Button } from '../components/ui/Button.js';
import { PixelIcon } from '../components/ui/PixelIcon.js';
import {
  CHAT_MUGSHOT_ZOOM,
  CHAT_PANEL_WIDTH_PX,
  CHAT_SETUP_COMMAND,
  CHAT_STARTERS,
  CHAT_STICK_TO_END_PX,
} from '../constants.js';
import type { OfficeState } from '../office/engine/officeState.js';
import { transport } from '../transport/index.js';
import { addressedTo, agentLabel, type ChatState, entriesOf } from './chatState.js';

interface TeamChatPanelProps {
  chat: ChatState;
  agent: string | null;
  onShowAgent: (agent: string | null) => void;
  onHide: () => void;
  officeState: OfficeState;
  mobile: boolean;
}

/** Talk to the team and read what each agent found, beside the office. */
export function TeamChatPanel({
  chat,
  agent,
  onShowAgent,
  onHide,
  officeState,
  mobile,
}: TeamChatPanelProps) {
  const [draft, setDraft] = useState('');
  const listRef = useRef<HTMLDivElement>(null);
  const atEnd = useRef(true);
  const lastTop = useRef(0);
  const entries = entriesOf(chat.entries, agent);

  // Follow new output, unless the user scrolled up to read.
  useEffect(() => {
    const list = listRef.current;
    if (list && atEnd.current) list.scrollTop = list.scrollHeight;
  }, [chat.entries, chat.busy, agent]);

  const send = (text: string) => {
    if (!text.trim()) return;
    atEnd.current = true;
    transport.send({ type: 'sendTeamChat', text: agent ? addressedTo(agent, text) : text });
  };
  const submit = (e?: FormEvent) => {
    e?.preventDefault();
    send(draft);
    setDraft('');
  };

  return (
    <section
      aria-label="Team chat"
      data-testid="team-chat"
      className={`flex flex-col bg-bg border-border ${
        mobile ? 'fixed inset-0 z-40' : 'h-full shrink-0 border-l-2'
      }`}
      style={mobile ? undefined : { width: CHAT_PANEL_WIDTH_PX, maxWidth: '50vw' }}
    >
      <header className="flex items-center gap-6 p-8 border-b-2 border-border">
        {agent && <AgentFace officeState={officeState} name={agent} />}
        <h2 className="flex-1 m-0 text-lg font-normal truncate">
          {agent ? agentLabel(agent) : 'Team chat'}
        </h2>
        {agent ? (
          <Button size="sm" onClick={() => onShowAgent(null)}>
            Whole team
          </Button>
        ) : (
          <Button
            size="sm"
            disabled={chat.entries.length === 0}
            onClick={() => {
              if (window.confirm('Start a new chat? This one is cleared.')) {
                transport.send({ type: 'resetTeamChat' });
              }
            }}
          >
            New chat
          </Button>
        )}
        <Button size="sm" onClick={onHide} aria-label="Hide chat" title="Hide chat">
          <PixelIcon name="close" />
        </Button>
      </header>

      <div
        ref={listRef}
        role="log"
        aria-live="polite"
        className="flex-1 min-h-0 overflow-y-auto quiet-scrollbar p-10 flex flex-col gap-10"
        onScroll={(e) => {
          const el = e.currentTarget;
          // Only an upward move stops following: output that lands between our own scroll and this
          // event also leaves a gap below, and an approval card must not end up out of sight.
          if (el.scrollHeight - el.scrollTop - el.clientHeight < CHAT_STICK_TO_END_PX) {
            atEnd.current = true;
          } else if (el.scrollTop < lastTop.current) {
            atEnd.current = false;
          }
          lastTop.current = el.scrollTop;
        }}
      >
        {entries.length === 0 && (
          <Starters agent={agent} hasTeam={officeState.rosterIds().length > 0} onPick={send} />
        )}
        {entries.map((entry) => (
          <Entry
            key={entry.id}
            entry={entry}
            officeState={officeState}
            onShowAgent={agent ? undefined : onShowAgent}
          />
        ))}
        {chat.busy && !agent && <p className="m-0 text-sm text-text-muted">Working…</p>}
      </div>

      <form onSubmit={submit} className="flex items-end gap-6 p-8 border-t-2 border-border">
        <textarea
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={(e) => {
            // isComposing: Enter that only accepts an IME suggestion.
            if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) submit(undefined);
            if (e.key === 'Enter' && !e.shiftKey) e.preventDefault();
            // The office's own shortcuts must not fire while typing.
            e.stopPropagation();
          }}
          rows={2}
          aria-label="Message"
          placeholder={agent ? `Ask ${agentLabel(agent)}…` : 'Tell your team what to do…'}
          className="flex-1 min-w-0 resize-none bg-bg-dark text-text text-sm border-2 border-border p-6 rounded-none outline-none focus:border-accent"
        />
        {chat.busy && (
          <Button size="md" type="button" onClick={() => transport.send({ type: 'stopTeamChat' })}>
            Stop
          </Button>
        )}
        <Button
          size="md"
          type="submit"
          variant={draft.trim() ? 'accent' : 'disabled'}
          disabled={!draft.trim()}
        >
          Send
        </Button>
      </form>
    </section>
  );
}

function Starters({
  agent,
  hasTeam,
  onPick,
}: {
  agent: string | null;
  hasTeam: boolean;
  onPick: (text: string) => void;
}) {
  if (agent) {
    return (
      <p className="m-0 text-sm text-text-muted">
        Nothing from {agentLabel(agent)} yet. What you write here goes to it.
      </p>
    );
  }
  return (
    <div className="flex flex-col items-start gap-8 text-sm">
      <p className="m-0 text-text-muted">
        {hasTeam
          ? 'Write what you need. The chief hands it to the right agent.'
          : 'Your team has no agents yet. Setup picks the ones that fit your Orphex account.'}
      </p>
      {hasTeam ? (
        CHAT_STARTERS.map((text) => (
          <Button key={text} size="sm" className="text-left" onClick={() => onPick(text)}>
            {text}
          </Button>
        ))
      ) : (
        <Button size="md" variant="accent" onClick={() => onPick(CHAT_SETUP_COMMAND)}>
          Set up my team
        </Button>
      )}
    </div>
  );
}

function Entry({
  entry,
  officeState,
  onShowAgent,
}: {
  entry: ChatEntry;
  officeState: OfficeState;
  onShowAgent?: (agent: string) => void;
}) {
  switch (entry.kind) {
    case 'user':
      return (
        <p className="m-0 self-end max-w-[85%] bg-active-bg border-2 border-accent p-8 text-sm whitespace-pre-wrap wrap-anywhere">
          {entry.text}
        </p>
      );
    case 'chief':
      return <Report>{entry.text}</Report>;
    case 'error':
      return (
        <p
          role="alert"
          className="m-0 border-2 border-danger p-8 text-sm whitespace-pre-wrap wrap-anywhere"
        >
          {entry.text}
        </p>
      );
    case 'approval':
      return <Approval entry={entry} />;
    case 'agent':
      return <AgentWork entry={entry} officeState={officeState} onShowAgent={onShowAgent} />;
  }
}

function AgentWork({
  entry,
  officeState,
  onShowAgent,
}: {
  entry: ChatEntry;
  officeState: OfficeState;
  onShowAgent?: (agent: string) => void;
}) {
  const name = entry.agent ?? '';
  const working = entry.status === 'working';
  return (
    <article className="border-2 border-border bg-bg-dark">
      <header className="flex items-center gap-8 p-6">
        <AgentFace officeState={officeState} name={name} />
        <div className="flex-1 min-w-0">
          {onShowAgent ? (
            <button
              type="button"
              className="block max-w-full truncate bg-transparent border-0 p-0 text-sm text-text cursor-pointer hover:underline"
              onClick={() => onShowAgent(name)}
              title={`Show only ${agentLabel(name)}`}
            >
              {agentLabel(name)}
            </button>
          ) : null}
          <p className="m-0 text-2xs text-text-muted truncate">
            {(working && entry.activity) || entry.title}
          </p>
        </div>
        <span
          className={`text-2xs ${
            working
              ? 'text-status-active'
              : entry.status === 'done'
                ? 'text-status-success'
                : 'text-status-error'
          }`}
        >
          {working ? 'Working' : entry.status === 'done' ? 'Done' : 'Stopped'}
        </span>
      </header>
      {entry.text && (
        <details open={onShowAgent === undefined || undefined} className="px-8 pb-8">
          <summary className="text-2xs text-text-muted cursor-pointer select-none">
            {working ? 'Latest note' : 'Full output'}
          </summary>
          <Report>{entry.text}</Report>
        </details>
      )}
    </article>
  );
}

function Approval({ entry }: { entry: ChatEntry }) {
  const pending = entry.status === 'pending';
  const answer = (approve: boolean) =>
    transport.send({ type: 'answerTeamChat', id: entry.id, approve });
  const verdicts = { approved: 'Approved', denied: 'Declined' } as Record<string, string>;
  return (
    <article
      className={`border-2 p-8 text-sm ${pending ? 'border-status-permission' : 'border-border'}`}
    >
      <p className="m-0">
        {entry.agent ? `${agentLabel(entry.agent)} asks: ` : ''}
        {entry.title}
      </p>
      {entry.text && <p className="m-0 mt-4 text-text-muted wrap-anywhere">{entry.text}</p>}
      {entry.detail && (
        <details open={pending || undefined} className="mt-6">
          <summary className="text-2xs text-text-muted cursor-pointer select-none">
            What will run
          </summary>
          <pre className="m-0 mt-4 p-6 bg-bg-dark text-2xs whitespace-pre-wrap wrap-anywhere overflow-y-auto quiet-scrollbar max-h-240">
            {entry.detail}
          </pre>
        </details>
      )}
      {pending ? (
        <div className="mt-8 flex gap-8">
          <Button size="md" variant="accent" onClick={() => answer(true)}>
            Approve
          </Button>
          <Button size="md" onClick={() => answer(false)}>
            Decline
          </Button>
        </div>
      ) : (
        <p className="m-0 mt-4 text-2xs text-text-muted">
          {verdicts[entry.status ?? ''] ?? 'No longer waiting'}
        </p>
      )}
    </article>
  );
}

/** Markdown from an agent. react-markdown renders no raw HTML; images are
 *  dropped, so a report can't make the browser call out to someone's server. */
function Report({ children }: { children: string }) {
  return (
    <div className="chat-report text-sm">
      <Markdown
        remarkPlugins={[remarkGfm]}
        disallowedElements={['img']}
        components={{ a: ReportLink }}
      >
        {children}
      </Markdown>
    </div>
  );
}

function ReportLink({ href, children }: { href?: string; children?: ReactNode }) {
  return (
    <a href={href} target="_blank" rel="noreferrer noopener">
      {children}
    </a>
  );
}

function AgentFace({ officeState, name }: { officeState: OfficeState; name: string }) {
  const ch = officeState.rosterCharacter(name);
  if (!ch) return null;
  return <CharacterMugShot palette={ch.palette} repeat={ch.repeat} zoom={CHAT_MUGSHOT_ZOOM} />;
}
