# Quickstart

Build a private team inbox with your coding agent. You’ll try it on your own computer with made-up requests.

## Open the starter {#private}

On macOS or Linux, open a terminal in a trusted folder without secrets. The [installer](deployment.html#install) checks the download and installs one binary for your computer. If you already have Hum, just run the last line.

```sh
curl -qfsS https://hardt-llc.github.io/hum/install.sh | sh
export PATH="$HOME/.local/bin:$PATH"
hum new --triage inbox
```

Open the new `inbox` folder in a coding agent you trust. It includes the app and `AGENTS.md`. Already have a trusted Triage project? Open it instead. If you downloaded an archive, [verify it first](deployment.html#verify).

Tell the agent what you want to do and who should have access. You can ask in your own language.

```prompt
Read AGENTS.md. Set up an inbox for our repair team. We need to assign requests and mark them resolved. Use sample data and show me a local preview. Check that another team can’t see or change our requests.
```

> Hum is experimental. Keep the preview on your computer. Don’t use customer records, share passwords with the agent or put the app on the internet.

## Try the preview {#try}

1. Wait for the checks to finish. The first build can take a few minutes. Open the exact `.localhost` link the agent gives you. Create a throwaway account and a workspace called **Repairs**.
2. [Create an issue](triage.html#workflow) called **Leaky tap**. Assign it to yourself, set its status to **Resolved** and save. Reopen it to check the change.
3. Ask the agent which access checks passed and what it didn’t test. [Try the issue link as another team](triage.html#compare) before [inviting a teammate](triage.html#team).

Ask the agent to stop the preview when you’re done. The test accounts and issues disappear. Your project files stay.

## Ask for a change {#new}

New pages and actions in this inbox start [owner-only](triage.html#access). Existing issues and comments are shared with workspace members. Be specific about exceptions:

> Add a weekly report of resolved repairs. Let teammates see the total, but only let me download the list. Test both actions as the owner, a teammate and someone outside the team.

## If a check fails {#audit}

Keep sign-in on. Ask: “Explain what failed without showing private data. Fix the cause and run the checks again.” A [source audit](deployment.html#audit) can flag mistakes before a build. It doesn’t replace [trying the app with different accounts](triage.html#preview).

## What you need {#prerequisites}

Creating the folder works offline once Hum is installed. Running a preview needs the tools below. Ask your agent to run `./hum doctor` and explain anything missing before installing software.

- Bash, `tar` and standard Unix tools.
- Docker Engine 28+ with `linux/amd64`, AVX2 support and at least 8 GiB of memory.
- Node.js 24.16+ LTS or 26.1+ for the inbox and other hosted apps. [Native apps](native.html#project) don’t need Node.

The Docker builder can read the whole project and download dependencies. Use a fresh folder and trusted build caches. If `doctor` reports a local compiler you didn't choose, stop and unset `HUM_LOCAL_RATTLE`. That mode runs code as your user, outside Docker.

## Other ways to start {#run}

- **No installation:** [try a checklist](https://hardt-llc.github.io/hum/try/desk/) in your browser.
- **Write code:** [change a counter](first-app.html#package) or [build a website and API](http.html#start).
- **Start a different project:** run `hum new --list` or [browse the examples](../index.html#examples).
