# [Tesla ETA](https://dennisgarvey.github.io/TeslaETA/)

Share a TeslaMate vehicle's location and navigation ETA through time-limited links. The app subscribes to TeslaMate's MQTT topics, serves the admin dashboard and viewer pages, optionally exposes an MCP server for managing links, and stores its state in SQLite.

## Admin access

Set `PUBLIC_ORIGIN` to the HTTPS origin used to open the app. Leave `/s/*` accessible to link recipients and protect both `/admin` and `/admin/*`.

By default, the app verifies Cloudflare Access JWTs. Create a self-hosted Access application for both admin paths; [the wildcard does not cover `/admin` itself](https://developers.cloudflare.com/cloudflare-one/access-controls/policies/app-paths/). Use its Audience (AUD) tag for `CF_ACCESS_ADMIN_AUD` in the Compose example below.

If your reverse proxy handles admin authentication, set `ADMIN_AUTH_MODE=external` instead and omit the Cloudflare Access settings. MCP uses the same trusted admin proxy in external mode, with no MCP-specific settings or environment variables. The app trusts the proxy for `/admin` requests, so the app port must not be reachable around it, and proxy path rules should protect only the canonical lowercase `/admin` and `/admin/*`; the app also enforces canonical `/admin` casing itself. All proxy-authenticated admins share one approver identity, shown as “Proxy-authenticated admin” rather than individual usernames or emails.

## Docker Compose

Example service configuration:

```yaml
services:
  tesla-eta:
    image: ghcr.io/dennisgarvey/teslaeta:latest
    restart: unless-stopped
    environment:
      PUBLIC_ORIGIN: https://eta.example.com
      PORT: 3001
      ADMIN_AUTH_MODE: cloudflare
      CF_ACCESS_TEAM_DOMAIN: https://your-team.cloudflareaccess.com
      CF_ACCESS_ADMIN_AUD: your-admin-application-audience-tag
      DATABASE_PATH: /data/eta.sqlite
    ports:
      - "127.0.0.1:3001:3001"
    volumes:
      - eta-data:/data

volumes:
  eta-data:
```

Replace the example hostname and Access values. The HTTP endpoint is `http://127.0.0.1:3001` on the host or `http://tesla-eta:3001` on the Compose network. If your TeslaMate broker service is named `mosquitto`, enter `mqtt://mosquitto:1883` under **Admin → MQTT connection**.

Run one app instance and preserve `/data` during upgrades and backups. SQLite uses WAL mode, so stop TeslaETA before copying the data volume or files (or use SQLite's online backup or checkpoint consistently), and include the database, its `-wal` and `-shm` files, and the encryption key. Back up and restore the key with the database and never restore it separately; losing the key makes encrypted data unrecoverable. If using Nginx, disable buffering for the viewer and admin event streams.

When deploying with the included `render.yaml`, ensure the `/data` persistent disk is writable by the container's `node` user, for example by configuring mount ownership. The image's build-time `chown` of `/data` may not apply to the mounted disk, so verify write access after deployment.

## Upgrade

From the directory containing your Compose file, pull the latest image and recreate the service:

```bash
docker compose pull
docker compose up -d
```

Keep the existing data volume to preserve settings and sharing links.

## Connect TeslaMate

Open **`/admin` → MQTT connection** and enter the broker URL:

- `mqtt://` or `mqtts://` for MQTT; `ws://` or `wss://` for MQTT over WebSocket. Include the broker's WebSocket path when it has one. The URL selects the transport.
- Broker username and password are optional. For an account dedicated to this app, allow subscription to `teslamate/cars/+/+` and deny publication.
- If the WebSocket endpoint is behind Cloudflare Access, create a Service Auth policy for the MQTT hostname, then enable its service token in the dashboard and enter the client ID and secret. This requires `wss://` and is separate from the Access application protecting `/admin`.

**Save and connect** applies the settings immediately. A saved connection takes precedence over the optional MQTT environment variables below. Blank secret fields keep their saved values.

On **Sharing**, choose a vehicle and an expiry, then create a link. Treat the link as a secret: anyone with it can view that vehicle until it expires or is revoked. It continues to follow later destinations. The sharing address defaults to `PUBLIC_ORIGIN`; change it under **Settings** if recipients use another hostname that routes to the same app.

## MCP

TeslaETA can expose an MCP server so MCP clients can list vehicles, identify a nearby vehicle, and manage sharing links. Set `MCP_ENABLED=true` to enable it. Clients such as Grok should call `identify_vehicle` first whenever a request needs a vehicle and the user did not name one, then create and share the link as appropriate.

MCP reuses your existing `PUBLIC_ORIGIN` and admin authentication setup for `/admin` and `/admin/*`: Cloudflare Access by default, or your trusted proxy when `ADMIN_AUTH_MODE=external`. In external mode this requires no Cloudflare Access settings, and only those admin paths need protection, with no additional Access application, audience, or MCP-specific Access paths. TeslaETA handles MCP authorization itself, so do not configure Cloudflare Access Managed OAuth.

Add the MCP server URL from **Admin → Settings → MCP Access** (`PUBLIC_ORIGIN/mcp`) to your MCP client and approve access in the browser when prompted. If you are not signed in, the browser sends you through the existing admin Cloudflare Access sign-in or proxy authentication first.

Manage active grants under **Admin → Settings → MCP Access** and revoke them at any time. Grants last up to 14 days, and revocation takes effect immediately on this server. In external admin mode, grants are approved under the shared “Proxy-authenticated admin” identity, not individual proxy users. Changing a Cloudflare Access policy or proxy authentication rule only affects future sign-ins; it does not automatically remove existing grants, so revoke grants here to remove access sooner.

Local preview (`LOCAL_PREVIEW=true`, used by `npm run dev`) binds to `127.0.0.1`, skips authentication (including MCP sign-in), and must never be exposed publicly. Set `MCP_ENABLED=true` to test MCP locally.

### MCP tools and scopes

- `list_vehicles` (`vehicles:read`) — vehicle IDs and display names only.
- `identify_vehicle` (`vehicles:read`) — matches a nearby vehicle (within 100m, in any state) from your latitude and longitude, with optional destination coordinates to disambiguate multiple nearby matches (within 500m of an active-route destination); returns only the matched vehicle or candidates, never distance, coordinates, state, route, confidence, or destination. Coordinates are transient and not logged or stored; when running in the user's Tesla, use the matched vehicle unless the user specifies another, retry with fresh coordinates if ambiguous, then ask the user to choose from the candidates.
- `list_shares` (`shares:read`) — sharing links, URLs for active recoverable links, and active viewer tab counts (currently connected live streams, not unique or historical viewers).
- `create_share` (`shares:create`) — creates a read-only link for a vehicle's destination, location, and ETA with an optional name and an expiry up to 7 days (default 4 hours); it cannot control the vehicle. When Grok is running in the user's Tesla and no expiry is requested, it sets the duration to the vehicle's remaining minutes to arrival from the local vehicle tools, rounded up, plus 30 minutes, falling back to 4 hours if remaining time is unavailable.

Sharing links show read-only trip information such as destination, location, and estimated time to arrival and cannot control or modify the vehicle. Treat links as secrets, and revoke them when no longer needed. Links created through MCP use the sharing URL configured under **Admin → Settings**. When running in a user's Tesla, Grok should avoid reading sharing URLs aloud unless the user specifically asks.

Runaway or accidental link creation is capped at 100 active links and 500 retained links (active plus recently expired); revoking links frees capacity immediately, and expired links free active capacity and are pruned after 24 hours.

## Environment options

- `PUBLIC_ORIGIN` — required HTTPS origin for the app, admin requests, MCP, and the initial sharing-link origin.
- `ADMIN_AUTH_MODE` — `cloudflare` (default) verifies Cloudflare Access JWTs; `external` trusts authentication enforced by your proxy on `/admin` and `/admin/*`, including for MCP, with no MCP-specific additions.
- `CF_ACCESS_TEAM_DOMAIN`, `CF_ACCESS_ADMIN_AUD` — required with `ADMIN_AUTH_MODE=cloudflare` and not used with `external`; verify admin sign-in and MCP grant approvals.
- `MCP_ENABLED` — set to `true` to enable the `/mcp` endpoint and MCP OAuth.
- `LOCAL_PREVIEW` — `true` only for local development; disables authentication and binds to loopback. Never use in a public deployment.
- `MQTT_URL`, `MQTT_USERNAME`, `MQTT_PASSWORD` — optional starting broker settings. Dashboard settings override them once saved.
- `CF_ACCESS_CLIENT_ID`, `CF_ACCESS_CLIENT_SECRET` — optional MQTT WebSocket service token used with `MQTT_URL`.
- `DATABASE_PATH` — SQLite file location; its encryption key is stored next to it as `<path>.key`. Docker sets `/data/eta.sqlite`. Run one instance.
- `PORT` — HTTP port, default `3001`.

[TeslaMate MQTT topics](https://docs.teslamate.org/docs/integrations/mqtt/) · [Cloudflare Access service tokens](https://developers.cloudflare.com/cloudflare-one/access-controls/service-credentials/service-tokens/)
