# Do Factory's checks and review notice planted bugs?

Status: plan, not run. Written 2026-12-30.

A passing check says little if it would also pass with a bug in the change. Mutation testing measures this: plant one small fault in a changed line and see whether anything notices. The idea came from the owner's reading on verification loops, including [Ben Holmes's article](https://x.com/bholmesdev/status/2138010573598032078); using mutants as the measure follows [Google's practice](https://arxiv.org/abs/2102.11378). Neither source was checked closely.

## Hypothesis

Some planted faults in changed lines survive `node --test`, and the fresh reviewer session rejects a useful share of those survivors.

## Method

1. Take a fixed set of already-accepted changes from this repository at pinned revisions, chosen before any mutant is run.
2. For each, make mutants of changed source lines only, with fixed operators: flip a comparison, negate a condition, delete a statement, change a boundary by one. Tests are never mutated.
3. Run `node --test` on each mutant. Record killed or survived.
4. Drop survivors that do not change behavior, judged before the reviewer sees them.
5. Give each remaining survivor, and an equal number of unmutated changes, to the reviewer. It is not told that faults were planted.

## Measures

Share of mutants the tests kill; share of survivors the reviewer rejects; share of unmutated changes it wrongly rejects; quota used per extra fault caught.

## Rules

Review earns its cost here only if it rejects clearly more mutants than unmutated changes. One run per case; report counts, not only rates. Nothing in the verifier, tests or acceptance checks changes as part of this experiment.
