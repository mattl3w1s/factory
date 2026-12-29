# Local execution assumptions and evidence

Factory is a personal local tool; hostile-agent containment is not a development priority. Separate checkouts and repeatable checks exist primarily to reduce interference, improve reproducibility and preserve independent evidence. Read narrowing, when introduced, is an efficiency mechanism and must have a cheap expansion path.

## Read before enabling native clients

Default demo has no model calls. FACTORY_TRUST_NATIVE=1 explicitly allows official CLIs to execute as your host account. They inherit host environment and can potentially access home files, credentials, network, source repositories and Factory data. A separate clone and a restricted prompt are NOT a sandbox. The write policy rejects inadmissible candidate diffs; it cannot undo side effects outside the clone. Do not enable for adversarial repos, agents, extensions or sensitive environments.

Factory runtime native clients use their own permission features and do not pass blanket bypass flags. The separate external development dispatcher has one owner-authorized exception: official Claude Code headless I/R workers on the actual owner laptop use `--dangerously-skip-permissions` to avoid interactive tool approvals. This flag does not change billing routing or acceptance policy; it grants ordinary host-account authority to the native worker. Run in a separate user/VM or an appropriately isolated environment if necessary. Do not store live secrets in managed source, prompts or logs. Do not point native agents at this repository unless you accept that host trust model.

## Verification

Checks are loaded from trusted local configuration at startup and frozen in memory before execution. Candidate and verification checkouts are independent clones of the pinned baseline. The kernel checks changed paths against policy, rejects symlink/submodule changes (subject to current parser coverage), stores the patch and applies it in a fresh checkout. File checks compare exact content; Docker checks execute an explicit argv inside a non-root, network-disabled, read-only container with limits. Verification commands must be chosen by the human, not supplied by a dashboard task. Candidate source is untrusted executable code. Docker/Colima is not a perfect security boundary; use reviewed images, Docker isolation and a dedicated VM for adversarial work. Do not bind the Docker socket, secrets or home directory into checks.

The current verifier is independent of the candidate source tree but not protected against a trusted native CLI with host write access. Ordinary self-host configuration blocks core verifier, accounting, adapter, benchmark and test changes from admission. A malicious native process could bypass these controls through external writes; strong adversarial enforcement would require a broker or VM boundary, which is outside the current roadmap. Tests in the candidate can still be incomplete or manipulated via implementation behavior. Passing is not formal proof.

## Review

The reviewer is a second model opinion, not an oracle or a sandbox. It reads candidate-controlled text, so it can be persuaded; the per-review nonce only stops text in the task or diff from being taken as the verdict directly. Binary patch content is not readable by the reviewer. Pi and Cursor reviewers run with host read access (Cursor with no tool restriction at all). Approval never overrides a failed check.

## Logs and dashboard

The server binds 127.0.0.1, validates Host and Origin, requires a random session token for POST, and renders provider output as text, not HTML. It is designed for one trusted local user, not internet exposure. Raw model output may contain secrets, private source and user prompts. Data root permissions are restricted to the OS account; encryption, automatic redaction, retention and multi-user authorization are not implemented. Never publish SQLite, run artifacts, credentials or raw traces. The GitHub repo is public.

## Resource limits

Run timeout, process-group cancellation (best effort), output cap, patch size limit, one active run per kernel and Docker resource bounds. Detached descendants may survive. There is no universal hard dollar cap or vendor quota API; use vendor limits, and do not run unattended paid jobs until you have tested billing and local execution behavior.
