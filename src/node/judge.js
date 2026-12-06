// Runs a judge: any command that takes a prompt and prints an answer.
// The prompt goes in on standard input, or in place of "{prompt}" if an argument holds that.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const BUILTIN_JUDGES = [{
  name: 'claude',
  cmd: ['claude', '-p', '--output-format', 'json', '--tools', '', '--strict-mcp-config', '--no-session-persistence',
    '--setting-sources', 'project', '--system-prompt', 'You are a careful fact checker. Reply with JSON only.'],
}];

function resolve(cmd) {
  if (process.platform !== 'win32' || /[\/]/.test(cmd)) return cmd;
  const r = spawnSync('where', [cmd], { encoding: 'utf8' });
  const found = (r.stdout || '').split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
  return found.find((f) => /\.exe$/i.test(f)) || found.find((f) => /\.(cmd|bat)$/i.test(f)) || cmd;
}

export function runJudge(judge, prompt, { timeoutMs = 600_000 } = {}) {
  const inline = judge.cmd.some((a) => a.includes('{prompt}'));
  const args = judge.cmd.slice(1).map((a) => a.replace('{prompt}', prompt));
  if (judge.model) args.push('--model', judge.model);
  const exe = resolve(judge.cmd[0]);
  const viaShell = /\.(cmd|bat)$/i.test(exe);
  const quote = (a) => `"${a.replace(/(["^&|<>%])/g, '^$1')}"`;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'readproof-judge-')); // empty folder: the judge sees no project files
  try {
    const r = spawnSync(viaShell ? quote(exe) : exe, viaShell ? args.map(quote) : args,
      { cwd: dir, input: inline ? '' : prompt, encoding: 'utf8', timeout: timeoutMs, maxBuffer: 64 * 1024 * 1024, shell: viaShell, windowsHide: true });
    if (r.error) return { ok: false, error: r.error.code === 'ENOENT' ? `The judge command "${judge.cmd[0]}" was not found.` : String(r.error.message) };
    if (r.status !== 0) return { ok: false, error: `The judge exited with code ${r.status}: ${(r.stderr || r.stdout || '').slice(0, 400)}` };
    return { ok: true, stdout: r.stdout };
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}
