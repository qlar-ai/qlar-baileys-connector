# Qlar WhatsApp Connector

Connect one WhatsApp number to a Qlar agent from your own machine, so the WhatsApp session runs on
your own network and IP address.

The connector runs next to you and links your number through WhatsApp's "Linked devices". Every
connection it makes is **outbound** (HTTPS and WebSocket to Qlar and to WhatsApp). It listens on no
port, so it needs no firewall rule, certificate or DNS entry.

- **One number per connector.** One container, or one state directory, holds one number. To link
  another number, run a second container or use another state directory.
- **The link survives restarts.** The paired session is stored in the state volume or directory.
  After a restart the connector reconnects by itself and you do not scan again.
- **Keep it running.** Stopping the connector disconnects the number from your agent until you
  start it again.

## Requirements

- Docker, or Node.js 24 or newer
- Outbound HTTPS to the Qlar address shown in the CMS, and to WhatsApp
- The phone with the WhatsApp number, with an internet connection, to scan one QR code

## Install and connect

The Qlar CMS (agent -> Channels -> WhatsApp -> Private) prints these lines with your own address and
a one-time code that expires after 10 minutes. Paste them as shown; the CMS then waits for the
connector and shows the QR code to scan.

**Docker**

```bash
docker run -d --name qlar-connector --restart unless-stopped -e QLAR_HUB_URL=<address from the CMS> -e QLAR_PAIRING_CODE=<code from the CMS> -v qlar-connector-state:/state ghcr.io/qlar-ai/qlar-connector:<version> enroll
docker logs -f qlar-connector
```

**Node.js**

```bash
curl -L -o qlar-connector.cjs https://github.com/qlar-ai/qlar-baileys-connector/releases/download/v<version>/qlar-connector.cjs
node qlar-connector.cjs version
node qlar-connector.cjs enroll --hub <address from the CMS> --code <code from the CMS>
```

Then, on the phone: WhatsApp -> Linked devices -> Link a device, and scan the QR code shown in the
CMS.

## On a VPS (Linux server)

If the connector should run on a Linux server you rent (a VPS), the CMS's **VPS** tab prints one line
to paste on your own computer. It logs in to the server with `ssh`, installs Docker when the server
has none, and starts the connector there:

```bash
ssh -t -i <your key file> <user>@<server address> "curl -fsSL https://github.com/qlar-ai/qlar-baileys-connector/releases/download/v<version>/install.sh -o qlar-install.sh && bash qlar-install.sh --hub <address from the CMS> --code <code from the CMS>"
```

- Your SSH key stays on your computer: the CMS only puts the key's file name into the line.
- `ssh` is built into Windows 10 and 11, macOS and Linux. Leave out `-i <your key file>` when your
  key is already in the default place (`~/.ssh`).
- Already logged in to the server? Paste only the part between the quotes.
- The server needs: Linux on x86_64 or arm64, `curl`, root or `sudo`, and outbound HTTPS. It needs no
  open port. 1 GB of memory is enough.
- Running the line again upgrades the connector and keeps the linked number (the code is then
  ignored).

The script, `install.sh`, is published with each release, with its SHA-256 in `install.sh.sha256`.
Read it before you run it if you like: it only installs Docker (with Docker's own script,
get.docker.com) and runs the same `docker run` line as above.

## Commands

| Command | What it does |
|---|---|
| `enroll` | Links this machine to your agent with the pairing code, then keeps running. Safe to run again: if a number is already linked here, the code is ignored and the stored session reconnects. |
| `run` | Reconnects the number that is already linked. Use it after a restart if you did not start the connector with `enroll`. |
| `version` | Prints the connector version. |

Settings can be flags or environment variables; a flag wins.

| Flag | Environment variable | Meaning |
|---|---|---|
| `--hub` | `QLAR_HUB_URL` | The Qlar address shown in the CMS. |
| `--code` | `QLAR_PAIRING_CODE` | The one-time pairing code. Only needed to link a number. |
| `--state-dir` | `CONNECTOR_DATA_DIR` | Where the paired session is stored. Docker: `/state`. Node.js: `./state`. |
| | `CONNECTOR_STATE_KEY` | Optional. Encrypts the stored session (see below). |

## Encrypting the stored session

Without `CONNECTOR_STATE_KEY` the WhatsApp session and the connector token are stored unencrypted in
the state directory, and the connector says so when it starts. To encrypt them, generate a key once
and keep it somewhere safe:

```bash
openssl rand -base64 32
```

Pass it as `-e CONNECTOR_STATE_KEY=<key>` (Docker) or set it in the environment (Node.js). At the
next start the stored session is encrypted in place; the number stays linked. From then on the key is
needed every time: without it, or with a different one, the connector leaves the session untouched
and does not connect it.

- To change the key: set the new one as `CONNECTOR_STATE_KEY` with `CONNECTOR_STATE_KEY_VERSION=v2`,
  and keep the old one as `CONNECTOR_STATE_KEY_V1` for one start.
- To go back to unencrypted storage (for example before installing an older version): start once with
  `CONNECTOR_STATE_MODE=decrypt` and the key, then remove both.

## After a restart

- Docker: the container restarts by itself (`--restart unless-stopped`). To start it by hand:
  `docker start qlar-connector`.
- Node.js: run `node qlar-connector.cjs run --hub <address>` from the folder you installed it in. You
  do not need a new code.

## Upgrading

Docker: stop and remove the container (`docker stop qlar-connector && docker rm qlar-connector`), then run the install line
again with the new `<version>`. The `qlar-connector-state` volume keeps your linked number.
VPS: run the VPS line again with the new `<version>`; it replaces the container itself.
Node.js: download the new `qlar-connector.cjs` over the old one and start it again with `run`.

## Linking a different number

Remove the old link first (in the CMS, or on the phone under Linked devices), then either use a new
state volume or directory, or delete the old one. A state directory that already holds a number
ignores a new pairing code.

## Verifying a download

Each release publishes `qlar-connector.sha256` next to `qlar-connector.cjs`, and
`install.sh.sha256` next to `install.sh`:

```bash
sha256sum -c qlar-connector.sha256
sha256sum -c install.sh.sha256
```

## Troubleshooting

| You see | Do this |
|---|---|
| `The pairing code is invalid or has expired` | Create a new code in the CMS and run the new command. With Docker, remove the old container first (`docker rm -f qlar-connector`), or the name is already taken. The container stays up and prints this message instead of restarting in a loop. |
| `Could not reach the Qlar hub at ...` | Check that this machine can make outbound HTTPS connections to that address. |
| `Node 24 or newer is required` | Upgrade Node.js, or use the Docker install. |
| `Nothing is enrolled in this state directory` | You ran `run` before `enroll`, or you are in a different folder or volume. Run `enroll` with a code. |
| `Could not secure the session after pairing` | The Qlar hub could not confirm the connector's key in time. Create a new code in the CMS and enroll again. |
| `the data directory is locked by another connector - waiting` | The previous connector was removed without being stopped first (`docker rm -f`), so its lock stayed behind. Wait about 20 seconds: the new one takes it over and starts. If it keeps waiting, another connector really runs on the same volume or folder: stop one of them. |
| `requires a secure reconnect` | The Qlar hub no longer accepts this connector version. Upgrade to the latest release (see Upgrading); if the message stays after the upgrade, link the number again (see Linking a different number). |
