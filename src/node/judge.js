// Runs a judge: any command that takes a prompt and prints an answer.
// The prompt goes in on standard input, or in place of "{prompt}" if an argument holds that.
// Standard npm .cmd shims on Windows are unwrapped so Node runs directly without cmd.exe;
// other .cmd or .bat files refuse "{prompt}" so untrusted text never passes through a shell.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const BUILTIN_JUDGES = [{
  name: 'claude',
  cmd: ['claude', '-p', '--output-format', 'json', '--tools', '', '--strict-mcp-config', '--no-session-persistence',
    '--setting-sources', 'project', '--system-prompt', 'You are a careful fact checker. Reply with JSON only.'],
}];

const normPath = (p, platform = process.platform) => {
  const resolved = path.resolve(p);
  return platform === 'win32' ? resolved.toLowerCase() : resolved;
};

const inside = (child, parent, platform = process.platform) => {
  const rel = path.relative(normPath(parent, platform), normPath(child, platform));
  return !rel.startsWith('..') && !path.isAbsolute(rel);
};

const isFile = (f) => {
  try { return fs.statSync(f).isFile(); } catch { return false; }
};

const isProjectNodeBin = (dir, cwd, platform) =>
  inside(dir, cwd, platform) && /(?:^|[\\/])node_modules[\\/]\.bin$/i.test(path.resolve(dir));

/**
 * A bare command name -> its full path, from PATH only. The folder readproof is run from (and its
 * local node_modules/.bin) is never searched, so a file planted next to a document cannot stand in
 * for the judge. Returns null when nothing is found.
 */
export function resolveCommand(cmd, { env = process.env, cwd = process.cwd(), platform = process.platform } = {}) {
  if (/[\\/]/.test(cmd)) return path.resolve(cwd, cmd); // a path the person wrote out is their own choice
  if (platform !== 'win32') return cmd; // looked up on PATH by the system, which does not add the current folder
  const pathKey = Object.keys(env).find((k) => k.toLowerCase() === 'path');
  const pathVar = pathKey ? (env[pathKey] ?? '') : '';
  const normCwd = normPath(cwd, platform);
  const dirs = pathVar
    .split(';')
    .map((d) => d.trim().replace(/^"|"$/g, ''))
    .filter((d) => d && path.isAbsolute(d) && normPath(d, platform) !== normCwd && !isProjectNodeBin(d, cwd, platform));
  const found = [];
  for (const d of dirs) for (const ext of ['.exe', '.cmd', '.bat']) {
    const f = path.join(d, /\.(exe|cmd|bat)$/i.test(cmd) ? cmd : cmd + ext);
    if (isFile(f) && !found.includes(f)) found.push(f);
  }
  return found.find((f) => /\.exe$/i.test(f)) || found[0] || null;
}

// Standard npm cmd-shim templates (modern v3+ and classic v1-v2).
// Matching the whole file avoids unwrapping custom batch scripts or shims that set env vars (such as pnpm NODE_PATH).
const MODERN_NPM_SHIM = /^\s*@echo off\s+goto start\s+:find_dp0\s+set "?dp0=%~dp0"?\s+exit \/b\s+:start\s+setlocal\s+call :find_dp0\s+if exist "%dp0%\\node\.exe" \(\s+set "_prog=%dp0%\\node\.exe"\s+\) else \(\s+set "_prog=node"\s+set pathext=%pathext:;\.js;=;%\s+\)\s+endlocal & goto #_undefined_# 2>nul \|\| title %comspec% & "%_prog%"\s+((?:--?[a-z0-9._=-]+\s+)*)"%dp0%[\\/]([^"%!\r\n]+)"\s+%\*\s*$/i;
const CLASSIC_NPM_SHIM = /^\s*@?if exist "%~dp0\\node\.exe" \(\s+"%~dp0\\node\.exe"\s+((?:--?[a-z0-9._=-]+\s+)*)"%~dp0[\\/]([^"%!\r\n]+)"\s+%\*\s+\) else \(\s+@?setlocal\s+@?set pathext=%pathext:;\.js;=;%\s+node\s+((?:--?[a-z0-9._=-]+\s+)*)"%~dp0[\\/]([^"%!\r\n]+)"\s+%\*\s+\)\s*$/i;

/**
 * If shimPath is a standard npm-generated .cmd shim whose target JS entry point stays inside the
 * shim's own directory, return { exe, prefixArgs } to spawn Node directly with shell: false.
 */
export function unwrapNpmCmdShim(shimPath, { platform = process.platform } = {}) {
  if (!/\.cmd$/i.test(shimPath)) return null;
  let content;
  try {
    const stat = fs.statSync(shimPath);
    if (!stat.isFile() || stat.size > 8192) return null;
    content = fs.readFileSync(shimPath, 'utf8');
  } catch { return null; }

  let rawFlags = '', relScript = null;
  const modern = content.match(MODERN_NPM_SHIM);
  if (modern) {
    rawFlags = modern[1] || '';
    relScript = modern[2];
  } else {
    const classic = content.match(CLASSIC_NPM_SHIM);
    if (classic && classic[1] === classic[3] && classic[2] === classic[4]) {
      rawFlags = classic[1] || '';
      relScript = classic[2];
    }
  }
  if (!relScript || !/\.(?:c|m)?js$/i.test(relScript)) return null;

  const shimDir = path.dirname(path.resolve(shimPath));
  const script = path.resolve(shimDir, relScript.replace(/\\/g, path.sep));
  if (!inside(script, shimDir, platform) || !isFile(script)) return null;
  try {
    if (!inside(fs.realpathSync(script), fs.realpathSync(shimDir), platform)) return null;
  } catch { return null; }

  const localNode = path.join(shimDir, 'node.exe');
  const exe = platform === 'win32' && isFile(localNode) ? localNode : process.execPath;
  const nodeArgs = rawFlags.trim() ? rawFlags.trim().split(/\s+/) : [];
  return { exe, prefixArgs: [...nodeArgs, script] };
}

// What cmd.exe still acts on inside double quotes. Nothing holding these may go through it.
const SHELL_UNSAFE = /["%!\r\n]/;

export function runJudge(judge, prompt, { timeoutMs = 600_000, platform = process.platform } = {}) {
  const inline = judge.cmd.some((a) => a.includes('{prompt}'));
  const resolved = resolveCommand(judge.cmd[0], { platform });
  if (!resolved) return { ok: false, error: `The judge command "${judge.cmd[0]}" was not found on PATH.` };
  const isWinBatch = platform === 'win32' && /\.(cmd|bat)$/i.test(resolved);
  const unwrapped = isWinBatch ? unwrapNpmCmdShim(resolved, { platform }) : null;
  const viaShell = isWinBatch && !unwrapped;
  // The prompt holds document text and the model's words. It must never be parsed by a shell.
  if (viaShell && inline) return { ok: false, error: `The judge "${judge.name || judge.cmd[0]}" runs through a .cmd or .bat file, so "{prompt}" cannot be used: remove it and the prompt is sent on standard input instead.` };
  const exe = unwrapped ? unwrapped.exe : resolved;
  const args = [
    ...(unwrapped ? unwrapped.prefixArgs : []),
    ...judge.cmd.slice(1).map((a) => a.replaceAll('{prompt}', () => prompt)),
  ];
  if (judge.model) args.push('--model', judge.model);
  if (viaShell && [exe, ...args].some((a) => SHELL_UNSAFE.test(a))) return { ok: false, error: `The judge "${judge.name || judge.cmd[0]}" runs through a .cmd or .bat file, and one of its arguments holds a quote, %, ! or line break, which is not safe there. Change the argument, or point the command at the program itself.` };
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'readproof-judge-')); // empty folder: the judge sees no project files
  try {
    const opts = { cwd: dir, input: inline ? '' : prompt, encoding: 'utf8', timeout: timeoutMs, maxBuffer: 64 * 1024 * 1024, shell: false, windowsHide: true };
    let r;
    if (viaShell) {
      const comspec = process.env.ComSpec || process.env.COMSPEC || 'cmd.exe';
      const cmdline = [exe, ...args].map((a) => `"${a}"`).join(' ');
      r = spawnSync(comspec, ['/d', '/s', '/c', `"${cmdline}"`], { ...opts, windowsVerbatimArguments: true });
    } else {
      r = spawnSync(exe, args, opts);
    }
    if (r.error) return { ok: false, error: r.error.code === 'ENOENT' ? `The judge command "${judge.cmd[0]}" was not found.` : String(r.error.message) };
    if (r.status !== 0) return { ok: false, error: `The judge exited with code ${r.status}: ${(r.stderr || r.stdout || '').slice(0, 400)}` };
    return { ok: true, stdout: r.stdout };
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}
