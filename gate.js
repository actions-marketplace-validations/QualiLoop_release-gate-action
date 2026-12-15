// Runs a QualiLoop release gate: starts a gate run with the gate's deploy token,
// reads it until it is completed, and reports the decision. No dependencies, so
// the action runs straight from the repository with no build step.

import { appendFileSync } from 'node:fs';

/** Consecutive failed reads before the step gives up on an unreachable API. */
export const MAX_READ_ERRORS = 20;

export class GateError extends Error {}

/** An action input, as the runner passes it: INPUT_<NAME> with the name upper cased. */
export const readInput = (env, name) =>
  (env[`INPUT_${name.replace(/ /g, '_').toUpperCase()}`] ?? '').trim();

const positiveNumber = (value, name) => {
  if (value === '') return undefined;
  const number = Number(value);
  if (!Number.isFinite(number) || number <= 0) {
    throw new GateError(`${name} must be a number above 0, not "${value}".`);
  }
  return number;
};

export const readInputs = (env) => {
  const apiKey = readInput(env, 'api-key');
  if (!apiKey) throw new GateError('api-key is required: the gate\'s deploy token.');
  const url = (readInput(env, 'url') || 'https://app.qualiloop.com').replace(/\/+$/, '');
  if (!/^https?:\/\//.test(url)) throw new GateError(`url must start with https:// or http://, not "${url}".`);
  const wait = readInput(env, 'wait') || 'true';
  if (!['true', 'false'].includes(wait.toLowerCase())) {
    throw new GateError(`wait must be true or false, not "${wait}".`);
  }
  const workflow = env.GITHUB_WORKFLOW ? `${env.GITHUB_WORKFLOW} #${env.GITHUB_RUN_NUMBER ?? ''}`.trim() : '';
  return {
    apiKey,
    url,
    runName: (readInput(env, 'run-name') || workflow || 'CI run').slice(0, 255),
    externalRef: (readInput(env, 'external-ref') || env.GITHUB_SHA || '').slice(0, 255) || undefined,
    wait: wait.toLowerCase() === 'true',
    timeoutMinutes: positiveNumber(readInput(env, 'timeout-minutes'), 'timeout-minutes'),
    pollSeconds: positiveNumber(readInput(env, 'poll-seconds'), 'poll-seconds') ?? 15,
  };
};

const errorDetail = async (response) => {
  const text = await response.text().catch(() => '');
  try {
    const body = JSON.parse(text);
    if (typeof body.detail === 'string') return body.detail;
  } catch {
    // Not JSON: show the text as it came.
  }
  return text.slice(0, 500) || response.statusText;
};

const WHAT_TO_DO = {
  401: 'Check that api-key holds a deploy token that has not been revoked.',
  403: 'The token belongs to another gate.',
  404: 'Check the url input and that the run belongs to this token\'s gate.',
  409: 'Activate the gate, or add tests to its pack.',
};

const callFailed = async (response, what) => {
  const detail = await errorDetail(response);
  const hint = WHAT_TO_DO[response.status];
  return new GateError(`${what} failed with HTTP ${response.status}: ${detail}${hint ? `. ${hint}` : ''}`);
};

const request = (io, inputs, method, path, body) =>
  io.fetch(`${inputs.url}/v1${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${inputs.apiKey}`,
      Accept: 'application/json',
      ...(body ? { 'Content-Type': 'application/json' } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(30_000),
  });

export const startRun = async (io, inputs) => {
  // Started once: a retry could start a second run.
  const response = await request(io, inputs, 'POST', '/release-gates/hooks/runs', {
    name: inputs.runName,
    external_ref: inputs.externalRef,
  });
  if (response.status !== 201 && response.status !== 200) {
    throw await callFailed(response, 'Starting the gate run');
  }
  const run = await response.json();
  if (run?.id === undefined || run?.id === null) {
    throw new GateError(`Starting the gate run returned no run ID: ${JSON.stringify(run).slice(0, 500)}`);
  }
  return run;
};

/** Read the run until it is completed or the time runs out. A short API outage is not a gate failure. */
export const waitForDecision = async (io, inputs, run, timeoutMinutes) => {
  const deadline = io.now() + timeoutMinutes * 60_000;
  let errors = 0;
  let latest = run;
  for (let poll = 1; ; poll += 1) {
    let response;
    try {
      response = await request(io, inputs, 'GET', `/release-gates/hooks/runs/${run.id}`);
    } catch (error) {
      response = undefined;
      errors += 1;
      io.log(`Read ${poll}: no response (${error?.message ?? error}), ${errors} in a row.`);
    }
    if (response) {
      if (response.status === 401 || response.status === 403 || response.status === 404) {
        throw await callFailed(response, 'Reading the gate run');
      }
      if (response.ok) {
        errors = 0;
        latest = await response.json();
        io.log(
          `Read ${poll}: ${latest.status}, ${latest.completed_tests ?? 0}/${latest.total_tests ?? 0} tests done, ` +
            `${latest.pass_percentage ?? 0}% passing.`,
        );
        if (latest.status === 'completed') return { run: latest, timedOut: false };
      } else {
        errors += 1;
        io.log(`Read ${poll}: HTTP ${response.status}, ${errors} in a row.`);
      }
    }
    if (errors >= MAX_READ_ERRORS) {
      throw new GateError(`QualiLoop did not answer ${MAX_READ_ERRORS} reads in a row. Failing the gate.`);
    }
    if (io.now() >= deadline) return { run: latest, timedOut: true };
    await io.sleep(inputs.pollSeconds * 1000);
  }
};

const cell = (value) => String(value ?? '').replace(/\|/g, '\\|').replace(/\r?\n/g, ' ');

export const summaryMarkdown = (run, inputs, timedOut) => {
  const number = run.org_number ?? run.id;
  const lines = [`### QualiLoop release gate: ${cell(run.release_gate_name ?? 'gate')} run #${number}`, ''];
  if (timedOut) {
    lines.push('No decision within the time limit. The run keeps going in QualiLoop.');
  } else if (run.status === 'completed') {
    lines.push(
      `Decision: **${run.decision ?? 'none'}**, ${run.pass_percentage ?? 0}% passed, ` +
        `${run.required_pass_percentage ?? '?'}% required.`,
    );
  } else {
    lines.push(`Started. Status: ${run.status}.`);
  }
  const items = Array.isArray(run.items) ? run.items : [];
  if (items.length > 0) {
    lines.push('', '| Test | Result | Major problems |', '| --- | --- | --- |');
    for (const item of items) {
      lines.push(
        `| ${cell(item.test_name ?? item.scheduled_test_name)} | ${cell(item.verdict ?? item.status)} | ${cell(item.violation_count ?? 0)} |`,
      );
    }
  }
  lines.push('', `Open Release Gates in QualiLoop for the details: ${inputs.url}/release-gates`, '');
  return lines.join('\n');
};

const OUTPUT_FIELDS = {
  'run-id': 'id',
  'run-number': 'org_number',
  status: 'status',
  decision: 'decision',
  'pass-percentage': 'pass_percentage',
  'required-pass-percentage': 'required_pass_percentage',
  'total-tests': 'total_tests',
  'passed-tests': 'passed_tests',
  'failed-tests': 'failed_tests',
};

const writeOutputs = (io, run) => {
  for (const [name, field] of Object.entries(OUTPUT_FIELDS)) {
    const value = run[field];
    io.setOutput(name, value === null || value === undefined ? '' : String(value));
  }
};

/** Run the step. Returns the exit code: 0 when the gate passed (or was only started), 1 otherwise. */
export const main = async (env, io) => {
  try {
    const inputs = readInputs(env);
    io.mask(inputs.apiKey);
    const started = await startRun(io, inputs);
    const number = started.org_number ?? started.id;
    io.log(`Started gate run #${number} of ${started.release_gate_name ?? 'the gate'}.`);
    if (!inputs.wait) {
      writeOutputs(io, started);
      io.summary(summaryMarkdown(started, inputs, false));
      return 0;
    }
    const minutes = inputs.timeoutMinutes ?? started.ci_timeout_minutes ?? 60;
    io.log(`Waiting up to ${minutes} minutes for the decision.`);
    const { run, timedOut } = await waitForDecision(io, inputs, started, minutes);
    writeOutputs(io, run);
    io.summary(summaryMarkdown(run, inputs, timedOut));
    if (timedOut) {
      io.error(`No decision on gate run #${number} within ${minutes} minutes. Failing the job. The run keeps going in QualiLoop.`);
      return 1;
    }
    for (const item of Array.isArray(run.items) ? run.items : []) {
      io.log(`  ${item.verdict ?? item.status}  ${item.test_name ?? item.scheduled_test_name} (${item.violation_count ?? 0} major problems)`);
    }
    const result = `${run.pass_percentage ?? 0}% passed, ${run.required_pass_percentage}% required`;
    if (run.decision === 'pass') {
      io.log(`Gate decision: pass (${result}).`);
      return 0;
    }
    io.error(`Gate decision: ${run.decision ?? 'none'} (${result}).`);
    return 1;
  } catch (error) {
    io.error(error instanceof GateError ? error.message : `The gate step failed: ${error?.message ?? error}`);
    return 1;
  }
};

/** The runner's side: logs, workflow commands, step outputs and the job summary. */
export const githubIo = (env) => ({
  fetch: (...args) => fetch(...args),
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  now: () => Date.now(),
  log: (message) => process.stdout.write(`${message}\n`),
  error: (message) => process.stdout.write(`::error::${String(message).replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A')}\n`),
  mask: (value) => process.stdout.write(`::add-mask::${value}\n`),
  setOutput: (name, value) => {
    if (env.GITHUB_OUTPUT) appendFileSync(env.GITHUB_OUTPUT, `${name}=${value.replace(/\r?\n/g, ' ')}\n`);
  },
  summary: (markdown) => {
    if (env.GITHUB_STEP_SUMMARY) appendFileSync(env.GITHUB_STEP_SUMMARY, `${markdown}\n`);
  },
});
