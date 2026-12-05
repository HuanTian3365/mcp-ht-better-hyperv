# Security

English | [简体中文](SECURITY.md)

This document explains what `mcp-ht-better-hyperv` can do, what privileges it needs, which tools are the riskiest, where the default security boundary sits, and how to report a vulnerability.

In one sentence: **it is a remote control plane for the local Hyper-V host. Anyone who can make it execute has host administrator rights, guest administrator rights, and mouse and keyboard control over the guest desktop.** Deploy it only if you accept that equivalence.

---

## 1. What the package can do

It exposes 12 `hyperv_*` tools to the model over MCP (stdio or Streamable HTTP):

| Capability | Tools |
|---|---|
| Read the Hyper-V inventory: power state, generation, CPU/memory, guest heartbeat, whether a credential is stored | `hyperv_vm_list` |
| Capture the current guest screen as PNG and return the image content block to the client | `hyperv_vm_screenshot` |
| Start / stop / restart VMs (`shutdown` for a clean shutdown or `turnoff` for a power cut) | `hyperv_vm_start`, `hyperv_vm_stop`, `hyperv_vm_restart` |
| Run arbitrary PowerShell as administrator on the **host** | `hyperv_host_exec` |
| Run PowerShell inside the **guest** with a full administrator token (PowerShell Direct) | `hyperv_exec` |
| Drive the guest desktop with a synthetic mouse and keyboard, and chain actions into one call | `hyperv_mouse`, `hyperv_keyboard`, `hyperv_sequence` |
| Store / delete guest administrator credentials | `hyperv_credential_set`, `hyperv_credential_clear` |

This is not a read-only monitoring tool: apart from `hyperv_vm_list`, every tool either changes host or guest state or brings content out of the guest.

---

## 2. What privileges it needs

- **Operating system**: Windows 10/11 (Pro/Enterprise/Education) or Windows Server with Hyper-V enabled (`vmms` available, `Get-VM` working).
- **Host account**: the account running the MCP server must be in the local `Administrators` group. Host-side operations elevate through `Start-Process -Verb RunAs`; `hyperv_host_exec` ultimately runs scripts with a **high-integrity (administrator) token**.
- **UAC**: the first elevation shows a UAC prompt that someone must accept on a **logged-on interactive desktop**. With `ConsentPromptBehaviorAdmin=0` (silent approval) no prompt appears; in Session 0, a locked or disconnected session the UAC surface cannot be shown, and elevation tools return `ELEVATION_UNAVAILABLE`.
- **Guest account**: `hyperv_exec`, `hyperv_keyboard` (non-ASCII path) and parts of `hyperv_sequence` need the VM's local administrator credential (`hyperv_credential_set`). Inside the guest the token is a **full administrator token that bypasses guest-side UAC**.
- **Network**: stdio mode needs no network port at all; HTTP mode listens on loopback only by default.
- **Runtime**: Node.js >= 20, with `@modelcontextprotocol/sdk` as the only dependency.

Not required: domain administrator rights, host configuration beyond Hyper-V, or any cloud account.

---

## 3. The riskiest tools

Sorted by impact when abused, not by call frequency.

### 3.1 `hyperv_host_exec` (highest)

Runs arbitrary PowerShell as administrator on the host. That means reading and writing any file, changing registry and services, installing software, disabling security tooling, and reaching other machines on the same network. The tool itself only does two things: time the script inside the elevated process and really terminate it, and truncate output to 200,000 characters (head and tail kept). **It has no command allow-list and should not be treated as one.**

### 3.2 `hyperv_exec` (high)

Runs commands inside the guest with a full administrator token over PowerShell Direct, **bypassing guest-side UAC**. The guest is a separate machine, but it usually trusts the host, the internal network, and the host that stores its credential. Two caveats: a host-side timeout only bounds the wait, so commands inside the guest keep running; and guest commands run in a Session 0 background session, so GUI windows they open are not visible.

### 3.3 `hyperv_mouse` / `hyperv_keyboard` / `hyperv_sequence` (high, limited by session type)

Synthetic input acts directly on the guest desktop: clicking buttons, dragging files, typing into a logged-on user session, pressing combinations such as `Ctrl+Shift+Esc` or `Win+D`. Key points:

- It only works in a **basic session** (`EnhancedSessionTransportType=VMBus`). During an enhanced session (RDP / HvSocket) events are silently dropped, so the tools refuse up front instead of reporting success with no effect.
- Coordinates are validated against the guest's current resolution; out-of-range values return `INVALID_ARGUMENT` and are never clamped.
- **Non-ASCII text uses clipboard injection**: the host creates a temporary scheduled task (`LogonType=Interactive`) inside the guest, backs up the guest clipboard, writes the text, sends `Ctrl+V`, then restores it. The **guest clipboard is therefore temporarily overwritten**, and only **text** is backed up and restored; images or files on the clipboard cannot be preserved.
- If the foreground window has a higher integrity level, `SendKeys` is blocked by UIPI and the tool reports that explicitly.
- `hyperv_sequence` chains these actions into one call, including `waitForChange` (pixel-difference detection) and `screenshot`. **A failing step attaches a screenshot of that moment**, which may itself contain sensitive screen content.

### 3.4 `hyperv_vm_screenshot` (medium-high: data exposure)

Screenshots need no guest OS and no credential, only a `Running` VM. The image is (1) returned to the client (and therefore to the model service) as an MCP `image` content block and (2) written by default under the data directory's `screenshots\`. Password managers, chat windows and internal pages that appear on the guest desktop leave with it. Clean up those PNGs yourself.

### 3.5 Lifecycle tools (medium)

`turnoff` on `hyperv_vm_stop` is like pulling the power cord: unsaved guest data is lost. Non-concurrency-safe tools share one serial queue so two elevated operations cannot interleave, but that only orders execution; it is not a privilege boundary.

### 3.6 `hyperv_credential_set` / `hyperv_credential_clear` (medium)

The first writes the guest administrator username/password into the data directory's `config.json` (plaintext, see §5); the second deletes it and is also triggered automatically on `VM_NOT_FOUND` and `AUTH_FAILED`. Once deleted, the credential must be provided again before guest tools can be used.

---

## 4. Default security boundary

The design target is "single operator on this machine", not a multi-tenant gateway.

| Item | Default behaviour |
|---|---|
| Transport | `stdio` (default) listens on no port; stdout carries only MCP JSON-RPC, logs go to stderr and the data directory |
| HTTP bind address | `MCP_HTTP_HOST=127.0.0.1`, loopback only |
| Non-loopback bind | **`MCP_HTTP_AUTH_TOKEN` becomes mandatory**; without a token a non-loopback address refuses to start rather than starting first and warning later |
| Authentication | A single static Bearer token, compared in constant time; sessions live in memory, at most 64, and are lost on restart |
| `Host` validation | Only `localhost`, `127.0.0.1`, `::1` by default, as DNS-rebinding protection; serving other hosts requires adding them to `MCP_HTTP_ALLOWED_HOSTS` |
| CORS | **Denies** any request carrying `Origin` by default; browser clients need `MCP_HTTP_CORS_ORIGIN` to allow one origin explicitly (`*` only recommended in isolated environments) |
| TLS | **Not provided.** Put it behind an HTTPS reverse proxy or VPN when crossing machines; a static token over plain HTTP is readable on the same network |
| Request body limit | `MCP_HTTP_MAX_BODY_BYTES=4194304` (4 MiB), minimum 1024 |
| Health check | `GET /healthz` needs no token and returns fixed status and name; if you do not want it exposed, keep the port off untrusted networks |
| Output and logs | Host command output is truncated to 200,000 characters with the omitted amount stated; logs record VM name, username, `hasPassword` boolean, exit code, duration, output length, working directory and error code, and **never record passwords or command bodies** |

**Explicitly not supported**: exposing the HTTP endpoint directly to the internet; treating it as a shared "Hyper-V panel" on a multi-user machine; expecting tenant isolation beyond the token.

---

## 5. Plaintext credentials and `HYPERV_KEEP_SCRIPTS`

- Guest credentials are stored in `<data directory>\config.json`, by default `%USERPROFILE%\.mcp\data\dsh-ht-better-hyperv\config.json`. There is exactly one data source: a **plaintext JSON** file you can open and edit in Notepad. Writes request the `0o600` mode bit, but on Windows the directory ACL is what actually matters, so keep `DATA_DIR` somewhere only you can read (not a shared folder, not a sync folder).
- Credentials are **never** echoed back to the client; logs only carry the `hasPassword` boolean. But `config.json` is not encrypted or wrapped in DPAPI: whoever can read the file can read the password.
- Delete them with `hyperv_credential_clear` when no longer needed; `VM_NOT_FOUND` and `AUTH_FAILED` clear automatically, while `GUEST_UNAVAILABLE`, `VM_NOT_RUNNING` and `TIMEOUT` keep the credential because those are not password problems.
- `HYPERV_KEEP_SCRIPTS=true` **keeps** temporary elevation and guest scripts, and those scripts contain **plaintext credentials** (used for `New-PSSession -Credential` and similar). The default is `false` and scripts are deleted after use. Turn it on only while debugging the elevation path, set it back to `false` immediately, and clean up leftover `*.ps1` files under `%TEMP%`. When enabled the server writes a `config.keepScripts-enabled` warning at startup.

---

## 6. How to report a vulnerability

- **Preferred**: report privately through GitHub Security Advisories — <https://github.com/HuanTian3365/mcp-ht-better-hyperv/security/advisories/new>, so details stay private until a fix is released.
- If Advisories are inconvenient, open an issue at <https://github.com/HuanTian3365/mcp-ht-better-hyperv/issues> but **only state that a class of problem exists and that you want to discuss it privately**. Do not paste working exploit code, real host names or credentials into an issue.
- Please include: the affected version (`version` in `package.json`, or the output of `npm ls mcp-ht-better-hyperv`), Node and Windows versions, reproduction steps, and your assessment of impact (host / guest / data).
- This is a single-maintainer project with no SLA commitment; fixes will be released as soon as possible after confirmation and noted in the CHANGELOG.

### Out of scope

- Attackers who already hold host administrator rights, or who can already make the MCP client execute arbitrary commands — the package has no extra line of defence to bypass in that situation.
- Consequences of deliberately exposing the HTTP port to the internet, using a weak token, or disabling `Host` validation and CORS limits.
- Input events having no effect and screenshots being black during an enhanced session (RDP / HvSocket) — that is existing Hyper-V behaviour and a documented capability limit, not a security vulnerability.
- Plaintext script files deliberately left behind by `HYPERV_KEEP_SCRIPTS=true` — that is a documented risk option.
- Vulnerabilities in upstream dependencies (`@modelcontextprotocol/sdk` and others): report those upstream as well; this project will upgrade when practical.
