# Adapter API baselines

`api-0.1.0/consumer.ts` is the initial fixed consumer of the public host/status
contract. `consumer.sha256` hashes its UTF-8 contents after normalizing CRLF to
LF. The package test checks the digest before copying and running the consumer
outside this checkout against the installed engine.

Do not update an existing consumer or its digest just to make an engine change
pass. Preserve the baseline and fix the compatibility regression, or explicitly
revise the public contract and add a new versioned fixture. If an API revision
becomes unsupported, retain its consumer and test deliberate rejection rather
than silently removing its coverage.

The initial fixture tests setup, version checks, status, gated writes, restart
recall/injection, ownership and disposal. It is not a complete frozen native
adapter or proof of independent repository releases. Native integration and
shared conformance suites remain necessary alongside this baseline.
