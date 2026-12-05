# Pi-first inference and subscriptions

Pi is Factory's standard harness for real tasks. The native Claude Code and Cursor Agent adapters remain optional experimental controls; mock is for offline tests. Provider selection happens in Pi, not in the verification kernel.

## Install and authenticate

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

## Optional comparison adapters

Install and authenticate official Claude Code (https://code.claude.com/docs/en/setup) or Cursor Agent (https://cursor.com/docs/cli/overview) only if needed for direct comparison. Override executable paths with FACTORY_PI_BIN, FACTORY_CLAUDE_BIN, FACTORY_CURSOR_BIN. Direct adapters remove common API-key overrides by default to favor native login. FACTORY_CLAUDE_AUTH=api or FACTORY_CURSOR_AUTH=api retains the API environment. Pi manages its own auth separately.

## Observability and billing

Pi JSONL records assistant message_end usage deltas where available. All-zero placeholder usage is treated as unknown, not measured zero. Mixed or partial telemetry may still be incomplete; compare with vendor billing. Claude stream-json result includes reported API-equivalent cost, not necessarily actual charges; Cursor usage is recorded only when available. Raw output is persisted. No automatic fallback from subscription to API. No blanket bypass flags. Live provider compatibility and billing require local smoke tests.
