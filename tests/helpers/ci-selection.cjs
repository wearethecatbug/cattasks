const { readFileSync } = require('node:fs');

const separator = ' > ';

function approvedPaths(names) {
  const paths = new Set(names);
  if (paths.size === 0 || paths.size !== names.length) {
    throw new Error('Expected a nonempty list of unique test paths');
  }
  for (const name of paths) {
    if (name.split(separator).some(part => !part || part !== part.trim() || /[\r\n]/.test(part))) {
      throw new Error(`Invalid test path: ${JSON.stringify(name)}`);
    }
    const parentEnd = name.lastIndexOf(separator);
    if (parentEnd !== -1 && !paths.has(name.slice(0, parentEnd))) {
      throw new Error(`Missing approved parent for ${name}`);
    }
  }
  return paths;
}

function scope() {
  return { count: 0, active: null, planned: false };
}

function checkTap(tap, names) {
  const remaining = new Set([...names].map(name => name.replace(/[\\#]/g, '\\$&')));
  const summary = new Map([
    ['tests', names.size], ['pass', names.size], ['fail', 0],
    ['cancelled', 0], ['skipped', 0], ['todo', 0],
  ]);
  const [header, ...lines] = tap.split(/\r?\n/);
  if (header !== 'TAP version 13') throw new Error('Missing Node TAP header');

  // Each four-space indent is a scope of siblings with its own plan and numbering.
  const scopes = [scope()];
  for (const line of lines) {
    const entry = /^((?: {4})*)(?:# Subtest: (.+)|(not ok|ok) (\d+) - (.+)|1\.\.(\d+))$/.exec(line);
    if (entry) {
      const [, indent, started, verdict, number, finished, plan] = entry;
      const depth = indent.length / 4;
      if (started && depth === scopes.length && scopes.at(-1).active !== null) {
        scopes.push(scope());
      }
      const current = scopes[depth];
      if (!current || current.planned) throw new Error(`Unexpected TAP entry: ${line}`);

      if (started) {
        if (current.active !== null || depth !== scopes.length - 1) {
          throw new Error(`Unclosed TAP subtest before: ${line}`);
        }
        current.active = started;
      } else if (verdict) {
        if (scopes.length === depth + 2 && scopes.at(-1).planned) scopes.pop();
        if (depth !== scopes.length - 1 || verdict !== 'ok' || finished !== current.active || Number(number) !== current.count + 1) {
          throw new Error(`Invalid or nonpassing TAP result: ${line}`);
        }
        const path = scopes.map(level => level.active).join(separator);
        if (!remaining.delete(path)) throw new Error(`Unexpected or duplicate test result: ${path}`);
        current.active = null;
        current.count += 1;
      } else {
        if (depth !== scopes.length - 1 || current.active !== null || current.count === 0 || Number(plan) !== current.count) {
          throw new Error(`Invalid TAP plan: ${line}`);
        }
        current.planned = true;
      }
      continue;
    }

    const diagnostic = /^# (tests|pass|fail|cancelled|skipped|todo) (\d+)$/.exec(line);
    if (diagnostic) {
      const [, category, value] = diagnostic;
      if (!scopes[0].planned || summary.get(category) !== Number(value)) {
        throw new Error(`Unexpected TAP summary: ${line}`);
      }
      summary.delete(category);
    } else if (/^\s*(?:TAP version|Bail out!|# Subtest:|(?:not )?ok\b|1\.\.)/.test(line)) {
      throw new Error(`Malformed TAP entry: ${line}`);
    }
  }

  if (!scopes[0].planned) throw new Error('Missing top-level TAP plan');
  if (remaining.size) throw new Error(`Missing test results: ${[...remaining].join(', ')}`);
  if (summary.size) throw new Error(`Missing TAP summary fields: ${[...summary.keys()].join(', ')}`);
}

try {
  const [command, ...args] = process.argv.slice(2);
  if (command === 'pattern') {
    const names = [...approvedPaths(args)].filter(name => !name.includes(separator));
    console.log(`^(?:${names.map(RegExp.escape).join('|')})$`);
  } else if (command === 'check') {
    const [file, pipelineStatus, ...names] = args;
    if (pipelineStatus !== '0') throw new Error(`Test pipeline status: ${pipelineStatus}`);
    const paths = approvedPaths(names);
    checkTap(readFileSync(file, 'utf8'), paths);
    console.log(`Verified ${paths.size} selected tests in ${file}`);
  } else {
    throw new Error('Expected pattern NAME... or check TAP_FILE PIPELINE_STATUS NAME...');
  }
} catch (error) {
  console.error(`CI selection: ${error.message}`);
  process.exitCode = 1;
}
