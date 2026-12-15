// Runs the action as the runner does (node index.js with INPUT_* variables)
// against a fake QualiLoop API on localhost.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { execFile } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ACTION = join(dirname(fileURLToPath(import.meta.url)), '..', 'index.js');
const KEY = 'test-deploy-token';

const runObject = (overrides = {}) => ({
  id: 41,
  org_number: 7,
  release_gate_name: 'Main gate',
  ci_timeout_minutes: 60,
  status: 'running',
  decision: null,
  required_pass_percentage: 90,
  total_tests: 2,
  completed_tests: 0,
  passed_tests: 0,
  failed_tests: 0,
  pass_percentage: null,
  items: [],
  ...overrides,
});

const completed = (decision, overrides = {}) =>
  runObject({
    status: 'completed',
    decision,
    completed_tests: 2,
    passed_tests: decision === 'pass' ? 2 : 1,
    failed_tests: decision === 'pass' ? 0 : 1,
    pass_percentage: decision === 'pass' ? 100 : 50,
    items: [
      { test_name: 'Refund | policy', verdict: 'pass', status: 'completed', violation_count: 0 },
      { test_name: 'Order lookup', verdict: decision === 'pass' ? 'pass' : 'fail', status: 'completed', violation_count: decision === 'pass' ? 0 : 2 },
    ],
    ...overrides,
  });

/**
 * A fake API. `start` answers the POST as [status, body]; `reads` answers the
 * GETs in order, the last one repeating. Every request is recorded.
 */
const fakeApi = async ({ start = [201, runObject()], reads = [[200, completed('pass')]] } = {}) => {
  const requests = [];
  let readIndex = 0;
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => (body += chunk));
    req.on('end', () => {
      requests.push({ method: req.method, url: req.url, auth: req.headers.authorization, body: body ? JSON.parse(body) : null });
      let answer;
      if (req.method === 'POST' && req.url === '/v1/release-gates/hooks/runs') {
        answer = start;
      } else if (req.method === 'GET' && req.url === '/v1/release-gates/hooks/runs/41') {
        answer = reads[Math.min(readIndex, reads.length - 1)];
        readIndex += 1;
      } else {
        answer = [404, { detail: 'Not Found' }];
      }
      const [status, payload] = answer;
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(typeof payload === 'string' ? payload : JSON.stringify(payload));
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { url: `http://127.0.0.1:${server.address().port}`, requests, close: () => server.close() };
};

const runAction = (inputs, extraEnv = {}) => {
  const dir = mkdtempSync(join(tmpdir(), 'gate-action-'));
  const outputFile = join(dir, 'output');
  const summaryFile = join(dir, 'summary');
  writeFileSync(outputFile, '');
  writeFileSync(summaryFile, '');
  const env = {
    PATH: process.env.PATH,
    SYSTEMROOT: process.env.SYSTEMROOT ?? '',
    GITHUB_OUTPUT: outputFile,
    GITHUB_STEP_SUMMARY: summaryFile,
    GITHUB_SHA: 'abc123',
    GITHUB_WORKFLOW: 'Deploy',
    GITHUB_RUN_NUMBER: '12',
    'INPUT_POLL-SECONDS': '0.01',
    ...extraEnv,
  };
  for (const [name, value] of Object.entries(inputs)) env[`INPUT_${name.toUpperCase()}`] = value;
  return new Promise((resolve) => {
    execFile(process.execPath, [ACTION], { env }, (error, stdout, stderr) => {
      const outputs = Object.fromEntries(
        readFileSync(outputFile, 'utf8')
          .split('\n')
          .filter(Boolean)
          .map((line) => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)]),
      );
      resolve({
        code: error ? error.code : 0,
        stdout,
        stderr,
        outputs,
        summary: readFileSync(summaryFile, 'utf8'),
      });
    });
  });
};

test('a passing gate ends the step with 0 and sets the outputs', async () => {
  const api = await fakeApi({ reads: [[200, runObject()], [200, completed('pass')]] });
  try {
    const result = await runAction({ 'api-key': KEY, url: `${api.url}/` });
    assert.equal(result.code, 0, result.stdout + result.stderr);
    assert.deepEqual(api.requests[0], {
      method: 'POST',
      url: '/v1/release-gates/hooks/runs',
      auth: `Bearer ${KEY}`,
      body: { name: 'Deploy #12', external_ref: 'abc123' },
    });
    assert.equal(api.requests.filter((r) => r.method === 'GET').length, 2);
    assert.ok(api.requests.every((r) => r.auth === `Bearer ${KEY}`));
    assert.match(result.stdout, /::add-mask::test-deploy-token/);
    assert.match(result.stdout, /Gate decision: pass \(100% passed, 90% required\)/);
    assert.deepEqual(result.outputs, {
      'run-id': '41',
      'run-number': '7',
      status: 'completed',
      decision: 'pass',
      'pass-percentage': '100',
      'required-pass-percentage': '90',
      'total-tests': '2',
      'passed-tests': '2',
      'failed-tests': '0',
    });
    assert.match(result.summary, /Main gate run #7/);
    assert.match(result.summary, /\| Refund \\\| policy \| pass \| 0 \|/);
  } finally {
    api.close();
  }
});

test('a failing gate ends the step with 1 and an error', async () => {
  const api = await fakeApi({ reads: [[200, completed('fail')]] });
  try {
    const result = await runAction({ 'api-key': KEY, url: api.url, 'run-name': 'Release 2', 'external-ref': 'build-9' });
    assert.equal(result.code, 1);
    assert.deepEqual(api.requests[0].body, { name: 'Release 2', external_ref: 'build-9' });
    // Workflow commands escape % as %25; the runner shows it as %.
    assert.match(result.stdout, /::error::Gate decision: fail \(50%25 passed, 90%25 required\)/);
    assert.match(result.stdout, /fail {2}Order lookup \(2 major problems\)/);
    assert.equal(result.outputs.decision, 'fail');
    assert.equal(result.outputs['failed-tests'], '1');
  } finally {
    api.close();
  }
});

test('a cancelled gate run fails the step', async () => {
  const api = await fakeApi({ reads: [[200, completed('cancelled')]] });
  try {
    const result = await runAction({ 'api-key': KEY, url: api.url });
    assert.equal(result.code, 1);
    assert.match(result.stdout, /::error::Gate decision: cancelled/);
  } finally {
    api.close();
  }
});

test('an invalid token fails at the start with what to check', async () => {
  const api = await fakeApi({ start: [401, { detail: 'Invalid release gate API key' }] });
  try {
    const result = await runAction({ 'api-key': 'wrong', url: api.url });
    assert.equal(result.code, 1);
    assert.match(result.stdout, /::error::Starting the gate run failed with HTTP 401: Invalid release gate API key\. Check that api-key/);
    assert.equal(api.requests.length, 1);
  } finally {
    api.close();
  }
});

test('an inactive gate reports the reason the API gives', async () => {
  const api = await fakeApi({ start: [409, { detail: 'Release gate is inactive' }] });
  try {
    const result = await runAction({ 'api-key': KEY, url: api.url });
    assert.equal(result.code, 1);
    assert.match(result.stdout, /HTTP 409: Release gate is inactive/);
  } finally {
    api.close();
  }
});

test('a failed start is not retried, so it cannot start two runs', async () => {
  const api = await fakeApi({ start: [503, 'upstream unavailable'] });
  try {
    const result = await runAction({ 'api-key': KEY, url: api.url });
    assert.equal(result.code, 1);
    assert.match(result.stdout, /HTTP 503: upstream unavailable/);
    assert.equal(api.requests.filter((r) => r.method === 'POST').length, 1);
  } finally {
    api.close();
  }
});

test('short API errors while waiting do not fail the gate', async () => {
  const api = await fakeApi({ reads: [[503, 'busy'], [502, 'busy'], [200, completed('pass')]] });
  try {
    const result = await runAction({ 'api-key': KEY, url: api.url });
    assert.equal(result.code, 0, result.stdout);
    assert.match(result.stdout, /HTTP 503, 1 in a row/);
  } finally {
    api.close();
  }
});

test('an API that stays down fails the gate after 20 reads', async () => {
  const api = await fakeApi({ reads: [[503, 'down']] });
  try {
    const result = await runAction({ 'api-key': KEY, url: api.url });
    assert.equal(result.code, 1);
    assert.equal(api.requests.filter((r) => r.method === 'GET').length, 20);
    assert.match(result.stdout, /did not answer 20 reads in a row/);
  } finally {
    api.close();
  }
});

test('no decision within the time limit fails the step', async () => {
  const api = await fakeApi({ reads: [[200, runObject()]] });
  try {
    const result = await runAction({ 'api-key': KEY, url: api.url, 'timeout-minutes': '0.002' });
    assert.equal(result.code, 1);
    assert.match(result.stdout, /::error::No decision on gate run #7 within 0\.002 minutes/);
    assert.equal(result.outputs.status, 'running');
    assert.equal(result.outputs.decision, '');
    assert.match(result.summary, /No decision within the time limit/);
  } finally {
    api.close();
  }
});

test('the time limit comes from the started run when timeout-minutes is not set', async () => {
  const api = await fakeApi({ start: [201, runObject({ ci_timeout_minutes: 25 })] });
  try {
    const result = await runAction({ 'api-key': KEY, url: api.url });
    assert.equal(result.code, 0);
    assert.match(result.stdout, /Waiting up to 25 minutes/);
  } finally {
    api.close();
  }
});

test('wait false starts the run and ends without reading it', async () => {
  const api = await fakeApi();
  try {
    const result = await runAction({ 'api-key': KEY, url: api.url, wait: 'false' });
    assert.equal(result.code, 0);
    assert.equal(api.requests.length, 1);
    assert.equal(result.outputs['run-id'], '41');
    assert.equal(result.outputs.status, 'running');
  } finally {
    api.close();
  }
});

test('a missing token or a bad input fails before any call', async () => {
  const missing = await runAction({ url: 'http://127.0.0.1:9' });
  assert.equal(missing.code, 1);
  assert.match(missing.stdout, /::error::api-key is required/);
  const badWait = await runAction({ 'api-key': KEY, url: 'http://127.0.0.1:9', wait: 'maybe' });
  assert.equal(badWait.code, 1);
  assert.match(badWait.stdout, /wait must be true or false/);
  const badUrl = await runAction({ 'api-key': KEY, url: 'app.example.com' });
  assert.equal(badUrl.code, 1);
  assert.match(badUrl.stdout, /url must start with https:\/\//);
});

test('a token the API stops accepting while waiting fails at once', async () => {
  const api = await fakeApi({ reads: [[401, { detail: 'Invalid release gate API key' }]] });
  try {
    const result = await runAction({ 'api-key': KEY, url: api.url });
    assert.equal(result.code, 1);
    assert.equal(api.requests.filter((r) => r.method === 'GET').length, 1);
    assert.match(result.stdout, /Reading the gate run failed with HTTP 401/);
  } finally {
    api.close();
  }
});
