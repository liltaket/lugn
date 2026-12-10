# Linux Desktop Agent v1 examples

These wire examples are copied unchanged from `agents/linux/protocol/*.example.json`
in the coordinated Linux Desktop Agent PR. That directory owns the canonical
contract. They live here so consumer compatibility tests run independently before
the companion PR is merged. Timestamps are fixed; tests use an injected clock.

Update the fixtures together with the producer contract when wire semantics change.

`tests/computer-fixture-parity.test.ts` fails when a copy differs from the protocol directory.
