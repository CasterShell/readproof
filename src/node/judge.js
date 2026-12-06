// Runs a judge: any command that takes a prompt and prints an answer.
// The prompt goes in on standard input, or in place of "{prompt}" if an argument holds that
// (not allowed when the command is a .cmd or .bat file, because that would put the prompt through a shell).
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const BUILTIN_JUDGES = [{
  name: 'claude',
  cmd: ['claude', '-p', '--output-format', 'json', '--tools', '', '--strict-mcp-config', '--no-session-persistence',
    '--setting-sources', 'project', '--system-prompt', 'You are a careful fact checker. Reply with JSON only.'],
}];

const inside = (child, parent) => { const rel = path.relative(parent, child); return !rel.startsWith('..') && !path.isAbsolute(rel); };

/**
 * A bare command name -> its full path, from PATH only. The folder readproof is run from is never searched,
 * so a file planted next to a document cannot stand in for the judge. Returns null when nothing is found.
 */
export function resolveCommand(cmd, { env = process.env, cwd = process.cwd(), platform = process.platform } = {}) {
  if (/[\\/]/.test(cmd)) return path.resolve(cwd, cmd); // a path the person wrote out is their own choice
  if (platform !== 'win32') return cmd; // looked up on PATH by the system, which does not add the current folder
  const pathVar = env.PATH ?? env.Path ?? '';
  const dirs = pathVar.split(';').map((d) => d.trim().replace(/^"|"$/g, '')).filter((d) => d && path.isAbsolute(d) && !inside(d, cwd));
  const found = [];
  for (const d of dirs) for (const ext of ['.exe', '.cmd', '.bat']) {
    const f = path.join(d, /\.(exe|cmd|bat)$/i.test(cmd) ? cmd : cmd + ext);
    if (fs.existsSync(f) && !found.includes(f)) found.push(f);
  }
  return found.find((f) => /\.exe$/i.test(f)) || found[0] || null;
}

// What cmd.exe still acts on inside double quotes. Nothing holding these may go through it.
const SHELL_UNSAFE = /["%!\r\n]/;

export function runJudge(judge, prompt, { timeoutMs = 600_000 } = {}) {
  const inline = judge.cmd.some((a) => a.includes('{prompt}'));
  const exe = resolveCommand(judge.cmd[0]);
  if (!exe) return { ok: false, error: `The judge command "${judge.cmd[0]}" was not found on PATH.` };
  const viaShell = /\.(cmd|bat)$/i.test(exe);
  // The prompt holds document text and the model's words. It must never be parsed by a shell.
  if (viaShell && inline) return { ok: false, error: `The judge "${judge.name || judge.cmd[0]}" runs through a .cmd or .bat file, so "{prompt}" cannot be used: remove it and the prompt is sent on standard input instead.` };
  const args = judge.cmd.slice(1).map((a) => a.replace('{prompt}', prompt));
  if (judge.model) args.push('--model', judge.model);
  if (viaShell && [exe, ...args].some((a) => SHELL_UNSAFE.test(a))) return { ok: false, error: `The judge "${judge.name || judge.cmd[0]}" runs through a .cmd or .bat file, and one of its arguments holds a quote, %, ! or line break, which is not safe there. Change the argument, or point the command at the program itself.` };
  const quote = (a) => `"${a}"`;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'readproof-judge-')); // empty folder: the judge sees no project files
  try {
    const r = spawnSync(viaShell ? quote(exe) : exe, viaShell ? args.map(quote) : args,
      { cwd: dir, input: inline ? '' : prompt, encoding: 'utf8', timeout: timeoutMs, maxBuffer: 64 * 1024 * 1024, shell: viaShell, windowsHide: true });
    if (r.error) return { ok: false, error: r.error.code === 'ENOENT' ? `The judge command "${judge.cmd[0]}" was not found.` : String(r.error.message) };
    if (r.status !== 0) return { ok: false, error: `The judge exited with code ${r.status}: ${(r.stderr || r.stdout || '').slice(0, 400)}` };
    return { ok: true, stdout: r.stdout };
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}
