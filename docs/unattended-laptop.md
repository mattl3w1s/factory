# Unattended Factory development on macOS

This runs the **external Factory development queue**, not the Factory runtime dashboard. The coordinator (C) works remotely; the implementer (I) and independent reviewer (R) can live on your Mac. Each polls `origin/main:coordination/queue.json` without inference when idle. An eligible task launches one agent turn sequence, then returns to polling only after a completed handoff. It is not a general-purpose remote prompt mailbox. The dashboard remains on localhost; do not expose it or publish arbitrary project prompts in the public queue.

These are owner-side setup examples, not installed services. See [WORKER.md](../coordination/WORKER.md), [dispatch rules](../coordination/README.md), and [provider setup](providers.md).

## Before leaving the Mac

- Keep the Mac powered, connected to a trusted network, awake, and logged in to the intended macOS account. A user LaunchAgent is not a boot-time system daemon. Locking the screen is fine; logging out, power loss, a sleeping Mac or a disconnected network can interrupt dispatch. Configure sleep on power appropriately; a local `caffeinate -i` in a separate terminal can inhibit idle sleep while it runs, but is not a guarantee against lid-close sleep, logout or outage.
- Set up Git authentication for the two clones using your ordinary local credential helper; check access to main and permission to publish candidate branches/queue commits. Never store credentials in a plist, repository, prompt, public report or log.
- Use distinct dedicated clean clones, not the checkout where you do your own work. Candidates live in separate worktrees. Use stable worker IDs; if existing IDs already own claims, reconcile and continue the intended worker before creating replacements. One worker process per ID, and a fresh independent R session per candidate.
- Authenticate the chosen provider locally and verify included-plan routing before starting unattended. Do not assume unused subscription quota or automatic overflow coverage. If choosing Claude, use official Claude Code and turn off paid extra usage in the Claude account. Pi is preferred only for a provider with confirmed included plan usage; do not use third-party Anthropic OAuth on an unverified billing route.

## Prepare two dedicated clones

Example paths below assume an ordinary account with `/Users/EXAMPLE` as home (replace throughout with yours). In your normal logged-in terminal:

```sh
mkdir -p "$HOME/factory-workers"
git clone https://github.com/mattl3w1s/factory.git "$HOME/factory-workers/implementer"
git clone https://github.com/mattl3w1s/factory.git "$HOME/factory-workers/reviewer"

# Check each clone before starting any worker. Skip clone if that dedicated clone exists.
for d in implementer reviewer; do
  (
    cd "$HOME/factory-workers/$d" &&
    git switch main &&
    git pull --ff-only origin main &&
    test -z "$(git status --porcelain)" &&
    mise install &&
    mise run test &&
    mise exec -- node coordination/poll.mjs --self-test
  ) || break
done

# Record actual absolute executable paths for the LaunchAgent template.
command -v mise
command -v claude
```

Resolve any failed command before proceeding. Use the actual paths displayed; the examples use `/opt/homebrew/bin/mise` and `/Users/EXAMPLE/.local/bin/claude`. The launcher uses the pinned mise tools, and the Pi backend also starts a nested `mise` command, so the executable's containing directory needs to be on PATH. Make sure the native provider CLI, Git and any needed credential helpers are resolvable without an interactive shell profile.

### Provider preflight

For Claude, install the official CLI, run `claude auth login` interactively as this macOS user, and explicitly disable extra paid usage in Claude account settings. In each clone run:

```sh
FACTORY_CLAUDE_PLAN_ONLY=1 mise exec -- node coordination/claude-subscription.mjs --check
```

Expect `ready:true`, `claude.ai`, `firstParty`, a supported Pro/Max/Ultra subscription and Sonnet. The wrapper strips common API overrides and preflights on dispatch; `FACTORY_CLAUDE_PLAN_ONLY=1` is your confirmation, not proof of remaining quota or a hard spending limit. Do not set it unless paid overflow is disabled. The wrapper rejects automatic model fallback. The owner-laptop dispatch contract permits Claude's unattended permission mode only on the actual owner laptop; this grants the native process ordinary host-account authority, not sandbox containment.

For Pi, run `mise exec -- pi` in each clone to configure the supported local `/login` and `/model` for the chosen verified included-plan route. Confirm the selected default model and provider, not merely CLI installation; avoid API-key/paid fallback routes. Pi has no equivalent plan-only guard in the poll launcher. If included-plan routing or paid-overflow settings cannot be established, do not start Pi unattended. Select exactly one backend below and stop on failure; changing providers is an explicit operator decision.

## Option A: two supervised user LaunchAgents

These sample files use macOS's existing user supervisor, not an additional service. Create private log files outside both checkouts before loading the agents:

```sh
umask 077
mkdir -p "$HOME/Library/LaunchAgents" "$HOME/Library/Logs/factory-dev"
chmod 700 "$HOME/Library/Logs/factory-dev"
touch "$HOME/Library/Logs/factory-dev/i.out" "$HOME/Library/Logs/factory-dev/i.err"
touch "$HOME/Library/Logs/factory-dev/r.out" "$HOME/Library/Logs/factory-dev/r.err"
chmod 600 "$HOME/Library/Logs/factory-dev/"*.out "$HOME/Library/Logs/factory-dev/"*.err
```

Save the following example as `~/Library/LaunchAgents/com.factory.dev.i.plist` after replacing absolute path placeholders. For `com.factory.dev.r.plist`, copy it, then change label `com.factory.dev.i` to `com.factory.dev.r`, argument `I` to `R`, clone directory `implementer` to `reviewer` in both paths, worker ID `I-laptop-01` to `R-laptop-01`, and log names `i.out/i.err` to `r.out/r.err`. Check the two IDs are distinct and correspond to any existing claims. Use XML escaping for special characters in path values. Shell expansions such as `~` and `$HOME` are not expanded in plist strings.

```xml
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>com.factory.dev.i</string>
  <key>ProgramArguments</key>
  <array>
    <string>/opt/homebrew/bin/mise</string>
    <string>exec</string>
    <string>--</string>
    <string>node</string>
    <string>/Users/EXAMPLE/factory-workers/implementer/coordination/poll.mjs</string>
    <string>I</string>
    <string>--watch</string>
  </array>
  <key>WorkingDirectory</key>
  <string>/Users/EXAMPLE/factory-workers/implementer</string>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key>
    <string>/opt/homebrew/bin:/Users/EXAMPLE/.local/bin:/usr/bin:/bin:/usr/sbin:/sbin</string>
    <key>FACTORY_WORKER_ID</key>
    <string>I-laptop-01</string>
    <key>FACTORY_EXECUTION_HOST</key>
    <string>owner_laptop</string>
    <key>FACTORY_WORKER_BACKEND</key>
    <string>claude</string>
    <key>FACTORY_CLAUDE_PLAN_ONLY</key>
    <string>1</string>
    <key>FACTORY_CLAUDE_REAL_BIN</key>
    <string>/Users/EXAMPLE/.local/bin/claude</string>
  </dict>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <false/>
  <key>StandardOutPath</key>
  <string>/Users/EXAMPLE/Library/Logs/factory-dev/i.out</string>
  <key>StandardErrorPath</key>
  <string>/Users/EXAMPLE/Library/Logs/factory-dev/i.err</string>
</dict>
</plist>
```

For Pi, use `pi` as the value of `FACTORY_WORKER_BACKEND` in each plist, remove both `FACTORY_CLAUDE_*` keys and values, and keep the verified configured Pi default route; these settings do not impose a Pi spending limit. Do not add a billing key or automatic fallback into either environment.

### Start, inspect, stop

Run these commands manually as the logged-in owner (not sudo):

```sh
domain="gui/$(id -u)"
plutil -lint "$HOME/Library/LaunchAgents/com.factory.dev.i.plist"
plutil -lint "$HOME/Library/LaunchAgents/com.factory.dev.r.plist"

# Loading launches immediately due to RunAtLoad. Do not also run Option B.
launchctl bootstrap "$domain" "$HOME/Library/LaunchAgents/com.factory.dev.i.plist"
launchctl bootstrap "$domain" "$HOME/Library/LaunchAgents/com.factory.dev.r.plist"

# Status (including exit status when applicable), plus private local logs.
launchctl print "$domain/com.factory.dev.i"
launchctl print "$domain/com.factory.dev.r"
tail -n 30 "$HOME/Library/Logs/factory-dev/"*.err

# Stop/unload before maintenance, logging out, or switching provider.
launchctl bootout "$domain/com.factory.dev.i"
launchctl bootout "$domain/com.factory.dev.r"
```

Stop during an idle period or after a completed handoff if possible; unloading a working job can interrupt a candidate. Confirm no child provider session remains running locally, and inspect queue/worktrees before resuming. A stopped job does not clear its queue claim. Do not use `kickstart -k` against an active job or introduce scheduled restarts. `KeepAlive=false` is intentional: provider, Git/auth/network, quota and incomplete-handoff failures must stop inference and await investigation. If a loaded job has stopped and it is safe to resume, `launchctl kickstart "$domain/com.factory.dev.i"` (or R) starts it once after recovery; if it was unloaded, bootstrap it once instead.

## Option B: lightweight foreground operation

For initial local validation, open two separate terminals, replace example absolute paths with your actual ones, and run one command in each. Use this **instead of** loading LaunchAgents with the same worker IDs.

```sh
# Terminal I
cd "$HOME/factory-workers/implementer"
FACTORY_WORKER_ID=I-laptop-01 FACTORY_EXECUTION_HOST=owner_laptop \
FACTORY_WORKER_BACKEND=claude FACTORY_CLAUDE_PLAN_ONLY=1 \
/opt/homebrew/bin/mise exec -- node coordination/poll.mjs I --watch

# Terminal R
cd "$HOME/factory-workers/reviewer"
FACTORY_WORKER_ID=R-laptop-01 FACTORY_EXECUTION_HOST=owner_laptop \
FACTORY_WORKER_BACKEND=claude FACTORY_CLAUDE_PLAN_ONLY=1 \
/opt/homebrew/bin/mise exec -- node coordination/poll.mjs R --watch
```

For Pi use `FACTORY_WORKER_BACKEND=pi` and omit the Claude flag, after the Pi preflight above. Keep each terminal/session open; stop via Ctrl-C, check for child processes and reconcile any owned claim. No automatic retry shell loop. The terminal's scrollback is private provider output. For a single dispatch check omit `--watch`; no task means no model inference.

## Recover or update deliberately

The poller fetches main every check; it does not update its running launcher code. An idle check sleeps for 60 seconds and does not invoke a model. When a task is selected, the worker must claim it atomically on fresh main, then independently submit/review/promote under the dispatch contract. A failed backend or incomplete handoff stops the watcher. Claude headless calls are capped at 25 turns, not a quota or dollar cap.

1. Inspect the local process state, private logs, current queue and separate candidate worktrees. The log may contain provider output or sensitive material; never upload raw logs, screenshots or launchctl output to public GitHub. Rotate/remove them locally when stopped according to your retention policy.
2. If network, Git credentials, provider auth or quota failed, resolve the actual condition first. Confirm plan-only settings again; no retry loop, fallback API, hidden endpoint or alternate provider without the owner's decision.
3. A stale heartbeat is not authority to steal a claim. Resume only your own intact claim with the same stable ID. If work was interrupted or evidence is missing, preserve the worktree and report a blocker; coordinate with C to reconcile only after the owning worker is positively confirmed stopped. Never force-push or overwrite another claim.
4. To update, stop both jobs at a safe handoff, check all worktrees, then `git pull --ff-only origin main` in each clean dispatch clone; run `mise install`, `mise run test`, the poll self-test and relevant provider preflight again. Don't reset worktrees containing deliverables. Revalidate edited plist examples, then bootstrap or restart once intentionally.
5. If the Mac is offline or asleep while you're away, cloud workers can still process eligible non-laptop work. They must not set `owner_laptop` or take owner-host-only tasks. When the Mac returns, reconcile provider/queue state before resuming. It is not an always-available server without a live host and network.

This runbook does not change the protected runtime, schedule inference at idle, change the provider account, open the dashboard to external connections, or authorize general remote project submissions.
