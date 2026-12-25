# Multi-task context-retrieval evaluation deck

A research-only, no-model utility that compares path retrieval before and after compound identifier matching. It is not a promotion oracle, and the Factory runtime does not use it. It complements the two-task [relevance fixture](context-relevance-fixture.md), which it does not modify.

## Usage

```sh
node docs/tools/context-relevance-deck.mjs --self-test
node docs/tools/context-relevance-deck.mjs --summary
node docs/tools/context-relevance-deck.mjs               # full per-case report
node docs/tools/context-relevance-deck.mjs --case acronym
```

The utility writes a 32-file synthetic checkout to a temporary directory, indexes it, and removes it. It needs no network. The pinned `src/graph.mjs` is read from the local Git object store at `384bcffd781f05f7265a5d63a557cdc2a6eae317`; if that object is missing (for example in a shallow clone), the run fails with `pinned_revision_absent`.

## Frozen cases

Prompts and relevant file sets were committed before any measurement code existed. The utility checks their SHA-256 (`b7fedc9d278e90a2c5110ab8f0de4d0b1e6254f32080c228a5afba9c286c9285`) and fails with `deck_drift` on any change. Changing a case means declaring a new deck and not comparing its numbers with this one.

| Case | What it exercises | Relevant files |
|---|---|---|
| `exact-path` | Full path named in the prompt | 2 |
| `invoice-chain`, `quote-chain` | Two-hop import chain | 3 each |
| `generic-terms` | Misleading words (`data`, `handler`) | 2 |
| `compound-camel`, `compound-snake` | camelCase and snake_case paths | 2 each |
| `acronym` | `XMLParser` | 2 |
| `decoys` | Unrelated files sharing words | 2 |
| `ambiguous-loader` | Two equally plausible files, both declared relevant | 2 |
| `vocabulary-gap` | Relevant files share no word with the prompt | 2 |
| `negative-startup`, `negative-vague` | Nothing should be selected | 0 |

## Variants

`unrestricted` lists every file and is the permanent control. `graph@pinned` and `graph@current` call `contextHint` (at most 12 paths). `focused@pinned` and `focused@current` call `focusPlan` (at most 8 files from 3 seeds). `current` is the checkout's `src/graph.mjs`; the report records its blob SHA, the `HEAD` commit, and whether the two agree.

## Metrics

- **Recall** is the share of declared files selected. It is `null` for negative cases.
- **Precision** is the share of selected files that are declared. It is `null` when nothing is selected. A negative case that selects anything scores 0.
- **Macro** values average only the defined cases, and report how many there were. Variants can therefore average precision over different cases, so compare precision together with the case count, recall and irrelevant totals.
- **Expansion rounds** count one-hop neighbor steps (using the current `neighbors` function) until every relevant file is present. This stops with knowledge of the answer, so it is a best case. It is `null` when the files cannot be reached or nothing is relevant.

## Observed results

Measured with Node 24.11.0 on current `src/graph.mjs` blob `624d52b07d0103521c525f00b99a6606c5103ce8` against pinned blob `5b2c1de461ba91e461acd9b5951f43bec8cba6c2`. F-147 did not change these deck metrics. These are proposed observations about this deck only.

| Variant | Macro recall (10 cases) | Macro precision (cases) | Irrelevant files | Files selected | Bytes |
|---|---|---|---|---|---|
| `unrestricted` | 1.000 | 0.057 (12) | 362 | 384 | 16836 |
| `graph@pinned` | 0.367 | 0.611 (6) | 14 | 22 | 949 |
| `focused@pinned` | 0.433 | 0.694 (6) | 5 | 15 | 698 |
| `graph@current` | 0.667 | 0.785 (9) | 7 | 21 | 947 |
| `focused@current` | 0.833 | 0.778 (9) | 7 | 25 | 1161 |

- Compound matching recovered `generic-terms`, `compound-camel`, `acronym` and `compound-snake`, which the pinned graph missed entirely. Outside `exact-path`, the current revision selects a few more irrelevant files than the pinned one (3 more for `graph`, 2 more for `focused`).
- Both revisions miss `vocabulary-gap`, and neighbor expansion cannot reach it from an empty selection.
- Both revisions select nothing for the two negative cases.
- In `exact-path`, pinned `graph` fills all 12 slots with 10 irrelevant files, because words such as `src` and `mjs` from the named path match many files. Current `graph` selects only `src/ingest/parseManifest.mjs` and `src/ingest/schemaRules.mjs`, with recall 1 and precision 1. `focused` selects 3 files at both revisions.
- The two-hop chains are incomplete at the start in both revisions: `focused` finds 2 of 3 files and needs one round.

## Limits

- The cases are synthetic and hand-written, with no statistical generalization.
- The case author had read both graph implementations. The cases are new relative to the earlier demonstration examples, but not blind.
- A declared relevant file is not evidence of solver accuracy.
- Nothing here measures tokens, quota, cost or latency. Byte counts are sizes of tiny fixture files.
