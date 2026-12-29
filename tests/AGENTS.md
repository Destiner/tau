# Pi integration tests

`bun run test` runs the controller and Pi helper unit tests. `bun run test:gpui`
exercises headless controller scenarios. See `docs/ci-testing.md` for the full
matrix and `docs/reproduction.md` for window and isolated-Pi checks.

- Keep scenarios deterministic and private-data-free. Match meaningful request
  fields and capture generated request/runtime IDs for later responses.
- Add protocol scripts to `support/pi-scenario/catalogue.ts`. The in-memory
  controller adapter and `scripts/pi-stdio-adapter.ts` share the catalogue.
- Use required gates to expose races. Verify visible outcomes and completion,
  not incidental timing or controller internals.
- Use the synthetic transport for orchestration and the stdio fake for native
  process and JSONL behavior. Never launch the production app for a fixture.
