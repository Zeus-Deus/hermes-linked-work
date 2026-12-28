# Reproducing the Linked Work preview

Use a disposable Linux workspace with **no** real Hermes homes, remote credentials, Git identities, personal projects or production providers. Run all commands from the extracted **source** root. Do not use Python `-O` or `HERMES_E2E_CORE_KEEP`. The harness creates test repositories and synthetic chats. A real gateway and, separately, a real Electron renderer exercise them; the completions are scripted. Synthetic provider names are not claims about vendor availability.

## Package and unit checks

Use recent Node with native `.mjs`, TypeScript stripping and `node:test` support (tested with Node 26), Python 3.14 and Git. No plugin-specific npm installation is required. Set `TMPDIR` to a short private path in the disposable workspace.

```sh
node build.mjs --check
node --check plugin.js
node --test tests/*.test.mjs
python -m unittest discover -s tests -p 'test_*.py'
python -IB scripts/package.py ./new-output-directory
(cd new-output-directory && sha256sum -c SHA256SUMS)
```

Edit `src/`, then run `node build.mjs` to regenerate the single-file renderer. The package builder uses an explicit input list, refuses symlinks, verifies the renderer against source and will not overwrite a directory. Keep the generated archives outside the plugin install tree. The preview ZIP has the runtime; the source ZIP adds the tests, build and harness. The packaging test rebuilds from an extraction containing extra files and requires byte-identical ZIPs with those files excluded.

To exercise the actual preview payload, extract the preview ZIP separately and point `TEST_PACKAGE` at the absolute `hermes-linked-work` folder inside that extraction. Use the matching extraction of the source ZIP for the runner. `python -IB scripts/package.py --check-runtime "$TEST_PACKAGE"` must succeed. The fixtures stage only these verified paths. Without that variable the input defaults to the source directory.

## Real gateways

Set `HERMES_CHECKOUT` to an absolute, trusted Hermes checkout with `apps/desktop/e2e/core/provider.ts` and the workspace dependencies installed. Activate its matching Python virtual environment and set `TEST_PYTHON` to that environment’s Python executable. Use a temporary `HOME`, a fresh short `TMPDIR`, and no inherited credentials or custom Git settings. `bwrap` with unprivileged user namespaces must work. Processes use separate filesystem views and loopback. Do not disable sandboxing to make a test pass.

```sh
node tests/e2e/review.mjs
node tests/e2e/journey.mjs --routes --follow
node tests/e2e/journey.mjs --concurrent
node tests/e2e/journey.mjs --concurrent --lost --routes
node tests/e2e/journey.mjs --mixed --recover
node tests/e2e/journey.mjs --policy
node tests/e2e/journey.mjs --worker-only
python tests/e2e/reuse.py
python tests/e2e/updates.py
```

- `review.mjs` renders the compiled plugin with the checkout’s React, TanStack Query, Testing Library and jsdom. It uses a controlled SDK adapter, not a live gateway. It exercises transient origin and destination outages, a held recovery read, manual model and default choices, failed batch and catalog reads, replacement installations with identical names, and a missed grant alongside a failed permission check. It must not submit any work or replay the grant.
- The first journey interrupts a transfer, changes viewers, restarts two owners, checks confirmed block reuse, live routing, the original project, binary/deleted files and successive same-worker returns. Only its exact scripted terminal command can receive a one-use decision.
- For a large project run `node tests/e2e/journey.mjs --routes --follow --large-asset` with a **short, private, disk-backed** `TMPDIR` and at least 12 GiB free. This replaces the 55 MiB fixture with a 1 GiB random binary plus a partial final block. Both ends check the file by streaming its bytes. The counter named `wire` counts verified uncompressed file bytes accepted by the receiver, not network traffic or protocol overhead. The test checks for duplicate blocks, not a particular transfer speed.
- The concurrent cases race separate viewer identities, cancel one worker and check sibling delivery, including a lost acknowledgement. The mixed test provides just the selected disposable peer’s control socket for direct delivery, plus a Desktop relay. No real SSH access is needed.
- `--policy` drops one gateway’s policy writes, replaces the Desktop runtime, and checks the receiving profiles from a second client. It also drops a read after an explicit unblock and checks that recovery does not repeat the grant. Pause and resume use no model calls. `--worker-only` leaves the destination uninstalled. It must reject files while allowing one text job, without letting a second client block the approving Desktop.
- Optional: `node tests/e2e/journey.mjs --mixed --recover --ssh` requires OpenSSH and AsyncSSH (tested with `asyncssh==2.25.0` in a separate directory passed via `TEST_SSH_DEPS`). A temporary key pair and isolated home replace the socket mount. The server listens on loopback only, accepts only the fixture’s exact `gateway attach` command and forwards only to its own test gateway. A mismatched host key must be refused before the positive case. No user SSH configuration or persistent service is needed.
- `reuse.py --public` additionally contacts GitHub for the public `octocat/Hello-World` fixture. Without that flag the reuse test is local. `updates.py` requires a private disk-backed `TMPDIR` with at least 4 GiB free; it exercises native update cadence and refusal paths on a throwaway Git repository. The native runtime installer may need cached dependencies or network access.

## Actual Electron

Use a separate private Wayland display. `TEST_DISPLAY` must be its exact socket path, matching `XDG_RUNTIME_DIR` and `WAYLAND_DISPLAY`. Use a private, short, writable `TMPDIR` for sockets. Set `TEST_APP` to a compatible **built** Hermes Desktop directory with Electron and `dist/`; `TEST_TOOLS` defaults to `HERMES_CHECKOUT/apps/desktop` and needs the checkout’s core test harness, TypeScript support, Playwright and its workspace dependencies. `TEST_RUNTIME` may point to a separate private directory for reusable runtime dependencies. Set a fresh, **nonexistent** `TEST_OUTPUT` directory for every scenario. Run one window scenario at a time.

```sh
TEST_OUTPUT="$HOME/first-setup" "$TEST_APP/node_modules/.bin/tsx" tests/e2e/desktop.mjs https
```

Replace `https` and the output path for each case:

| Scenario | What it checks |
| --- | --- |
| `auto-files` / `auto-deny` | An unexpected project request holds all three tasks. A manual destination still asks about a command after automatic start; deny it once. |
| `auto` / `review` | The same three-thread composer request with coordinator approvals off or manual. Real stored proposal, manual workers, exactly one reply per task. |
| `picker` | Check the amber footer (and neutral in `review`), hover without stealing focus, pin, dismiss, open settings and return. Start with no shared labels. Use the actual devices and propose tools, choose a profile locally, verify no submission until Start and a single reply. |
| `quick` | Install from Git in Desktop via the loopback HTTPS fixture. No settings or UI toggle. Verify the README text round trip with no receiver, then review only the selected destination for project files. Stop at the file picker before submitting the project. |
| `offline` | Untracked local package on each profile, CLI activation on the first one, native Desktop toggle, batch enable of the remaining two profiles, and a reviewed READY reply. No package Git server. Hermes itself may still provision its runtime dependencies. |
| `https` | Loopback HTTPS Git, native install, single switch during discovery, cancel via switch, leave Settings during setup, existing and new profiles, a new gateway after restart, turn off and verify another profile stays untouched, label sharing and workspace reset. For older hosts without Git source fields, use `TEST_EXPLICIT_SOURCE=1` to enter the fixture URL in Advanced. |
| `setup` | Local Git fixture with a test-only source injection; separate from the unmodified tracked-install test. |
| `approval` | A real pending command denied once from the source card. No lasting grants or retries. |
| `project` | File selection and exclusions, LFS and submodule handling, omitted-entry count, diff, optional review checkout and patch, apply after disconnecting that checkout, and a second profile verifying updated bytes. |
| `travel` | Add a profile during review without changing the selected worker. Two isolated clients use distinct connection IDs for the same gateway chats, follow-up, manual continuation and return navigation. Run once with no other plugins. Optionally rerun with `TEST_ACTIVITY` set to the absolute path of a reviewed Hermes Activity `plugin.js` to exercise the worker row on the second client and switch back to Chats. Activity itself is not included. |
| `batch` | A stored proposal with five workers, distinct route choices, count-only progress and exactly one return per worker. |

The fixtures pin the throwaway Git server certificate for child processes only. The setup test and desktop-only launch paths are intentionally distinct. Keep raw screenshots private until inspected for fixture paths, URLs and personal information. A visible success is not a replacement for a zero process exit, the expected assertions and the renderer error check. These tests are not a live two-machine, commercial provider, macOS or Windows certification.
