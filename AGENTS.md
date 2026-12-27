# Testing guidance

Apply this guidance to every new or changed test in this repository, including
integration and end-to-end tests. A slower CI runner should take longer to
produce the same verdict.

## Check behavior in CI

- Assert observable results, state changes, call counts and event order.
  For example, prove that an oversized write is rejected before the scanner
  runs by checking the rejection and zero scanner calls.
- Coordinate concurrent work with readiness signals or barriers. Avoid sleeps
  that assume another operation has finished.
- When time is part of the contract, control the clock or trigger the actual
  deadline callback. For a late response, wait for the provider to start,
  trigger expiry, release the response and verify the timeout reason and
  absence of a write. Cover expiry during setup separately.
- Keep a bounded real-time watchdog for hangs. Report the missing event and
  last observed phase. Investigate a missed event before extending a timeout.

## Measure performance locally

Keep elapsed-time thresholds out of CI. When replacing a speed assertion,
preserve its functional checks and move any useful measurement to a local
benchmark. Verify that the benchmark exercises the intended operation.

For changes affecting a measured path, run `bun run test:performance` during
development and before opening the PR. Compare with a known-good baseline on
the same idle machine and Bun build. Investigate warnings and rerun
inconclusive checks. Follow the [local performance checklist][performance]
for setup, reporting and acceptance of intentional slowdowns.

[performance]: docs/internals/development.md#local-performance-checks
