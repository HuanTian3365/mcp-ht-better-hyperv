# Contributing

English | [简体中文](CONTRIBUTING.md)

This project drives the local Hyper-V host directly, which makes the blast radius of a change larger than for a typical Node tool. The environment and verification requirements come first.

## Environment

- Windows 10/11 or Windows Server with Hyper-V enabled (`vmms` service present, `Get-VM` working)
- The running account in the local `Administrators` group; the first elevation shows a UAC prompt unless `ConsentPromptBehaviorAdmin` is silent
- Node.js >= 20
- An interactive desktop is required: in Session 0, a disconnected or locked session, the UAC surface cannot be shown and `hyperv_host_exec` returns `ELEVATION_UNAVAILABLE`

## Basic checks

```powershell
npm ci
npm run check
```

`npm run check` runs a syntax check plus all unit tests. The unit tests need no Hyper-V and never touch a real VM; this is the suite CI runs.

## Which scripts need a real VM

The following three scripts touch real Hyper-V and are not part of CI:

| Script | Purpose | Notes |
|---|---|---|
| `npm run live-check` | Real `hyperv_vm_list` and `hyperv_host_exec` | Read-only, no power changes |
| `npm run screenshot-check` | Real screenshots, `region` cropping, out-of-range, stopped VM, missing VM | Read-only |
| `npm run input-check` | Real mouse clicks/double-clicks/right-clicks/drags/scrolls, keyboard input, Chinese clipboard, sequences | **Drives the guest desktop** |

`npm run input-check` has the strictest requirements:

- Use a **target machine you fully control**. Do not run it against someone else's desktop or a production VM.
- The target must be in a basic session with a logged-on desktop; during an enhanced session screenshots are black and synthetic input does not arrive, so the script refuses.
- The script starts its own target window and closes it by PID when done, and it does not touch existing user windows. There is still a small risk of unintended input, so make sure the guest has no unsaved work before running it.
- Each check retries at most 3 times; a check that still fails is marked SKIP and the run continues instead of aborting.

## Pull request requirements

- Changing any tool's parameters, description or return value requires updating `test/contract.test.js`, otherwise the contract test fails.
- Adding a tool requires updating the tool table in `README.md` and `EXPECTED_TOOL_NAMES` in `src/server/tool-registry.js`.
- New files should follow the existing layering: protocol layer in `src/server/`, Hyper-V interaction in `src/hyperv/`, data access in `src/data/`, tool definitions in `src/tools/`.
- Keep the existing behaviour semantics: error codes, credential clearing rules (only `VM_NOT_FOUND` and `AUTH_FAILED` clear), and timeout behaviour. Explain any intentional change in the pull request.

## Security issues

Do not open a public issue with reproducible exploit details. Report privately as described in [SECURITY.md](SECURITY.md).
