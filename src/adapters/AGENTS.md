# Adapter implementation boundaries

These instructions apply to every harness adapter in this directory, including
OpenCode, Pi and oh-my-pi. Treat each adapter as an independently extractable
implementation of the host contract.

- Do not share implementation code between adapters. Each adapter owns its
  helpers inside `src/adapters/<harness>/`.
- Do not import or re-export another adapter's code or types, directly or through
  package entry points, aliases, dynamic imports or intermediate modules.
- Do not create common adapter-helper directories or modules, such as
  `pi-family/`, or move adapter-specific logic into the core to bypass this rule.
- Duplicate equivalent adapter helpers deliberately. DRY does not take precedence
  over adapter independence. Fix affected copies independently when a bug applies
  to more than one harness, and verify each affected adapter.
- Adapters may consume the shared host contract and memory engine. Memory policy,
  store ownership, selection and write gates belong in that engine; do not copy
  them into adapters. The shared engine must not depend on adapter implementations.
- Reuse the common behavioral conformance tests. Adapter-specific tests and native
  integration checks must exercise each adapter's own implementation.

Check `test/host/import-boundary.test.ts` when changing dependencies. Its static
checks enforce part of this policy; an import that escapes detection is still
prohibited. Keep the same obligations for OpenCode and additional harnesses.

External packaging and a versioned public adapter API remain separate design
work. Do not imply that the current internal interface is a stable external SDK.
