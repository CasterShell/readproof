// Content-based adapter registry: picks the right harness adapter from session file contents, never filenames.
// Runs in Node and in the browser.

import * as claudeCode from './claude-code.js';
import * as codex from './codex.js';

export const ADAPTERS = [claudeCode, codex];
export { claudeCode, codex };

const CODEX_TYPES = new Set(['session_meta', 'turn_context', 'response_item', 'event_msg', 'compacted']);
const CLAUDE_TYPES = new Set(['user', 'assistant', 'system']);

/** Inspect file contents and return the matching adapter module, or null if unrecognised. */
export function detectAdapter(files) {
  let claudeHits = 0;
  let codexHits = 0;

  for (const file of files || []) {
    if (!file || typeof file.text !== 'string') continue;
    let checked = 0;
    for (const raw of file.text.split('\n')) {
      const line = raw.trim();
      if (!line) continue;
      if (++checked > 200) break;
      let o;
      try { o = JSON.parse(line); } catch { continue; }
      if (!o || typeof o !== 'object') continue;
      if (CODEX_TYPES.has(o.type) && o.payload && typeof o.payload === 'object') {
        codexHits++;
      } else if (!o.payload && ((o.message && typeof o.message === 'object' && ('role' in o.message || 'content' in o.message)) || (CLAUDE_TYPES.has(o.type) && ('sessionId' in o || 'subtype' in o)))) {
        claudeHits++;
      }
    }
  }

  if (!claudeHits && !codexHits) return null;
  return codexHits > claudeHits ? codex : claudeCode;
}

/** Detect the harness from file contents and return its neutral trace. */
export function parseSession(files) {
  const adapter = detectAdapter(files);
  if (!adapter) return { harness: 'unknown', capabilities: { harness: 'unknown', readRanges: 'none' }, threads: [] };
  return adapter.buildTrace(files);
}
