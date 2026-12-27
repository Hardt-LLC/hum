# Quickstart

Build a private team inbox with your coding agent. You’ll try it on your own computer with made-up requests.

## Open the starter {#private}

[Download the team inbox](../hum-triage.tar.gz) and unpack it into a new folder. Open the folder containing `AGENTS.md` and `hum` in a coding agent you trust. If you already have a Triage project, open that instead.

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

Ask your agent to run `./hum doctor` in the project folder and explain anything missing before installing software. The first build downloads the compiler and its dependencies.

- Bash, `tar` and standard Unix tools.
- Docker Engine 28+ with `linux/amd64`, AVX2 support and at least 8 GiB of memory.
- Node.js 24.16+ LTS or 26.1+ for the inbox and other hosted apps. [Native apps](native.html#project) don’t need Node.

## Other ways to start {#run}

- **No installation:** [try a checklist](https://hardt-llc.github.io/hum/try/desk/) in your browser.
- **Write code:** [change a counter](first-app.html#package) or [build a website and API](http.html#start).
- **Start a different project:** [browse the examples](../index.html#examples) or [install the optional CLI](deployment.html#install).
