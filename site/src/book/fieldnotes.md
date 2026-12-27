# Fieldnotes

Build a community journal with private illustrated drafts, published posts, reader comments and a moderation desk. Rattle serves the HTML and JSON workflows from the same database. The browser uses links and native forms; no JavaScript is required.

## Create a native journal {#native}

Create a native journal with a private SQLite database, a writer account and a separate directory for illustrations. In a private terminal:

```sh
hum new --fieldnotes journal
cd journal
private=$(mktemp -d "$HOME/hum-journal.XXXXXXXX")
mkdir -m 700 "$private/db" "$private/uploads"
export HUM_NATIVE_SQLITE="$private/db" HUM_NATIVE_UPLOAD_DIR="$private/uploads"
export HUM_NATIVE_KEYS="$private/keys" HUM_NATIVE_LOGIN=1 HUM_NATIVE_SESSION_TTL=300
./hum account add writer "$HUM_NATIVE_KEYS"
./hum dev
```

Keep the printed key private. Open `http://127.0.0.1:4317/_hum/native/login`, sign in and save a draft. Attach a small PNG, then publish it to the reading room. With keys configured, readers must sign in too. Use the same directories and key file on restart. Without keys, the reading room is public and read-only. The native listener accepts at most 65,536 bytes per request body, including the whole multipart form. Use the hosted walkthrough below for larger illustrations or persistent local password accounts.

## Start a hosted journal {#start}

Use [Node 24.16+ or 26.1+ and Docker](index.html#prerequisites). From the full checkout, create a separate project. With the [installed CLI](deployment.html#install), use `hum` instead of `./hum` on the first line.

```
./hum new --hosted --fieldnotes ../journal
cd ../journal
mkdir -p -m 700 .hum/uploads
HUM_UPLOAD_DIR="$PWD/.hum/uploads" HUM_ACCOUNTS=.hum/data/accounts.sqlite ./hum dev
```

Open `http://hum-4317.localhost:4317/`. Select **Create an account** and use a new test password. With accounts enabled, every visit to the application requires sign-in. Without an authentication source on the local host, the reading room is public and the writing desk is disabled.

Choose **Writing desk**, then **Write a new post**. Save a title and a passage. On the draft page, **Illustrate this draft** lets you choose a PNG and **Attach image**. After attachment you return to the draft; the picture is inline and its revision has advanced. Open a separate browser profile and create a second account. Its writing desk is empty; the first draft’s URL and `/posts/ID/image` both return `404`. Back in the first profile, choose **Publish post**. Readers can now see the post and its illustration, but neither can be changed.

In the second profile, open the published post, enter a note under **Leave a comment** and choose **Post comment**. The form returns you to the comments, with your byline on the new note. Comments are plain text, 1–500 characters after trimming, ordered newest first. **Older comments** opens the next page. There are no comments on private drafts, even for their authors.

Fieldnotes uses [checked revisions](dispatch.html#verified) for edits, illustrations and publication. It binds the next value in `SET` and the observed one in `WHERE`. An edit cannot consume the last available revision: it is reserved for publishing the draft.

## Keep accounts and posts together {#accounts}

The host keeps credentials in a private, exclusively opened SQLite file. Posts, comments and image references live in the application database, `.hum/data/app.sqlite` by default. Use `HUM_DATABASE` to put those records in [PostgreSQL](postgres.html) instead. Set `HUM_ACCOUNTS` on every start. Stop the host before backing up the account store, the application database and the separate upload directory. Registering the same name in a new account store does not restore access to old drafts.

A username starts with a lowercase letter and contains 3–32 lowercase letters, digits, underscores or hyphens. Passwords contain 12–128 Unicode characters. The host stores a random salt and an scrypt digest, not the password. At most two password derivations run at once. The ninth attempt for one name within a minute gets `429`. Sign-out revokes the browser session. Restarting clears sessions but not credentials. Use the dedicated hostname above, not another localhost port.

`req.user()` supplies an immutable local principal, not just the display name. The API’s `author` field carries that full value. The page shortens it for the byline only. Neither a form field nor a request header assigns roles. Local signup never grants moderator access. To assign a `moderator`, configure an [identity provider](identity.html) alone or [alongside local accounts](identity.html#combined). A moderator can review, edit and publish another writer’s draft without taking ownership.

Keep this example private. Local registration is open to anyone admitted by the host. For optional local email verification and password reset, configure the private `HUM_MAIL_DIR` outbox as described in [Identity and accounts](identity.html); it is not a mail delivery service. Local accounts do not provide MFA or cross-host sessions. Do not combine `HUM_ACCOUNTS` with access keys or Redis. An identity configuration alongside local accounts requires `HUM_AUTH_MODE=local-oidc`. Behind the [private release proxy](deployment.html#release), a local username must also match the authenticated proxy user.

## Illustrations and moderation {#community}

Only the author or a mapped moderator can attach an image, and only to a saved draft without one. Describe the image in the passage so people who cannot see it have the same context. Use a static, non-interlaced, 8-bit grayscale or RGB PNG (alpha is fine), at most **1 MiB**, **2,048 pixels per side**, **1,048,576 pixels total** and **1,024 PNG chunks**. Export indexed or interlaced images as ordinary RGB PNG first. SVG, animation and other formats are not accepted. A filename or declared media type is not proof: the host checks chunk bounds, checksums, dimensions and decompressed scanlines, and strips ancillary metadata before storing. The image is read through the post’s visibility check, not a public file directory.

`HUM_UPLOAD_DIR` is optional. Without it, text posts and comments still work; submitting an image returns `415` with setup guidance. Keep the directory private, separate from static assets, and use the same path after restart. Oversized uploads get `413`, invalid PNGs get `422`, and a full store gets `507`. Failed image validation or storage does not advance the revision. A later database failure can leave an unreferenced file. See [file storage limits and backups](files.html#limits). Generic Hum file downloads remain binary attachments.

Sign in with an [identity-provider account mapped to `moderator`](identity.html) and choose **Moderation** (`/admin`). Review the five newest drafts or follow **All drafts at the writing desk**. Select a draft title to see the passage and image, or **Publish post** to publish the displayed revision. Under **Reader comments**, choose **Remove comment**, then **Confirm removal** to permanently delete a note from the moderation queue and its post. Ordinary writers cannot visit the desk or call its actions, even for their own comments; anonymous visitors have no write access.

## Use the same workflow from an API {#api}

For a terminal session use an [access key](state.html#keys) instead of password signup. Stop the journal first and start this example with a fresh database. Keep the key file private.

```
keys=$(mktemp -d)/keys
./hum key robin "$keys"
HUM_KEYS="$keys" HUM_UPLOAD_DIR="$PWD/.hum/uploads" HUM_DATABASE=.hum/data/keyed.sqlite ./hum serve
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
api --json '{"body":"I saw them downstream, too."}' "$base/posts/4/comments"
api "$base/posts/4/comments"
```

`GET /api/posts` and `GET /api/drafts` return up to 12 summaries, newest first. Search titles and bodies with `q` (up to 120 characters). Percent and underscore are literal, not wildcard operators. Case folding follows the database. Pass the returned `next_before` as `before` with the same search term until the cursor is null.

`GET /api/posts/ID/comments` returns `{comments, next_before}` with the same 12-row limit and cursor convention. `POST` there returns the new comment with its `id`, `post_id`, `author` and `body`. The host, not a JSON field, supplies the author. Moderator credentials also unlock `GET /api/admin` (drafts and a paged comment queue) and `DELETE /api/admin/comments/COMMENT_ID` (`204` on removal; `404` when already gone).

To illustrate a **different, still-private draft**, substitute its actual ID and current revision. Send only the `file` part, not JSON:

```
api -F 'file=@illustration.png;type=image/png' "$base/posts/5/image?revision=1"
api "$base/posts/5"
api "$base/posts/5/image" -o saved.png
```

A successful upload returns a `201` receipt describing the submitted file; the stored PNG may be smaller once metadata is removed. The post now includes an `image` URL and its revision advances to 2; use that revision for the next edit or publication. `GET` and `HEAD` on the image require the same access as the post. HTML upload and comment forms redirect after successful writes so refreshing does not submit them again.

## Resolve a competing edit {#conflicts}

Open a draft in two tabs and save different edits. The first save advances the revision. The second gets `409` and a copy of the unsaved text. Copy it before opening the latest post. The server never silently overwrites the winning edit. Publishing requires the exact saved revision and is final.

The [application source](https://github.com/Hardt-LLC/hum/blob/main/examples/fieldnotes/src/main.rt) uses `req.can_manage` and `req.can_publish`, then checks the author, status and revision again in the SQL update. A [confirmed database conflict](postgres.html#conflicts) can also occur at commit. `Response::on_conflict` supplies a recovery page containing the submitted text, not uncommitted database values. A lost connection during commit is different: inspect the latest state before trying again.
