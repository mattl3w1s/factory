# Offline context-retrieval relevance fixture

Frozen before measurement. This is an opt-in research/support utility. It is not a promotion oracle and makes no model calls.

## Usage

```sh
node docs/tools/context-relevance-fixture.mjs --self-test
node docs/tools/context-relevance-fixture.mjs
node docs/tools/context-relevance-fixture.mjs --task nonlocal --strategy focused
```

The utility creates a temporary synthetic Git checkout, indexes it with existing graph/context retrieval functions, and disposes of the synthetic data. It does not modify Factory runtime graph, context, kernel, benchmark, tests, policy, queue, web, or coordination files.

## Frozen tasks

1. Local task: `Fix add helper in src/local/add.mjs`
   Content query: `twice`
   Relevant files: `src/local/add.mjs`, `src/local/util.mjs`
2. Misleading-locality / nonlocal dependency task: `Fix checkout payment rounding`
   Content query: `tax`
   Relevant files: `src/checkout/pay.mjs`, `lib/tax.mjs`

The prompt words `helper` and `checkout` do not appear in fixture file contents. Tools search uses the frozen content query, not the first prompt word longer than three characters.

The unrestricted listing baseline is the `minimal` strategy: every tracked fixture file.

## Compared strategies

The same fixture and documented query sequence compare:

- `minimal`: unrestricted listing
- `graph`: lexical path hints
- `focused`: lexical seeds plus direct import neighbors
- `tools`: bounded `searchFiles` over fixture contents using the frozen content query. Empty search results stay empty. Tools does not fall back to graph path hints.
- `projected`: materialized focused view

## Reported measurements

Each strategy reports these separately:

- initial materialization
- relevant-file recall
- irrelevant-file count
- expansion needed
- bytes
- wall time

Counts other than wall time are deterministic for this fixture. Wall time is measured locally. Unknown values stay `null`, not zero.

## Limits

File relevance is not verified solver correctness. The fixture makes no token, quota, or code-quality claims. It is research evidence only.

## Self-test

The self-test covers known local and nonlocal relevance, incomplete initial coverage (`nonlocal` graph recall `0.5` with expansion `1`), tools search that differs from graph hints, malformed task or strategy input, reproducible counts, and disposal of the fixture checkout plus projected view and run directories.

## F-088 attempt 2 checks

1. Tools search uses frozen content queries `twice` and `tax`.
2. Tools selected files are not identical to graph selected files on either frozen task.
3. Nonlocal graph initial recall is `0.5` and expansion needed is `1`.
4. After `runFixture`, the synthetic checkout, projected view, and run directories are gone.
