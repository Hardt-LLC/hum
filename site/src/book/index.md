# Quickstart

Build a private team inbox with your coding agent. You’ll try it on your own computer with made-up requests.

## Open the starter {#private}

On macOS or Linux, open a terminal in a trusted folder without secrets. The [installer](deployment.html#install) checks the download and installs one binary for your computer. If you already have the current Hum release, start at `hum new`.

```sh
curl -qfsS https://hardt-llc.github.io/hum/install.sh | sh
export PATH="$HOME/.local/bin:$PATH"
hum new --triage inbox
cd inbox
hum dev
```

Open the new `inbox` folder in a coding agent you trust. It includes the app and `AGENTS.md`. Already have a trusted Triage project? Open it instead. If you downloaded an archive, [verify it first](deployment.html#verify).

In a new Triage project, `hum dev` runs nine access and rollback checks, then opens sign-up on a private local server. No Docker, Node.js or compiler is needed to try the unchanged starter.

Tell the agent what you want to do and who should have access. You can ask in your own language.

```prompt
Read AGENTS.md. Set up an inbox for our repair team. We need to assign requests and mark them resolved. Use sample data and show me a local preview. Check that another team can’t see or change our requests.
```

> Hum is experimental. Keep the preview on your computer. Don’t use customer records, share passwords with the agent or put the app on the internet.

## Try the preview {#try}

1. Wait for the checks to finish. Open the exact `.localhost` link printed by `hum dev`. Create a throwaway account and a workspace called **Repairs**.
2. [Create an issue](triage.html#workflow) called **Leaky tap**. Assign it to yourself, set its status to **Resolved** and save. Reopen it to check the change.
3. Ask the agent which access checks passed and what it didn’t test. [Try the issue link as another team](triage.html#compare) before [inviting a teammate](triage.html#team).

Press Ctrl+C or ask the agent to stop the preview when you’re done. The test accounts and issues disappear. Your project files stay.

## Ask for a change {#new}

New pages and actions in this inbox start [owner-only](triage.html#access). Existing issues and comments are shared with workspace members. Be specific about exceptions:

> Add a weekly report of resolved repairs. Let teammates see the total, but only let me download the list. Test both actions as the owner, a teammate and someone outside the team.

After each edit, ask: “Run `hum test changed --json` and tell me which permissions passed and what still needs a test.” The inbox uses fresh sample accounts each time, even when Hum can reuse a build.

## If a check fails {#audit}

Ask: “Use the first finding to explain what failed. Fix it and run the same check again. Keep sign-in on and ask me before changing anyone’s access.” For a build error outside the preview, use `hum check --json`. Then [try the app with different accounts](triage.html#preview).

## What you need {#prerequisites}

For the inbox or counter, `hum dev` picks an installed [preview compiler](native.html#vm). Leave it running to see saved edits in the browser. Each rebuild resets test accounts and data.

Without a compiler, `hum dev` runs the unchanged starter. After an edit it shows the install command for your computer. Ask the agent to explain the download before installing it, then run `hum dev` again. To use only the bundled copy, run `hum dev --offline` or `hum preview --offline --check` for the inbox checks. Both stop if the project doesn’t match.

If the preview won’t start, ask your agent: “Run `hum doctor --json` and explain what’s blocking me. Ask before installing anything.”

Other starters, packages, framework changes and configured services need a regular build. Ask your agent to run `./hum doctor` first. The default build needs:

- Bash, `tar` and standard Unix tools.
- Docker Engine 28+ with `linux/amd64`, AVX2 support and at least 8 GiB of memory.
- With the verified CLI, no Go, Node.js or npm is needed for the native preview. If you use a standalone source project without the installed CLI, install Go 1.25+ for the native tools. Hosted recipes explicitly selected with `--hosted` need Node.js (24.16+ LTS or 26.1+ for SQLite).

On Linux/amd64 with AVX2, `hum toolchain install` is an optional alternative for isolated offline builds, previews, introspection and anonymous development. Installation needs Go 1.25+, build-essential, bubblewrap 0.8+ at `/usr/bin/bwrap`, `unshare --map-current-user` and at least 5 GiB free. It downloads about 1 GB of pinned Rattle tools plus dependencies. If the system blocks nested unprivileged user namespaces, use Docker rather than weakening host security. To return to Docker, set `HUM_BUILD_MODE=docker` or move the installed toolchain out of `~/.local/share/hum/rattle-3237c1496`. Keep Docker for other deployment workflows and for default builds on macOS or ARM.

The Docker builder can read the whole project and download dependencies. Use a fresh folder and trusted build caches. If `doctor` reports a local compiler you didn't choose, stop and unset `HUM_LOCAL_RATTLE`. That mode runs code as your user, outside Docker.

## Other ways to start {#run}

- **No installation:** [try a checklist](https://hardt-llc.github.io/hum/try/desk/) in your browser.
- **Write code:** [change a counter](first-app.html#package) or [build a website and API](http.html#start).
- **Start a different project:** run `hum new --list` or [browse the examples](../index.html#examples).
