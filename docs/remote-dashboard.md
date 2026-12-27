# Remote dashboard through a Cloudflare Tunnel

The dashboard has no login of its own and hands its session token to anyone who loads the page. Only expose it behind Cloudflare Access, and have `cloudflared` itself require the Access token, so a missing or deleted Access rule fails closed.

## Order matters

1. In Cloudflare Zero Trust, create a self-hosted Access application for the hostname with one Allow policy for your email. Note the team name and the application's audience (AUD) tag.
2. `cloudflared tunnel login`, then `cloudflared tunnel create factory`. The credential files stay in `~/.cloudflared`; never copy them into a repository.
3. Write `~/.cloudflared/config.yml`:

```yaml
tunnel: TUNNEL_ID
credentials-file: /Users/YOU/.cloudflared/TUNNEL_ID.json
ingress:
  - hostname: factory.example.com
    service: http://127.0.0.1:7310
    originRequest:
      access:
        required: true
        teamName: TEAM_NAME
        audTag:
          - AUD_TAG
  - service: http_status:404
```

4. Start the dashboard with `FACTORY_PUBLIC_HOST=factory.example.com`. Do not set `httpHostHeader`: rewriting it to localhost would make remote requests look local.
5. `cloudflared tunnel route dns factory factory.example.com`, then `cloudflared tunnel run factory`.
6. Check from a signed-out browser that the hostname shows the Access sign-in and nothing else.

## View-only by default

Remote requests can read runs, prompts, events and patches. Submitting and cancelling are refused unless `FACTORY_REMOTE_SUBMIT=1`. With `FACTORY_TRUST_NATIVE=1`, enabling it lets anyone who passes Access run a native agent as your account.

## Turn it off

Stop `cloudflared`, or restart the dashboard without `FACTORY_PUBLIC_HOST`.
