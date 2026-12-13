<div align="center">

# mcp-ht-better-hyperv

[![npm](https://img.shields.io/npm/v/@huantian/mcp-ht-better-hyperv)](https://www.npmjs.com/package/@huantian/mcp-ht-better-hyperv)
[![license](https://img.shields.io/npm/l/@huantian/mcp-ht-better-hyperv)](LICENSE)
[![node](https://img.shields.io/node/v/@huantian/mcp-ht-better-hyperv)](package.json)
[![platform](https://img.shields.io/badge/platform-Windows%2010%2F11-0078D6)](#requirements)

A server that exposes Windows Hyper-V operations to any MCP client.

[English](README.en.md) | [简体中文](README.md) · [Changelog](CHANGELOG.md) · [Client setup](docs/client-setup.md) · [Security](SECURITY.en.md)

</div>

## About

`mcp-ht-better-hyperv` is a standalone MCP server that gives any MCP-capable client day-to-day control over Windows Hyper-V. It speaks **stdio** and **Streamable HTTP** and exposes 12 `hyperv_*` tools:

- **VM management**: list VMs with power state, generation, CPU/memory, guest heartbeat and whether a credential is stored; start, stop and restart them
- **Screenshots**: capture the guest screen as a PNG and return the image itself to the client as an `image` content block
- **Command execution**: run elevated PowerShell on the host, or run administrator PowerShell inside a guest (PowerShell Direct)
- **Desktop input**: drive the guest desktop with a synthetic mouse and keyboard, and run a chain of actions in one call
- **Credentials**: store or clear the guest administrator credential per VM

> **⚠️ Read before deploying**: this server's capability is equivalent to handing host and guest administrator rights to the model that calls it. See [Security](#security) for the full risk list.

## Getting started

The prerequisites are Windows with Hyper-V enabled, the running account in the local `Administrators` group, and Node.js >= 20 (see [Requirements](#requirements) for the full list). Run:

```powershell
npx @huantian/mcp-ht-better-hyperv
```

To let an MCP client start it, add a block to the client configuration:

```json
{
  "mcpServers": {
    "hyperv": {
      "command": "npx",
      "args": ["-y", "@huantian/mcp-ht-better-hyperv"]
    }
  }
}
```

Full configuration for Claude Desktop, Claude Code, Cursor, VS Code, Codex and generic HTTP is in [docs/client-setup.md](docs/client-setup.md).

## Usage

| Tool | Purpose | Needs guest OS |
|---|---|---|
| `hyperv_vm_list` | List VMs: name, power state, generation, CPU/memory, heartbeat, whether a credential is stored | No |
| `hyperv_vm_screenshot` | Capture the current screen, save it as PNG, return the path plus an `image` content block | No |
| `hyperv_vm_start` | Start and wait for `Running` | No |
| `hyperv_vm_stop` | Stop and wait for `Off`; `mode=shutdown` (default) or `turnoff` | No |
| `hyperv_vm_restart` | Stop → wait for `Off` → start → wait for `Running` | No |
| `hyperv_host_exec` | Run PowerShell as administrator on the host | No |
| `hyperv_exec` | Run PowerShell as administrator inside the guest | **Yes** |
| `hyperv_mouse` | Move, click/double-click/right-click, drag, scroll (basic session only) | **Yes** |
| `hyperv_keyboard` | ASCII text, named keys, key combinations; non-ASCII goes through the clipboard | **Yes** (non-ASCII also needs a credential) |
| `hyperv_sequence` | Run a chain of clicks/input/waits/wait-for-change/screenshots in one call, stop on first failure | **Yes** |
| `hyperv_credential_set` | Store the guest administrator username/password (empty password allowed) | No |
| `hyperv_credential_clear` | Delete the credential for a VM | No |

### Screenshot

`hyperv_vm_screenshot(vm, region?, savePath?)` grabs a frame from the Hyper-V synthetic video device and supports `region={x1,y1,x2,y2}` cropping; out-of-range values return `INVALID_ARGUMENT` and are never clamped. Files go to `<data directory>/screenshots/` by default and the image is also returned as an `image` content block.

**A fully black image is possible and is not a failure**: while an enhanced session is connected, when no basic session is connected, or when the guest display is asleep, the Hyper-V framebuffer is simply empty.

### Mouse and keyboard

`hyperv_mouse(vm, action, x?, y?, ...)` supports `move / click / drag / scroll`; `hyperv_keyboard(vm, text?, key?, combo?, submit?)` supports named keys and key combinations.

**Basic session only**: synthetic events do not reach the guest during an enhanced session (RDP / HvSocket), and the tools report that explicitly. Coordinates are pixels in the guest's current resolution with the origin at the top-left; out-of-range values are not clamped. Text containing non-ASCII characters goes through clipboard injection (requires a stored credential for that VM and a logged-on guest desktop) and only text clipboard content is backed up and restored.

### Sequence

`hyperv_sequence(vm, steps, defaultSettleMs?)` runs `click / type / key / combo / scroll / drag / wait / waitForChange / screenshot` steps in one call. `waitForChange` compares screenshots until the picture changes and reports `TIMEOUT` when it does not; any failing step stops the sequence and attaches a screenshot of that moment.

### Host versus guest execution

| | `hyperv_host_exec` | `hyperv_exec` |
|---|---|---|
| Runs on | Host | Guest |
| Privileges | Elevated host administrator | Full administrator inside the guest (no UAC) |
| Needs guest OS | No | **Yes** |
| Timeout behaviour | Timed inside the elevated process, the script is really stopped | Bounds only the host-side wait; commands already running in the guest keep running |
| Output limit | 200,000 characters, head and tail kept | Not truncated |

### Heartbeat versus power state

`Running` only means the VM is powered on, not that an operating system is alive inside. VMs with no OS installed, still booting or crashed can still be listed, started, stopped and reconfigured; only `hyperv_exec` needs a live Windows guest.

| Heartbeat | `hyperv_exec` |
|---|---|
| `Ok` | Can connect |
| `NoContact` / `Lost` / `Error` | Cannot connect |
| `Disabled` / `Unknown` | Still attempts a connection |

## Requirements

- Windows 10/11 Pro, Enterprise/Education or Windows Server, with Hyper-V enabled
- Windows PowerShell 5.1 (preferred) or PowerShell 7 (fallback)
- Node.js >= 20
- The account running the server must be in the local `Administrators` group
- An interactive desktop is required to show and complete UAC; when `ConsentPromptBehaviorAdmin=0`, elevation is silent

## Configuration

stdio (default, started by the client):

```powershell
npx @huantian/mcp-ht-better-hyperv
```

HTTP:

```powershell
$env:MCP_HTTP_AUTH_TOKEN = "replace-with-a-long-random-string"
npx @huantian/mcp-ht-better-hyperv --transport http --host 127.0.0.1 --port 8787
```

Endpoint `http://127.0.0.1:8787/mcp`, health check `GET /healthz`. `--port 0` picks a free port and prints the actual address to stderr. In stdio mode **stdout carries only MCP JSON-RPC**; all logs go to stderr and to the data directory's log file.

Data is written to `%USERPROFILE%\.mcp\data\dsh-ht-better-hyperv` by default and can be moved with `DATA_DIR`. The full environment variable table is in [docs/client-setup.md](docs/client-setup.md); the data directory, credentials and error codes are in [docs/operations.md](docs/operations.md).

You can also install it globally and use the command name:

```powershell
npm i -g @huantian/mcp-ht-better-hyperv
mcp-ht-better-hyperv
```

## Security

This server is built for a single operator managing the local Hyper-V host; its capability is equivalent to handing host and guest administrator rights to the model that calls it.

- Requirements: Windows with Hyper-V enabled, and the running account in the local `Administrators` group. The first elevation raises a UAC prompt unless `ConsentPromptBehaviorAdmin` is set to silent.
- `hyperv_host_exec` runs **arbitrary PowerShell** as administrator on the **host**; `hyperv_exec` runs with a **full administrator token** inside the guest, without guest-side UAC.
- `hyperv_mouse` / `hyperv_keyboard` / `hyperv_sequence` can drive the guest desktop. Non-ASCII input goes through clipboard injection, which **overwrites and then restores** the host clipboard (text only).
- `hyperv_vm_screenshot` hands the guest screen to the MCP client and, by default, writes it under the data directory's `screenshots\`.
- Run it only on the local machine or a trusted network. Do not expose it to the internet. The HTTP transport has **no TLS**; put it behind an HTTPS reverse proxy or VPN when crossing machines.
- Guest credentials are stored **in plaintext** in the data directory's `config.json`; `HYPERV_KEEP_SCRIPTS=true` keeps temporary scripts that contain plaintext credentials in the system temp directory.

See [SECURITY.en.md](SECURITY.en.md) for the full list and how to report a vulnerability.

## Important limitations

- **`hyperv_exec` supports Windows guests only**: PowerShell Direct also supports Linux, which this tool does not implement.
- **The guest must have an OS installed**: without one, only listing, screenshots, power control and `hyperv_host_exec` are available.
- **Screenshots can be fully black**: enhanced sessions, no basic session connection, and a sleeping guest display all produce that, and it is not a tool failure.
- **Synthetic mouse and keyboard are basic-session only**: during an enhanced session the tools report an error instead of "succeeding" with no effect.
- **Non-ASCII text uses clipboard injection**: it needs a stored credential for the VM and a logged-on interactive guest desktop.
- **`hyperv_sequence` stops on the first failure** and does not run the remaining steps.
- **`hyperv_exec` timeouts do not interrupt commands inside the guest**.
- **Guest commands run in Session 0**: they work, but GUI windows they open are not visible to the user.
- **Each call takes roughly 2–6 seconds**: every call starts an elevated process; no persistent channel is implemented.
- **Invalid credentials are cleared automatically**: only on `VM_NOT_FOUND` and `AUTH_FAILED`; `GUEST_UNAVAILABLE` and `VM_NOT_RUNNING` keep the credential.
- **HTTP is a single-user service without built-in TLS**: it is not a multi-tenant gateway.

## Documentation

The documents under `docs/` are currently available in Chinese only.

- [docs/client-setup.md](docs/client-setup.md): full client configuration and the environment variable table
- [docs/troubleshooting.md](docs/troubleshooting.md): troubleshooting table and log locations
- [docs/operations.md](docs/operations.md): data directory, credentials, full error-code table, HTTP security
- [docs/architecture.md](docs/architecture.md): request path, module responsibilities, error layering (for contributors)
- [CONTRIBUTING.en.md](CONTRIBUTING.en.md) / [简体中文](CONTRIBUTING.md): development environment and testing requirements
- [SECURITY.en.md](SECURITY.en.md) / [简体中文](SECURITY.md): capability list, the riskiest tools, how to report a vulnerability

## Development and testing

```powershell
npm test                    # run all tests under test/
npm run check               # syntax check plus all tests
npm run live-check          # read-only live smoke test
npm run screenshot-check    # live screenshot smoke test
npm run input-check         # live input smoke test (drives the guest desktop)
```

Running from a source checkout needs `npm install` in the repository directory first, then `node src/index.js`. See [CONTRIBUTING.en.md](CONTRIBUTING.en.md) for the caveats around the live scripts.

## License

Released under the MIT license; see [LICENSE](LICENSE).

## Sponsoring the author

Scan the WeChat code to support the author:

![WeChat QR code](assets/wechat.png)

Scan the Alipay code to support the author:

![Alipay QR code](assets/alipay.jpg)
