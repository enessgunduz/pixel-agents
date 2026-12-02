/**
 * The roster: the sub-agent definitions of the server's start Directory
 * (`.claude/agents/*.md`), each drawn as an idle character in its own seat.
 * When a sub-agent of a roster definition runs, its roster character does the
 * work instead of a transient Subtask character, so one definition is always
 * one character.
 */

import * as fs from 'fs';
import * as path from 'path';

const NAME_LINE = /^name:\s*["']?([^"'\s]+)["']?\s*$/m;

/** The roster's names, read fresh each call (a re-run setup shows on reload). */
export function rosterNames(dir: string = process.cwd()): string[] {
  const agentsDir = path.join(dir, '.claude', 'agents');
  let files: string[];
  try {
    files = fs.readdirSync(agentsDir).filter((f) => f.endsWith('.md'));
  } catch {
    return [];
  }
  const names: string[] = [];
  for (const file of files.sort()) {
    try {
      const text = fs.readFileSync(path.join(agentsDir, file), 'utf-8');
      const front = text.startsWith('---') ? text.slice(3, text.indexOf('\n---', 3)) : '';
      const name = NAME_LINE.exec(front)?.[1];
      if (name) names.push(name);
    } catch {
      // An unreadable definition is simply not on the roster.
    }
  }
  return names;
}

/** Whether `agentType` names a roster definition. */
export function isRosterAgent(agentType: string | undefined): agentType is string {
  return !!agentType && rosterNames().includes(agentType);
}
