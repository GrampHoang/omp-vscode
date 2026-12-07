import type { AvailableCommand } from './types';

// Safety exclusions, NOT a completion catalog. RPC omits TUI-only handlers;
// feeding these spellings to prompt on a missing entry instead invokes a model.
// v19.4.7 builtin-registry, including aliases and administrative commands that
// may be absent on older peers. A discovered extension always wins over this set.
const administrative = new Set((
  'settings setup providers plan plan-review vibe goal guided-goal loop queue collab join leave copy open ' +
  'secrets schedule hotkeys extensions status agents git local hub subagents branch rewind fork tree login logout ' +
  'new clear delete resume btw tan omfg cleanse debug exit restart skills live record pause quit q ' +
  'move cd wt worktree add-dir remove-dir dirs security model models switch fast ultrafast slow skillful extended-context computer ratchet prewalk ' +
  'modelpreset sampling effort advisor export trace dump share browser todo session jobs usage stats changelog tools context mcp commit ssh ' +
  'fresh compact shake handoff pin unpin retry memory rename marketplace plugins plugin reload-plugins force forget-approvals ' +
  // Retired host menu spellings must not turn into paid model prompts on upgrade.
  'stop thinking approval yolo mode attach files folder terminal cmd cost history tabs help'
).split(' '));

type Selection = Pick<AvailableCommand, 'name' | 'source'> | {name:string; source:'vscode'};
type Resolution = {kind:'native';command:AvailableCommand;text:string} | {kind:'local';name:string;args:string} | {kind:'unavailable';name:string} | {kind:'text'};

/** Resolve again at submission: a stale selected source must not silently become another command or a chat turn. */
export function resolveSlashCommand(input:string, catalog:readonly AvailableCommand[], selected?:Selection, localNames:readonly string[]=[]):Resolution {
  const text = input.trimStart();
  const token = /^\/([^\s]+)/.exec(text)?.[1];
  const unavailable = (name:string):Resolution => ({kind:'unavailable', name});
  if (!token) return selected ? unavailable(selected.name) : {kind:'text'};
  // Builtins split on ':' too. Extensions, templates and skills can themselves have a colon in the name.
  const prefix = token.split(':', 1)[0];
  const matches = (entry:AvailableCommand, name:string) => entry.name === name || entry.aliases?.includes(name);
  const cmd = catalog.find(c => c.source === 'builtin' && matches(c,prefix)) ?? catalog.find(c => matches(c,token));
  const local = localNames.includes(token) ? token : localNames.includes(prefix) ? prefix : undefined;
  if (cmd) {
    if (selected && (selected.source !== cmd.source || selected.name !== cmd.name)) return unavailable(selected.name);
    // Extension/custom/MCP and markdown file dispatch split only at U+0020.
    // Convert the first separator (including when introduced by an attachment);
    // leave all subsequent whitespace in the arguments untouched.
    const end=token.length+1;
    const literalSpace=cmd.source==='extension'||cmd.source==='custom'||cmd.source==='mcp_prompt'||cmd.source==='file';
    const wire=literalSpace && end<text.length && text[end]!==' '
      ? text.slice(0,end)+' '+text.slice(end+1) : text;
    return {kind:'native',command:cmd,text:wire};
  }
  if (local && (!selected || (selected.source === 'vscode' && selected.name === local))) {
    return {kind:'local',name:local,args:text.slice(local.length+1).replace(/^[:\s]/,'')};
  }
  if (selected || administrative.has(prefix.toLowerCase()) || token.startsWith('skill:')) return unavailable(selected?.name ?? token);
  return {kind:'text'};
}
