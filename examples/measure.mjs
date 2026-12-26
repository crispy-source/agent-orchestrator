#!/usr/bin/env node
// Summarises finished runs: node examples/measure.mjs runs/<id>...
// Reads the run logs and, for Claude's tool output, its own session transcripts. Writes nothing.
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const lines = (file) => readFileSync(file, 'utf8').split('\n').flatMap((l) => { try { return [JSON.parse(l)]; } catch { return []; } });
const size = (v) => Buffer.byteLength(typeof v === 'string' ? v : JSON.stringify(v ?? ''));

/** Bytes of every tool result Claude received in a session, counted once per tool call. */
function claudeToolBytes(sessionId) {
  const root = join(process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), '.claude'), 'projects');
  const file = existsSync(root) && readdirSync(root).map((d) => join(root, d, `${sessionId}.jsonl`)).find(existsSync);
  if (!file) return NaN;
  const results = new Map();
  for (const e of lines(file)) {
    for (const c of Array.isArray(e.message?.content) ? e.message.content : []) if (c.type === 'tool_result') results.set(c.tool_use_id, size(c.content));
  }
  return [...results.values()].reduce((a, b) => a + b, 0);
}

for (const dir of process.argv.slice(2)) {
  const s = JSON.parse(readFileSync(join(dir, 'state.json'), 'utf8'));
  const t = { run: s.id, status: s.status, calls: 0, seconds: 0, input: 0, cacheWrite: 0, cacheRead: 0, output: 0, claudeToolBytes: 0, codexToolBytes: 0, mcpCalls: 0 };
  const sessions = new Set();
  for (const h of s.history) {
    t.seconds = Math.round((t.seconds + h.seconds) * 10) / 10;
    if (!h.model) continue;
    t.calls++;
    const log = join(dir, h.log);
    if (h.step === 'review') {
      for (const { type, item, usage } of lines(log)) {
        if (type === 'turn.completed') {
          t.input += usage.input_tokens - usage.cached_input_tokens - (usage.cache_write_input_tokens ?? 0);
          t.cacheWrite += usage.cache_write_input_tokens ?? 0;
          t.cacheRead += usage.cached_input_tokens;
          t.output += usage.output_tokens;
        }
        if (type !== 'item.completed') continue;
        if (item.type === 'command_execution') t.codexToolBytes += size(item.aggregated_output);
        if (item.type === 'mcp_tool_call') { t.codexToolBytes += size(item.result); t.mcpCalls++; }
      }
    } else {
      const r = JSON.parse(readFileSync(log, 'utf8')), u = r.usage ?? {};
      t.input += u.input_tokens ?? 0;
      t.cacheWrite += u.cache_creation_input_tokens ?? 0;
      t.cacheRead += u.cache_read_input_tokens ?? 0;
      t.output += u.output_tokens ?? 0;
      if (r.session_id) sessions.add(r.session_id);
    }
  }
  for (const id of sessions) t.claudeToolBytes += claudeToolBytes(id);
  console.log(JSON.stringify(t));
}
