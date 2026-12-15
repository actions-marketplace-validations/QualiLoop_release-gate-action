# QualiLoop Release Gate

Runs a [QualiLoop](https://www.qualiloop.com) release gate from GitHub Actions and fails
the job when the gate does not pass. Put it before your deploy step.

A release gate is a set of QualiLoop tests plus a required pass percentage. The step starts
a gate run, QualiLoop runs the tests against your AI agent and judges every conversation,
and the step ends with the gate's decision:

- `pass`: the step succeeds.
- `fail` or `cancelled`: the step fails.
- No decision within the time limit: the step fails. The run keeps going in QualiLoop.

## Before you start

1. In QualiLoop, open **Release Gates** and create a pack and a gate.
2. Under **CI integration**, select the gate and create a deploy token. It is shown once.
3. In your GitHub repository, add the token as a secret, for example
   `QUALILOOP_RELEASE_GATE_TOKEN` (Settings, Secrets and variables, Actions).

A deploy token can start and read runs of its own gate and nothing else.

## Usage

```yaml
jobs:
  release-gate:
    runs-on: ubuntu-latest
    # Keep this above the gate's CI time limit (60 minutes by default).
    timeout-minutes: 90
    steps:
      - uses: qualiloop/release-gate-action@v1
        with:
          api-key: ${{ secrets.QUALILOOP_RELEASE_GATE_TOKEN }}

  deploy:
    needs: release-gate
    runs-on: ubuntu-latest
    steps:
      - run: echo "deploy here"
```

The step needs no checkout and no other tools.

### Use the decision in later steps

```yaml
      - id: gate
        uses: qualiloop/release-gate-action@v1
        with:
          api-key: ${{ secrets.QUALILOOP_RELEASE_GATE_TOKEN }}
      - if: always()
        run: echo "Gate run ${{ steps.gate.outputs.run-number }}: ${{ steps.gate.outputs.decision }} (${{ steps.gate.outputs.pass-percentage }}%)"
```

### Start the run without waiting

```yaml
      - uses: qualiloop/release-gate-action@v1
        with:
          api-key: ${{ secrets.QUALILOOP_RELEASE_GATE_TOKEN }}
          wait: false
```

### Self-hosted QualiLoop

```yaml
      - uses: qualiloop/release-gate-action@v1
        with:
          api-key: ${{ secrets.QUALILOOP_RELEASE_GATE_TOKEN }}
          url: https://qualiloop.example.com
```

The runner must be able to reach that address.

## Inputs

| Input | Required | Default | Meaning |
| --- | --- | --- | --- |
| `api-key` | yes | | The gate's deploy token. Pass it from a secret. |
| `url` | no | `https://app.qualiloop.com` | The QualiLoop address. |
| `run-name` | no | workflow name and run number | The name of the gate run in QualiLoop. Up to 255 characters. |
| `external-ref` | no | the commit SHA | What the run evaluated, such as a commit SHA or build ID. Up to 255 characters. |
| `wait` | no | `true` | `true` waits for the decision. `false` starts the run and ends the step. |
| `timeout-minutes` | no | the gate's CI time limit | How long to wait for the decision. 60 when the gate does not return a limit. |
| `poll-seconds` | no | `15` | Seconds between reads of the run. |

## Outputs

| Output | Meaning |
| --- | --- |
| `run-id` | The gate run ID used by the API. |
| `run-number` | The gate run number shown in QualiLoop. |
| `status` | The run status when the step ended: `queued`, `running` or `completed`. |
| `decision` | `pass`, `fail` or `cancelled` once the run is completed, otherwise empty. |
| `pass-percentage` | The percentage of tests that passed. |
| `required-pass-percentage` | The gate's required pass percentage. |
| `total-tests` | The number of tests in the run. |
| `passed-tests` | The number of tests that passed. |
| `failed-tests` | The number of tests that failed. |

The step also writes a job summary with the decision and one row per test.

## How waiting works

- The time limit comes back with the started run, so changing the gate's CI time limit in
  QualiLoop takes effect without editing the workflow. `timeout-minutes` overrides it.
- The step reads the run every `poll-seconds` until its status is `completed`.
- A read that gets no answer or a server error is not a gate failure. The step fails after
  20 such reads in a row.
- Starting the run is never retried, so one job cannot start two gate runs.

## Errors

| Message | What to do |
| --- | --- |
| HTTP 401 | Check that `api-key` holds a deploy token that has not been revoked. |
| HTTP 403 | The token belongs to another gate. |
| HTTP 404 | Check `url`. |
| HTTP 409 Release gate is inactive | Activate the gate in QualiLoop. |
| HTTP 409 Release gate pack is empty | Add tests to the gate's pack. |

## Development

```bash
npm test
```

The tests run the action the way the runner does, against a fake QualiLoop API on
localhost. The action has no dependencies and no build step.

## License

Apache-2.0
