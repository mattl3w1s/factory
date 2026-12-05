# Factory

Local, evidence-driven software engineering. **Deterministic acceptance; freedom of search.** Factory owns execution contracts, evidence, authorization policy and verification. Agents remain replaceable solvers.

## Start in two minutes

Requires Git and Node 24 (managed with mise). Docker/Colima is optional for the demo and required for container verification. No npm dependencies, credentials, paid inference or cloud service are needed for the demo.

```sh
git clone https://github.com/mattl3w1s/factory.git
cd factory
mise install
mise run test
mise run demo
mise run start
```

Open **http://127.0.0.1:7310**. The mock solver edits an isolated fixture; the verifier applies the resulting patch to a fresh checkout and checks the expected file. The original fixture stays unchanged. Inspect the submitted prompt, activity stream, usage, patch and code graph.

Without mise: use Node 24 and run `npm test`, `npm run demo`, `npm start`. No npm install is necessary.

## Use real agents

Install and authenticate the official CLI(s) individually (see [provider guide](docs/providers.md)). Run `mise run doctor` to check executable availability. Factory never extracts or stores subscription credentials.

For a trusted repo with an approved `.factory/project.json` configuration:

```sh
FACTORY_TRUST_NATIVE=1 node src/cli.mjs serve --repo "$PWD"
```

Select Pi, Claude Code or Cursor in the dashboard. This is a **trusted local preview**, not a secure agent sandbox. Read [the threat model](docs/security.md) before enabling native agents. The default is no native execution. Never use a repo containing untrusted instructions or a host with secrets you cannot expose to these clients.

Factory pins the repository HEAD when it starts and uses independent local clones. Commit the baseline before starting. Dirty/untracked source files are not included. Changes are never automatically merged or pushed. Inspect the patch and apply manually from the intended base with `git apply --check /path/to/candidate.patch` then `git apply /path/to/candidate.patch`.

## Self-improvement

```sh
mise run benchmark
# or
node src/cli.mjs benchmark --suite benchmarks/demo.json
```

See [self-hosting and autoresearch](docs/autoresearch.md). Use a stable reference verifier and paired benchmarks to evaluate optional scaffolds; do not allow candidates to edit their own grading oracle. The demo benchmark validates plumbing, not model quality.

## Documentation

- [Architecture and roadmap](docs/architecture.md)
- [Running and configuring projects](docs/usage.md)
- [Providers and subscription billing](docs/providers.md)
- [Security and verification boundaries](docs/security.md)
- [Autoresearch and self-hosting](docs/autoresearch.md)
- [Agent instructions](AGENTS.md)

## Current status

v0.1 is a minimal local vertical slice: loopback dashboard, replaceable CLI solver adapters, durable SQLite traces, heuristic import graph, optional context hints, candidate patch admission, independent checkout verification, and paired benchmark runner. Native provider adapters require live compatibility and authentication testing on your machine. Real-time dollar enforcement, isolated provider credentials, semantic graphs, evidence-backed knowledge records, dynamic delegation, external holdout oracles, multiple concurrent workers and automatic research promotion are **not implemented**. Cost values are reported estimates where available, not invoices; private vendor prompts and reasoning are not necessarily observable.
