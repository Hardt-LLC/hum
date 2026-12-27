# Quickstart

Ask your coding agent for a private team inbox, build a server yourself, or try an app in a browser tab.

## Start with a coding agent {#private}

[Download the team inbox starter](../hum-triage.tar.gz), unpack it in a new folder and open that folder in a coding agent you trust. It should contain `AGENTS.md` and `hum`. The starter includes instructions for the agent, not an AI service. No AI key goes in the app.

Tell the agent **what people need to do** and **who should have access**. You can use your own language. Try this:

> Read AGENTS.md and make a private inbox for our repair team. We need to assign requests and mark them done. Show me a local preview with made-up requests. Check that another team can’t see or change them.

The agent should check [what your computer needs](#prerequisites) and run the [private preview](triage.html#preview). If a check fails, ask: “What’s wrong? Fix the cause and repeat the check. Don’t show me passwords or real records.” Don’t switch to a server without sign-in. Never paste credentials or customer records into the conversation.

**Try it yourself.** Open the local link your agent gives you on the same computer. Create a throwaway account and a workspace. Add a sample request, assign it to yourself and close it. Ask the agent which checks passed and what it didn’t test. Stopping the preview discards the accounts and requests.

**Ask for a change.** Try “Add a monthly report to my inbox.” In this starter, [new pages and actions are for the workspace owner only](triage.html#access), even if you forget to say so. Existing shared issues and comments stay shared. To share the report, say “Let everyone on my team see the report, but keep downloads just for me. Test both links as a teammate and as someone outside the team.”

**When the change edits data**, try: “Let us delete a comment. Show me that deleting comment 1 leaves another team’s comment 1 untouched.” The agent provides [sample inputs](triage.html#preview-writes). Hum tries the action with temporary accounts, checks which records would change and undoes the trial. It won’t open the preview if it can’t check the action.

> Experimental. Use only trusted machines, code and build caches. Keep the preview local with sample data. Do not expose it to the internet or use it for real customers.

## Try it now {#try}

[Try Dispatch](https://hardt-llc.github.io/hum/try/dispatch/) without installing anything. Expand **Try the JSON API** to resolve two notes in one request. One ID is missing. [Follow the rollback step by step](dispatch-app.html#demo) to see what happens to the other note.

On x86-64-v3 Linux, [run the prebuilt task board](native.html#prebuilt) without Docker. To edit the code, [download the native server source](../hum-native-server.tar.gz) or create it with the [installed CLI](deployment.html#install). The site, form, CSS and JSON API run in one Rattle executable. No Node.js or npm required.

```sh
hum new --native --server board
cd board
./hum doctor
./hum dev
```

Open `http://127.0.0.1:4317/`, submit a task, then fetch `http://127.0.0.1:4317/api/tasks`. The board resets on restart unless you enable [snapshots](native.html#store). [Pack the Linux executable](native.html#pack) to run it without Docker. For other native examples, try [Dispatch on SQLite](native.html#sqlite), [key-based browser login](native.html#login) or [Relay with WebSocket and SSE](streams.html#native-relay). Choose the [hosted board](http.html#start) for account registration and live visits.

Run the [prebuilt incident desk with SQLite](platform.html#run) or [create it from source](gin.html#native). Open a report in the browser, change it over HTTP and check what happens when a second operator submits an older revision. Coming from another framework? Port a [Gin handler](gin.html#binding) or an [Axum route](gin.html#axum).

[Run Dispatch as a service](dispatch-app.html#start) on SQLite or PostgreSQL. The [catalog](sql.html#relations) joins tables and pages through tied results, the [SQL ledger](sql.html#ledger) demonstrates rollback, and the [reports example](jobs.html) runs background jobs. The [gateway](files.html#send) shows how to upload files, [send live updates](streams.html) and [trace a request](operations.html).

[Generate a projects and tasks API](first-app.html#generate-models), then [add fields and related tables](first-app.html#update-models) without rewriting earlier migrations. Inspect the contract with `./hum routes` or browse `/docs`. Use SQLite or [connect directly to local PostgreSQL](native.html#postgres) without the Node host. Add [access rules, rate limits and audit events](http.html#service-layers) to a group of routes.

Try [reserving stock](state.html#stock) or [capturing and refunding a payment](state.html#payments). Follow the handler to its [checked arithmetic](dispatch.html#reservations) and see where the database takes over.

[Run Triage](triage.html) to build a team issue inbox. Sign up, invite a member and [delegate workspace administration](triage.html#admin). Review who changed access and how many seats remain. HTML and JSON use the same permission checks and [checked quota arithmetic](dispatch.html#verified).

For private drafts, illustrations, publishing, comments and moderation, [start a Fieldnotes journal](fieldnotes.html#start). Enable [email recovery](identity.html#local-mail) and [offer local and provider sign-in](identity.html#combined) without linking accounts by name.

[Run the counter](https://hardt-llc.github.io/hum/try/counter/) or [edit a checklist](https://hardt-llc.github.io/hum/try/desk/). Both examples run the Rattle executable in your tab. The [browser guide](browser.html) explains how it works and what the emulator can’t do.

To change the code without installing a CLI, [download the counter starter](../hum-starter.tar.gz) and follow [Your first app](first-app.html). To trace an HTTP request in a checkout, use the full source below.

## Start a project {#new}

[Install the user-local CLI](deployment.html#install) to create projects without a checkout. Choose `hum new my-app` for the counter, `--server` for a website and API, `--api` for versioned records, `--sql` for Dispatch, `--oncall` for an incident desk, `--triage` for a team inbox, `--fieldnotes` for a journal, `--relay` for a [live room](streams.html#relay), or `--jobs` for a report queue. The destination must be new; its parent must already exist. [Browse all examples](../index.html#examples) for demos, downloads and source.

```
hum new --jobs my-reports
cd my-reports
./hum doctor
./hum watch
```

With the reports server running, open `http://127.0.0.1:4317/reports`. It starts with an empty list. [Submit a report and check its job status](jobs.html#reports). Edit `app/src/main.rt` to change the handler.

Run `hum new --list` to see the choices. For the same [queue without Node](jobs.html#native), use `hum new --native --jobs my-reports` and choose SQLite or PostgreSQL. To generate a [relational API and dashboard](native.html#models), use `hum generate models tracker models.json --native --admin`. For a minimal listener, use `hum new --native listener` or the [native starter](../hum-native.tar.gz), then [build and launch the listener](native.html#start).

A generated project has its own `./hum` and does not depend on the installed CLI. In a framework checkout, use `./hum new` instead. Or unpack the [jobs starter](../hum-jobs.tar.gz) in an empty directory and start at `./hum doctor`.

## Check source before a build {#audit}

Ask your agent: “Check the code for private data we might send or log by mistake. Fix what you find without showing me the data. Then test who can use the page.”

From a generated hosted or native project, run `./hum audit` for a readable report, or `./hum audit --json` for an agent. This reads local Rattle source with Bash and `awk`. It doesn’t build, run the app, open a database, contact a service or change files. You can repeat it while editing. New projects created with `--ci` also run it before compiling.

- **Exit 0**: no matching patterns. Check `ok: true`, the `package` and number of `files` scanned. Continue with your app tests.
- **Exit 1**: review `findings`. Each has a stable `code`, relative `file`, `line`, a `message` and a suggested `fix`, without the matching line or value. For example, `wildcard-select` means a query could start reading a new private column later. Select just the columns the caller needs. If a real key was exposed, have its owner rotate it outside the chat.
- **Exit 2**: the check couldn’t finish. Read `error` and fix the input. Never treat a missing report as a pass.

The audit checks common literal credentials, printing credentials or request data, direct request echoes, calls to `encode()` inside JSON, text or error replies, and literal queries starting with `SELECT *` or `SELECT table.*`. It also checks [Triage’s default safeguards](triage.html#preview). These are source patterns, not a proof. Indirect uses through variables or helpers can be missed. The audit doesn’t inspect other languages, dependencies, configuration or live access.

The default package is `app` in a generated project and `examples/triage` in the Hum checkout. Select another with `./hum audit examples/server --json`. Hum reads `.rt` files under the package’s `src`, stopping at nested Bazel packages. Use regular files and directories, not linked source. As with any local command, use only a trusted project.

## Build prerequisites {#prerequisites}

- Bash, `tar` and standard Unix utilities. Python 3.8+ is only needed for the optional CLI installer.
- Docker Engine 28+ with `linux/amd64`, AVX2 support and at least 8 GiB of memory for the pinned compiler.
- For **hosted** projects and the full framework test suite, also install Node.js with `node:sqlite`. Use Node 24.16+ LTS or 26.1+. The hosted counter and snapshot server also run on Node 22.13+.

## Run the counter {#run}

[Download the Hum source](../hum.tar.gz) and unpack it in a new directory. If you already cloned [Hardt-LLC/hum](https://github.com/Hardt-LLC/hum), start at its root and skip this step.

```
mkdir hum-src && tar -xzf hum.tar.gz -C hum-src && cd hum-src
```

Build the example and start the development server:

```
./hum dev examples/counter 4318
```

The first build downloads the pinned toolchain image and Bazel dependencies. When the server prints `http://127.0.0.1:4318`, open that address in your browser. You should see a zero and two buttons.

> Hum is experimental. Local development is unauthenticated by default. Keep it on loopback and use trusted code and build caches. [Rattle’s authors advise against production use.](https://github.com/anthropics/rattle#security-considerations)

## Follow a click {#click}

Click **Add one**. The count changes to 1. In your browser’s Network panel, inspect the request to `POST /_hum`. The first click sends this body:

```
{"revision":"0","slot":0,"kind":"click","fields":[]}
```

The server finds `Msg::Add` in slot 0 of revision 0. It calls `update` and renders revision 1. The response carries the new HTML, which the browser applies to the existing page.

Click **Reset**. The count returns to zero, but the revision advances to 2. Reload to start a new session at revision 0.

## Run this site {#site}

The overview and this guide are a Hum app. From the [source download](../hum.tar.gz), run:

```
./hum dev site
```

Open `http://127.0.0.1:4321/` and choose **Update** in the counter example. The browser sends a click to `Site::update` in `site/src/main.rt`. The model stores the selected step, and `site/src/home.rt` renders the new panel. Open **Docs** and press `/` to try the same loop with an input event.

`site/src/docs.rt` renders the chapters in `site/src/book/`. The Rattle compiler includes the Markdown and the actual counter source in the binary. Use `./hum watch site` instead of `./hum dev site` to rebuild and restart the guide when either changes.

For static hosting, run `./hum export site` from a checkout with Go 1.20+ and the [Rattle build tools](native.html#project), then publish the contents of `.hum/site/`. No Node or npm installation is needed. Rattle renders the same views at build time. The publisher checks the bundled emulator and fetches the pinned browser SQLite files over HTTPS on first use, verifying cached copies too. A small script switches the pre-rendered panels and filters the embedded index. Only the three example pages load the emulator.

## Next steps {#next}

[Change the counter](first-app.html), [link to a task](routing.html), or try the [release checklist](keys.html#checklist) to see what happens to an unsaved edit when a row moves.
