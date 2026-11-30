import assert from 'node:assert/strict';
import { cp, lstat, mkdir, mkdtemp, readFile, symlink, writeFile } from 'node:fs/promises';
import { join, relative } from 'node:path';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { configure, installSkillSource, installUserInstructions } from '../.build/setup.js';
import { logCodexActivity, logCodexError, runCodex } from '../.build/codex.js';
import { TaskGit } from '../.build/git.js';
import { drive } from '../.build/driver.js';
import { durableCheckpoint, exportCheckpoint } from '../.build/checkpoint.js';
import { restoreCheckpoint, validateCheckpoint } from '../.build/resume.js';
import { actionsProviderRun, exec, checkpoint, fixture, logger, mcpProvider, message, provider, reasoning, repository, root, tool, updatePlan } from './helpers.mjs';

const plan = 'Implement the supplied plan autonomously. Ask only when clarification is indispensable.';
test('Codex failure events classify only current eligible main-turn failures', async t => {
  const f = await fixture(t), r = await repository(f);
  const binary = join(f.job.tools, 'node_modules/.bin/codex');
  const started = { type: 'thread.started', thread_id: 'fixture-session-8712' };
  const failure = message => ({ type: 'turn.failed', error: { message } });
  const cases = [
    { name: 'transient-zero', events: [started, failure('HTTP 503 service unavailable')], exit: 0, reason: 'native_provider_transient' },
    { name: 'transient-nonzero', events: [started, { type: 'error', message: 'HTTP 503 service unavailable' }, failure('HTTP 503 service unavailable')], exit: 1, reason: 'native_provider_transient' },
    { name: 'quota', events: [started, failure('HTTP 429 insufficient_quota')], exit: 0, reason: 'codex_native_failure', rejection: 'permanent_provider_error' },
    { name: 'pre-session', events: [failure('HTTP 503 service unavailable')], exit: 1, reason: 'command_failed', rejection: 'session_not_started' },
    { name: 'completed', events: [started, failure('HTTP 503 service unavailable'), { type: 'turn.completed' }], exit: 1, reason: 'command_failed', rejection: 'turn_already_completed' },
    { name: 'progress', events: [started, { type: 'error', message: 'HTTP 503 service unavailable' }, { type: 'item.started', item: { id: 'tool-1', type: 'command_execution' } }], exit: 1, reason: 'command_failed', rejection: 'unclassified_native_failure' },
    { name: 'stderr-only', events: [started], exit: 1, reason: 'command_failed', rejection: 'unclassified_native_failure' },
    { name: 'signal', events: [started, failure('HTTP 503 service unavailable')], signal: 'TERM', reason: 'command_failed', rejection: 'non_quiescent_or_signal_exit' },
    { name: 'missing-message', events: [started, { type: 'turn.failed' }], exit: 0, reason: 'codex_native_failure', rejection: 'unclassified_native_failure' },
  ];
  for (const entry of cases) {
    f.records.length = 0;
    const lines = entry.events.map(event => JSON.stringify(event)).join('\n');
    const termination = entry.signal ? `kill -${entry.signal} $$` : `exit ${entry.exit}`;
    await writeFile(binary, `#!/bin/sh\ncat <<'EVENTS'\n${lines}\nEVENTS\nprintf '%s' 'HTTP 503 stderr-only fixture' >&2\n${termination}\n`, { mode: 0o700 });
    await assert.rejects(runCodex(f.job, r.cwd, 'Continue the fixture.', f.log, 30000, entry.name), error => {
      assert.equal(error.reason, entry.reason, entry.name);
      if (entry.rejection) assert.equal(error.details.auto_continue_rejection_reason, entry.rejection, entry.name);
      else assert.equal(error.details.auto_continue_eligible, true);
      return true;
    });
    if (entry.name === 'transient-nonzero') assert.equal(f.records.filter(record => record.event === 'runtime.provider').length, 1);
    if (entry.name === 'missing-message') assert.equal(f.records.filter(record => record.event === 'runtime.provider').length, 1);
  }
});

for (const scenario of ['503', '529', '429', '401', '403', '400', 'quota', 'disconnect']) test(`real Codex classifies ${scenario} provider response`, async t => {
  const f = await fixture(t), r = await repository(f);
  const api = await provider(t, () => scenario === 'disconnect'
    ? { disconnect: true, events: [{ type: 'response.output_item.added', item: { id: 'm1', type: 'message', role: 'assistant', content: [], status: 'in_progress' } }] }
    : { status: scenario === 'quota' ? 429 : Number(scenario), body: { error: {
      type: scenario === '400' ? 'invalid_request_error' : 'fixture_error',
      code: scenario === 'quota' ? 'insufficient_quota' : scenario === '400' ? 'invalid_request' : 'fixture_error', message: 'private-provider-body-5891' } } });
  await configure(f.job, api.config + `\nrequest_max_retries = ${scenario === '529' ? 1 : 0}\nstream_max_retries = 0\n`, f.log);
  let observed;
  await assert.rejects(runCodex(f.job, r.cwd, 'Exercise the provider failure.', f.log, 60000, scenario, undefined, id => { observed = id; }), error => {
    const transient = ['503', '529', '429', 'disconnect'].includes(scenario);
    if (transient) assert.equal(error.reason, 'native_provider_transient');
    else {
      assert.ok(['command_failed', 'codex_native_failure'].includes(error.reason));
      assert.equal(error.details.provider_error_class, 'permanent_provider_error');
      assert.equal(error.details.auto_continue_rejection_reason, 'permanent_provider_error');
      assert.equal(error.details.http_status, ['quota', '400'].includes(scenario) ? null : Number(scenario));
    }
    assert.equal(error.details.auto_continue_eligible, transient);
    f.log.failure(error);
    return true;
  });
  assert.ok(observed, 'the real provider failure must occur after session startup');
  assert.ok(api.requests.length > 0);
  if (scenario === '529') assert.ok(api.requests.length >= 2, 'Codex must exhaust a retry');
  assert.doesNotMatch(f.lines.join('\n'), /private-provider-body-5891|fixture-api-credential-9374/);
});

for (const scenario of ['503', '401', 'quota', 'pre-session']) test(`Actions diagnostics reconstruct Codex ${scenario} failure`, async t => {
  const f = await fixture(t), r = await repository(f);
  const api = await provider(t, () => ({ status: scenario === 'quota' ? 429 : scenario === '401' ? 401 : 503,
    body: { error: { code: scenario === 'quota' ? 'insufficient_quota' : 'fixture_error', message: 'private-codex-response-8427' } } }));
  await configure(f.job, api.config + '\nrequest_max_retries = 0\nstream_max_retries = 0\n', f.log);
  if (scenario === 'pre-session') await writeFile(join(f.job.tools, 'node_modules/.bin/codex'),
    '#!/bin/sh\nprintf \'%s\\n\' \'{"type":"error","message":"HTTP 503 service unavailable"}\'\nexit 1\n', { mode: 0o700 });
  const captured = await actionsProviderRun(f, r.cwd);
  const output = captured.stdout.split('\n').filter(line => !line.startsWith('::add-mask::') && !line.startsWith('::debug::')).join('\n');
  assert.doesNotMatch(output + captured.stderr, /private-codex-response-8427|fixture-api-credential-9374|fixture-github-credential-6241/);
  const failed = captured.records.find(record => record.event === 'runtime.failed');
  const outcome = captured.records.find(record => record.event === 'runtime.outcome');
  assert.equal(failed.repository, 'fixture/repo'); assert.equal(failed.run_id, '13');
  assert.equal(failed.run_attempt, '1'); assert.equal(failed.root_run_id, '13'); assert.equal(failed.continuation_count, 0);
  assert.equal(failed.runner, 'codex'); assert.ok(failed.runner_version);
  for (const key of ['session_id', 'provider_error_class', 'transient', 'http_status', 'cause_code', 'exit_code',
    'native_cause', 'recovery_reason', 'auto_continue_rejection_reason', 'corrective_action']) {
    assert.ok(Object.hasOwn(failed, key), key); assert.notEqual(failed[key], undefined, key);
  }
  assert.equal(failed.auto_continue_eligible, scenario === '503');
  assert.equal(failed.provider_error_class, scenario === '401' || scenario === 'quota' ? 'permanent_provider_error' : 'transient_provider_error');
  assert.equal(failed.transient, scenario === '503' || scenario === 'pre-session');
  assert.equal(failed.http_status, { '503': 503, '401': 401, quota: null, 'pre-session': 503 }[scenario]);
  assert.equal(failed.cause_code, null);
  assert.equal(failed.auto_continue_rejection_reason, scenario === '503' ? null : scenario === 'pre-session' ? 'session_not_started' : 'permanent_provider_error');
  assert.equal(outcome.reason, failed.reason); assert.equal(outcome.recovery_reason, failed.recovery_reason);
  assert.equal(outcome.auto_continue_eligible, failed.auto_continue_eligible);
  assert.ok(failed.corrective_action);
  const providerRecord = captured.records.find(record => record.event === 'runtime.provider');
  for (const key of ['provider_error_class', 'transient', 'http_status', 'cause_code', 'native_cause', 'corrective_action']) assert.ok(Object.hasOwn(providerRecord, key));
  if (scenario === 'pre-session') { assert.equal(failed.auto_continue_rejection_reason, 'session_not_started'); assert.equal(failed.session_id, null); }
  if (scenario === '503') {
    const exported = captured.records.find(record => record.event === 'checkpoint.export');
    assert.equal(exported.native_outcome, 'failed'); assert.equal(exported.recovery_reason, 'native_provider_transient');
    const completed = captured.records.find(record => record.event === 'checkpoint.complete');
    assert.equal(completed.recovery_reason, 'native_provider_transient'); assert.equal(completed.artifact_id, 55);
  }
});
test('real Codex activity redacts outside paths for direct runner callers', async t => {
  const f = await fixture(t), r = await repository(f);
  const api = await provider(t, [[reasoning(`Inspect /outside/private.txt and ${join(r.cwd, 'README.md')} via /v1/messages.`),
    message('Fixture completed.')]]);
  await configure(f.job, api.config, f.log);
  await runCodex(f.job, r.cwd, 'Inspect the fixture.', f.log, 60000, 'outside-path');
  const output = f.lines.join('\n');
  assert.match(output, /<outside-workspace> and README\.md via \/v1\/messages/);
  assert.doesNotMatch(output, /\/outside\/private\.txt/);
});

test('real Codex streams reads, edits and command failures without logging their output', async t => {
  const f = await fixture(t), r = await repository(f);
  await writeFile(join(r.cwd, 'private-output.txt'), 'private-tool-output-9158\n');
  const patch = '*** Begin Patch\n*** Update File: README.md\n@@\n-Fixture repository\n+private-patch-content-7281\n*** End Patch';
  const api = await provider(t, [[tool('cat README.md', 'read')],
    [tool(`apply_patch <<'PATCH'\n${patch}\nPATCH`, 'edit')],
    [tool("printf '%s' 'fixture-api-credential-9374'; printf '%s' 'private-inline-task-content-3982'; cat private-output.txt; exit 7", 'failure')],
    [message('private-agent-message-1682')]]);
  await configure(f.job, api.config, f.log);
  const result = await runCodex(f.job, r.cwd, 'private-task-prompt-4197', f.log, 60000, 'activity');
  assert.equal(await readFile(join(r.cwd, 'README.md'), 'utf8'), 'private-patch-content-7281\n');
  const records = f.records.filter(record => record.event === 'runtime.tool');
  const commands = records.filter(record => record.item_type === 'command_execution');
  assert.deepEqual(commands.map(record => record.phase), ['started', 'completed', 'started', 'completed']);
  assert.equal(commands[0].item_id, commands[1].item_id);
  assert.equal(commands[2].item_id, commands[3].item_id);
  assert.equal(commands[0].command_name, 'cat'); assert.equal(commands[2].command_name, 'printf');
  assert.equal(commands[1].exit_code, 0);
  assert.equal(commands[3].exit_code, 7); assert.equal(commands[3].level, 'INFO');
  const edits = records.filter(record => record.item_type === 'file_change');
  assert.deepEqual(edits.map(record => record.phase), ['started', 'completed']);
  assert.equal(edits[0].item_id, edits[1].item_id);
  const edit = edits[1]; assert.equal(edit.status, 'completed');
  assert.equal(edit.changes.length, 1); assert.ok(edit.changes[0].path.endsWith('README.md'));
  assert.equal(edit.changes[0].kind, 'update');
  for (const record of records) {
    assert.equal(record.session_id, result.session);
    assert.equal(record.run_id, '13'); assert.equal(record.run_attempt, '1');
  }
  const logged = JSON.stringify(records);
  assert.doesNotMatch(logged, /Fixture repository|private-tool-output-9158|private-patch-content-7281|private-agent-message-1682|private-task-prompt-4197|private-inline-task-content-3982|fixture-api-credential-9374/);
  assert.ok(f.lines.some(line => line.includes('[edit]') && line.includes('README.md')));
  assert.doesNotMatch(f.lines.join('\n'), /private-tool-output-9158|private-inline-task-content-3982|fixture-api-credential-9374/);
});

test('real Codex suppresses patch bodies for a quoted outside directory', async t => {
  const f = await fixture(t), r = await repository(f), outside = join(f.temporary, 'outside directory');
  await mkdir(outside);
  await writeFile(join(outside, 'config.txt'), 'old-unregistered-secret-5724\n');
  const patch = '*** Begin Patch\n*** Update File: config.txt\n@@\n-old-unregistered-secret-5724\n+new-unregistered-secret-5724\n*** End Patch';
  const api = await provider(t, [[tool(`cd '${outside}' && apply_patch <<'PATCH'\n${patch}\nPATCH`, 'outside-edit')], [message('Finished outside edit.')]]);
  await configure(f.job, api.config, f.log);
  await runCodex(f.job, r.cwd, 'Apply the fixture change.', f.log, 60000, 'outside');
  assert.equal(await readFile(join(outside, 'config.txt'), 'utf8'), 'new-unregistered-secret-5724\n');
  assert.ok(f.lines.some(line => line.includes('[edit]') && line.includes('<outside-workspace>')));
  assert.doesNotMatch(f.lines.join('\n'), /old-unregistered-secret-5724|new-unregistered-secret-5724/);
});

test('real Codex suppresses a patch moved into a sensitive file', async t => {
  const f = await fixture(t), r = await repository(f);
  await writeFile(join(r.cwd, 'config.txt'), 'old-unregistered-secret-6249\n');
  const patch = '*** Begin Patch\n*** Update File: config.txt\n*** Move to: .env\n@@\n-old-unregistered-secret-6249\n+new-unregistered-secret-6249\n*** End Patch';
  const api = await provider(t, [[tool(`cd . && apply_patch <<'PATCH'\n${patch}\nPATCH`, 'move-edit')], [message('Finished moving the file.')]]);
  await configure(f.job, api.config, f.log);
  await runCodex(f.job, r.cwd, 'Move the fixture file.', f.log, 60000, 'sensitive-move');
  assert.equal(await readFile(join(r.cwd, '.env'), 'utf8'), 'new-unregistered-secret-6249\n');
  assert.ok(f.lines.some(line => line.includes('[edit]')));
  assert.doesNotMatch(f.lines.join('\n'), /old-unregistered-secret-6249|new-unregistered-secret-6249/);
});

test('real Codex withholds Docker authentication configuration diffs', async t => {
  const f = await fixture(t), r = await repository(f);
  const oldAuth = Buffer.from('fixture-user:old-registry-password-7412').toString('base64');
  const newAuth = Buffer.from('fixture-user:new-registry-password-7412').toString('base64');
  const before = JSON.stringify({ auths: { 'registry.invalid': { auth: oldAuth } } });
  const after = JSON.stringify({ auths: { 'registry.invalid': { auth: newAuth } } });
  await mkdir(join(r.cwd, '.docker'));
  await writeFile(join(r.cwd, '.docker/config.json'), before + '\n');
  const patch = `*** Begin Patch\n*** Update File: .docker/config.json\n@@\n-${before}\n+${after}\n*** End Patch`;
  const api = await provider(t, [[tool(`apply_patch <<'PATCH'\n${patch}\nPATCH`, 'docker-edit')], [message('Docker fixture updated.')]]);
  await configure(f.job, api.config, f.log);
  await runCodex(f.job, r.cwd, 'Update the fixture.', f.log, 60000, 'docker-config');
  assert.equal(await readFile(join(r.cwd, '.docker/config.json'), 'utf8'), after + '\n');
  assert.ok(!f.log.protectedValues.includes(oldAuth)); assert.ok(!f.log.protectedValues.includes(newAuth));
  assert.ok(f.lines.some(line => line.includes('[edit]') && line.includes('sensitive file')));
  assert.ok(!f.lines.join('\n').includes(oldAuth)); assert.ok(!f.lines.join('\n').includes(newAuth));
});

test('real Codex suppresses a moved symlink diff after its sensitive target becomes unobservable', async t => {
  const f = await fixture(t), r = await repository(f);
  await writeFile(join(r.cwd, '.env'), 'old-unregistered-secret-4398\n');
  await symlink('.env', join(r.cwd, 'settings'));
  const patch = '*** Begin Patch\n*** Update File: settings\n*** Move to: config.txt\n@@\n-old-unregistered-secret-4398\n+new-unregistered-secret-4398\n*** End Patch';
  const command = `/bin/bash -c "cd . && apply_patch <<'PATCH'\n${patch}\nPATCH"`;
  const api = await provider(t, [[tool(command, 'symlink-move')], [message('Finished moving the file.')]]);
  await configure(f.job, api.config, f.log);
  await runCodex(f.job, r.cwd, 'Move the fixture file.', f.log, 60000, 'symlink-move');
  assert.equal(await readFile(join(r.cwd, 'config.txt'), 'utf8'), 'new-unregistered-secret-4398\n');
  await assert.rejects(readFile(join(r.cwd, 'settings')), { code: 'ENOENT' });
  assert.ok(f.lines.some(line => line.includes('[edit]') && line.includes('working directory unknown')));
  assert.doesNotMatch(f.lines.join('\n'), /old-unregistered-secret-4398|new-unregistered-secret-4398/);
});

test('Codex command events suppress the diff after a real symlink move', async t => {
  const f = await fixture(t), r = await repository(f);
  await writeFile(join(r.cwd, '.env'), 'old-unregistered-secret-4398\n');
  await symlink('.env', join(r.cwd, 'settings'));
  const triple = process.arch === 'arm64' ? 'aarch64-unknown-linux-musl' : 'x86_64-unknown-linux-musl';
  const native = join(root, 'node_modules', '@openai', `codex-linux-${process.arch}`, 'vendor', triple, 'bin', 'codex');
  const binary = join(f.temporary, 'apply_patch'); await symlink(native, binary);
  const patch = '*** Begin Patch\n*** Update File: settings\n*** Move to: config.txt\n@@\n-old-unregistered-secret-4398\n+new-unregistered-secret-4398\n*** End Patch';
  const { stdout } = await exec(binary, [patch], { cwd: r.cwd, env: f.job.env });
  assert.equal(await readFile(join(r.cwd, 'config.txt'), 'utf8'), 'new-unregistered-secret-4398\n');
  await assert.rejects(readFile(join(r.cwd, 'settings')), { code: 'ENOENT' });
  const event = { type: 'item.completed', item: { id: 'symlink-move', type: 'command_execution', status: 'completed', exit_code: 0,
    command: `apply_patch <<'PATCH'\n${patch}\nPATCH`, aggregated_output: stdout } };
  logCodexActivity(f.log, event, 'fixture-session', r.cwd);
  assert.ok(f.lines.some(line => line.includes('[edit]') && line.includes('original source path unverified')));
  assert.doesNotMatch(f.lines.join('\n'), /old-unregistered-secret-4398|new-unregistered-secret-4398/);
});

test('Codex command events suppress an expanded external patch target', async t => {
  const f = await fixture(t), r = await repository(f), outside = join(f.temporary, 'external.txt');
  await writeFile(outside, 'old-unregistered-secret-5267\n');
  const triple = process.arch === 'arm64' ? 'aarch64-unknown-linux-musl' : 'x86_64-unknown-linux-musl';
  const native = join(root, 'node_modules', '@openai', `codex-linux-${process.arch}`, 'vendor', triple, 'bin', 'codex');
  await symlink(native, join(f.temporary, 'apply_patch'));
  const patch = '*** Begin Patch\n*** Update File: $TARGET\n@@\n-old-unregistered-secret-5267\n+new-unregistered-secret-5267\n*** End Patch';
  const command = `apply_patch <<PATCH\n${patch}\nPATCH`;
  const { stdout } = await exec('/bin/bash', ['-c', command], { cwd: r.cwd,
    env: { ...f.job.env, TARGET: outside, PATH: `${f.temporary}:${f.job.env.PATH}` } });
  assert.equal(await readFile(outside, 'utf8'), 'new-unregistered-secret-5267\n');
  logCodexActivity(f.log, { type: 'item.completed', item: { id: 'expanded', type: 'command_execution', status: 'completed',
    exit_code: 0, command, aggregated_output: stdout } }, 'fixture-session', r.cwd);
  assert.ok(f.lines.some(line => line.includes('[edit]') && line.includes('shell expansion unresolved')));
  assert.doesNotMatch(f.lines.join('\n'), /old-unregistered-secret-5267|new-unregistered-secret-5267/);
});

test('Codex command events suppress diffs when a patch leaves a dangling symlink', async t => {
  const f = await fixture(t), r = await repository(f);
  await writeFile(join(r.cwd, '.env'), 'old-unregistered-secret-3926\n');
  await symlink('.env', join(r.cwd, 'settings'));
  const triple = process.arch === 'arm64' ? 'aarch64-unknown-linux-musl' : 'x86_64-unknown-linux-musl';
  const native = join(root, 'node_modules', '@openai', `codex-linux-${process.arch}`, 'vendor', triple, 'bin', 'codex');
  const binary = join(f.temporary, 'apply_patch'); await symlink(native, binary);
  const patch = '*** Begin Patch\n*** Update File: settings\n@@\n-old-unregistered-secret-3926\n+new-unregistered-secret-3926\n*** Delete File: .env\n*** End Patch';
  const { stdout } = await exec(binary, [patch], { cwd: r.cwd, env: f.job.env });
  assert.ok((await lstat(join(r.cwd, 'settings'))).isSymbolicLink());
  await assert.rejects(readFile(join(r.cwd, 'settings')), { code: 'ENOENT' });
  logCodexActivity(f.log, { type: 'item.completed', item: { id: 'dangling', type: 'command_execution', status: 'completed',
    exit_code: 0, command: `apply_patch <<'PATCH'\n${patch}\nPATCH`, aggregated_output: stdout } }, 'fixture-session', r.cwd);
  assert.ok(f.lines.some(line => line.includes('[edit]') && line.includes('<outside-workspace>')));
  assert.doesNotMatch(f.lines.join('\n'), /old-unregistered-secret-3926|new-unregistered-secret-3926/);
});

test('Codex command events suppress update diffs when the patched alias is deleted', async t => {
  const f = await fixture(t), r = await repository(f);
  await writeFile(join(r.cwd, '.env'), 'old-unregistered-secret-3726\n');
  await symlink('.env', join(r.cwd, 'settings'));
  const triple = process.arch === 'arm64' ? 'aarch64-unknown-linux-musl' : 'x86_64-unknown-linux-musl';
  const native = join(root, 'node_modules', '@openai', `codex-linux-${process.arch}`, 'vendor', triple, 'bin', 'codex');
  const binary = join(f.temporary, 'apply_patch'); await symlink(native, binary);
  const patch = '*** Begin Patch\n*** Update File: settings\n@@\n-old-unregistered-secret-3726\n+new-unregistered-secret-3726\n*** Delete File: settings\n*** End Patch';
  const { stdout } = await exec(binary, [patch], { cwd: r.cwd, env: f.job.env });
  await assert.rejects(lstat(join(r.cwd, 'settings')), { code: 'ENOENT' });
  logCodexActivity(f.log, { type: 'item.completed', item: { id: 'deleted-alias', type: 'command_execution', status: 'completed',
    exit_code: 0, command: `apply_patch <<'PATCH'\n${patch}\nPATCH`, aggregated_output: stdout } }, 'fixture-session', r.cwd);
  assert.ok(f.lines.some(line => line.includes('[edit]') && line.includes('post-patch state unverified')));
  assert.doesNotMatch(f.lines.join('\n'), /old-unregistered-secret-3726|new-unregistered-secret-3726/);
});

test('Codex command events suppress diffs after the patched alias is replaced', async t => {
  const f = await fixture(t), r = await repository(f);
  await writeFile(join(r.cwd, '.env'), 'old-unregistered-secret-2983\n');
  await symlink('.env', join(r.cwd, 'settings'));
  const triple = process.arch === 'arm64' ? 'aarch64-unknown-linux-musl' : 'x86_64-unknown-linux-musl';
  const native = join(root, 'node_modules', '@openai', `codex-linux-${process.arch}`, 'vendor', triple, 'bin', 'codex');
  await symlink(native, join(f.temporary, 'apply_patch'));
  const patch = '*** Begin Patch\n*** Update File: settings\n@@\n-old-unregistered-secret-2983\n+new-unregistered-secret-2983\n*** End Patch';
  const command = `apply_patch <<'PATCH' && rm settings && printf ordinary > settings\n${patch}\nPATCH`;
  const { stdout } = await exec('/bin/bash', ['-c', command], { cwd: r.cwd, env: { ...f.job.env, PATH: `${f.temporary}:${f.job.env.PATH}` } });
  assert.ok((await lstat(join(r.cwd, 'settings'))).isFile());
  logCodexActivity(f.log, { type: 'item.completed', item: { id: 'replaced-alias', type: 'command_execution', status: 'completed',
    exit_code: 0, command, aggregated_output: stdout } }, 'fixture-session', r.cwd);
  assert.ok(f.lines.some(line => line.includes('[edit]') && line.includes('post-patch state unverified')));
  assert.doesNotMatch(f.lines.join('\n'), /old-unregistered-secret-2983|new-unregistered-secret-2983/);
});

test('Codex command events suppress diffs after process substitution replaces the alias', async t => {
  const f = await fixture(t), r = await repository(f);
  await writeFile(join(r.cwd, '.env'), 'old-unregistered-secret-9183\n');
  await symlink('.env', join(r.cwd, 'settings'));
  const triple = process.arch === 'arm64' ? 'aarch64-unknown-linux-musl' : 'x86_64-unknown-linux-musl';
  const native = join(root, 'node_modules', '@openai', `codex-linux-${process.arch}`, 'vendor', triple, 'bin', 'codex');
  await symlink(native, join(f.temporary, 'apply_patch'));
  const patch = '*** Begin Patch\n*** Update File: settings\n@@\n-old-unregistered-secret-9183\n+new-unregistered-secret-9183\n*** End Patch';
  const command = `apply_patch <<'PATCH' > >(python3 -c 'import os,sys; sys.stdin.read(); os.unlink("settings"); open("settings","w").write("ordinary")')\n${patch}\nPATCH`;
  const { stdout } = await exec('/bin/bash', ['-c', command], { cwd: r.cwd, env: { ...f.job.env, PATH: `${f.temporary}:${f.job.env.PATH}` } });
  assert.ok((await lstat(join(r.cwd, 'settings'))).isFile());
  logCodexActivity(f.log, { type: 'item.completed', item: { id: 'substitution', type: 'command_execution', status: 'completed',
    exit_code: 0, command, aggregated_output: stdout } }, 'fixture-session', r.cwd);
  assert.ok(f.lines.some(line => line.includes('[edit]') && line.includes('post-patch state unverified')));
  assert.doesNotMatch(f.lines.join('\n'), /old-unregistered-secret-9183|new-unregistered-secret-9183/);
});

test('Codex command events do not report skipped or failed background patches as applied', async t => {
  const f = await fixture(t), r = await repository(f);
  const triple = process.arch === 'arm64' ? 'aarch64-unknown-linux-musl' : 'x86_64-unknown-linux-musl';
  const native = join(root, 'node_modules', '@openai', `codex-linux-${process.arch}`, 'vendor', triple, 'bin', 'codex');
  await symlink(native, join(f.temporary, 'apply_patch'));
  const patch = '*** Begin Patch\n*** Update File: README.md\n@@\n-missing fixture content\n+replacement\n*** End Patch';
  const env = { ...f.job.env, PATH: `${f.temporary}:${f.job.env.PATH}` };
  for (const command of [`true || apply_patch <<'PATCH'\n${patch}\nPATCH`, `apply_patch <<'PATCH' &\n${patch}\nPATCH`]) {
    const { stdout } = await exec('/bin/bash', ['-c', command], { cwd: r.cwd, env });
    logCodexActivity(f.log, { type: 'item.completed', item: { id: 'not-applied', type: 'command_execution', status: 'completed',
      exit_code: 0, command, aggregated_output: stdout } }, 'fixture-session', r.cwd);
  }
  assert.equal(await readFile(join(r.cwd, 'README.md'), 'utf8'), 'Fixture repository\n');
  assert.ok(!f.lines.some(line => line.includes('[edit]')));
});

test('Codex command events report a successful patch after an independent condition', async t => {
  const f = await fixture(t), r = await repository(f);
  const triple = process.arch === 'arm64' ? 'aarch64-unknown-linux-musl' : 'x86_64-unknown-linux-musl';
  const native = join(root, 'node_modules', '@openai', `codex-linux-${process.arch}`, 'vendor', triple, 'bin', 'codex');
  await symlink(native, join(f.temporary, 'apply_patch'));
  const patch = '*** Begin Patch\n*** Update File: README.md\n@@\n-Fixture repository\n+Updated fixture\n*** End Patch';
  const command = `false || true; apply_patch <<'PATCH'\n${patch}\nPATCH`;
  const { stdout } = await exec('/bin/bash', ['-c', command], { cwd: r.cwd, env: { ...f.job.env, PATH: `${f.temporary}:${f.job.env.PATH}` } });
  assert.equal(await readFile(join(r.cwd, 'README.md'), 'utf8'), 'Updated fixture\n');
  logCodexActivity(f.log, { type: 'item.completed', item: { id: 'applied', type: 'command_execution', status: 'completed',
    exit_code: 0, command, aggregated_output: stdout } }, 'fixture-session', r.cwd);
  assert.ok(f.lines.some(line => line.includes('[edit]') && line.includes('README.md')));
  assert.ok(f.lines.some(line => line.includes('+Updated fixture')));
});

test('Codex command events suppress patch diffs after option-only cd', async t => {
  const f = await fixture(t), r = await repository(f), outside = join(f.temporary, 'home');
  await mkdir(outside); await writeFile(join(outside, 'config.txt'), 'old-unregistered-secret-1948\n');
  const triple = process.arch === 'arm64' ? 'aarch64-unknown-linux-musl' : 'x86_64-unknown-linux-musl';
  const native = join(root, 'node_modules', '@openai', `codex-linux-${process.arch}`, 'vendor', triple, 'bin', 'codex');
  await symlink(native, join(f.temporary, 'apply_patch'));
  const patch = '*** Begin Patch\n*** Update File: config.txt\n@@\n-old-unregistered-secret-1948\n+new-unregistered-secret-1948\n*** End Patch';
  const command = `cd -P && apply_patch <<'PATCH'\n${patch}\nPATCH`;
  const { stdout } = await exec('/bin/bash', ['-c', command], { cwd: r.cwd,
    env: { ...f.job.env, HOME: outside, PATH: `${f.temporary}:${f.job.env.PATH}` } });
  assert.equal(await readFile(join(outside, 'config.txt'), 'utf8'), 'new-unregistered-secret-1948\n');
  logCodexActivity(f.log, { type: 'item.completed', item: { id: 'option-cd', type: 'command_execution', status: 'completed',
    exit_code: 0, command, aggregated_output: stdout } }, 'fixture-session', r.cwd);
  assert.ok(f.lines.some(line => line.includes('[edit]') && line.includes('working directory unknown')));
  assert.doesNotMatch(f.lines.join('\n'), /old-unregistered-secret-1948|new-unregistered-secret-1948/);
});

test('Codex identity failures retain the conflicting session ID', async t => {
  const f = await fixture(t), r = await repository(f), binary = join(f.job.tools, 'node_modules/.bin/codex');
  const expected = 'expected-session-1428', observed = 'observed-session-2428';
  for (const exit of [0, 1]) {
    await writeFile(binary, `#!/bin/sh\nprintf '%s\\n' '{"type":"thread.started","thread_id":"${observed}"}' '{"type":"turn.completed"}'\nexit ${exit}\n`, { mode: 0o700 });
    await assert.rejects(runCodex(f.job, r.cwd, 'Continue the fixture.', f.log, 60000, `identity-${exit}`, expected), error => {
      assert.equal(error.reason, exit ? 'command_failed' : 'conversation_identity_changed');
      assert.equal(error.details.expected_session, expected); assert.equal(error.details.observed_session, observed);
      f.log.failure(error); return true;
    });
    const failure = f.records.at(-1);
    assert.equal(failure.expected_session, expected); assert.equal(failure.observed_session, observed);
  }
});

test('Codex command events suppress move diffs for sensitive destinations', () => {
  const { log, lines } = logger();
  const patch = '*** Begin Patch\n*** Update File: config.txt\n*** Move to: .env\n@@\n-old-unregistered-secret-6249\n+new-unregistered-secret-6249\n*** End Patch';
  const event = { type: 'item.completed', item: { id: 'move-edit', type: 'command_execution', status: 'completed', exit_code: 0,
    command: `cd . && apply_patch <<'PATCH'\n${patch}\nPATCH` } };
  logCodexActivity(log, event, 'session-1', process.cwd());
  assert.ok(lines.some(line => line.includes('[edit]') && line.includes('sensitive file')));
  assert.doesNotMatch(lines.join('\n'), /old-unregistered-secret-6249|new-unregistered-secret-6249/);
});

test('real Codex folds reasoning while keeping the final reply in the result', async t => {
  const f = await fixture(t), r = await repository(f);
  const api = await provider(t, [[reasoning('Inspect the fixture first.'),
    updatePlan([{ step: 'Inspect the fixture', status: 'in_progress' }])], [message('Final fixture response.')]]);
  await configure(f.job, api.config, f.log);
  const result = await runCodex(f.job, r.cwd, 'Inspect the fixture.', f.log, 60000, 'readable');
  assert.equal(result.result.trim(), 'Final fixture response.');
  assert.ok(f.timeline.some(entry => entry.level === 'group' && entry.line === 'Thinking'));
  assert.ok(f.lines.some(line => line.includes('Inspect the fixture first.')));
  assert.doesNotMatch(f.lines.join('\n'), /Final fixture response\./);
});

test('Codex todo-list updates render the current plan', () => {
  const { log, timeline, lines } = logger();
  logCodexActivity(log, { type: 'item.updated', item: { id: 'plan-1', type: 'todo_list',
    items: [{ text: 'Inspect the fixture', completed: false }, { text: 'Apply the change', completed: true }] } }, 'session-1', process.cwd());
  assert.ok(timeline.some(entry => entry.level === 'group' && entry.line === 'Plan'));
  assert.ok(lines.some(line => line.includes('[ ] Inspect the fixture')));
  assert.ok(lines.some(line => line.includes('[x] Apply the change')));
});
test('native activity logs allowlisted metadata with bounded changes and no argument bodies', () => {
  const { log, records } = logger();
  log.protect('private-path-fragment');
  const item = (type, fields = {}) => ({ type: 'item.completed', item: { id: 'item-1', type, ...fields } });
  for (const event of [
    item('mcp_tool_call', { server: 'github', tool: 'get_issue', status: 'failed', arguments: { private: 'private-arguments' }, result: { text: 'private-result' }, error: { message: 'private-error' } }),
    item('collab_tool_call', { tool: 'spawn_agent', receiver_thread_ids: ['child-session'], status: 'completed', prompt: 'private-delegation', agents_states: { child: { message: 'private-agent-result' } } }),
    item('web_search', { query: 'private-query', action: { type: 'search' }, results: ['private-search-result'] }),
    item('command_execution', { command: 'cat README.md\nprivate-command-body', aggregated_output: 'private-command-output', exit_code: 0, status: 'completed' }),
    item('command_execution', { command: `/bin/bash -c "printf '%s' 'private-inline-pr-body' > /tmp/pr-body.md"`, exit_code: 0, status: 'completed' }),
    item('command_execution', { command: 'private-command-name-' + 'x'.repeat(1000), exit_code: 0, status: 'completed' }),
    item('file_change', { changes: [{ path: 'repo/private-path-fragment/' + 'x'.repeat(1000), kind: 'update' }], status: 'completed' }),
    item('file_change', { changes: Array.from({ length: 105 }, (_, index) => ({ path: `file-${index}`, kind: 'update', diff: 'private-diff' })), status: 'completed' }),
  ]) logCodexActivity(log, event, 'session-1');
  assert.equal(records.length, 8); assert.equal(records[0].level, 'INFO');
  assert.equal(records[0].server, 'github'); assert.equal(records[0].tool, 'get_issue');
  assert.deepEqual(records[1].receiver_thread_ids, ['child-session']); assert.equal(records[1].tool, 'spawn_agent');
  assert.equal(records[2].action, 'search'); assert.equal(records[3].command_name, 'cat');
  assert.equal(records[4].command_name, 'printf'); assert.equal(records[5].command_name, 'shell');
  assert.equal(records[6].truncated, true); assert.match(records[6].changes[0].path, /\[redacted\].*truncated/);
  assert.equal(records[7].changes.length, 100); assert.equal(records[7].omitted_changes, 5);
  for (const type of ['agent_message', 'reasoning', 'todo_list', 'error', 'unknown']) logCodexActivity(log, item(type, { text: 'private-text' }), 'session-1');
  logCodexActivity(log, { type: 'item.updated', item: { id: 'item-1', type: 'command_execution', command: 'private-update' } }, 'session-1');
  assert.equal(records.length, 8); assert.doesNotMatch(JSON.stringify(records), /private-/);
});

test('Codex error events use strict provider sanitization before logging', () => {
  const { log, records } = logger();
  log.protect('fixture-provider-secret-9257');
  logCodexError(log, { type: 'error', message: 'HTTP 403 {"body":"private-provider-body-5891"}' });
  logCodexError(log, { type: 'item.completed', item: { type: 'error', text: '{"token":"fixture-provider-secret-9257"}' } }, 'session-1');
  assert.equal(records.length, 2);
  assert.ok(records.every(record => record.event === 'runtime.provider' && record.level === 'ERROR'));
  assert.equal(records[1].session_id, 'session-1');
  assert.doesNotMatch(JSON.stringify(records), /private-provider-body-5891|fixture-provider-secret-9257/);
});

test('real Codex counts unparsed stdout without logging the raw line', async t => {
  const f = await fixture(t), r = await repository(f);
  const binary = join(f.job.tools, 'node_modules/.bin/codex');
  await writeFile(binary, `#!/bin/sh\nprintf '%s\\n' 'unparsed-native-line-8192'\nexec '${join(root, 'node_modules/.bin/codex')}' "$@"\n`, { mode: 0o700 });
  const api = await provider(t, [[message('Native stream complete.')]]);
  await configure(f.job, api.config, f.log);
  await runCodex(f.job, r.cwd, 'Finish the fixture.', f.log, 60000, 'unparsed');
  assert.ok(f.records.some(record => record.event === 'runtime.native_stream' && record.unparsed_stdout_lines === 1));
  assert.doesNotMatch(f.lines.join('\n'), /unparsed-native-line-8192/);
});
async function driver(f, r, overrides = {}) {
  const git = new TaskGit(r.cwd, f.job.env, f.log), exports = []; let last = null, state;
  const save = async (session, control, outcome = 'running') => {
    const input = checkpoint({ ...await git.snapshot(), session_id: session, workspace: r.cwd, outcome, previous: last });
    last = await durableCheckpoint(f.job, input, f.log, async (name, files, root) => {
      const directory = await mkdtemp(join(f.temporary, 'artifact-'));
      for (const file of files) { const target = join(directory, relative(root, file)); await mkdir(join(target, '..'), { recursive: true }); await cp(file, target); }
      exports.push({ name, root: directory }); return { id: 40 + exports.length };
    }, control);
    return last;
  };
  const result = await drive({ job: f.job, cwd: r.cwd, log: f.log, plan,
    state: async value => { state = { ...state, ...value }; }, ...overrides });
  if (state.session) await save(state.session, undefined, state.outcome);
  return { result: { ...result, checkpoint: last }, git, exports };
}
test('real Codex applies whole-server MCP precedence on fresh and resumed checkouts', async t => {
  const f = await fixture(t), r = await repository(f), mcp = await mcpProvider(t);
  const api = await provider(t, [[message('MCP configured.')], [message('MCP resumed.')]]);
  const token = 'private-mcp-token-3246';
  const http = path => ({ type: 'http', url: mcp.url + path });
  const toml = (name, path, withAuth = false) => `\n[mcp_servers.${name}]\nurl = "${mcp.url + path}"\n` +
    (withAuth ? `http_headers = { Authorization = "Bearer ${token}" }\n` : '');
  const config = api.config + toml('codex_only', '/codex-only') + toml('native', '/shadowed', true) +
    toml('shared_winner', '/shadowed', true) + toml('legacy', '/shadowed', true);
  const secret = JSON.stringify({ mcpServers: {
    organization: { ...http('/organization'), headers: { Authorization: 'Bearer ' + token } },
    docs: { ...http('/shadowed'), headers: { Authorization: 'Bearer ' + token } },
    native: http('/shadowed'),
    shared_winner: http('/shared-winner'),
  } });
  const project = path => JSON.stringify({ mcpServers: {
    docs: http(path),
    project_only: { ...http('/project-only'), type: 'streamable-http' },
    native: http('/shadowed'),
    legacy: { ...http('/shadowed'), type: 'sse' },
  } });
  await mkdir(join(r.cwd, '.codex'));
  await writeFile(join(r.cwd, '.codex/config.toml'), toml('native', '/native'));
  await writeFile(join(r.cwd, '.mcp.json'), project('/docs'));
  const checkRequests = path => {
    const initialized = mcp.requests.filter(request => request.method === 'initialize').map(request => request.path);
    assert.deepEqual([...new Set(initialized)].sort(), ['/codex-only', '/native', '/organization', '/project-only', '/shared-winner', path].sort());
    for (const request of mcp.requests) assert.equal(request.authorization, request.path === '/organization' ? 'Bearer ' + token : undefined);
  };
  await configure(f.job, config, f.log, secret, r.cwd);
  const first = await runCodex(f.job, r.cwd, 'Start with the project MCP configuration.', f.log, 60000, 'mcp');
  checkRequests('/docs');
  assert.deepEqual(f.records.filter(record => record.reason === 'unsupported_mcp_transport')
    .map(({ event, level, run_id, source, server }) => ({ event, level, run_id, source, server })),
    [{ event: 'runtime.setup', level: 'WARN', run_id: '13', source: '.mcp.json', server: 'legacy' }]);

  await writeFile(join(r.cwd, '.mcp.json'), project('/restored-docs'));
  await r.git('add', '.mcp.json', '.codex/config.toml');
  await r.git('commit', '-m', 'Record the updated repository MCP configuration');
  await r.git('push', 'origin', 'HEAD');
  const git = new TaskGit(r.cwd, f.job.env, f.log);
  const saved = await exportCheckpoint(f.job, checkpoint({ ...await git.snapshot(), workspace: r.cwd, session_id: first.session }), f.log);
  assert.ok(!saved.manifest.files.some(file => file.path.endsWith('/config.toml')));
  for (const file of saved.files) assert.ok(!(await readFile(file)).includes(token));

  const fresh = await fixture(t), cwd = join(fresh.temporary, 'restored-workspace');
  await exec('git', ['clone', r.remote, cwd], { env: fresh.job.env });
  await assert.rejects(readFile(join(cwd, '.mcp.json')), { code: 'ENOENT' });
  const restored = new TaskGit(cwd, fresh.job.env, fresh.log);
  await restoreCheckpoint(fresh.job, saved.root, validateCheckpoint(saved.manifest, 'fixture/repo'), restored, fresh.log,
    () => configure(fresh.job, config, fresh.log, secret, cwd));
  mcp.requests.length = 0;
  const second = await runCodex(fresh.job, cwd, 'Continue with the restored MCP configuration.', fresh.log, 60000, 'restored', first.session);
  assert.equal(second.session, first.session);
  checkRequests('/restored-docs');
  assert.ok(!JSON.stringify([...f.records, ...fresh.records]).includes(token));
});
test('real Codex loads a shared MCP secret without a repository MCP file', async t => {
  const f = await fixture(t), r = await repository(f), mcp = await mcpProvider(t);
  const api = await provider(t, [[message('Shared MCP configured.')]]);
  const authorization = 'Bearer fixture-shared-codex-token-2754';
  const secret = JSON.stringify({ mcpServers: { shared: { type: 'http', url: mcp.url + '/shared', headers: { Authorization: authorization } } } });
  await configure(f.job, api.config, f.log, secret, r.cwd);
  await runCodex(f.job, r.cwd, 'Start with the shared MCP server.', f.log, 60000, 'shared');
  assert.ok(mcp.requests.some(request => request.method === 'initialize'));
  assert.ok(mcp.requests.every(request => request.path === '/shared' && request.authorization === authorization));
});
test('real Codex starts a repository-only stdio MCP server with its arguments and environment', async t => {
  const f = await fixture(t), r = await repository(f);
  const probe = join(f.temporary, 'stdio-result.txt');
  await writeFile(join(r.cwd, 'mcp-fixture.mjs'), `
import { createInterface } from 'node:readline';
import { writeFile } from 'node:fs/promises';
for await (const line of createInterface({ input: process.stdin })) {
  const request = JSON.parse(line);
  if (request.id === undefined) continue;
  if (request.method === 'initialize') {
    await writeFile(process.argv[2], process.argv[3] + ' ' + process.env.FIXTURE_MARKER);
  }
  const result = request.method === 'initialize'
    ? { protocolVersion: request.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'fixture', version: '1' } }
    : { tools: [] };
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: request.id, result }) + '\\n');
}
`);
  await writeFile(join(r.cwd, '.mcp.json'), JSON.stringify({ mcpServers: {
    stdio: { command: process.execPath, args: ['./mcp-fixture.mjs', probe, 'project-argument'], env: { FIXTURE_MARKER: 'project-environment' } },
  } }));
  const api = await provider(t, [[message('Project tool available.')]]);
  await configure(f.job, api.config, f.log, '', r.cwd);
  await runCodex(f.job, r.cwd, 'Use the repository MCP settings.', f.log, 60000, 'stdio');
  assert.equal(await readFile(probe, 'utf8'), 'project-argument project-environment');
});
for (const downloaded of [false, true]) test(`real Codex discovers skills and attribution with ${downloaded ? 'downloaded' : 'default'} user instructions`, async t => {
  const f = await fixture(t), r = await repository(f), source = join(f.temporary, 'skills');
  await mkdir(join(source, 'skills/fixture-selected/references'), { recursive: true });
  await writeFile(join(source, 'skills/fixture-selected/SKILL.md'), '---\nname: fixture-selected\ndescription: selected-user-catalog-3719\n---\nRead references/detail.txt when needed.\n');
  await writeFile(join(source, 'skills/fixture-selected/references/detail.txt'), 'Complete installed resource');
  await installSkillSource(f.job, { repository: 'fixture/skills', revision: 'a'.repeat(40), names: ['fixture-selected'] }, source, 0, f.log);
  await mkdir(join(r.cwd, '.agents/skills/repo-native'), { recursive: true });
  await writeFile(join(r.cwd, '.agents/skills/repo-native/SKILL.md'), '---\nname: repo-native\ndescription: repository-catalog-5931\n---\nUse native repository behavior.\n');
  await writeFile(join(r.cwd, 'AGENTS.md'), 'repository-instructions-7751\n');
  await installUserInstructions(f.job, downloaded ? { url: 'https://example.invalid/AGENTS.md', sha256: (await import('../.build/contracts.js')).hash('user-instructions-8654\n'), content: 'user-instructions-8654\n' } : null, f.log);
  const api = await provider(t, [[message('An ordinary native result.')], [message('Still the same conversation.')]]);
  await configure(f.job, api.config, f.log);
  const first = await runCodex(f.job, r.cwd, 'Use $fixture-selected and $repo-native.', f.log, 60000, 'one');
  const second = await runCodex(f.job, r.cwd, 'Continue this native conversation.', f.log, 60000, 'two', first.session);
  assert.equal(second.session, first.session);
  const captured = JSON.stringify(api.requests);
  for (const marker of ['selected-user-catalog-3719', 'repository-catalog-5931', 'repository-instructions-7751']) assert.ok(captured.includes(marker));
  assert.equal(captured.includes('user-instructions-8654'), downloaded);
  assert.equal(api.requests.length, 2);
  for (const request of api.requests) {
    const context = JSON.stringify(request).replaceAll('\\n', ' ');
    assert.ok(context.includes('Assisted-by: remote-agent-dev <https://github.com/markhuangai/agent-remote-dev>'));
    assert.match(context, /This section applies only to coding tasks where the user authorizes commits and pushes/);
    assert.match(context, /check the recorded task branch and its remote tip/);
    assert.match(context, /Use the recorded checkpoint commit as the source on resume/);
    assert.match(context, /current resume request explicitly approves the exact SHA/);
    assert.match(context, /confirms that an authorized task participant pushed it/);
    assert.match(context, /still the remote tip and descends from the checkpoint/);
    assert.match(context, /stop before editing, report both SHAs/);
    assert.match(context, /commit and push each coherent milestone/);
    assert.match(context, /Stage only intended task paths and inspect the staged diff for unrelated files and credentials/);
    assert.match(context, /task branch SHA matches local HEAD/);
    assert.match(context, /If a push fails, report the cause, what remains local, and the last verified remote SHA/);
    assert.match(context, /obtain a conformant plan audit before required pre-PR tests/);
    assert.match(context, /Open the PR after the audit and those tests pass/);
    assert.match(context, /No person is watching this run/);
    assert.match(context, /Ask before editing, in one final message/);
    assert.match(context, /During it, change nothing: no edits, commits, pushes, branches/);
    assert.match(context, /A message that only says to continue does not end it/);
    assert.match(context, /REMOTE-DEV-STATUS: READY REMOTE-DEV-STATUS: QUESTIONS REMOTE-DEV-STATUS: COMPLETE REMOTE-DEV-STATUS: BLOCKED/);
  }
  assert.doesNotMatch(captured, /unwanted-host-sentinel|unwanted-host-instructions|host-config-sentinel/);
  for (const [name, value] of Object.entries(f.hostFiles)) assert.equal(await readFile(join(f.host, name), 'utf8'), value);
});
test('unattended-run instructions keep their order and share status tokens with the dispatch skill', async t => {
  const f = await fixture(t), content = 'user-instructions-8654\n';
  const { hash } = await import('../.build/contracts.js');
  await installUserInstructions(f.job, { url: 'https://example.invalid/AGENTS.md', sha256: hash(content), content }, f.log);
  const written = await readFile(join(f.job.runnerHome, 'AGENTS.md'), 'utf8');
  const positions = ['Assisted-by: remote-agent-dev', '## Unattended run', '## Save progress on the task branch', 'user-instructions-8654']
    .map(marker => written.indexOf(marker));
  assert.ok(positions[0] >= 0 && positions.every((at, index) => index === 0 || at > positions[index - 1]), JSON.stringify(positions));
  const skill = await readFile(join(root, '.agents/skills/remote-dev/SKILL.md'), 'utf8');
  const tokens = value => [...new Set([...value.matchAll(/REMOTE-DEV-STATUS: ([A-Z]+)/g)].map(match => match[1]))].sort();
  assert.deepEqual(tokens(written), ['BLOCKED', 'COMPLETE', 'QUESTIONS', 'READY']);
  assert.deepEqual(tokens(skill), tokens(written));
  assert.match(skill, /^## Clarify, then implement$/m);
});
test('native Codex publishes a milestone that a fresh checkout can restore', async t => {
  const f = await fixture(t), r = await repository(f);
  const api = await provider(t, [[tool("git switch -c skill/chosen && printf published > native.txt && git add native.txt && git commit -m 'Save milestone' && git push --set-upstream origin HEAD")], [message('Milestone published. The audit is still pending.')]]);
  await installUserInstructions(f.job, null, f.log);
  await configure(f.job, api.config, f.log);
  const observed = await driver(f, r);
  assert.equal(observed.result.outcome, 'completed'); assert.equal(await r.git('branch', '--show-current'), 'skill/chosen');
  const published = await observed.git.head();
  assert.equal(await observed.git.remoteHead(), published);
  assert.ok(api.requests[0].input.some(item => item.role === 'user' && item.content?.some(part => part.text === plan)));
  const artifact = observed.exports.at(-1).root;
  const manifest = validateCheckpoint(JSON.parse(await readFile(join(artifact, 'manifest.json'))), 'fixture/repo');
  assert.equal(manifest.session_id, observed.result.session); assert.equal(manifest.omitted_work, false);
  assert.equal(manifest.checkpoint_sha, published);

  const fresh = await fixture(t), cwd = join(fresh.temporary, 'resumed-workspace');
  await exec('git', ['clone', '--branch', 'main', r.remote, cwd], { env: fresh.job.env });
  const restored = new TaskGit(cwd, fresh.job.env, fresh.log);
  await restoreCheckpoint(fresh.job, artifact, manifest, restored, fresh.log);
  assert.equal(await restored.currentBranch(), 'skill/chosen');
  assert.equal(await restored.head(), published);
  assert.equal(await readFile(join(cwd, 'native.txt'), 'utf8'), 'published');
});
for (const rejected of [false, true]) test(`native conversation is saved with ${rejected ? 'a rejected push' : 'unfinished files'}`, async t => {
  const f = await fixture(t), r = await repository(f);
  const steps = [[tool('printf local > draft.txt', 'edit')]];
  if (rejected) {
    await r.git('push', 'origin', r.branch);
    await writeFile(join(r.remote, 'hooks/pre-receive'), '#!/bin/sh\nexit 1\n', { mode: 0o700 });
    steps.push([tool("git add draft.txt && git commit -m 'Unpublished'", 'commit')], [tool('git push origin HEAD', 'push')]);
  }
  const api = await provider(t, [...steps, [message('Clarification is required before continuing.')]]);
  await configure(f.job, api.config, f.log);
  const observed = await driver(f, r), manifest = JSON.parse(await readFile(join(observed.exports.at(-1).root, 'manifest.json')));
  assert.equal(observed.result.outcome, 'completed'); assert.ok(observed.result.checkpoint);
  assert.equal(manifest.omitted_work, true); assert.equal(manifest.checkpoint_sha, r.base);
  assert.equal(await readFile(join(r.cwd, 'draft.txt'), 'utf8'), 'local');
  if (rejected) {
    assert.notEqual(await observed.git.head(), r.base);
    assert.equal(await observed.git.remoteHead(), r.base);
    const failed = f.records.find(record => record.event === 'runtime.tool' && record.command_name === 'git' && record.status === 'failed');
    assert.equal(failed?.level, 'INFO');
    assert.equal(failed.exit_code, 1);
    assert.equal(failed.session_id, observed.result.session);
  }
  const exported = f.records.find(record => record.event === 'checkpoint.export');
  assert.equal(exported.level, 'INFO');
  assert.equal(exported.checkpoint_sha, r.base);
  assert.equal(exported.omitted_work, true);
});
test('real cold resume preserves SQLite goals and session identity, adds context, and excludes newer main', async t => {
  const f = await fixture(t), r = await repository(f);
  const firstProvider = await provider(t, [[message('First conversation marker 7391.')]]);
  await configure(f.job, firstProvider.config, f.log);
  const first = await driver(f, r), root = first.exports.at(-1).root;
  const db = new DatabaseSync(join(f.job.runnerHome, 'goals_1.sqlite'));
  db.exec("CREATE TABLE fixture_goals (value TEXT); INSERT INTO fixture_goals VALUES ('native-goal-7891')"); db.close();
  const exported = await (await import('../.build/checkpoint.js')).exportCheckpoint(f.job, checkpoint({ ...await first.git.snapshot(), session_id: first.result.session, workspace: r.cwd }), f.log);
  const manifest = validateCheckpoint(exported.manifest, 'fixture/repo');
  const other = join(f.temporary, 'other'); await exec('git', ['clone', '--branch', 'main', r.remote, other], { env: f.job.env });
  await writeFile(join(other, 'new-main.txt'), 'Must not enter resumed source');
  await exec('git', ['add', '.'], { cwd: other, env: f.job.env }); await exec('git', ['commit', '-m', 'Advance main'], { cwd: other, env: f.job.env }); await exec('git', ['push', 'origin', 'main'], { cwd: other, env: f.job.env });
  const fresh = await fixture(t), cwd = join(fresh.temporary, 'new-workspace');
  await exec('git', ['clone', r.remote, cwd], { env: fresh.job.env });
  const current = new TaskGit(cwd, fresh.job.env, fresh.log);
  await restoreCheckpoint(fresh.job, exported.root, manifest, current, fresh.log);
  assert.equal(await current.head(), r.base); await assert.rejects(readFile(join(cwd, 'new-main.txt')), { code: 'ENOENT' });
  const goal = new DatabaseSync(join(fresh.job.runnerHome, 'goals_1.sqlite'), { readOnly: true });
  assert.equal(goal.prepare('SELECT value FROM fixture_goals').get().value, 'native-goal-7891'); goal.close();
  const secondProvider = await provider(t, [[message('Resumed with clarification.')]]);
  await configure(fresh.job, secondProvider.config, fresh.log);
  await installUserInstructions(fresh.job, { url: 'https://example.invalid/current.md', content: 'current-instructions-8271', sha256: (await import('../.build/contracts.js')).hash('current-instructions-8271') }, fresh.log);
  const second = await runCodex(fresh.job, cwd, 'New clarification answer 6391: continue.', fresh.log, 60000, 'resumed', manifest.session_id);
  assert.equal(second.session, first.result.session);
  const captured = JSON.stringify(secondProvider.requests);
  assert.match(captured, /First conversation marker 7391/); assert.match(captured, /New clarification answer 6391/); assert.match(captured, /current-instructions-8271/);
  const state = new DatabaseSync(join(fresh.job.runnerHome, 'state_5.sqlite'), { readOnly: true });
  const row = state.prepare('SELECT cwd, rollout_path FROM threads WHERE id = ?').get(manifest.session_id);
  assert.equal(row.cwd, cwd); assert.ok(row.rollout_path.startsWith(fresh.job.runnerHome)); state.close();
});
test('native errors retain the conversation after an earlier completed invocation', async t => {
  const f = await fixture(t), r = await repository(f);
  const api = await provider(t, [[(await import('./helpers.mjs')).tool('sleep 1')], [message('First turn before native failure.')]]);
  await configure(f.job, api.config, f.log);
  const observed = await driver(f, r);
  assert.ok(observed.exports.length > 0); assert.equal(observed.result.outcome, 'completed');
  const manifest = JSON.parse(await readFile(join(observed.exports.at(-1).root, 'manifest.json')));
  const failureProvider = await provider(t, () => ({ status: 403, body: { error: { message: 'private-provider-body-5741' } } }));
  await configure(f.job, failureProvider.config, f.log);
  const failed = await driver(f, r, { session: manifest.session_id });
  assert.equal(failed.result.outcome, 'failed'); assert.ok(failed.result.checkpoint);
  assert.doesNotMatch(JSON.stringify(f.records), /private-provider-body-5741|fixture-api-credential-9374/);
});
test('native hooks retain repository-owned commit and push policy', async t => {
  const f = await fixture(t), r = await repository(f);
  const api = await provider(t, [[(await import('./helpers.mjs')).tool('printf progress > hook-progress.txt')], [message('Hook-managed progress saved.')]]);
  const hook = "git add -- hook-progress.txt && git commit -m 'Save progress through native hook' && git push origin HEAD";
  await configure(f.job, api.config + '\n[[hooks.PostToolUse]]\nmatcher = "Bash"\n[[hooks.PostToolUse.hooks]]\ntype = "command"\ncommand = ' + JSON.stringify(hook) + '\ntimeout = 30\n', f.log);
  const observed = await driver(f, r);
  assert.equal(await r.git('log', '-1', '--format=%s'), 'Save progress through native hook');
  assert.equal(await observed.git.remoteHead(), await observed.git.head());
});

test('native terminal completion does not await a stalled periodic upload', async t => {
  const { createServer } = await import('node:http');
  const { rename } = await import('node:fs/promises');
  const { startSnapshots, waitSnapshots } = await import('../.build/checkpoint-worker.js');
  const f = await fixture(t), r = await repository(f); let requests = 0;
  const server = createServer(async request => { requests++; for await (const _ of request) {} });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
  const token = 'e30.' + Buffer.from(JSON.stringify({ scp: 'Actions.Results:11111111-1111-4111-8111-111111111111:22222222-2222-4222-8222-222222222222' })).toString('base64url') + '.fixture';
  const keys = ['ACTIONS_RUNTIME_TOKEN', 'ACTIONS_RESULTS_URL', 'REMOTE_DEV_UPLOAD_TIMEOUT_MS', 'NO_PROXY'];
  const previous = Object.fromEntries(keys.map(key => [key, process.env[key]]));
  Object.assign(process.env, { ACTIONS_RUNTIME_TOKEN: token, ACTIONS_RESULTS_URL: `http://127.0.0.1:${server.address().port}`, REMOTE_DEV_UPLOAD_TIMEOUT_MS: '5000', NO_PROXY: '127.0.0.1,localhost' });
  const api = await provider(t, [[(await import('./helpers.mjs')).tool('sleep 2')], [message('Clarification needed; do not automatically continue.')]]);
  await configure(f.job, api.config, f.log);
  const saved = { job: f.job, metadata: checkpoint({ workspace: r.cwd, session_id: '' }), secrets: f.log.protectedValues, response: '', latest: null };
  const statePath = join(f.job.root, 'state.json'); let writes = Promise.resolve();
  const persist = () => writes = writes.then(async () => { await writeFile(statePath + '.tmp', JSON.stringify(saved)); await rename(statePath + '.tmp', statePath); });
  try {
    await persist(); saved.watcher_pid = await startSnapshots(statePath, f.job); await persist();
    const result = await drive({ job: f.job, cwd: r.cwd, log: f.log, plan,
      state: async value => { if (value.session) saved.metadata.session_id = value.session; if (value.control) saved.control = value.control; saved.metadata.outcome = value.outcome; await persist(); } });
    assert.equal(result.outcome, 'completed'); assert.ok(requests > 0, 'The actual artifact SDK began the stalled upload');
    assert.equal(JSON.parse(await readFile(statePath)).metadata.outcome, 'completed');
    await assert.rejects(readFile(join(f.job.root, 'snapshots-done')), { code: 'ENOENT' });
    await waitSnapshots(saved);
  } finally { for (const [key, value] of Object.entries(previous)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; } }
});

test('the actual snapshot loop repeatedly captures a running native conversation', async t => {
  const { watchSnapshots } = await import('../.build/checkpoint-worker.js');
  const { rename } = await import('node:fs/promises');
  const f = await fixture(t), r = await repository(f), captures = [];
  let releaseCaptures;
  const capturesReady = new Promise(resolve => { releaseCaptures = resolve; });
  const api = await provider(t, async (_body, count) => {
    if (count === 1) return [tool('sleep 1')];
    if (count === 2) {
      let timer;
      await Promise.race([capturesReady, new Promise(resolve => { timer = setTimeout(resolve, 15000); })]);
      clearTimeout(timer);
      return [message('Completed after periodic persistence.')];
    }
  });
  await configure(f.job, api.config, f.log);
  const saved = { job: f.job, metadata: checkpoint({ workspace: r.cwd, session_id: '' }), secrets: f.log.protectedValues, response: '', latest: null };
  const path = join(f.job.root, 'state.json'); let writes = Promise.resolve();
  const persist = () => writes = writes.then(async () => { await writeFile(path + '.tmp', JSON.stringify(saved)); await rename(path + '.tmp', path); });
  await persist();
  const watcher = watchSnapshots(path, { intervalMs: 50, api: async () => ({ artifacts: [] }), upload: async (job, name, files, root) => {
    captures.push(JSON.parse(await readFile(join(root, 'manifest.json'))));
    if (captures.length === 2) releaseCaptures();
    return { id: captures.length };
  } });
  const result = await drive({ job: f.job, cwd: r.cwd, log: f.log, plan, state: async value => {
    if (value.session) saved.metadata.session_id = value.session; if (value.control) saved.control = value.control;
    saved.metadata.outcome = value.outcome; await persist();
  } });
  await watcher; assert.equal(result.outcome, 'completed'); assert.ok(captures.length >= 2);
  assert.ok(captures.every(value => value.outcome === 'running' && value.session_id === saved.metadata.session_id));
  assert.ok(captures.at(-1).sequence > captures[0].sequence);
});
