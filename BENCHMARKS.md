# Benchmark Guide

Benchmark results depend on the CPU, operating system, Node.js version, and system load. Do not treat one local result as a universal package claim.

## Unchanged scalar updates

`setValue()` now skips unchanged scalar writes at existing paths in ordinary form trees. The check avoids ancestor copies and a comparison of the whole form.

The store records eligibility during its existing input clone. This adds no separate traversal or retained graph index. Path checks still distinguish missing properties, array holes, invalid indexes, and negative zero.

Shared references, cycles, custom objects, built-in containers, computed fields, and array copy overrides retain the full comparison. Array remapping also disables the shortcut. Reset checks eligibility again.

Batches benefit from unchanged writes. Real changes still create immutable values, including intermediate snapshots that callers read inside a batch.

### Local measurements: September 22, 2026

Baseline: commit `2611812`, package version `1.0.0`. Candidate: the working tree with this optimization.

Environment: Node.js `26.5.0`, macOS `27.0`, arm64, Apple M5 Pro, 48 GiB physical memory. The benchmark uses Vitest `3.2.7`, one worker, a 100 ms warmup, and at least 300 ms per case. Each case consumes its result.

| Operation | Before | After |
| --- | ---: | ---: |
| Unchanged scalar, 100 fields | 31.7 µs | 0.09 µs |
| Unchanged scalar, 1,000 fields | 379.5 µs | 0.09 µs |
| Unchanged scalar, 10,000 fields | 3.19 ms | 0.09 µs |
| Unchanged scalar in a 10,000-item array | 1.84 ms | 0.13 µs |
| Batch of 100 unchanged writes, 1,000 fields | 39.08 ms | 14.0 µs |

These values are mean times per operation from the same focused benchmark. They measure repeated store calls without React rendering or validation. They do not predict whole-application performance.

A follow-up used identical source bundles and five alternating samples per version. Each sample ran for at least 120 ms after warmup. The follow-up also showed lower times for unchanged writes.

Store construction took 112 µs before and 138 µs after in the sequential Vitest run. The alternating follow-up did not reproduce that increase: medians were 287 µs before and 272 µs after. These harnesses have different absolute timings. Construction results remain sensitive to execution context.

The raw output also includes real changes. V8 optimization and object shapes can affect those results. They do not establish a general improvement for changed writes.

Run the focused benchmark:

```bash
lpm exec vitest bench --run test/benchmarks/unchanged-values.bench.ts --pool=forks --maxWorkers=1 --minWorkers=1
```

For a baseline comparison, use the same benchmark file at commit `2611812` in a separate checkout. Keep the runtime and dependencies identical.

[Recorded output](test/benchmarks/results/unchanged-values-2026-09-22.txt) contains the before/after logs and the alternating samples.

## Release benchmark gate

Run the short benchmark smoke gate before a release:

```bash
lpm run bench:release
```

This gate covers four representative operations:

- Create a store with 100 fields.
- Update one field with 100 isolated subscriptions.
- Batch 100 field updates into one transaction.
- Update one item under a React field subscription to a 20,000-item array.

The smoke gate detects crashes and major integration failures. It does not compare this package with another form library.

## Full benchmark suite

Run all benchmarks when you change a hot path:

```bash
lpm run bench
```

The suite covers core store operations, React rendering, large forms, validation, and memory behavior.

## Memory tests

Run memory regression tests with explicit garbage collection:

```bash
lpm run test:memory
```

These tests fail if the runtime does not provide `global.gc`. The package script starts Node.js with `--expose-gc`.

## Measurement rules

Use these rules when you publish benchmark data:

1. Record the package commit and version.
2. Record the Node.js version and operating system.
3. Record the CPU model and available memory.
4. Close unrelated applications where practical.
5. Run a warm-up before you record results.
6. Run the suite more than once.
7. Publish the command and raw output.
8. Compare libraries with equivalent work and configuration.

Do not use a failed competitor benchmark as proof of a performance advantage. Fix the benchmark or omit the comparison.
