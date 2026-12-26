#!/usr/bin/env node
// Stand-in for both CLIs: plays the next scripted action from $FAKE_DIR/<claude|codex>.json and logs the call.
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
const name = basename(process.argv[1]), args = process.argv.slice(2), dir = process.env.FAKE_DIR;
if (args[0] === 'auth') { console.log(JSON.stringify({ authMethod: process.env.FAKE_AUTH ?? 'claude.ai' })); process.exit(); }
if (args[0] === 'login') { console.error('Logged in using ChatGPT'); process.exit(); }
const prompt = readFileSync(0, 'utf8'), queue = join(dir, `${name}.json`);
const [action, ...rest] = JSON.parse(readFileSync(queue, 'utf8'));
writeFileSync(queue, JSON.stringify(rest));
const leaked = Object.keys(process.env).filter((k) => /^(ANTHROPIC|OPENAI)_/.test(k));
appendFileSync(join(dir, 'calls.jsonl'), JSON.stringify({ name, args, prompt, leaked }) + '\n');
for (const [file, text] of Object.entries(action.write ?? {})) writeFileSync(file, text);
if (action.sleep) await new Promise((r) => setTimeout(r, action.sleep));
if (name === 'claude') {
  console.log(JSON.stringify({ is_error: !!action.error, result: action.error, session_id: 'sess-1', usage: { input_tokens: 10, output_tokens: 5 },
    structured_output: action.error ? undefined : { status: action.question ? 'needs_decision' : 'done', summary: 'ok', question: action.question ?? '' } }));
} else {
  if (!action.error) writeFileSync(args[args.indexOf('-o') + 1], JSON.stringify({ summary: 'ok', findings: action.findings ?? [] }));
  console.log(JSON.stringify(action.error ? { type: 'turn.failed', error: { message: action.error } } : { type: 'turn.completed', usage: { input_tokens: 20, cached_input_tokens: 8, output_tokens: 3 } }));
}
process.exit(action.error ? 1 : 0);
