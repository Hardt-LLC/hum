# Hum

Hum is an experimental [Rattle](https://github.com/anthropics/rattle) web framework for coding agents. Its private inbox starter tests whether another team can read or edit your requests before opening a local preview.

**Public alpha** · [Watch the one-minute demo](https://hardt-llc.github.io/hum/assets/inbox.mp4) · [Try a checklist without installing](https://hardt-llc.github.io/hum/try/desk/) · [Share first-run feedback](https://github.com/Hardt-LLC/hum/issues/74)

## Make a private inbox

On macOS or Linux (ARM64 or x86-64), run these commands in a trusted folder. The [installer](https://hardt-llc.github.io/hum/docs/deployment.html#install) verifies one binary. You can try the new inbox without Docker, Node.js or a compiler.

```sh
curl -qfsS https://hardt-llc.github.io/hum/install.sh | sh
export PATH="$HOME/.local/bin:$PATH"
hum new --triage inbox
cd inbox
hum dev
```

Open the new `inbox` folder in your coding agent. The starter and `AGENTS.md` come from the verified binary. Tell the agent who should have access. For example:

> Read AGENTS.md. Set up a support inbox where our team can assign requests and mark them resolved. Show me a local preview with made-up requests. Check that another team can’t read or edit them. Tell me what you tested.

Open the local link, create a throwaway account and try assigning a request. Stopping the preview discards the test accounts and requests, not your changes to the app.

**To edit the inbox or counter, run `hum dev`.** Hum picks an installed [preview compiler](https://hardt-llc.github.io/hum/docs/native.html#vm). Without one, you can still try the unchanged starter. For edits, Hum shows the one-time install command instead of downloading anything. Run `hum dev` again after installing.

With a compiler, saving rebuilds the app and refreshes the browser at the same address. Each rebuild clears preview data and accounts. `hum dev --offline` runs only the unchanged starter. Other starters and custom dependencies need a [regular build](https://hardt-llc.github.io/hum/docs/index.html#prerequisites).

New workspace pages and actions in this starter default to the owner. Existing issues and comments stay shared with members. [Try a change and check permissions](https://hardt-llc.github.io/hum/docs/triage.html#access).

> **For local experiments, not production.** Use trusted code, build caches and sample data. Never paste credentials or customer records into chat. Don’t expose the server to the internet. [Rattle security considerations](https://github.com/anthropics/rattle#security-considerations)

## Run it from this checkout

With the [build prerequisites](https://hardt-llc.github.io/hum/docs/index.html#prerequisites) installed, choose an unused destination:

```sh
./hum new --triage ../inbox && cd ../inbox && ./hum dev
```

Open the printed sign-up link. Press Ctrl+C to stop. If a check fails, [fix it before continuing](https://hardt-llc.github.io/hum/docs/index.html#audit). In an unconfigured native Triage project, `hum dev` selects the private preview. Run `hum preview --check` to run the checks and exit.

## Find a guide

- [Quickstart](https://hardt-llc.github.io/hum/docs/) · [Use the team inbox](https://hardt-llc.github.io/hum/docs/triage.html) · [Examples and downloads](https://hardt-llc.github.io/hum/#examples)
- [Write your first app](https://hardt-llc.github.io/hum/docs/first-app.html) · [Build a website and API](https://hardt-llc.github.io/hum/docs/http.html) · [Run without Node.js](https://hardt-llc.github.io/hum/docs/native.html#project)
- [CLI commands](https://hardt-llc.github.io/hum/docs/deployment.html#cli) · [Private deployment](https://hardt-llc.github.io/hum/docs/deployment.html#release) · [Contribute to Hum](CONTRIBUTING.md)

## License

Hum is an independent project, not affiliated with Anthropic. Hum is released under the [MIT License](LICENSE). Use `hum licenses notices` to extract the CLI’s runtime notices to a new folder. Browser exports include [elf-in-browser](web/elf-license.txt) under the MIT License and the Rattle distribution notices in `rattle-licenses.tar.gz`. Keep these files with your app. The Dispatch demo includes sql.js, its license and contributor list. The site bundles [Geist](site/assets/geist-license.txt) and [Newsreader](site/assets/newsreader-license.txt) under the SIL Open Font License 1.1 and [Phosphor icons](site/assets/phosphor-license.txt) under the MIT License.
