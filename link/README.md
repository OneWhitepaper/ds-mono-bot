# MoMo bot phone link

The encrypted link between the MoMo bot phone app and the computer, and the Relay Server between them. The design is in [docs/plans/2026-10-24-mobile-app.md](../docs/plans/2026-10-24-mobile-app.md).

- `src/`: code both ends share. The phone uses `RelayTransport`, `SecureTransport` and `RpcClient`; the computer uses `HostLink` and `DeviceRegistry`.
- `server/`: the Relay Server. It forwards encrypted frames and cannot read them.

The phone and the computer each keep an X25519 identity key. The device id is derived from the key. The computer shows a QR code with its key and a one-time pairing code; the phone sends the code inside the encrypted handshake, so the Server never sees it.

## Run

Needs Node 24.

```sh
npm ci
npm run typecheck
npm test
PORT=8787 DSBOT_LINK_DATA=./data/devices.json npm run server
```

The Server speaks plain `ws://`. Put it behind a TLS proxy and give phones the `wss://` address. MoMo bot has no default public Relay Server. Deploy your own and explicitly enter its WSS address in Settings → Phone.

For browser remote, build the client with `npm ci && npm run export:web` in `mobile/` and set `DSBOT_LINK_WEB_DIR` to the absolute `mobile/dist` path before starting the Server. It serves the app at `/web/`. Browser clients trust the Server's page as well as the encrypted transport; use a trusted Server and HTTPS/WSS outside localhost. The browser has no background notifications and restricts sensitive operations to the native app or computer.

## Private tunnel

In MoMo's Settings → Connect → Phone, edit the connection, choose **Private tunnel**, and enter an externally reachable WSS address and a local port. Turning on phone access starts an embedded relay bound to `127.0.0.1`, with port `8788` proposed in the editor. The QR code uses the WSS address. Mobile pairing and revocation work through the existing device registry.

- With [Tailscale Serve](https://tailscale.com/docs/reference/tailscale-cli/serve), join the computer and the phone to a tailnet with the appropriate access policy. From the computer, `tailscale serve --bg http://127.0.0.1:8788` shares the loopback service with the tailnet. Enter the HTTPS hostname shown by Serve as `wss://<computer>.<tailnet>.ts.net/v1/link` in MoMo. Use an available Serve listener that forwards `/v1/link` to the same path on the local relay.
- With a self-managed SSH tunnel, have a TLS reverse proxy reachable by the phone forward `/v1/link` and its WebSocket upgrade through SSH to `127.0.0.1:8788` on the MoMo computer. Use a certificate the phone trusts and restrict access to your private network. Enter that proxy's WSS endpoint in MoMo.

**Local relay ready** confirms the connection within the computer. Pair with the native phone app to confirm the tunnel is reachable. With an existing device, repeat pairing if the connection address changes. Browser pairing is available through a stand-alone relay that serves the web app.

Settings, all optional:

| Variable | Default | |
|---|---|---|
| `HOST`, `PORT` | `0.0.0.0`, `8787` | Where the Server listens |
| `DSBOT_LINK_DATA` | none (memory only) | File for the known devices |
| `DSBOT_LINK_WEB_DIR` | none (web serving disabled) | Built web app directory to serve at `/web/`, with an `index.html` fallback for extensionless routes |
| `DSBOT_LINK_TRUST_PROXY` | off | `1`: take the client address from the last `X-Forwarded-For` entry. Set it only behind a proxy that writes this header |
| `DSBOT_LINK_MAX_SOCKETS` | `1024` | Open sockets in total |
| `DSBOT_LINK_MAX_LINKS` | `1024` | Phone-to-computer links in total |
| `DSBOT_LINK_MAX_SOCKETS_PER_ADDRESS` | `256` | Open sockets from one address |
| `DSBOT_LINK_MAX_NEW_DEVICES_PER_HOUR` | `20` | New devices one address may register in an hour |
| `DSBOT_LINK_MAX_MB_PER_HOUR` | `512` | MiB one address may send in an hour |
| `DSBOT_LINK_DEVICE_TTL_DAYS` | none | Forget devices not seen for this many days |
