#!/usr/bin/env bash
# Creates an identical disposable Git project every time: make-demo.sh <new-directory>
set -euo pipefail
dir=${1:?usage: make-demo.sh <new-directory>}
[ ! -e "$dir" ] || { echo "$dir already exists" >&2; exit 1; }
mkdir -p "$dir/src" "$dir/test"
cd "$dir"
cat > package.json <<'EOF'
{ "name": "orch-demo", "private": true, "type": "module", "scripts": { "test": "node --test" } }
EOF
cat > src/duration.js <<'EOF'
/** Formats whole seconds, e.g. 5400 -> "1h 30m". */
export function formatDuration(seconds) {
  const h = Math.floor(seconds / 3600), m = Math.floor((seconds % 3600) / 60), s = seconds % 60;
  return [h && `${h}h`, m && `${m}m`, s && `${s}s`].filter(Boolean).join(' ') || '0s';
}
EOF
cat > test/duration.test.js <<'EOF'
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { formatDuration } from '../src/duration.js';

test('formatDuration', () => {
  assert.equal(formatDuration(5400), '1h 30m');
  assert.equal(formatDuration(0), '0s');
});
EOF
git init -q -b main
git add .
git -c user.name=demo -c user.email=demo@localhost commit -qm 'Initial demo project'
echo "$dir"
