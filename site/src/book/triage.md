# Triage

Triage gives each workspace an owner, shared issue inbox, subscription, monthly issue allowance, payment ledger and access log. Use native SQLite or PostgreSQL with provisioned keys for a private API or [local browser login](#native-login). Choose the [hosted server](#start) for self-service signup. Both run the same workspace permissions, transactions and migrations. The account and issue forms work without JavaScript.

## Check a private preview {#preview}

For a disposable inbox, use the [hosted starter](../hum-triage.tar.gz) from this guide. Unpack it in a new directory. Alternatively, run `./hum new --triage ../inbox` in a matching Hum source checkout. Open the new project, not the generator. If the local `AGENTS.md` or preview command is missing, use the current starter in a fresh folder rather than disabling sign-in.

```sh
./hum doctor
./hum preview
```

Before building, both preview commands run the [source audit](index.html#audit). In `src/main.rt` it looks for the root workspace guard, the owner-only fallback for new routes and the row scope inside the membership check. If it stops, use `./hum audit --json` to locate the issue without another build. Restore missing checks rather than opening up access.

The preview then builds the app and runs real requests before printing a local sign-up link. It uses temporary password accounts and an in-memory inbox, not your configured database, keys or identity provider. Anyone on the same computer can create their own test account. Creating an account does not grant access to an existing workspace.

- Two owners create separate workspaces with the same issue number. Hum opens each registered workspace page and API as both owners in their own teams and checks for the other team’s sample data.
- Signed-out visitors, another team’s owner and removed members cannot read or change the first team’s records. Pending invitees can accept their own invitation, but cannot use the workspace yet.
- An accepted member can edit an issue but cannot open the administration API or perform the built-in administrator actions. Sample billing entries are local records, not payments.
- Hum tries forms and API writes against disposable data. It checks for changes outside the selected workspace, even to records that don’t appear on any page.

Create a throwaway account and workspace in your browser. The checks use their own separate workspaces. Stop with Ctrl+C and restart after edits. Each run starts fresh. Use [persistent local storage](#start) only as a separate, deliberate choice.

**For coding agents.** Run `./hum preview --check` to rebuild, run the same checks and exit. Require a successful exit and a JSON result with `ok: true`. Review `workspaceReads` for GET patterns and `workspaceWrites` for method and pattern pairs. On failure, inspect `failed` and, when present, `method`, `route` and `reason`. A source audit or build failure can stop before preview JSON is available. Do not use a previous binary or start an anonymous server instead.

## Who can use a new feature? {#access}

**Only the workspace owner, unless you choose to share it.** For example, if you ask for a sales report, a teammate can still work on issues but cannot open the new report, even with its link. This includes delegated admins. To share just the page, tell your agent: “Let everyone on my team read the report. Keep the download and any changes just for me. Show me that you tested all three.”

This default applies to **new routes in the current Triage starter**, on both hosted and native servers. Adding a field to an existing shared response does not make the field private. Other starters and older projects do not automatically gain these rules.

**What if I own two workspaces?** A report for one counts only its requests. Even if both have a request numbered 1, editing that request in one inbox won’t change the other. To check, ask your agent: “Create two sample inboxes under my account. Change request 1 in the first, then show me request 1 and the report in each.”

**For coding agents.** Register a route with `:team` in `app/src/main.rt`. This owner-only report uses the workspace selected by the route:

```rt Count issues in the authorized workspace
app.try_read("/api/workspaces/:team/report", |db, _| {
    let mut rows = db.query("SELECT COUNT(*) AS total FROM triage_issues", vec![])?;
    Ok(Response::json(200, rows.pop().unwrap()))
});
```

- The root [route provider](http.html#context) checks the current account and membership, then [limits SQL to that workspace](sql.html#row-scope) before the handler. `team_id(req)?` and `workspace(req)?` reuse that result. Keep record IDs and revision checks in `WHERE`. Leave `team_id` out of inserts.
- For approved sharing only, add the exact method and registered pattern to `workspace_access`. Use `Access::Member` for accepted members or `Access::Manager` for the owner and delegated admins. HEAD follows GET. A read grant does not open writes, downloads or the corresponding HTML or API route.
- New routes without `:team` are denied. The built-in welcome page, account directory, workspace creation and invitation acceptance have separate rules. Only the named invitee can accept a pending invitation.
- Test the owner, member and delegated admin separately. The preview checks workspace isolation; it cannot infer who inside a workspace should have access.

## Check a new workspace page or API {#preview-reads}

Hum asks the running SQL worker for its registered GET routes, including groups and routes without OpenAPI. The home page and workspace directory have separate checks. All other app GETs in this private starter must include `:team`. The preview supplies the test workspace and `:issue` numbers. Both owners must get 200 on their own sample and the request must reach the intended pattern. The [workspace access check](#access) returns 404 to a nonmember before the handler runs.

If a new route needs more path parameters, create `app/preview.json` in the generated project (`examples/triage/preview.json` in a Hum checkout). For example, after registering a monthly report:

```json
{
  "/api/workspaces/:team/reports/:month": {"month": "2026-01"}
}
```

Use the exact pattern and only the extra parameter names. Each value is one sample string of up to 128 ASCII letters, digits, underscores, hyphens or periods, without a leading period. Use a regular JSON file of at most 64 KiB. Don’t put secrets or real identifiers in it. Missing or unused parameters, samples for removed routes, and attempts to replace the workspace or issue number stop the preview.

## Check a new edit or deletion {#preview-writes}

A missing team filter can change two customers’ records even when the server correctly denies a direct request to the other workspace. Hum tries a valid example as each owner and checks which rows would change. Both workspaces start with issue 1 at revision 1 and comment 1. Each trial rolls back before the next request.

Hum discovers POST, PUT, PATCH and DELETE on the same running router. It knows the starter actions, including workspace creation. For **each new write**, add an entry in the same `app/preview.json` file. For example, if you add these two actions:

```json
{
  "PATCH /api/workspaces/:team/issues/:issue/resolve": {
    "json": {"revision": 1}
  },
  "DELETE /api/workspaces/:team/issues/:issue/comments/:comment": {
    "params": {"comment": "1"}
  }
}
```

- Use the exact method, one space and the registered pattern. Supply `{}` for an empty request. Use `params` only for extra path values. Hum supplies `:team` and `:issue`.
- For a body, use either `json` with flat string, safe integer, boolean or null values, or `form` with string fields. Do not set a URL, headers, credentials, team or issue IDs, or expected statuses. Missing samples, unknown keys and attempts to replace built-in actions stop the preview.
- A new action must let each owner change data in their own workspace. Return 200, 201 or 204, or redirect with 303 for a page outside `/api/`. A signed-out request must get 401. A nonmember, pending invitee or removed member must get 404 before writing. The built-in invitation acceptance is checked separately.
- Hum compares the in-memory SQLite rows before and after rollback. It treats `triage_workspaces.id` and integer `team_id` on other tables as ownership. Changing unscoped rows, another team’s rows, or no rows on a successful action fails the check. Keep sample tables small (at most 256 rows each). Scheduled job routers are not supported.

**Only run trusted code with local sample data.** Rollback cannot undo external effects such as sending email or charging a card. Do not connect live integrations. One sample per route cannot prove the correct record changed within a workspace, test every role or filter, or guarantee a real commit. Add focused tests in `tests/triage.test.mjs`. A passing preview is not a security audit or permission to deploy.

## Deploy the private native API {#native}

This walkthrough runs the Rattle executable and PostgreSQL on one trusted Docker host. In the bearer-only configuration below, every request requires a key, including the directory and `/app.css`. Triage refuses unkeyed native HTTP startup before opening the database. It has no anonymous mode or incoming TLS. Do not publish the port beyond loopback, paste keys into URLs, or put them in browser storage.

**Build.** Use the [native build prerequisites](native.html) and run this from the Hum checkout (or use an installed `hum` for the first command). The release image contains the application and its stylesheet, not the compiler, key file, database or Node host. Transfer the image to the trusted target host if it is not the build machine.

```sh
./hum new --native --triage ../team-inbox
cd ../team-inbox
./hum release app hum-triage:native
```

**Provision credentials and PostgreSQL.** On the target host, create the following files outside the project. `operator` and `responder` are two distinct key labels; `-` grants no transport roles. Never share the mapping: in real use each client receives only its own key. Keep the directory private and retain its path across restarts.

```sh
private=$(mktemp -d "$HOME/triage-private.XXXXXXXX")
keys="$private/native.keys"
(umask 077; for user in operator responder; do
  printf '%s - ' "$user"; openssl rand -hex 32
done > "$keys" && openssl rand -hex 32 > "$private/postgres-password")

socket=$(docker volume create)
data=$(docker volume create)
pg=$(docker run -d --network none \
  -v "$data:/var/lib/postgresql/data" -v "$socket:/var/run/postgresql" \
  --mount "type=bind,src=$private/postgres-password,dst=/run/secrets/pg-password,readonly" \
  -e POSTGRES_PASSWORD_FILE=/run/secrets/pg-password -e POSTGRES_INITDB_ARGS=--auth-local=peer \
  postgres:17-alpine -c listen_addresses=)
docker exec "$pg" timeout 60 sh -ec 'until [ "$(cat /proc/1/comm)" = postgres ] && pg_isready -q; do sleep 1; done'
docker exec -u postgres "$pg" psql -v ON_ERROR_STOP=1 -d postgres \
  -c 'CREATE ROLE hum LOGIN' -c 'CREATE DATABASE hum OWNER hum' \
  -c "ALTER DATABASE hum SET timezone TO 'UTC'" -c "ALTER DATABASE hum SET datestyle TO 'ISO, YMD'"
docker exec -u postgres "$pg" sh -ec 'printf "%s\n" "local all postgres peer" "local hum hum trust" > "$PGDATA/pg_hba.conf"; pg_ctl reload -D "$PGDATA"'
```

The database has no network interface exposed to clients. Native Triage logs in as role `hum` to database `hum` through the socket; possession of that volume grants application database access. Mount it **only** into PostgreSQL and the Triage process. The administrative role uses local peer authentication inside the database container. For a remote PostgreSQL server use the [TLS connector](postgres.html#native-tls), not a public trust-authenticated socket or port.

**Launch.** Use a dedicated Docker bridge, the private key file and a read-only socket mount. The image arguments select two workers, bearer authentication and socket PostgreSQL. The container listens on the keyed port `4318`; only `127.0.0.1:4317` is published. Use Docker Engine 28 or newer and do not attach untrusted workloads to the bridge.

```sh
network=$(docker network create triage-private)
uid="$(id -u):$(id -g)"
if docker info --format '{{json .SecurityOptions}}' | grep -q name=rootless; then uid=0:0; fi
docker run -d --name triage-api --init --read-only --cap-drop ALL --security-opt no-new-privileges \
  --platform linux/amd64 --user "$uid" --network "$network" -p 127.0.0.1:4317:4318 \
  --mount "type=bind,src=$keys,dst=/run/secrets/hum_native_keys,readonly" \
  --mount "type=volume,src=$socket,dst=/pg,readonly" \
  hum-triage:native 2 --keys --postgres
```

For local development **instead of** the release container, use `HUM_NATIVE_KEYS="$keys" HUM_NATIVE_PG_SOCKET="$socket" ./hum dev` from the generated native project on the same Docker host. From a full framework checkout, build `./hum build examples/triage`, then run `HUM_NATIVE_KEYS="$keys" HUM_NATIVE_PG_SOCKET="$socket" ./hum native examples/triage 4317`. Do not start both listeners on the same port. Socket and key settings are launcher inputs; for a standalone image use the mounts and arguments above. Neither `HUM_ACCOUNTS` nor hosted `HUM_KEYS` substitutes for the native key file.

**Try two workspaces.** The examples below use Bash, curl with `--json`, and `jq`. Run them in the provisioning shell. The helper passes the selected header on standard input, not in a command argument. The first unauthenticated call must return `401`. If the server is not ready, inspect `docker logs triage-api`; do not bypass the key requirement.

```bash
base=http://127.0.0.1:4317/api/workspaces
as_user() {
  local user=$1; shift
  awk -v u="$user" '$1 == u {print "Authorization: Bearer " $3; exit}' "$keys" |
    curl -sS -H @- "$@"
}
curl -sS -o /dev/null -w '%{http_code}\n' "$base"                # 401
as_user responder "$base"                                       # account: native:responder
support=$(as_user operator --json '{"name":"Support"}' "$base" | jq -er .id)
ops=$(as_user responder --json '{"name":"Operations"}' "$base" | jq -er .id)
issue=$(as_user operator --json '{"title":"Receipt missing","details":"Check the export."}' \
  "$base/$support/issues" | jq -er .id)
as_user responder -o /dev/null -w '%{http_code}\n' "$base/$support/issues/$issue"  # 404
as_user operator --json '{"account":"native:responder"}' "$base/$support/invites"
as_user responder --json '{}' "$base/$support/accept"
as_user operator -X PATCH --json '{"title":"Receipt missing","details":"Check the export.","status":"active","assignee":"native:responder","revision":1}' "$base/$support/issues/$issue"
as_user responder "$base/$support/issues?scope=mine"              # assigned issue in Support
as_user responder -o /dev/null -w '%{http_code}\n' "$base/$support/billing"  # 403: member, not owner/admin
as_user operator -o /dev/null -w '%{http_code}\n' "$base/$ops/issues"         # 404: Operations is still private
as_user operator "$base/$support/billing"                        # Starter, one issue used
```

`GET /api/workspaces` returns the complete invitation and assignment ID. Triage prefixes the verified native `USER` with `native:`; it never derives identity from a request field. A key labeled `alice` is `native:alice`, **not** a hosted account or hosted API key named `alice`. Even a key labeled with a full `local.…` account ID cannot claim that account's workspaces. Reusing a label gives its new key the **same** identity; use a different label for a different principal. Credentials grant admission, not seats or Triage roles. Even a key with a transport role called `admin` cannot read another workspace. When intentionally sharing a Triage PostgreSQL database across transports, an existing workspace manager must invite the exact new identity and its holder must accept; changing transports does not transfer ownership.

To exercise billing in this **disposable Support workspace**, record a sample authorization and Team activation as its owner. Issue creation did not advance billing revision 1. Each POST below should return `204`; the final history should show revision 3, plan `team`, 2,500 cents captured and one issue used. No money moves. In a real workspace record only operations already completed by your payment provider.

```bash
billing="$base/$support/billing"
as_user operator -o /dev/null -w '%{http_code}\n' --json '{"revision":1,"reference":"auth-demo","cents":2500}' "$billing/authorize"
as_user operator -o /dev/null -w '%{http_code}\n' --json '{"revision":2,"payment":"auth-demo","reference":"capture-demo"}' "$billing/activate"
as_user operator "$billing?payment=auth-demo"
```

**Operate.** Native keys are loaded at startup; restart the app after replacing the private mapping (recreate the container's bind mount if the file was replaced by rename). Persist and back up the PostgreSQL data separately from secrets. Restore the same key labels only for the same principals. If a write's reply is lost, inspect the affected issue or billing history before retrying. This API does not process payments. Starter permits 20 new issues per database calendar month, Team 200, and each workspace has 24 seats including pending invitations. See [key-file limits and optional rate limits](native.html#keys), [SQL transaction limits](sql.html#transactions) and the [protected API reference](#api).

## Sign in to native Triage {#native-login}

In the generated native Triage project, use the private native key file from the [API walkthrough](#native). For a new inbox backed by SQLite instead of PostgreSQL:

```sh
mkdir -m 700 "$HOME/hum-inbox-db"
HUM_NATIVE_SQLITE="$HOME/hum-inbox-db" HUM_NATIVE_KEYS="$keys" \
  HUM_NATIVE_SESSION_TTL=300 HUM_NATIVE_LOGIN=1 ./hum dev
```

Open `http://127.0.0.1:4317/_hum/native/login`, enter your own provisioned key, then create a workspace. **Sign out** ends that browser session. To use the existing PostgreSQL inbox instead, replace `HUM_NATIVE_SQLITE` with its `HUM_NATIVE_PG_SOCKET` setting; these stores do not synchronize. A key signs you in as the same `native:USER` that it uses for API requests, not as a hosted account. Workspace invitations still apply. To test an invitation, sign in with a different key label in a separate browser profile.

This is a script-free login, not public signup. Use only a trusted loopback host without untrusted services on other ports. See [native cookie scope and session limits](native.html#login). Keep the hosted service for existing hosted users unless their workspace explicitly invites their new native identities.

## Open your first hosted workspace {#start}

With the [prerequisites](index.html#prerequisites) installed, run these commands from the Hum checkout. For an installed CLI, use `hum` instead of `./hum` on the first line.

```
./hum new --triage ../team-inbox
cd ../team-inbox
HUM_ACCOUNTS=.hum/data/accounts.sqlite ./hum dev
```

Open `http://hum-4317.localhost:4317/`. Choose **Create an account**, register and create a workspace called `Support desk`. Under **Report an issue**, enter a short title and enough detail for the next person to take over; choose **Create issue**. It starts in **Incoming**, unassigned, at revision 1. Issue numbers are local to a workspace: issue #1 in one inbox is not issue #1 in another.

With accounts enabled the host signs visitors in before they reach the application. Use the dedicated hostname, not another localhost port. Without any authentication source Triage shows setup instructions, not a public inbox. Use private accounts and a private deployment; local signup is open to anyone admitted by the host. See [Identity and accounts](identity.html) for host configuration.

## Invite a teammate {#team}

1. Open the site in a **separate browser profile** and register a second account. Its **Your workspaces** page starts empty. Copy **Your account ID** and give it to the workspace owner. This ID identifies the account; it is not a secret or a sign-in credential.
2. In the owner’s profile open the workspace, then **Workspace admin**. Paste the ID under **Invite a teammate** and choose **Send invitation**. This creates a pending invitation inside Triage; it does not send email. The ID must match the intended account exactly. For local accounts it includes an immutable identifier as well as the username.
3. Back in the second profile reload **Workspaces** and choose **Accept invitation**. Until acceptance this person sees the invitation but cannot open the inbox, roster or issues. An invitation URL alone grants no access.

**Team directory** lists accepted teammates. A pending invitation already uses one of the 24 seats, including the owner's seat. Accepting does not consume a second seat. Canceling an invitation or removing a member frees one seat. At capacity, cancel an unused invitation or clear a seat before inviting anyone else.

## Delegate workspace administration {#admin}

Open **Workspace admin** from the inbox. The overview separates accepted members from pending invitations and shows how many seats are reserved. Use **People**, **Invitations** and **Activity** to jump between sections on a small screen.

Owner
: Can do everything an admin can do, plus grant and revoke admin access. No one can demote or remove the owner.
Admin
: Can work on issues, invite people, cancel invitations, remove unassigned members and review administrative activity. Admins cannot change roles or remove other admins.
Member
: Can view the team directory and work on issues. Members cannot see the admin dashboard, pending invitations or administrative activity.
Invitee
: Can see and accept their own invitation under **Your workspaces**. The inbox and team directory become available only after acceptance.

To delegate, find an accepted member under **People and permissions** and choose **Grant admin access**. Have the teammate reload the inbox and open **Workspace admin**. They can now send an invitation themselves. The owner's **Revoke admin access** button returns them to ordinary membership without changing seat use. Their next administrative request is denied, even from an already-open form; they can still work issues. Neither ownership nor delegation in one workspace grants access in another.

Before removing a member, clear or reassign all their issues, including resolved ones. If they are an admin, the owner must revoke admin access first. Choose **Remove member**, then **Confirm removal**. Removal ends workspace access without erasing reports, revisions or activity.

**Administrative activity** records workspace creation, invitations, acceptances, cancellations, removals and role changes, newest first. Entries retain the acting account, affected account and time after a teammate leaves. Older entries are available through **Earlier activity**. Changes to seats, membership and their log entry commit together: a rejected write does not use a seat or record a successful action. Upgrading an existing inbox keeps its records; the administrative log starts with the first new change and does not invent past events.

## Manage a subscription {#billing}

Open **Workspace billing** from the inbox or admin dashboard. The owner can change the subscription or record external payments. Delegated admins may inspect billing history but cannot make changes. Ordinary members can see the current issue allowance in their inbox, not payment references, amounts or billing history.

New workspaces start **active** on **Starter**: 20 new issues per database calendar month. **Team** allows 200. The period is shown as `YYYY-MM`; configure PostgreSQL with ISO date output and a consistent time zone (UTC to match SQLite). Usage is recorded when an issue is created, not when it is edited, reassigned, closed or reopened. Rejected submissions consume no units. Every accepted member shares the same allowance; the next month starts a new meter. The separate 24-seat policy is unchanged.

To pause intake, set **Subscription status** to **Canceled** and choose **Save subscription**. Existing issues, membership, administration and payment reconciliation remain available. Set it back to **Active** to resume. Changing status or plan does not reset this month's usage. A downgrade below already-used units is rejected. A stale form cannot silently undo a newer change.

**Before upgrading**, back up the database and stop every earlier writer, including all PostgreSQL replicas of the app. Do not run a mixed-version rollout: an older writer can create unmetered issues or workspaces without subscriptions. Check that historical opening timestamps in `triage_activity.recorded` use ISO year-month prefixes. Non-ISO periods abort the migration rather than guessing which month to charge. Normalize old timestamps using the original database date convention and time zone before retrying. Changing PostgreSQL `DateStyle` alone does not rewrite stored text. Resume writes only with the updated app.
On upgrade, existing workspaces receive the **Legacy** plan with their previous issue-number capacity. The migration counts historical issue creations from each issue's first activity entry, including previous months; later edits do not inflate usage. Existing issues, assignments, seats and revisions are retained. The owner can switch to Starter or Team, but cannot switch back to Legacy. Migration does not invent past subscriptions or payment events.

## Record an external payment {#ledger}

This is a **record of actions completed elsewhere**, not a card processor. It never contacts a payment provider or charges, refunds or validates a card. Do not enter card details or secrets. Recording an ordinary authorization, capture or refund does not change the subscription.

1. Under **Record an authorization**, enter its external reference (for example, `auth-84`) and its authorized amount in whole USD cents (for example, `1000`). Save the record.
2. Under **Record a capture or refund**, choose **Capture**. Enter `auth-84` as the original authorization, a **new** external transaction reference (for example, `cap-84-1`) and `700`. The ledger records 700 captured against 1,000 authorized.
3. Record a **Refund** for `200` against the same authorization using a new reference. Its lifetime totals are now 1,000 authorized, 700 captured and 200 refunded: 300 can still be captured and 500 can still be refunded. A refund never increases the capturable balance.

References are case-sensitive, workspace-local identifiers, 1–64 ASCII letters, digits, hyphens, underscores or periods. A reference can record only one event in a workspace, including across different authorizations. After an ambiguous submission, inspect the ledger before retrying; using a fresh revision does not make a duplicate reference valid. Every committed billing entry includes the verified actor, time and revision. Follow **History for** an authorization to see its activity and balances, newest first. Both successful and rejected operations retain earlier history.

## Activate Team with a paid capture {#activate-team}

Use **Paid Team activation** when you have a Starter workspace and an external capture of exactly **2,500 USD cents ($25)** for the Team upgrade. This is a fixed example price, not a recurring charge. For a walkthrough, use sample references; no external transaction is necessary.

1. As the owner, **Record an authorization** with reference `team-order-84` and amount `2500`. If the authorization is already in the ledger, reuse it; it must have at least 2,500 cents still available to capture.
2. Under **Paid Team activation**, enter `team-order-84` as **Team authorization reference** and a new **Team capture reference**, such as `team-cap-84`. Choose **Record capture and activate Team** instead of recording that capture under Settlement.
3. Billing now shows **team**, **active** and the same number of issue units used, out of 200. Even if Starter was paused or all 20 units had been used, members can report issues again. **Team activated with capture** appears in the authorization’s history with its reference, actor, amount and revision. Delegated admins can review it; ordinary members see the new allowance but not the payment.

The capture and plan change are one write. If the authorization is missing or too small, the reference was already used, or another billing change won the revision, neither change commits. Reload billing and inspect the original authorization before retrying. Never invent a new reference for the same capture. If the capture was already recorded through Settlement, use **Subscription settings** to change the plan manually without recording a second capture. A later refund does not automatically downgrade Team or reset usage. Legacy workspaces can still choose Team manually.

## Work the inbox {#workflow}

For an intake shift, choose **Incoming** under **Status** and **Unassigned** under **Assignment**, then **Apply filters**. To follow one incident, enter a word or phrase under **Title contains**. It matches any part of an issue title, not its details or comments. Punctuation such as `%` is literal. Leave the search empty to include every title.

Bookmark the resulting URL or share it with an accepted teammate. The link does not grant access. **Assigned to me** always means the person opening the link, not the person who shared it. Search text is part of the URL, so do not put secrets in it.

The newest matching issue numbers come first, up to twelve per page. **Older issues** keeps the title, status and assignment filters; **Latest matching issues** returns to the front of the same queue. Changing a filter starts at the newest page. **Reset inbox filters** opens the full workspace inbox. These controls work without JavaScript, including when no issues match.

Open an issue and choose a member under **Assigned to**. Set **Status** to **In progress** and **Save changes**. The next person sees the assignee and the new revision. Mark it **Resolved** when finished, or return it to **Incoming** to reopen. Reopen a resolved issue before moving it into progress again. Each changed revision records the actor, time, resulting status and assignment in **Activity history**. Saving unchanged fields does not create activity.

To see a conflict, open the same issue in both profiles. Save in the first, then submit a different edit from the second without reloading. The second submission receives `409`, not a silent overwrite. Copy the unsaved text shown on the conflict page, open the latest issue and reconcile the changes. A failed revision or audit write commits neither change.

## Discuss an issue {#discussion}

Open **Team discussion** on an issue. Under **Your comment**, enter a finding or handoff note and choose **Post comment**. Everyone who has accepted a seat in this workspace can read and post, including ordinary members. Pending invitees, removed members and accounts in another workspace cannot open the thread or submit its form. Removing an author does not remove their comments or change the recorded account ID.

Comments are plain text, not markup. You can post up to 500 characters, including line breaks. A posted comment cannot be edited or deleted; post a correction if needed. Each entry shows its author and database timestamp. **Older comments** opens the next twelve or fewer entries; **Latest comments** returns to the newest page. **Back to issue** returns to the editor.

Posting a comment does not use an issue unit, change the issue revision or create an issue edit. You can still discuss resolved issues and issues in a workspace with paused intake. A form opened before another teammate edited the issue can still append a comment without changing that edit. If you switch accounts in another tab, the old form is rejected even if both accounts belong to this workspace. Reopen the issue under the intended account before writing a new comment.

If simultaneous posts conflict, choose **Review latest with draft**. This shows the newest comments and keeps your text in the editor on the same page without posting it. Edit it if necessary, then choose **Post comment**. The review button also works before your first submission. If a connection drops after posting, check the thread before retrying: a second successful submission creates a second entry.

## Call the protected JSON API {#api}

Hiding a note on the page doesn’t mean it’s absent from the data sent to the browser. Try asking your agent: “Show the request number and status to teammates. Put a made-up marker in the staff note and check that it never appears in their page, API response or download.”

Hum [omits private JSON fields](http.html#private-fields) such as `internal_notes` and `accessToken` even inside lists. It cannot recognize a staff note copied into a public description. Use sample data and check the actual responses.

Use the [native machine-key walkthrough](#native) for a native deployment. On the hosted server, use a signed-in client, the [release proxy](deployment.html#release), or configure [bearer access keys](state.html#keys) **instead of** local accounts for a separate API installation. To try keys, stop the server first, run `./hum key operator .hum/data/triage.keys` and save the printed key privately. Start with `HUM_KEYS=.hum/data/triage.keys HUM_DATABASE=.hum/data/key-inbox.sqlite ./hum serve`. In Bash:

```bash
read -rs -p 'Access key: ' key
base=http://127.0.0.1:4317/api/workspaces
api() { printf 'Authorization: Bearer %s\n' "$key" | curl -fsS -H @- "$@"; }
api --json '{"name":"Support desk"}' "$base"
# Use the workspace ID from that response.
team="$base/1"
api --json '{"title":"Receipt missing","details":"Download returns a blank PDF."}' "$team/issues"
# Use the issue ID and current revision from the create response.
api -X PATCH --json '{"title":"Receipt missing","details":"Export now reproduces locally.","status":"active","assignee":"operator","revision":1}' "$team/issues/1"
api --get --data-urlencode 'q=receipt' "$team/issues?status=active&scope=mine"
api "$team/issues/1"
api --json '{"body":"The new receipt prints correctly."}' "$team/issues/1/comments"
api "$team/issues/1/comments"
```

Replace `:team` with the workspace ID and `:issue` with the issue number in that workspace.

`GET /api/workspaces`
: Returns your account ID, your workspaces and invitations, and `next_before`.
`POST /api/workspaces`
: Send a `name` (1–64 characters). Returns the new workspace with you as owner.
`GET /api/workspaces/:team/members`
: Lists accepted members and their roles. Owners and admins also see pending invitations.
`GET /api/workspaces/:team/admin`
: Owners and admins get the workspace `id`, `name`, their `role`, `seats_used`, `seat_limit`, `members`, recent `activity` and `next_before`. Each activity entry has `revision`, `actor`, `event`, `subject` and `recorded`.
`POST /api/workspaces/:team/grant`
: Owner only. Send the accepted member’s full ID as `account` to grant admin access. Returns `204`.
`POST /api/workspaces/:team/revoke`
: Owner only. Send the admin’s full ID as `account` to restore ordinary membership. Returns `204`.
`POST /api/workspaces/:team/invites`
: Owner or admin. Send the recipient’s full ID as `account` to reserve a seat.
`POST /api/workspaces/:team/accept`
: Submit `{}` as the invited account.
`POST /api/workspaces/:team/cancel`
: Owner or admin. Send the invitee’s full ID as `account` to cancel a pending invitation.
`POST /api/workspaces/:team/remove`
: Owner or admin. Send the full ID of an unassigned ordinary member as `account` to remove them.
`GET /api/workspaces/:team/billing`
: Owner or admin. Returns `plan`, `status`, billing `revision`, `period`, `issues_used`, `issue_limit`, `activity` and `next_before`. Filter by `payment` (original authorization reference); pass `before` to page the same filtered history. Payment entries have `payment`, `reference`, `cents` and resulting lifetime `authorized`, `captured` and `refunded` totals. `uncaptured` is still available to capture; `outstanding` is still available to refund. Subscription entries have `plan` and `status` and null payment fields.
`POST /api/workspaces/:team/billing/subscription`
: Owner only. Send the billing `revision`, `plan` (`starter`, `team`, or `legacy` only to retain existing Legacy capacity) and `status` (`active` or `canceled`). Returns `204`. An unchanged current subscription is a no-op.
`POST /api/workspaces/:team/billing/authorize`
: Owner only. Send the current billing `revision`, an external `reference` and the authorized `cents` (1–2,147,483,647 USD cents). Returns `204`.
`POST /api/workspaces/:team/billing/settle`
: Owner only. Send the current billing `revision`, `payment` (original authorization reference), `kind` (`capture` or `refund`), a distinct transaction `reference` and positive integer `cents`. Returns `204`. A missing authorization returns `404`. Out-of-bounds totals, stale revisions and repeated references return `409`. These operations append a new entry; they never edit or delete an old one. After a successful write, read billing again for the next revision.
`POST /api/workspaces/:team/billing/activate`
: Owner only, from active or canceled Starter. Send the current billing `revision`, `payment` (original authorization) and `reference` (unused external capture reference), e.g. `{"revision":2,"payment":"team-order-84","reference":"team-cap-84"}`. Do not send a plan or amount. Returns `204` after recording a 2,500-cent capture and switching to active Team in one new billing revision. A missing workspace authorization returns `404`; insufficient remaining authorization, a used reference, stale revision or ineligible plan returns `409`. Read billing again for the new revision and balance.
`GET /api/workspaces/:team/issues`
: Returns `issues`, `next_before` and workspace-wide `usage` (`plan`, `status`, `period`, `issues_used`, `issue_limit`). Combine `status` (`all`, `open`, `active` or `closed`), `scope` (`all`, `mine` or `unassigned`) and `q` (a literal title substring, up to 80 Unicode scalar values after trimming). All are optional; blank `q` skips title search. Case folding follows the database. URL-encode `q`; use `%2B` for a literal plus. Retain the same filters when sending `before=NEXT_BEFORE`. The cursor is an exclusive issue number, not a snapshot: a teammate can change whether an older issue matches. Unknown fields, duplicate filters or cursors, and invalid values return `400`.
`POST /api/workspaces/:team/issues`
: Send `title` (one line, 1–100 characters) and `details` (1–1,600 characters). Returns the new issue. Canceled subscriptions and exhausted monthly allowances return `409`; the issue, its activity and one usage unit either all commit or none do.
`GET /api/workspaces/:team/issues/:issue`
: Returns `issue`, the latest page of `activity` and `next_before`.
`GET /api/workspaces/:team/issues/:issue/comments`
: Returns `comments` and `next_before`. Each comment contains its issue-local `id`, full `author` account ID, plain-text `body` and `recorded` timestamp. Results are newest first, at most twelve. Pass `?before=` with the returned cursor to read older comments on the same issue; `null` means there are no more.
`POST /api/workspaces/:team/issues/:issue/comments`
: Send only `body` (1–500 Unicode scalar values after trimming and normalizing line breaks). Returns the stored comment with `201`. The server supplies the author, ID and time. No issue revision is required. A missing issue or inaccessible workspace returns `404`; an append conflict returns `409`. Existing issue and activity responses are unchanged.
`PATCH /api/workspaces/:team/issues/:issue`
: Send `title`, `details`, `status`, `assignee` and the integer `revision` you read. Set `assignee` to an active member’s full ID or `""` to clear it. Returns the saved issue with `null` for an unassigned issue.

For workspace, issue and activity lists, pass `before` equal to the previous response’s `next_before` to read the next page. A null cursor means there are no more results. For an issue detail request, `before` pages through activity revisions, not older copies of the issue body. The activity log is not a full text-version archive.

Text limits count Unicode scalar values after trimming surrounding whitespace. Issue details and comments store each line break as LF, whether sent as LF, CRLF or CR. Tabs are allowed; other control characters are not. Use the full account ID in the directory to distinguish teammates who have the same username.

The client cannot choose a reporter or audit actor, or submit a role when accepting an invitation. Unknown write fields fail validation. Stale revisions, a full workspace or an ineligible role change return `409`. Nonmembers receive `404` on workspace data routes even if they know a valid URL. A signed-in member who attempts an administrative action receives `403`; so does a delegated admin who attempts an owner-only action.

## Persistence and tests {#persistence}

The **hosted** starter uses `.hum/data/app.sqlite` by default. To run the example directly from the checkout, use `HUM_DATABASE=.hum/data/triage.sqlite HUM_ACCOUNTS=.hum/data/triage-accounts.sqlite ./hum dev examples/triage`. Use an empty application database, not a database from another example. For [PostgreSQL](postgres.html), set `HUM_DATABASE` to the application database URL. Accounts still use their own SQLite file. Keep both stores when backing up or restoring. Re-registering the same username in a new account store does not recover membership. Restarting requires signing in again, but does not clear invitations, issues or history.

**From alpha.22 to alpha.23.** Browser login does not convert accounts or move data between databases. To keep a PostgreSQL inbox, retain its endpoint and key labels. Stop old writers, back up the database, then inspect the updated executable with [native migration status and check](native.html#migrations) before restarting. Starting a new SQLite directory creates a separate inbox, not a copy of your PostgreSQL workspaces.

**From alpha.21 to alpha.22.** Native Triage uses the existing schema; it does not rename accounts or grant machine keys access to older workspaces. Back up your stores, retain the hosted login for existing members and follow the [native invitation flow](#native) for any machine that should join them. Do not point Triage at an application database belonging to a different starter.

**From alpha.20 to alpha.21.** The title filter needs no new table or migration. Back up both stores, build the new inbox and run `./hum migrate --check` against the existing application database. Expect zero pending steps for an unmodified alpha.20 inbox. After switching hosts, sign in as a member, filter a known issue by title and assignment, then open its discussion. You can switch back to alpha.20 on the same schema without losing comments added in alpha.21. Clear the title filter first: alpha.20 does not accept `q` in an inbox URL.

**From alpha.19 to alpha.20 or alpha.21.** The `issue-comments` migration adds `triage_comments`, keyed by workspace, issue and comment number. Existing issues start with an empty discussion. The migration does not rewrite revisions, membership, audit entries or billing data. The old binary will reject the extended migration history on startup or recovery, so do not overlap the two versions.

1. Build the updated project with `./hum build`. Stop all old hosts. Back up the application and account stores together. If you moved the project, point `HUM_DATABASE` at the original application database, not a new file under the new checkout.
2. From the updated project, run `./hum migrate --status`. An unmodified, current alpha.19 inbox should show only `issue-comments` pending. Stop if earlier steps are pending or the history does not match. The [inspection commands](sql.html#migrations) do not change the database.
3. Run `./hum migrate`, then `./hum migrate --check`. Expect zero pending steps. Start the new host with the original account store. Sign in as an existing member, open a known issue and check its activity before posting a comment.

To return to the old binary after migrating, restore a compatible backup first. Restoring the pre-upgrade backup discards later writes. Do not remove entries from the migration ledger.

The Rattle package comprises `src/main.rt` (routes, authorization and schema), `src/billing.rt` (subscriptions, issue metering and payment transactions), `src/pages.rt` (HTML) and `app.css`. From a generated **hosted** Triage project, run `./hum build` followed by `node --test tests/triage.test.mjs` for isolation, discussion paging, delegation, subscription limits, replay protection, additive upgrades, rollback and restart coverage. Set `HUM_TEST_TRIAGE` only to a **separate empty disposable PostgreSQL database** for the optional concurrent-writer test. From the framework checkout, build with `./hum build examples/triage`. With Chromium installed for Playwright, run `node --test tests/triage-browser.test.mjs` for two-account signup, admin handoff, issue discussion, cancellation, paid Team activation and payment reconciliation with JavaScript disabled.
