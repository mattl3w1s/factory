# Provider adapters and subscriptions

Factory deliberately separates **solver harness** from **model provider**. Pi is the general, provider-agnostic adapter. Claude Code and Cursor are additional solver adapters, not attempts to turn their subscriptions into arbitrary inference APIs.

| Adapter | Credential path | Usage |
|---|---|---|
| mock | none | deterministic fixture only |
| pi | Pi's own supported provider auth | API keys, officially supported subscriptions, local models as configured in Pi |
| claude | Claude Code native sign-in | plan usage subject to Anthropic's headless/SDK policies; API mode optional |
| cursor | Cursor native sign-in | CLI usage subject to plan, organization settings and usage pricing; API mode optional |

Install from official sources:
- Pi: https://docs.pi.dev/latest/quickstart (current npm package: @earendil-works/pi-coding-agent). Configure supported credentials in Pi and run an interactive test. `pi --list-models` shows availability.
- Claude Code: https://code.claude.com/docs/en/setup. Sign in through `claude`. Verify the account with the vendor CLI. Headless docs: https://code.claude.com/docs/en/headless
- Cursor Agent: https://cursor.com/docs/cli/overview. Install and run `agent login` (or the installed CLI's help). Headless docs: https://cursor.com/docs/cli/headless

```sh
mise run doctor
FACTORY_TRUST_NATIVE=1 node src/cli.mjs serve --repo "$PWD"
```

Select the appropriate adapter and leave model blank to use the native default. Optional environment variables FACTORY_PI_BIN, FACTORY_CLAUDE_BIN and FACTORY_CURSOR_BIN specify installed binary paths.

By default Factory removes common Claude API-key/alternate provider overrides and CURSOR_API_KEY from the respective child process environment to favor native login. Set FACTORY_CLAUDE_AUTH=api or FACTORY_CURSOR_AUTH=api to retain the API environment. This is not a guarantee of subscription billing: inspect native client configuration and account usage. Pi manages its own auth. Other host credentials remain accessible in trusted native mode.

No OAuth copying, header spoofing, proxying or quota circumvention. Do not use third-party subscription credential workarounds. Anthropic currently documents plan usage for native Claude Code headless runs, subject to changes: https://support.claude.com/en/articles/15036540-use-the-claude-agent-sdk-with-your-claude-plan. Cursor documents CLI access within its subscription: https://cursor.com/docs/models-and-pricing. Do not assume unlimited inference. Disable overage in the vendor's account settings if you need a hard financial boundary.

## Observability

Pi JSONL: assistant message_end usage deltas.
Claude stream-json: result usage and total_cost_usd (a reported API-equivalent estimate; not necessarily charged).
Cursor stream-json: normalize token fields only when present; no fabricated price.
Raw stdout events and stderr lines are persisted; unknown fields stay available for later parsers. Missing telemetry remains unknown. Internal system prompts, hidden reasoning, subagent events or provider-side costs may not be exposed by a native CLI. Factory records the complete prompt it sends, not a claim to see every internal provider prompt.

No automatic fallback from subscription to API. No --force / --dangerously-skip-permissions. Cursor writes or Claude shell commands may be denied by the client's permission configuration; consult the official docs and choose safe permissions for your local workflow. Some Cursor versions require additional permissions for headless edits. Native adapter compatibility is unverified until you run real smoke tests locally; inspect `--help` and update argument construction if your installed versions differ.
