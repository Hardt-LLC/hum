# Fieldnotes

Build a small journal with accounts, private drafts, a reading room and a JSON API. The Rattle handlers render ordinary HTML forms. No browser JavaScript is required.

## Start a journal {#start}

Use [Node 24.16+ or 26.1+ and Docker](index.html#prerequisites). From the full checkout, create a separate project. With the [installed CLI](deployment.html#install), use `hum` instead of `./hum` on the first line.

```
./hum new --fieldnotes ../journal
cd ../journal
HUM_ACCOUNTS=.hum/data/accounts.sqlite ./hum dev
```

Alternatively, unpack the [Fieldnotes starter](../hum-fieldnotes.tar.gz) in an empty directory and run the last command there. Open `http://hum-4317.localhost:4317/`. Select **Create an account** and use a new test password. With accounts enabled, every visit to the application requires sign-in. Without an authentication source on the local host, the reading room is public and the writing desk is disabled.

Choose **Writing desk**, then **Write a new post**. Save a title and a passage. The new draft belongs to you. Open the site in a separate browser profile and create a second account. Its writing desk is empty; the first draft’s URL returns `404`. Back in the first profile, choose **Publish post**. Search for a phrase in the reading room in either profile. The post is now visible and can no longer be edited.

## Keep accounts and posts together {#accounts}

The host keeps credentials in a private, exclusively opened SQLite file. Posts live in a separate application database, `.hum/data/app.sqlite` by default. Use `HUM_DATABASE` to put the posts in [PostgreSQL](postgres.html) instead. Set `HUM_ACCOUNTS` on every start. Stop the host and back up **both** stores. A new path creates a new account store; registering the same name there does not restore access to old drafts.

A username starts with a lowercase letter and contains 3–32 lowercase letters, digits, underscores or hyphens. Passwords contain 12–128 Unicode characters. The host stores a random salt and an scrypt digest, not the password. At most two password derivations run at once. The ninth attempt for one name within a minute gets `429`. Sign-out revokes the browser session. Restarting clears sessions but not credentials. Use the dedicated hostname above, not another localhost port.

`req.user()` supplies an immutable local principal, not just the display name. The API’s `author` field carries that full value. The page shortens it for the byline only. Neither a form field nor a request header assigns roles. Local signup never grants moderator access. To assign a `moderator`, configure an [identity provider](identity.html) instead of local accounts. A moderator can review, edit and publish another writer’s draft without taking ownership.

Keep this example private. Local registration is open to anyone admitted by the host. It does not provide password recovery, email verification, MFA or cross-host sessions. Do not combine `HUM_ACCOUNTS` with access keys, an identity configuration or Redis. Behind the [private release proxy](deployment.html#release), a local username must also match the authenticated proxy user.

## Use the same workflow from an API {#api}

For a terminal session use an [access key](state.html#keys) instead of password signup. Stop the journal first and start this example with a fresh database. Keep the key file private.

```
keys=$(mktemp -d)/keys
./hum key robin "$keys"
HUM_KEYS="$keys" HUM_DATABASE=.hum/data/keyed.sqlite ./hum serve
```

In another Bash shell, paste the printed key at the prompt. Use the ID from the create response. A fresh journal starts with three published posts, so the first draft has ID 4.

```
read -rs -p 'Access key: ' key
base=http://127.0.0.1:4317/api
api() { printf 'Authorization: Bearer %s\n' "$key" | curl -fsS -H @- "$@"; }
api --json '{"title":"North bank","body":"A heron in the reeds."}' "$base/posts"
api "$base/drafts?q=heron"
api -X PATCH --json '{"title":"North bank","body":"Two herons.","revision":1}' "$base/posts/4"
api --json '{"revision":2}' "$base/posts/4/publish"
api "$base/posts/4"
```

`GET /api/posts` and `GET /api/drafts` return up to 12 summaries, newest first. Search titles and bodies with `q` (up to 120 characters). Percent and underscore are literal, not wildcard operators. Case folding follows the database. Pass the returned `next_before` as `before` with the same search term until the cursor is null.

## Resolve a competing edit {#conflicts}

Open a draft in two tabs and save different edits. The first save advances the revision. The second gets `409` and a copy of the unsaved text. Copy it before opening the latest post. The server never silently overwrites the winning edit. Publishing requires the exact saved revision and is final.

The [application source](https://github.com/Hardt-LLC/hum/blob/main/examples/fieldnotes/src/main.rt) uses `req.can_manage` and `req.can_publish`, then checks the author, status and revision again in the SQL update. A [confirmed database conflict](postgres.html#conflicts) can also occur at commit. `Response::on_conflict` supplies a recovery page containing the submitted text, not uncommitted database values. A lost connection during commit is different: inspect the latest state before trying again.
