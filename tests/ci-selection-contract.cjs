const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { mkdtempSync, rmdirSync, rmSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { test } = require('node:test');

const checker = join(__dirname, 'helpers', 'ci-selection.cjs');
const exactName = 'solve [v1].+';
const selection = [exactName, 'group', 'group > child'];
const completeSuite = `
  test(${JSON.stringify(exactName)}, () => {});
  test('group', async (context) => {
    await context.test('child', () => {});
  });
`;

function runNode(args) {
  const env = { ...process.env };
  delete env.NODE_OPTIONS;
  delete env.NODE_TEST_CONTEXT;
  delete env.NODE_V8_COVERAGE;
  const result = spawnSync(process.execPath, args, { encoding: 'utf8', env, timeout: 10_000 });
  assert.ifError(result.error);
  assert.equal(result.signal, null);
  return result;
}

function createFixture(t) {
  const directory = mkdtempSync(join(tmpdir(), 'cattasks-ci-selection-'));
  const fixturePath = join(directory, 'fixture.cjs');
  const tapPath = join(directory, 'results.tap');
  t.after(() => {
    rmSync(fixturePath, { force: true });
    rmSync(tapPath, { force: true });
    rmdirSync(directory);
  });

  return {
    run(source, flags = []) {
      writeFileSync(fixturePath, `const { test } = require('node:test');\n${source}`);
      return runNode(['--test', '--test-reporter=tap', ...flags, fixturePath]);
    },
    check(tap, pipelineStatus, approved) {
      writeFileSync(tapPath, tap);
      return runNode([checker, 'check', tapPath, String(pipelineStatus), ...approved]);
    },
  };
}

function assertStatus(result, expected) {
  assert.equal(result.status, expected, `${result.stdout}\n${result.stderr}`);
}

function assertRejected(result) {
  assert.ok(Number.isInteger(result.status) && result.status !== 0, 'checker must exit nonzero');
}

test('CI selector accepts complete TAP for exact top-level and nested paths', (t) => {
  const fixture = createFixture(t);
  const run = fixture.run(completeSuite);
  assertStatus(run, 0);
  assert.match(run.stdout, /^1\.\.2\r?$/m);
  assert.match(run.stdout, /^# tests 3\r?$/m);
  assertStatus(fixture.check(run.stdout, run.status, selection), 0);
});

test('CI selector pattern runs exact literal names and includes selected descendants', (t) => {
  const fixture = createFixture(t);
  const pattern = runNode([checker, 'pattern', ...selection]);
  assertStatus(pattern, 0);
  assert.ok(pattern.stdout.trim(), 'pattern command must emit a selector');

  const run = fixture.run(`
    ${completeSuite}
    test('solve v123', () => { throw new Error('regex metacharacters were not escaped'); });
    test('prefix solve [v1].+', () => { throw new Error('selector accepted a prefix'); });
    test('solve [v1].+ suffix', () => { throw new Error('selector accepted a suffix'); });
  `, [`--test-name-pattern=${pattern.stdout.trim()}`]);
  assertStatus(run, 0);
  assert.match(run.stdout, /^# tests 3\r?$/m);
  assertStatus(fixture.check(run.stdout, run.status, selection), 0);
});

test('CI selector rejects incomplete, missing, renamed, duplicate and unexpected TAP results', async (t) => {
  const fixture = createFixture(t);
  const complete = fixture.run(completeSuite);
  const unselected = fixture.run(completeSuite, ['--test-name-pattern=^not in the fixture$']);
  const missing = fixture.run(`test(${JSON.stringify(exactName)}, () => {});`);
  const duplicate = fixture.run(`test('sample', () => {}); test('sample', () => {});`);
  for (const run of [complete, unselected, missing, duplicate]) {
    assertStatus(run, 0);
  }
  assert.match(complete.stdout, /^1\.\.2\r?$/m);
  assert.match(complete.stdout, /^# tests 3\r?$/m);
  assert.match(complete.stdout, /^# pass 3\r?$/m);
  assert.match(duplicate.stdout, /^# tests 2\r?$/m);

  const cases = [
    ['empty TAP', '', selection],
    ['no matching Node tests', unselected.stdout, [exactName]],
    ['empty approved selection', complete.stdout, []],
    ['missing summary', complete.stdout.slice(0, complete.stdout.indexOf('# tests 3')), selection],
    ['missing top-level plan', complete.stdout.replace(/^1\.\.2\r?\n/m, ''), selection],
    ['wrong pass count', complete.stdout.replace(/^# pass 3\b/m, '# pass 2'), selection],
    ['missing approved path', missing.stdout, selection],
    ['renamed nested result', complete.stdout, [exactName, 'group', 'group > previous child']],
    ['unexpected nested result', complete.stdout, [exactName, 'group']],
    ['duplicate TAP result', duplicate.stdout, ['sample', 'other']],
    ['duplicate approved path', duplicate.stdout, ['sample', 'sample']],
  ];
  for (const [name, tap, approved] of cases) {
    await t.test(name, () => assertRejected(fixture.check(tap, 0, approved)));
  }
});

test('CI selector rejects nonpassing results and a failed pipeline with complete passing TAP', async (t) => {
  const fixture = createFixture(t);
  const nonpassing = [
    ['skipped', "test('sample', { skip: true }, () => {});", 0],
    ['todo', "test('sample', { todo: true }, () => {});", 0],
    ['fail', "test('sample', () => require('node:assert/strict').fail('expected assertion failure'));", 1],
    ['cancelled', "test('sample', { timeout: 20 }, () => new Promise((resolve) => setTimeout(resolve, 80)));", 1],
  ];

  for (const [category, source, status] of nonpassing) {
    await t.test(category, () => {
      const run = fixture.run(source);
      assertStatus(run, status);
      assert.match(run.stdout, new RegExp(`^# ${category} 1\\r?$`, 'm'));
      // A status of zero forces the checker to reject the TAP itself.
      assertRejected(fixture.check(run.stdout, 0, ['sample']));
    });
  }
  await t.test('nonzero pipeline status', () => {
    const run = fixture.run(completeSuite);
    assertStatus(run, 0);
    assertRejected(fixture.check(run.stdout, 7, selection));
  });
});
