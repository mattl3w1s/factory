# Inference and subscriptions

Claude Code, run through the [plan-only subscription wrapper](#claude-plan-only-setup-owner-laptop), is Factory's default solver. The dashboard preselects it in native mode; set FACTORY_CLAUDE_BIN to the installed wrapper, otherwise the plain `claude` executable runs without the plan preflight. The command line `--adapter` default is still `pi`. For Claude Pro/Max/Ultra, use this official native adapter rather than third-party Anthropic OAuth when billing coverage is uncertain. Pi remains available for other providers with verified included subscription usage. Cursor's official native adapter is optional if plan routing is verified; mock is for offline tests. Provider routing belongs outside the verification kernel.

## Install and authenticate Pi

```sh
mise install
mise exec -- pi --version
mise exec -- pi
```

Mise pins Node and the official @earendil-works/pi-coding-agent at 1.8.0. No global npm install is required. Inside Pi use /login for the provider's supported authentication flow and /model to choose a model. See https://docs.pi.dev/latest/quickstart and https://docs.pi.dev/latest/cli. Supported subscription authentication varies by provider and plan. Do not assume a subscription covers third-party clients.

```sh
mise run models
mise exec -- pi --print "Reply with ready."
FACTORY_TRUST_NATIVE=1 mise run start
```

In the dashboard select Pi and optionally enter an exact provider/model ID from mise run models. Blank uses Pi's configured default. The self-hosting command is mise run self (requires the documented Docker check image).

## Cursor through Pi

Cursor is not a built-in Pi provider. For an existing Cursor CLI subscription, an optional community bridge uses the official signed-in Cursor Agent CLI:

```sh
agent login
mise exec -- pi install npm:@jiah-liu/pi-cursor-provider
mise exec -- pi --list-models cursor
mise exec -- pi --model cursor/auto --print "Reply with ready."
```

Package documentation: https://pi.dev/packages/@jiah-liu/pi-cursor-provider . Install the Cursor CLI from https://cursor.com/docs/cli/overview first. The bridge delegates underlying agent execution to Cursor, so Pi does not necessarily own all tools or inference calls. Its placeholder zero token counts are not real measurements. This community package is not installed automatically; check version compatibility with pinned Pi before use.

An alternative community extension uses the official Cursor SDK and can bridge Pi tools: https://pi.dev/packages/pi-cursor-sdk . It requires a Cursor SDK API key, and SDK billing/authentication differs from native CLI login. Confirm account eligibility and pricing before using. Neither bridge is verified end-to-end by Factory. Avoid private endpoint or credential-extraction approaches.

## Extension discovery and reproducibility

Pi's normal configured extensions are loaded by default, including installed provider packages. Factory explicitly loads its own context extension for the tools/projected profiles. Native shell tools remain available. To compare clean harness variants, set FACTORY_PI_NO_EXTENSIONS=1 and optionally FACTORY_PI_EXTENSIONS to a JSON array of explicit extension paths/sources. Include any required provider extension in that list; otherwise it will not load. Record Pi version, provider, model and extension versions for experiments. The minimal context profile disables Factory's context tools, not the user's configured Pi packages.

## Native subscription adapters

Install and authenticate official Claude Code (https://code.claude.com/docs/en/setup) for Claude subscription workloads, or Cursor Agent (https://cursor.com/docs/cli/overview) if needed for direct comparison. Override executable paths with FACTORY_PI_BIN, FACTORY_CLAUDE_BIN, FACTORY_CURSOR_BIN. Direct adapters remove common API-key overrides by default to favor native login. FACTORY_CLAUDE_AUTH=api or FACTORY_CURSOR_AUTH=api retains the API environment. Pi manages its own auth separately.

## Observability and billing

Pi JSONL records assistant message_end usage deltas where available. All-zero placeholder usage is treated as unknown, not measured zero. Mixed or partial telemetry may still be incomplete; compare with vendor billing. Claude stream-json result includes reported API-equivalent cost, not necessarily actual charges; Cursor usage is recorded only when available. Raw output is persisted. No automatic fallback from subscription to API. No blanket bypass flags. Live provider compatibility and billing require local smoke tests.

## Claude plan-only setup (owner laptop)

Use the official Claude Code CLI and sign in with your personal Claude account, not Console/API billing. In Claude account usage settings, disable paid extra usage or otherwise ensure no paid overflow is enabled before running unattended. Account-level billing controls are authoritative. The wrapper cannot verify remaining quota or whether extra usage is actually disabled.

```sh
mise install
claude auth login
# Browser authorization; one-time owner action.
FACTORY_CLAUDE_PLAN_ONLY=1 mise exec -- node coordination/claude-subscription.mjs --check
```

The wrapper runs official `claude auth status` with common API-key, OAuth-token and cloud routing overrides removed. It requires first-party `claude.ai` authentication and a reported personal Pro/Max/Ultra plan. It never prints the raw auth response (which may contain account details), copies credentials, or falls back to another provider. Credential validity and vendor billing still need bounded local confirmation; `FACTORY_CLAUDE_PLAN_ONLY=1` is the operator's confirmation that paid extra usage has been disabled, not a hard dollar limit. Do not enable it otherwise. See https://support.claude.com/en/articles/13189465-log-in-to-your-claude-account and https://support.claude.com/en/articles/15036540-use-the-claude-agent-sdk-with-your-claude-plan .

For Factory runtime, install a private executable copy of the tested wrapper outside your checkout (repeat intentionally when updating the wrapper):

```sh
mkdir -p "$HOME/.local/bin"
install -m 700 coordination/claude-subscription.mjs "$HOME/.local/bin/factory-claude-subscription.mjs"
export FACTORY_CLAUDE_BIN="$HOME/.local/bin/factory-claude-subscription.mjs"
export FACTORY_CLAUDE_PLAN_ONLY=1
mise run self
```

In the dashboard select adapter `claude` and leave model blank or select `sonnet`; the plan-only wrapper inserts Sonnet when no model is named and also accepts an explicit Haiku or Opus (use the cheapest adequate one) and rejects other model selectors or explicit fallback-model flags. Refresh the installed wrapper copy after updating main. Do not select Pi Anthropic for plan-only usage without documented billing confirmation. Sonnet coverage still requires live verification; this is not proof of quota or vendor billing. Claude's reported API-equivalent cost is not actual subscription billing. The native adapter uses the same Factory verification pipeline and independently frozen checks. No changes to kernel or oracle are needed. On failure, stop instead of falling back to paid API. The wrapper is a preflight check, not proof against provider-side policy/billing changes. Keep the official CLI login local and do not place its OAuth credentials in the encrypted delivery repository.

For development dispatch workers see coordination/WORKER.md (FACTORY_WORKER_BACKEND=claude). The wrapper passed 7 offline unit assertions and synthetic CLI success/PII suppression/override removal/API-key rejection; native login, actual model inference, permissions and billing remain untested on the owner laptop.
