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

## Store, cloning, and validation hot-path optimizations

Subsequent hot-path work targets store construction, path traversal, immutable cloning, array remapping, resets, and synchronous/async validation:

- **Store hot paths (`src/core/store.ts`)**: Single-pass `readOwnValueByPath()` with integer-index `parseCanonicalArrayIndex()`, zero-split path/dirty/notification helpers, lazy `FormStore` metadata collections and `isDeepEqual()` state, O(1) `errorCount`-backed `isValid()` and fast `isDirty()` (gated on `structureMatchesInitial && scalarNoopSafe`), zero-clone `reset()` on plain trees without computed fields when no override values are provided, and flat `remapRecord()` tracking in `setArrayValue()`.
- **Cloning & lazy snapshots (`src/utils/immutable.ts`)**: Primitive fast paths in `cloneFormValue()` and `cloneSnapshotGraph()` (preserving `Reflect.ownKeys()` + descriptor semantics), cached empty metadata propagation in `copyEnumerableArrayMetadata()`, and deferred internal `WeakMap`/`Set`/`Map` allocation in `createLazyImmutableSnapshot()`.
- **Validation & hook overhead (`src/hooks/useForm.tsx`)**: Synchronous single-validator fast paths with Proxy-backed own-enumerable `ValidationContext` (deferring `AbortController` creation on single-validator synchronous runs when `context.signal` is unread — including synchronous throws in `validateField()` — while allocating controllers when `context.signal` is read, a validator returns a Promise, a multi-element validator array advances past its first element, or a whole-form `validate()` task throws synchronously — preserving exact `await`, cancellation, and `isValidating` semantics — with post-settlement detached signals and per-field staleness/abort tracking), flat task collection with lazy deduplication, 7-bit observed slice bitmask, and lazy `registeredFieldValidators` map.

### Local measurements: December 23, 2026

Baseline: commit `527079b`, package version `1.0.0`. Candidate: working tree with the optimizations above.

Environment: Node.js `v24.22.1`, macOS `27.2.1`, arm64, Apple M5 Pro, 48 GiB physical memory (`51,539,607,552` bytes). Suite: `lpm run bench` (Vitest `3.2.7`).

#### Bundle sizes (`lpm run build`)

| Artifact | `527079b` | Working tree | Delta |
| --- | ---: | ---: | ---: |
| `dist/index.js` (ESM raw) | 50,097 B | 68,838 B | +18,741 B |
| `dist/index.js` (ESM gzip) | 13,712 B | 18,543 B | +4,831 B |
| `dist/index.cjs` (CJS raw) | 50,504 B | 69,245 B | +18,741 B |

#### Core Store, Validation & Remapping (`527079b` vs working tree)

| Benchmark | `527079b` (ops/s) | Optimized (ops/s) | Speedup |
| --- | ---: | ---: | ---: |
| 10 fields: Create store | 1,610,000 | 2,245,722 | 1.39× |
| 10 fields: Set value | 735,000 | 1,900,969 | 2.59× |
| 10 fields: Get value | 1,540,000 | 2,221,427 | 1.44× |
| 10 fields: Set error | 1,290,000 | 2,142,899 | 1.66× |
| 10 fields: Get field state | 1,270,000 | 1,830,162 | 1.44× |
| 10 fields: Set value + notify | 625,000 | 1,262,856 | 2.02× |
| 10 fields: Reset form | 454,000 | 1,442,868 | 3.18× |
| 100 fields: Create store | 155,000 | 189,655 | 1.22× |
| 100 fields: Set value | 116,000 | 158,940 | 1.37× |
| 100 fields: Reset form | 65,100 | 151,926 | 2.33× |
| Remove first of 1,000 indexed fields | 253.4 | 444.6 | 1.75× |
| Remove first of 5,000 indexed fields | 41.4 | 70.8 | 1.71× |
| Validate single / 10 / 100 fields (core) | 2.34M / 495k / 39.8k | 4.76M / 900k / 68.8k | 2.04× / 1.82× / 1.73× |
| Create and destroy 1,000 stores | 2,855 | 5,949 | 2.08× |
| Unchanged scalar (100 / 1k / 10k flat) | 9.95M / 9.86M / 10.08M | 25.75M / 25.70M / 24.56M | 2.59× / 2.61× / 2.44× |
| Unchanged scalar (10k-item array) | 6,850,000 | 6,658,216 | 0.97× |
| Batch 100 unchanged fields (1k store) | 74,100 | 207,861 | 2.81× |
| Batch 100 changed updates (release gate) | 8,150 | 26,149 | 3.21× |
| 20k-item array React subscription update | 44,100 | 44,599 | 1.01× |

#### Comparative React Benchmarks (same `lpm run bench` run)

| Benchmark | `neo.react-forms` (ops/s) | Formik (ops/s) | React Hook Form (ops/s) | vs `527079b` |
| --- | ---: | ---: | ---: | ---: |
| Validate 100 required fields | 41,401 | 30,814 | 22,593 | 5.45× (from 7,593) |
| Validate one field on change (10 fields) | 73,577 | 51,304 | 64,432 | 1.39× (from 52,939) |
| Initialize 10-field form | 22,155 | 25,491 | 22,903 | 1.18× (from 18,800) |
| Initialize 30-field form | 24,799 | 24,616 | 21,889 | 1.24× (from 20,000) |
| Create 100-field form | 22,692 | 19,644 | 18,017 | 1.27× (from 17,800) |
| Update field in 100-field form | 22,223 | 14,451 | 15,972 | 1.28× (from 17,400) |
| Create 500-field form | 14,053 | 12,143 | 8,950 | 1.29× (from 10,900) |
| Update field in 500-field form | 9,410 | 3,734 | 5,361 | 1.22× (from 7,720) |
| 30 sequential updates | 15,959 | 9,005 | 11,960 | 1.55× (from 10,300) |
| Reset 30-field form | 11,645 | 3,289 | 2,740 | 1.17× (from 9,950) |

Baseline (`527079b`) and optimized numbers were collected in separate `lpm run bench` runs on the same machine and Node.js version. Small differences in React mount/initialization cases (~1.1×–1.3×) are within harness noise; the largest consistent gains are full-form validation (~5.4×), `setValue()`, `reset()`, batching, array metadata remapping, and flat unchanged-scalar writes. Note that the nested 10k-item array unchanged-scalar path is slightly below baseline in this run (`0.97×`).

[Recorded output](test/benchmarks/results/hot-path-optimizations-2026-12-23.txt) contains the full `lpm run bench` output for this run.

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
