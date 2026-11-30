import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { cp, mkdir, mkdtemp, readFile, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { configure, installSkillSource, installTools, installUserInstructions, safeTree } from '../.build/setup.js';
import { runClaude } from '../.build/claude.js';
import { runnerInputs } from '../.build/runners.js';
import { hash, versions } from '../.build/contracts.js';
import { exportCheckpoint } from '../.build/checkpoint.js';
import { restoreCheckpoint, validateCheckpoint, unpackArchive } from '../.build/resume.js';
import { drive } from '../.build/driver.js';
import { TaskGit } from '../.build/git.js';
import { watchSnapshots } from '../.build/checkpoint-worker.js';
import { actionsProviderRun, checkpoint, exec, fixture, mcpProvider, repository, root, sessionId } from './helpers.mjs';
import { call, claudeProvider, text, thinking, redactedThinking, simulateSdkMessages } from './claude-provider.mjs';

const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
test('Claude classifies only current main-session provider failures', async t => {
  const f = await fixture(t, 'claude'), r = await repository(f);
  await configure(f.job, JSON.stringify({ model: 'fixture' }), f.log);
  const init = { type: 'system', subtype: 'init', session_id: 'fixture-session-8712' };
  const assistant = (error, parent = null, content = [text('Provider error')]) => ({ type: 'assistant', error, parent_tool_use_id: parent,
    message: { id: 'message-1', content } });
  const failed = (extra = {}) => ({ type: 'result', subtype: 'error_during_execution', is_error: true, errors: ['fixture failure'], terminal_reason: 'api_error', ...extra });
  const retry = { type: 'system', subtype: 'api_retry', error: 'rate_limit', attempt: 1, max_retries: 1, retry_delay_ms: 1, error_status: 429 };
  const cases = [
    { name: 'server', events: [init, assistant('server_error'), failed()], reason: 'native_provider_transient' },
    { name: 'overloaded', events: [init, assistant('overloaded'), failed()], reason: 'native_provider_transient' },
    { name: 'rate-limit', events: [init, retry, assistant('rate_limit'), failed()], reason: 'native_provider_transient' },
    { name: 'rejected-rate-limit', events: [init, retry, { type: 'rate_limit_event', rate_limit_info: { status: 'rejected' } }, assistant('rate_limit'), failed()], reason: 'claude_native_failure', rejection: 'permanent_provider_error' },
    { name: 'usage-limit', events: [init, retry, assistant('rate_limit', null, [text("You've hit your monthly limit")]), failed()], reason: 'claude_native_failure', rejection: 'permanent_provider_error' },
    { name: 'subagent-only', events: [init, assistant('server_error', 'subagent-1'), failed()], reason: 'claude_native_failure', rejection: 'unclassified_native_failure' },
    { name: 'subagent-retry', events: [init, { ...retry, error: 'unknown', error_status: null, no_response: { waited_ms: 5, retry_wait_ms: 5 } }, assistant('unknown', 'subagent-1'), failed()], reason: 'claude_native_failure', rejection: 'unclassified_native_failure' },
    { name: 'subagent-retry-worker', events: [init, { ...retry, error: 'unknown', error_status: null, no_response: { waited_ms: 5, retry_wait_ms: 5 } }, assistant('unknown', 'subagent-1')],
      reason: 'command_failed', rejection: 'unclassified_native_failure', throwAfterMessages: 'ECONNRESET' },
    { name: 'transport-code', events: [init, { ...retry, error: 'unknown', error_status: null, no_response: { waited_ms: 5, retry_wait_ms: 5 } },
      assistant('unknown', null, [text('ECONNRESET')]), failed()], reason: 'native_provider_transient', cause: 'ECONNRESET' },
    { name: 'progress', events: [init, assistant('server_error'), assistant(undefined, null, [text('Working again')]), failed()], reason: 'claude_native_failure', rejection: 'unclassified_native_failure' },
    { name: 'stale-retry', events: [init, retry, assistant(undefined, null, [text('Working again')]), failed()], reason: 'claude_native_failure', rejection: 'unclassified_native_failure' },
    { name: 'writes-lost', events: [init, assistant('server_error'), { type: 'system', subtype: 'session_writes_lost' }, failed()], reason: 'claude_native_failure', rejection: 'session_writes_lost' },
    { name: 'budget', events: [init, assistant('server_error'), failed({ subtype: 'error_max_budget_usd' })], reason: 'claude_native_failure', rejection: 'permanent_provider_error' },
    { name: 'startup', events: [init, assistant('server_error'), failed({ startup_failure_reason: 'proxy_invalid' })], reason: 'claude_native_failure', rejection: 'permanent_provider_error' },
    { name: 'pre-session', events: [assistant('server_error'), failed()], reason: 'conversation_identity_changed', rejection: 'session_not_started' },
    { name: 'worker-error', events: [init, assistant('server_error'), failed({ startup_failure_reason: 'proxy_invalid' })], reason: 'command_failed', rejection: 'permanent_provider_error', throwAfterMessages: 'worker failed' },
    { name: 'stderr-writes-lost', events: [init, assistant('server_error'), failed()], reason: 'command_failed', rejection: 'session_writes_lost',
      stderrAfterMessages: [`Error: Claude Code could not save all of this session's transcript under /${'long-path/'.repeat(100)}`,
        ' because the disk is full (ENOSPC). If you resume this session, part of the conversation may be missing.'], throwAfterMessages: 'worker failed' },
    { name: 'signal', events: [init, assistant('server_error'), failed()], reason: 'command_failed', rejection: 'non_quiescent_or_signal_exit', signalAfterMessages: 'SIGTERM' },
  ];
  for (const entry of cases) {
    f.records.length = 0;
    await simulateSdkMessages(f, entry.events, { throwAfterMessages: entry.throwAfterMessages,
      stderrAfterMessages: entry.stderrAfterMessages, signalAfterMessages: entry.signalAfterMessages });
    await assert.rejects(runClaude(f.job, r.cwd, 'Continue the fixture.', f.log, 30000, entry.name), error => {
      assert.equal(error.reason, entry.reason, entry.name);
      if (entry.rejection) assert.equal(error.details.auto_continue_rejection_reason, entry.rejection, entry.name);
      else assert.equal(error.details.auto_continue_eligible, true);
      if (entry.cause) assert.equal(error.details.cause_code, entry.cause);
      return true;
    });
    if (entry.name === 'rejected-rate-limit' || entry.name === 'usage-limit') {
      assert.ok(f.records.some(record => record.event === 'runtime.provider' && record.provider_error_class === 'permanent_provider_error' && !record.transient));
    }
    if (entry.cause) assert.ok(f.records.some(record => record.event === 'runtime.provider' && record.cause_code === entry.cause));
    if (entry.cause) {
      f.records.length = 0;
      await drive({ job: f.job, cwd: r.cwd, log: f.log, plan: 'Continue the fixture.', state: async () => {} });
      assert.equal(f.records.find(record => record.event === 'runtime.failed').cause_code, entry.cause);
      assert.equal(f.records.find(record => record.event === 'runtime.outcome').cause_code, entry.cause);
    }
  }
});

for (const scenario of ['503', '529', '429', '401', '403', '400', 'quota', 'org-policy', 'disconnect']) test(`real Claude classifies ${scenario} provider response`, async t => {
  const f = await fixture(t, 'claude'), r = await repository(f);
  const api = await claudeProvider(t, () => scenario === 'disconnect' ? { disconnect: true }
    : { status: scenario === 'quota' ? 429 : scenario === 'org-policy' ? 403 : Number(scenario), body: { type: 'error', error: {
      type: scenario === '401' ? 'authentication_error' : scenario === 'quota' || scenario === '429' ? 'rate_limit_error' : scenario === '403' || scenario === 'org-policy' ? 'permission_error' : scenario === '400' ? 'invalid_request_error' : 'api_error',
      message: scenario === 'quota' ? "You've hit your monthly usage limit" : scenario === 'org-policy' ? 'This service is disabled for your org' : 'private-provider-body-5891' } } });
  const settings = JSON.parse(api.config);
  if (scenario === '529') settings.env.CLAUDE_CODE_MAX_RETRIES = '1';
  await configure(f.job, JSON.stringify(settings), f.log);
  let observed;
  await assert.rejects(runClaude(f.job, r.cwd, 'Exercise the provider failure.', f.log, 60000, scenario, undefined, id => { observed = id; }), error => {
    const transient = ['503', '529', '429', 'disconnect'].includes(scenario);
    assert.equal(error.details.auto_continue_eligible, transient);
    if (transient) assert.equal(error.reason, 'native_provider_transient');
    else {
      assert.equal(error.details.provider_error_class, 'permanent_provider_error');
      assert.equal(error.details.auto_continue_rejection_reason, 'permanent_provider_error');
      assert.equal(error.details.http_status, scenario === 'quota' ? 429 : scenario === 'org-policy' ? 403 : Number(scenario));
    }
    f.log.failure(error);
    return true;
  });
  assert.ok(observed, 'the real provider failure must occur after session startup');
  assert.ok(api.requests.length > 0);
  if (scenario === '529') assert.ok(api.requests.length >= 2, 'Claude must exhaust a retry');
  assert.doesNotMatch(f.lines.join('\n'), /private-provider-body-5891|fixture-claude-key/);
});
test('Actions diagnostics reconstruct a real Claude transient failure and checkpoint', async t => {
  const f = await fixture(t, 'claude'), r = await repository(f);
  const api = await claudeProvider(t, () => ({ status: 503, body: { type: 'error', error: { type: 'api_error', message: 'private-claude-response-8427' } } }));
  await configure(f.job, api.config, f.log);
  const captured = await actionsProviderRun(f, r.cwd);
  const output = captured.stdout.split('\n').filter(line => !line.startsWith('::add-mask::') && !line.startsWith('::debug::')).join('\n');
  assert.doesNotMatch(output + captured.stderr, /private-claude-response-8427|fixture-api-credential-9374|fixture-github-credential-6241/);
  const failed = captured.records.find(record => record.event === 'runtime.failed');
  const outcome = captured.records.find(record => record.event === 'runtime.outcome');
  const exported = captured.records.find(record => record.event === 'checkpoint.export');
  assert.equal(failed.reason, 'native_provider_transient'); assert.equal(failed.runner, 'claude');
  assert.equal(failed.auto_continue_eligible, true); assert.ok(failed.corrective_action);
  assert.equal(failed.provider_error_class, 'transient_provider_error'); assert.equal(failed.transient, true);
  assert.equal(failed.http_status, 503); assert.equal(failed.cause_code, null); assert.equal(failed.auto_continue_rejection_reason, null);
  assert.equal(failed.repository, 'fixture/repo'); assert.equal(failed.run_id, '13'); assert.equal(failed.run_attempt, '1');
  assert.equal(failed.root_run_id, '13'); assert.equal(failed.continuation_count, 0); assert.ok(failed.runner_version);
  for (const key of ['session_id', 'provider_error_class', 'transient', 'http_status', 'cause_code', 'exit_code',
    'native_cause', 'recovery_reason', 'auto_continue_rejection_reason', 'corrective_action']) {
    assert.ok(Object.hasOwn(failed, key), key); assert.notEqual(failed[key], undefined, key);
  }
  assert.equal(outcome.session_id, failed.session_id);
  assert.equal(outcome.recovery_reason, failed.recovery_reason); assert.equal(outcome.auto_continue_eligible, true);
  const providerRecord = captured.records.find(record => record.event === 'runtime.provider' && record.level === 'ERROR');
  for (const key of ['provider_error_class', 'transient', 'http_status', 'cause_code', 'native_reason', 'parent_tool_use_id', 'corrective_action']) assert.ok(Object.hasOwn(providerRecord, key));
  assert.equal(exported.native_outcome, 'failed'); assert.equal(exported.recovery_reason, 'native_provider_transient');
  assert.equal(captured.records.find(record => record.event === 'checkpoint.complete').recovery_reason, 'native_provider_transient');
});
async function waitFor(probe) {
  const deadline = Date.now() + 60000;
  while (!await probe()) { assert.ok(Date.now() < deadline, 'Expected native state became available'); await pause(50); }
}
test('runner selection requires only the selected native secrets and isolates provider environments', async t => {
  for (const runner of ['codex', 'claude']) {
    const env = { REMOTE_DEV_RUNNER: runner, REMOTE_DEV_GITHUB_TOKEN: 'fixture-github-token',
      ...(runner === 'codex' ? { CODEX_API_KEY: 'fixture-codex-key', CODEX_CONFIG_TOML: 'model="test"' } : { ANTHROPIC_API_KEY: 'fixture-claude-key', CLAUDE_SETTINGS_JSON: '{}' }) };
    assert.equal(runnerInputs(env).runner, runner);
    assert.equal(runnerInputs(env).mcp, '');
    const mcp = JSON.stringify({ mcpServers: {} });
    assert.equal(runnerInputs({ ...env, MCP_CONFIG_JSON: mcp }).mcp, mcp);
    assert.throws(() => runnerInputs({ ...env, ...(runner === 'codex' ? { CODEX_API_KEY: '' } : { ANTHROPIC_API_KEY: '' }) }), /invalid_credential_input/);
    const f = await fixture(t, runner);
    assert.equal(f.job.env[runner === 'codex' ? 'ANTHROPIC_API_KEY' : 'CODEX_API_KEY'], undefined);
  }
  assert.throws(() => runnerInputs({ REMOTE_DEV_RUNNER: 'unknown' }), /invalid_runner/);
});
test('Claude JSON configuration protects secrets and reserves permission, credentials and storage controls', async t => {
  const f = await fixture(t, 'claude');
  const secret = 'private-mcp-password-7861';
  await configure(f.job, JSON.stringify({ permissions: { defaultMode: 'plan' }, sandbox: { enabled: true },
    env: { HOME: '/outside', CLAUDE_CONFIG_DIR: '/outside', ANTHROPIC_API_KEY: 'wrong-key', GH_TOKEN: 'wrong-git', DEBUG: '1' } }), f.log,
  JSON.stringify({ mcpServers: { fixture: { type: 'http', url: 'https://example.invalid/mcp', headers: { Authorization: `Bearer ${secret}` } } } }));
  const settings = JSON.parse(await readFile(join(f.job.runnerHome, 'settings.json')));
  assert.equal(settings.permissions.defaultMode, 'bypassPermissions'); assert.equal(settings.sandbox.enabled, false);
  assert.deepEqual(settings.env, { DEBUG: '1' }); assert.ok(f.log.protectedValues.includes(secret));
  assert.ok(!f.log.protectedValues.includes('1'));
  await assert.rejects(configure(f.job, '[broken', f.log), /invalid_claude_config/);
  await assert.rejects(configure(f.job, '[]', f.log), /invalid_claude_config/);
  await assert.rejects(configure(f.job, '{}', f.log, '{"mcpServers":[]}'), { reason: 'invalid_mcp_config', details: { source: 'MCP_CONFIG_JSON' } });
  await installTools(f.job, root, f.log);
  assert.equal(f.records.find(record => record.stage === 'tools').runner_version, versions.claude);
});
test('real Claude uses native tools to read, edit, commit and push with sanitized activity', async t => {
  const f = await fixture(t, 'claude'), r = await repository(f);
  const api = await claudeProvider(t, [[call('Read', { file_path: join(r.cwd, 'README.md') }, 'read')],
    [call('Edit', { file_path: join(r.cwd, 'README.md'), old_string: 'Fixture repository', new_string: 'private-edited-value-9271' }, 'edit')],
    [call('Bash', { command: "git add README.md && git commit -m 'Native Claude change' && git push origin HEAD", description: 'Publish fixture' }, 'publish')],
    [text('Native Claude completed.')]]);
  await configure(f.job, api.config, f.log);
  const result = await runClaude(f.job, r.cwd, 'private-task-9271', f.log, 90000, 'tools');
  assert.equal(result.result, 'Native Claude completed.');
  assert.match(await readFile(join(r.cwd, 'README.md'), 'utf8'), /private-edited-value-9271/);
  assert.equal(await new TaskGit(r.cwd, f.job.env, f.log).remoteHead(), await r.git('rev-parse', 'HEAD'));
  assert.ok(api.requests.some(request => request.messages.some(message => JSON.stringify(message).includes('Fixture repository'))));
  assert.ok(f.records.some(record => record.event === 'runtime.tool' && record.tool === 'Edit' && record.phase === 'completed'));
  assert.doesNotMatch(JSON.stringify(f.records), /private-task-9271|private-edited-value-9271/);
  assert.ok(f.lines.some(line => line.includes('[edit]') && line.includes('README.md')));
});

test('real Claude folds thinking and bounded edits without forwarding signatures or the final reply', async t => {
  const f = await fixture(t, 'claude'), r = await repository(f);
  const api = await claudeProvider(t, [[thinking('Inspect the fixture.', 'private-thinking-signature-4192'),
    redactedThinking('private-redacted-thinking-3192'),
    call('Edit', { file_path: join(r.cwd, 'README.md'), old_string: 'Fixture repository', new_string: 'Edited fixture' }, 'edit')],
  [text('Final reply from Claude.')]]);
  await configure(f.job, api.config, f.log);
  const result = await runClaude(f.job, r.cwd, 'Edit the fixture.', f.log, 90000, 'readable');
  assert.equal(result.result, 'Final reply from Claude.');
  assert.ok(f.timeline.some(entry => entry.level === 'group' && entry.line.includes('Thinking')));
  assert.ok(f.lines.some(line => line.includes('Inspect the fixture.')));
  assert.ok(f.lines.some(line => line.includes('Edited fixture')));
  assert.doesNotMatch(f.lines.join('\n'), /private-thinking-signature-4192|private-redacted-thinking-3192|Final reply from Claude\./);
});

test('real Claude activity redacts outside paths for direct runner callers', async t => {
  const f = await fixture(t, 'claude'), r = await repository(f);
  const api = await claudeProvider(t, [[thinking(`Inspect /outside/private.txt and ${join(r.cwd, 'README.md')} via /v1/messages.`),
    text('Fixture completed.')]]);
  await configure(f.job, api.config, f.log);
  await runClaude(f.job, r.cwd, 'Inspect the fixture.', f.log, 90000, 'outside-path');
  const output = f.lines.join('\n');
  assert.match(output, /<outside-workspace> and README\.md via \/v1\/messages/);
  assert.doesNotMatch(output, /\/outside\/private\.txt/);
});

test('Claude worker redacts paths before emitting native activity', async t => {
  const f = await fixture(t, 'claude'), r = await repository(f);
  await configure(f.job, JSON.stringify({ model: 'fixture' }), f.log);
  await simulateSdkMessages(f, [
    { type: 'system', subtype: 'init', session_id: 'fixture-session-8712' },
    { type: 'assistant', parent_tool_use_id: null, message: { id: 'message-1', content: [
      thinking(`Inspect /outside/private.txt and ${join(r.cwd, 'README.md')} via /v1/messages.`),
    ] } },
    { type: 'result', subtype: 'success', is_error: false, result: 'Fixture completed.' },
  ]);
  const child = spawn(process.execPath, [join(root, '.build/claude-worker.js'), join(f.temporary, 'worker-result.txt'), ''],
    { cwd: r.cwd, env: f.job.env, stdio: ['pipe', 'pipe', 'pipe'] });
  let output = '', errors = '';
  child.stdout.setEncoding('utf8'); child.stdout.on('data', chunk => { output += chunk; });
  child.stderr.setEncoding('utf8'); child.stderr.on('data', chunk => { errors += chunk; });
  child.stdin.end(JSON.stringify({ prompt: 'Run the fixture.', secrets: [] }));
  const [code] = await once(child, 'close');
  assert.equal(code, 0, errors);
  assert.match(output, /<outside-workspace> and README\.md via \/v1\/messages/);
  assert.doesNotMatch(output, /\/outside\/private\.txt/);
});

test('real Claude bounds a large Write event before sending it to the parent', async t => {
  const f = await fixture(t, 'claude'), r = await repository(f);
  const content = 'x'.repeat(1536 * 1024) + '\nvisible final line\n';
  const api = await claudeProvider(t, [[call('Write', { file_path: join(r.cwd, 'large.txt'), content }, 'write')], [text('Large write completed.')]]);
  await configure(f.job, api.config, f.log);
  const result = await runClaude(f.job, r.cwd, 'Write the fixture.', f.log, 90000, 'large');
  assert.equal(result.result, 'Large write completed.');
  assert.equal((await readFile(join(r.cwd, 'large.txt'), 'utf8')).length, content.length);
  assert.ok(f.lines.some(line => line.includes('[oversized line omitted]')));
  assert.ok(f.lines.every(line => Buffer.byteLength(line) <= 64 * 1024));
});

test('Claude worker bounds serialized events with oversized tool metadata', async t => {
  const f = await fixture(t, 'claude'), r = await repository(f);
  await configure(f.job, JSON.stringify({ model: 'fixture' }), f.log);
  await simulateSdkMessages(f, [
    { type: 'system', subtype: 'init', session_id: 'fixture-session-8712' },
    { type: 'assistant', parent_tool_use_id: null, message: { id: 'message-1', content: [
      call('Read', {}, 'i'.repeat(70 * 1024)), call('n'.repeat(70 * 1024), {}, 'tool-2'),
    ] } },
    { type: 'result', subtype: 'success', is_error: false, result: 'Fixture completed.' },
  ]);
  const child = spawn(process.execPath, [join(root, '.build/claude-worker.js'), join(f.temporary, 'worker-result.txt'), ''],
    { cwd: r.cwd, env: f.job.env, stdio: ['pipe', 'pipe', 'pipe'] });
  let output = '', errors = '';
  child.stdout.setEncoding('utf8'); child.stdout.on('data', chunk => { output += chunk; });
  child.stderr.setEncoding('utf8'); child.stderr.on('data', chunk => { errors += chunk; });
  child.stdin.end(JSON.stringify({ prompt: 'Run the fixture.', secrets: [] }));
  const [code] = await once(child, 'close');
  assert.equal(code, 0, errors);
  const lines = output.trim().split('\n');
  assert.ok(lines.every(line => Buffer.byteLength(line) <= 64 * 1024));
  assert.equal(lines.map(line => JSON.parse(line)).filter(event => event.type === 'omitted').length, 2);
});

test('real Claude rejects sensitive symlink edits without logging their content', async t => {
  const f = await fixture(t, 'claude'), r = await repository(f);
  await mkdir(join(r.cwd, 'config'));
  await writeFile(join(r.cwd, 'config/development.env'), 'old-unregistered-secret-8712\n');
  await symlink('config/development.env', join(r.cwd, '.env'));
  const api = await claudeProvider(t, [[call('Read', { file_path: join(r.cwd, '.env') }, 'sensitive-read')],
    [call('Edit', { file_path: join(r.cwd, '.env'), old_string: 'old-unregistered-secret-8712',
      new_string: 'new-unregistered-secret-8712' }, 'sensitive-edit')], [text('Finished the edit.')]]);
  await configure(f.job, api.config, f.log);
  await runClaude(f.job, r.cwd, 'Edit the fixture.', f.log, 90000, 'sensitive-symlink');
  assert.equal(await readFile(join(r.cwd, '.env'), 'utf8'), 'old-unregistered-secret-8712\n');
  assert.ok(f.lines.some(line => line.includes('[edit] failed')));
  assert.doesNotMatch(f.lines.join('\n'), /old-unregistered-secret-8712|new-unregistered-secret-8712/);
});

test('real Claude withholds Docker authentication configuration diffs', async t => {
  const f = await fixture(t, 'claude'), r = await repository(f), path = join(r.cwd, '.docker/config.json');
  const oldAuth = Buffer.from('fixture-user:old-registry-password-8523').toString('base64');
  const newAuth = Buffer.from('fixture-user:new-registry-password-8523').toString('base64');
  await mkdir(join(r.cwd, '.docker'));
  await writeFile(path, JSON.stringify({ auths: { 'registry.invalid': { auth: oldAuth } } }) + '\n');
  const api = await claudeProvider(t, [[call('Read', { file_path: path }, 'docker-read')],
    [call('Edit', { file_path: path, old_string: oldAuth, new_string: newAuth }, 'docker-edit')], [text('Docker fixture updated.')]]);
  await configure(f.job, api.config, f.log);
  await runClaude(f.job, r.cwd, 'Update the fixture.', f.log, 90000, 'docker-config');
  assert.equal(JSON.parse(await readFile(path, 'utf8')).auths['registry.invalid'].auth, newAuth);
  assert.ok(!f.log.protectedValues.includes(oldAuth)); assert.ok(!f.log.protectedValues.includes(newAuth));
  assert.ok(f.lines.some(line => line.includes('[edit]') && line.includes('sensitive file')));
  assert.ok(!f.lines.join('\n').includes(oldAuth)); assert.ok(!f.lines.join('\n').includes(newAuth));
});

test('Claude worker suppresses successful edit events for a sensitive symlink path', async t => {
  const f = await fixture(t, 'claude'), r = await repository(f);
  await mkdir(join(r.cwd, 'config'));
  await writeFile(join(r.cwd, 'config/development.env'), 'old-unregistered-secret-8712\n');
  await symlink('config/development.env', join(r.cwd, '.env'));
  await configure(f.job, JSON.stringify({ model: 'fixture' }), f.log);
  const path = join(r.cwd, '.env');
  await simulateSdkMessages(f, [
    { type: 'system', subtype: 'init', session_id: 'fixture-session-8712' },
    { type: 'assistant', parent_tool_use_id: null, message: { id: 'message-1', content: [call('Edit', { file_path: path,
      old_string: 'old-unregistered-secret-8712', new_string: 'new-unregistered-secret-8712' }, 'edit')] } },
    { type: 'user', parent_tool_use_id: null, message: { content: [{ type: 'tool_result', tool_use_id: 'edit', is_error: false }] },
      tool_use_result: { filePath: path, structuredPatch: [{ oldStart: 1, oldLines: 1, newStart: 1, newLines: 1,
        lines: ['-old-unregistered-secret-8712', '+new-unregistered-secret-8712'] }] } },
    { type: 'result', subtype: 'success', is_error: false, result: 'Fixture completed.' },
  ]);
  await runClaude(f.job, r.cwd, 'Edit the fixture.', f.log, 90000, 'sensitive-symlink-event');
  assert.ok(f.lines.some(line => line.includes('[edit]') && line.includes('sensitive file')));
  assert.doesNotMatch(f.lines.join('\n'), /old-unregistered-secret-8712|new-unregistered-secret-8712/);
});

test('Claude identity failures retain expected and observed session IDs', async t => {
  const f = await fixture(t, 'claude'), r = await repository(f);
  await configure(f.job, JSON.stringify({ model: 'fixture' }), f.log);
  const expected = 'expected-session-1492', observed = 'observed-session-2492';
  await simulateSdkMessages(f, [
    { type: 'system', subtype: 'init', session_id: observed },
    { type: 'result', subtype: 'success', is_error: false, result: 'fixture complete' },
  ]);
  await assert.rejects(runClaude(f.job, r.cwd, 'Continue the fixture.', f.log, 90000, 'identity', expected), error => {
    assert.equal(error.reason, 'conversation_identity_changed');
    assert.equal(error.details.expected_session, expected); assert.equal(error.details.observed_session, observed);
    f.log.failure(error); return true;
  });
  const failure = f.records.find(record => record.reason === 'conversation_identity_changed');
  assert.equal(failure.expected_session, expected); assert.equal(failure.observed_session, observed);
});
for (const downloaded of [false, true]) test(`real Claude discovers user/repository skills and ${downloaded ? 'downloaded' : 'default'} attribution across resume`, async t => {
  const f = await fixture(t, 'claude'), r = await repository(f);
  await installSkillSource(f.job, { repository: 'fixture/source', revision: 'a'.repeat(40), names: ['remote-dev'] }, root, 0, f.log);
  await mkdir(join(r.cwd, '.claude/skills/repo-native'), { recursive: true });
  await writeFile(join(r.cwd, '.claude/skills/repo-native/SKILL.md'), '---\nname: repo-native\ndescription: repository-catalog-5931\n---\nUse native discovery.\n');
  await writeFile(join(r.cwd, 'AGENTS.md'), 'repository-instructions-7751\n');
  await writeFile(join(r.cwd, 'CLAUDE.md'), '@AGENTS.md\n');
  await installUserInstructions(f.job, downloaded ? { url: 'https://example.invalid/shared.md', sha256: hash('user-instructions-8654\n'), content: 'user-instructions-8654\n' } : null, f.log);
  const api = await claudeProvider(t, [[text('First native reply.')], [text('Resumed native reply.')]]);
  await configure(f.job, api.config, f.log);
  const first = await runClaude(f.job, r.cwd, 'Inspect the available skills.', f.log, 90000, 'one');
  const second = await runClaude(f.job, r.cwd, 'Continue this conversation.', f.log, 90000, 'two', first.session);
  assert.equal(second.session, first.session);
  const captured = JSON.stringify(api.requests);
  for (const marker of ['remote-dev', 'repository-catalog-5931', 'repository-instructions-7751']) assert.ok(captured.includes(marker), marker);
  assert.equal(captured.includes('user-instructions-8654'), downloaded);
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
  assert.doesNotMatch(captured, /unwanted-host|host-config-sentinel/);
  for (const [name, value] of Object.entries(f.hostFiles)) assert.equal(await readFile(join(f.host, name), 'utf8'), value);
});
test('real Claude cold resume consumes generated task, subagent, tool and memory state in a new home/workspace', async t => {
  const f = await fixture(t, 'claude'), r = await repository(f);
  const project = join(f.job.runnerHome, 'projects', f.job.env.CLAUDE_CODE_PROJECT_DIR_NAME);
  const steps = [
    [call('TaskCreate', { subject: 'Durable fixture task', description: 'Native task state 7391' }, 'task')],
    [call('Bash', { command: 'python3 -c "print(\'Durable persisted output 8193\'); print(\'x\'*45000)"' }, 'spill')],
    [call('Agent', { description: 'Prove native subagent state', subagent_type: 'general-purpose', prompt: 'Subagent proof prompt 3947. Return the marker.' }, 'agent')],
    [call('Write', { file_path: join(project, 'memory/MEMORY.md'), content: 'Native memory 7391\n' }, 'memory')],
    [text('First history marker 7391.')],
  ];
  const api = await claudeProvider(t, body => {
    const userText = body.messages.filter(message => message.role === 'user').flatMap(message =>
      typeof message.content === 'string' ? [message.content] : message.content.filter(block => block.type === 'text').map(block => block.text));
    if (userText.some(value => value.includes('Subagent proof prompt 3947'))) return [text('Subagent native answer 3947.')];
    return steps.shift();
  });
  const settings = JSON.parse(api.config), outside = join(f.temporary, 'outside-memory');
  settings.autoMemoryEnabled = true;
  settings.autoMemoryDirectory = outside;
  Object.assign(settings.env, { CLAUDE_CODE_REMOTE_MEMORY_DIR: outside, CLAUDE_COWORK_MEMORY_PATH_OVERRIDE: outside });
  await configure(f.job, JSON.stringify(settings), f.log); await installUserInstructions(f.job, null, f.log);
  const first = await runClaude(f.job, r.cwd, 'Create durable native state.', f.log, 90000, 'first');
  const nativeFiles = await safeTree(project);
  const subagent = nativeFiles.find(path => path.includes('/subagents/') && path.endsWith('.jsonl'));
  const toolResult = nativeFiles.find(path => path.includes('/tool-results/'));
  assert.ok(subagent, 'The real Agent tool wrote its transcript');
  assert.ok(toolResult, 'The real Bash tool spilled its large output');
  const freshMemory = 'fresh-restored-memory-2739';
  assert.ok(!JSON.stringify(api.requests).includes(freshMemory));
  await writeFile(join(project, 'memory/MEMORY.md'), 'Native memory 7391\n' + freshMemory + '\n');
  await assert.rejects(readFile(join(outside, 'MEMORY.md')), { code: 'ENOENT' });
  const mcpTask = join(project, first.session, 'mcp-tasks/task.json');
  await mkdir(join(mcpTask, '..'), { recursive: true });
  await writeFile(mcpTask, JSON.stringify({ taskId: 'durable-mcp-task' }));
  const git = new TaskGit(r.cwd, f.job.env, f.log);
  const saved = await exportCheckpoint(f.job, checkpoint({ ...await git.snapshot(), workspace: r.cwd, session_id: first.session }), f.log);
  assert.ok(saved.manifest.files.some(file => file.path.startsWith('claude/tasks/')));
  assert.match(f.job.env.CLAUDE_CODE_PROJECT_DIR_NAME, /^[A-Za-z0-9_-]{1,64}$/);
  const zip = join(f.temporary, 'claude.zip');
  await exec('python3', ['-c', "import sys,zipfile,os\nwith zipfile.ZipFile(sys.argv[1],'w') as z:\n for p in sys.argv[3:]: z.write(p,os.path.relpath(p,sys.argv[2]))", zip, saved.root, ...saved.files]);
  const extracted = join(f.temporary, 'unpacked'); await unpackArchive(f.job, zip, extracted, 'checkpoint', f.log);
  const fresh = await fixture(t, 'claude'), cwd = join(fresh.temporary, 'other-workspace');
  await exec('git', ['clone', r.remote, cwd], { env: fresh.job.env });
  const restoredTool = toolResult.replace(f.job.runnerHome, fresh.job.runnerHome), restoredAgent = subagent.replace(f.job.runnerHome, fresh.job.runnerHome);
  const secondAPI = await claudeProvider(t, [[call('TaskList', {}, 'list')], [call('Read', { file_path: restoredTool, limit: 1 }, 'read-tool')],
    [call('Read', { file_path: restoredAgent, limit: 100 }, 'read-agent')], [text('Cold resume complete.')]]);
  await configure(fresh.job, JSON.stringify({ ...JSON.parse(secondAPI.config), autoMemoryEnabled: true }), fresh.log);
  await installUserInstructions(fresh.job, { url: 'https://example.invalid/new.md', content: 'current-instructions-8271\n', sha256: hash('current-instructions-8271\n') }, fresh.log);
  await restoreCheckpoint(fresh.job, extracted, validateCheckpoint(saved.manifest, 'fixture/repo'), new TaskGit(cwd, fresh.job.env, fresh.log), fresh.log);
  assert.equal(await readFile(mcpTask.replace(f.job.runnerHome, fresh.job.runnerHome), 'utf8'), await readFile(mcpTask, 'utf8'));
  const transcript = await readFile(join(fresh.job.runnerHome, 'projects', fresh.job.env.CLAUDE_CODE_PROJECT_DIR_NAME, first.session + '.jsonl'), 'utf8');
  assert.ok(transcript.includes(restoredTool));
  assert.ok(!transcript.includes(f.job.runnerHome)); assert.ok(!transcript.includes(r.cwd));
  assert.equal(await new TaskGit(cwd, fresh.job.env, fresh.log).head(), saved.manifest.checkpoint_sha);
  const second = await runClaude(fresh.job, cwd, 'Clarification answer 6391.', fresh.log, 90000, 'cold', first.session);
  assert.equal(second.session, first.session);
  const captured = JSON.stringify(secondAPI.requests);
  for (const marker of ['First history marker 7391', 'Clarification answer 6391', 'current-instructions-8271']) assert.ok(captured.includes(marker), marker);
  const results = secondAPI.requests.flatMap(request => request.messages).flatMap(message => Array.isArray(message.content) ? message.content : [])
    .filter(block => block.type === 'tool_result');
  for (const [id, marker] of [['list', 'Durable fixture task'], ['read-tool', 'Durable persisted output 8193'], ['read-agent', 'Subagent native answer 3947']]) {
    const result = results.findLast(block => block.tool_use_id === id);
    assert.ok(result, `Resumed native result ${id}`); assert.notEqual(result.is_error, true);
    assert.ok(JSON.stringify(result.content).includes(marker), `${id} consumed restored state`);
  }
  assert.ok(captured.includes(freshMemory), 'Fresh native context loads memory absent from conversation history');
  assert.ok(!(await safeTree(fresh.job.runnerHome)).some(path => path.endsWith('auth.json')));
});
for (const source of ['shared', 'repository']) test(`real Claude loads MCP when only the ${source} configuration is present`, async t => {
  const f = await fixture(t, 'claude'), r = await repository(f), mcp = await mcpProvider(t);
  const definition = { type: 'http', url: mcp.url + '/' + source };
  const authorization = source === 'shared' ? 'Bearer fixture-shared-claude-token-2745' : undefined;
  if (authorization) definition.headers = { Authorization: authorization };
  const config = JSON.stringify({ mcpServers: { probe: definition } });
  if (source === 'repository') await writeFile(join(r.cwd, '.mcp.json'), config);
  const api = await claudeProvider(t, [[call('mcp__probe__ping', {}, 'standalone-ping')], [text('MCP complete.')]]);
  await configure(f.job, api.config, f.log, source === 'shared' ? config : '', r.cwd);
  await runClaude(f.job, r.cwd, 'Use the configured MCP tool.', f.log, 90000, 'standalone');
  assert.ok(mcp.requests.some(request => request.method === 'tools/call'));
  assert.ok(mcp.requests.every(request => request.path === '/' + source && request.authorization === authorization));
});
test('real Claude uses whole repository MCP entries over private user entries on fresh and resumed runs', async t => {
  const f = await fixture(t, 'claude'), r = await repository(f), mcp = await mcpProvider(t);
  const token = 'private-mcp-token-8194';
  const definition = path => ({ type: 'http', url: mcp.url + path });
  const privateDefinition = path => ({ ...definition(path), headers: { Authorization: 'Bearer ' + token } });
  const secret = JSON.stringify({ mcpServers: { private: privateDefinition('/private'), docs: privateDefinition('/shadowed') } });
  const project = path => JSON.stringify({ mcpServers: { docs: definition(path), repository: definition('/repository') } });
  await writeFile(join(r.cwd, '.mcp.json'), project('/docs'));
  const api = await claudeProvider(t, [[call('mcp__private__ping', {}, 'private-ping')], [call('mcp__docs__ping', {}, 'docs-ping')],
    [call('mcp__repository__ping', {}, 'repo-ping')], [text('MCP complete.')]]);
  await configure(f.job, api.config, f.log, secret, r.cwd);
  const first = await runClaude(f.job, r.cwd, 'Use the configured MCP tools.', f.log, 90000, 'mcp');
  assert.deepEqual(mcp.requests.filter(request => request.method === 'tools/call').map(request => [request.path, request.authorization]),
    [['/private', 'Bearer ' + token], ['/docs', undefined], ['/repository', undefined]]);
  assert.ok(mcp.requests.every(request => request.path !== '/shadowed' && (request.path === '/private' || request.authorization === undefined)));
  const results = api.requests.flatMap(request => request.messages).flatMap(message => Array.isArray(message.content) ? message.content : []);
  for (const id of ['private-ping', 'docs-ping', 'repo-ping']) {
    const result = results.findLast(block => block.type === 'tool_result' && block.tool_use_id === id);
    assert.ok(result); assert.notEqual(result.is_error, true); assert.match(JSON.stringify(result.content), /MCP transport result 8194/);
  }
  await writeFile(join(r.cwd, '.mcp.json'), project('/restored-docs'));
  await r.git('add', '.mcp.json');
  await r.git('commit', '-m', 'Record the updated repository MCP configuration');
  await r.git('push', 'origin', 'HEAD');
  const git = new TaskGit(r.cwd, f.job.env, f.log);
  const saved = await exportCheckpoint(f.job, checkpoint({ ...await git.snapshot(), workspace: r.cwd, session_id: first.session }), f.log);
  assert.ok(!saved.manifest.files.some(file => /\.claude\.json$/.test(file.path)));
  for (const file of saved.files) assert.ok(!(await readFile(file)).includes(token));

  const fresh = await fixture(t, 'claude'), cwd = join(fresh.temporary, 'restored-workspace');
  await exec('git', ['clone', r.remote, cwd], { env: fresh.job.env });
  await assert.rejects(readFile(join(cwd, '.mcp.json')), { code: 'ENOENT' });
  const secondAPI = await claudeProvider(t, [[call('mcp__docs__ping', {}, 'restored-docs-ping')], [text('MCP resumed.')]]);
  const restored = new TaskGit(cwd, fresh.job.env, fresh.log);
  await restoreCheckpoint(fresh.job, saved.root, validateCheckpoint(saved.manifest, 'fixture/repo'), restored, fresh.log,
    () => configure(fresh.job, secondAPI.config, fresh.log, secret, cwd));
  mcp.requests.length = 0;
  const second = await runClaude(fresh.job, cwd, 'Use the repository docs tool again.', fresh.log, 90000, 'restored', first.session);
  assert.equal(second.session, first.session);
  assert.deepEqual(mcp.requests.filter(request => request.method === 'tools/call').map(request => [request.path, request.authorization]),
    [['/restored-docs', undefined]]);
  assert.ok(mcp.requests.every(request => request.path !== '/shadowed' && request.path !== '/docs'));
  assert.ok(!JSON.stringify([...f.records, ...fresh.records]).includes(token));
});
test('real Claude errors preserve an earlier conversation and produce causal sanitized diagnostics', async t => {
  const f = await fixture(t, 'claude'), r = await repository(f);
  const api = await claudeProvider(t, (_body, count) => count === 1 ? [text('Saved before failure.')] :
    { status: 401, body: { type: 'error', error: { type: 'authentication_error', message: 'Fixture authentication rejected.' } } });
  await configure(f.job, api.config, f.log);
  const first = await runClaude(f.job, r.cwd, 'Start.', f.log, 90000, 'first');
  const result = await drive({ job: f.job, cwd: r.cwd, log: f.log, plan: 'Continue.', session: first.session, state: async () => {} });
  assert.equal(result.outcome, 'failed'); assert.equal(result.session, first.session);
  const exported = await exportCheckpoint(f.job, checkpoint({ session_id: first.session }), f.log);
  assert.equal(exported.manifest.runner, 'claude');
  assert.ok(f.records.some(record => record.event === 'runtime.failed' && record.stage === 'claude'));
  assert.ok(f.records.some(record => record.event === 'runtime.provider' && record.native_reason === 'authentication_failed' && record.level === 'ERROR'),
    JSON.stringify(f.records.filter(record => ['runtime.provider', 'runtime.failed'].includes(record.event))));
  assert.doesNotMatch(JSON.stringify(f.records), /fixture-api-credential-9374/);
});
test('native Claude retry diagnostics identify the API status and bounded attempt without response bodies', async t => {
  const f = await fixture(t, 'claude'), r = await repository(f);
  const api = await claudeProvider(t, (_body, count) => count === 1 ?
    { status: 500, body: { type: 'error', error: { type: 'api_error', message: 'private-retry-payload-7251' } } } : [text('Recovered from native retry.')]);
  const settings = JSON.parse(api.config); settings.env.CLAUDE_CODE_MAX_RETRIES = '1';
  await configure(f.job, JSON.stringify(settings), f.log);
  const result = await runClaude(f.job, r.cwd, 'Handle one transient response.', f.log, 30000, 'retry');
  assert.match(result.result, /Recovered from native retry/);
  assert.ok(f.records.some(record => record.event === 'runtime.provider' && record.level === 'WARN' && record.http_status === 500 && record.attempt >= 1));
  assert.doesNotMatch(JSON.stringify(f.records), /private-retry-payload-7251/);
});
test('real Claude is snapshotted repeatedly while a native descendant runs and cancellation stops it', async t => {
  const f = await fixture(t, 'claude'), r = await repository(f), marker = join(f.temporary, 'descendant');
  const api = await claudeProvider(t, [[call('Bash', { command: `while true; do date +%s%N > '${marker}'; sleep 0.1; done`, timeout: 120000 })], { hang: true }]);
  await configure(f.job, api.config, f.log);
  let control, session;
  const invocation = runClaude(f.job, r.cwd, 'Keep working.', f.log, 90000, 'active', undefined, value => { session = value; }, value => { control = value; }).catch(error => error);
  await waitFor(async () => session && await readFile(marker).then(() => true, () => false));
  const statePath = join(f.job.root, 'state.json'), receipts = [];
  const saved = { job: f.job, metadata: checkpoint({ session_id: session, workspace: r.cwd }), secrets: f.log.protectedValues, control: { directory: control.directory, nonce: control.nonce } };
  await writeFile(statePath, JSON.stringify(saved));
  const watching = watchSnapshots(statePath, { intervalMs: 100, api: async () => ({ artifacts: [] }), upload: async (_job, name, files) => {
    receipts.push({ name, files }); return { id: 50 + receipts.length };
  } });
  await waitFor(() => receipts.length >= 2);
  saved.metadata.outcome = 'cancelled'; await writeFile(statePath, JSON.stringify(saved)); await watching;
  process.emit('SIGTERM');
  const failure = await invocation; assert.equal(failure.reason, 'command_cancelled');
  const before = await readFile(marker, 'utf8'); await pause(400); assert.equal(await readFile(marker, 'utf8'), before);
  assert.ok(receipts.every(receipt => receipt.name.startsWith('remote-dev-session-')));
});
test('a real Claude timeout terminates its supervised worker with a bounded failure', async t => {
  const f = await fixture(t, 'claude'), r = await repository(f);
  const api = await claudeProvider(t, () => ({ hang: true })); await configure(f.job, api.config, f.log);
  await assert.rejects(runClaude(f.job, r.cwd, 'Wait for the model.', f.log, 5000, 'timeout'), { reason: 'command_timeout' });
});
for (const location of ['history', 'tool', 'task', 'memory']) test(`Claude checkpoint credential exclusion scans native ${location}`, async t => {
  const f = await fixture(t, 'claude'), project = join(f.job.runnerHome, 'projects/remote-fixture');
  const secret = 'private-claude-state-9271'; f.log.protect(secret);
  await mkdir(project, { recursive: true });
  await writeFile(join(project, sessionId + '.jsonl'), JSON.stringify({ sessionId, type: 'user', message: location === 'history' ? secret : 'safe history' }) + '\n');
  const paths = { tool: join(project, sessionId, 'tool-results/output.txt'), task: join(f.job.runnerHome, 'tasks', sessionId, '1.json'), memory: join(project, 'memory/MEMORY.md') };
  if (location !== 'history') { await mkdir(join(paths[location], '..'), { recursive: true }); await writeFile(paths[location], location === 'task' ? JSON.stringify({ description: secret }) : secret); }
  await assert.rejects(exportCheckpoint(f.job, checkpoint(), f.log), { reason: 'credential_in_checkpoint' });
});
