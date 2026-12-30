# Team inbox

Use a sample workspace to report an issue, hand it to a teammate and check a change your coding agent makes.

## Open a disposable preview {#preview}

Triage is Hum’s team inbox starter. [Install Hum](deployment.html#install) and run `hum new --triage inbox`. Run `cd inbox` and `hum dev`, or ask your coding agent to run `./hum preview` in the new folder. The native preview checks access and rollback with a separate SQLite driver, then prints a random `http://hum-PORT.localhost:PORT` sign-up link. The forms work without JavaScript. If using the [native starter archive](../hum-native-triage.tar.gz), [verify it before unpacking](deployment.html#verify). If a check fails, fix the cause; do not disable sign-in or use an old build.

Open the printed link and choose **Create an account**. Use a throwaway username and password. **Your workspaces** starts empty: the checks use their own workspaces, not yours. Anyone on this computer can create a test account, but that does not admit them to your team.

The preview does not use your configured accounts or database. Stop it with `Ctrl+C`: the accounts, workspaces, invitations and issues from this run are discarded. Your project edits stay on disk. For a local inbox that survives a restart, use [native keys and persistent storage](#native), or the [hosted setup](#start) for persistent local registration.

## Report and assign an issue {#workflow}

1. On **Your workspaces**, enter `Support desk` under **Create a workspace** and choose **Create workspace**. You own this workspace. Its empty inbox says **The inbox is clear**.
2. Under **Report an issue**, enter `Receipt missing` as the title and `The download opens a blank PDF.` as the details. Choose **Create issue**. The first issue is number 1, **Incoming**, with no assignee. Another workspace can have its own issue 1.
3. Open the issue. Under **Assigned to**, select your account, or an [accepted teammate](#team). Change **Status** to **In progress** and choose **Save changes**. **Activity history** shows who made the change. Mark it **Resolved** when done; to reopen it, choose **Incoming**.

To find your work, select **Assigned to me** and **Apply filters**. Search by title, not by details or comments. You can share the filtered URL with a teammate: it shows their assignments, not yours, and grants no access. Search text is in the URL; keep secrets out of it.

If someone saves first, your stale form shows a conflict instead of overwriting their work. Copy your unsaved text, open the latest issue and reconcile the two edits.

## Try the same link from another team {#compare}

In the [one-minute demo](../index.html#demo), Avery resolves a leaky tap in Repairs. Riley belongs to Print shop and has no invitation to Repairs. Here’s how to repeat the check on your computer:

1. In the first browser profile, open an issue, mark it **Resolved** and choose **Save changes**. Reload it and copy the issue URL.
2. On the same computer, open the preview sign-up link in a separate browser profile. Create another throwaway account and its own workspace. Don’t invite it to the first workspace.
3. Open the copied URL in the second profile. Expect **Not found**, without the issue title or details. The first profile should still show the resolved issue.

If the second account can see the issue, stop the preview. Ask the agent to fix access and repeat the check. This exercise tests one read. Ask what the preview tested for edits, too. You can [share the step that confused you](https://github.com/Hardt-LLC/hum/issues/74) without posting links, screenshots or account details.

## Leave a handoff note {#discussion}

On the issue, open **Team discussion**. Under **Your comment**, enter `Reproduced with the sample receipt.` and choose **Post comment**. Accepted teammates can see your note and its author, even after the issue is resolved. A comment does not change the issue revision or use another issue unit.

Comments are plain text, up to 500 characters. Once posted, they cannot be edited or deleted in the starter; post a correction instead. On a conflict, **Review latest with draft** keeps your text without posting it. If the connection drops, check the thread before submitting again.

## Invite a sample teammate {#team}

1. Open the preview link in a **separate browser profile** and create a second throwaway account. Copy **Your account ID** from **Your workspaces**. Share the full ID with the owner, not the username, password or key.
2. In the owner’s profile, open **Workspace admin**. Under **Invite a teammate**, paste the ID and choose **Send invitation**. There is no invitation email.
3. In the teammate’s profile, reload **Workspaces**. The invitation is visible but the inbox is not. Choose **Accept invitation**, then open `Support desk`. In the owner’s profile, assign the receipt issue to this teammate. Have the teammate filter by **Assigned to me** and post a handoff note.

Each workspace has 24 seats including the owner. A pending invite reserves a seat, and only its named account can accept. Cancel an unused invitation to free its seat.

## Decide who can change what {#admin}

- **Member:** Can view the team directory, report and edit issues, assign work and post comments. Cannot see pending invites, administrative activity or payment history.
- **Delegated admin:** Can also invite people, cancel invites, remove unassigned ordinary members and review administrative activity and billing. Cannot change roles, plans or payments.
- **Owner:** Can also change billing and grant or revoke admin access under **People and permissions**. The owner cannot be demoted or removed.

To remove someone, reassign or clear all their issues, including resolved ones. If they are an admin, the owner must first choose **Revoke admin access**. **Remove member** and **Confirm removal** end access and free the seat; earlier comments and activity remain. Use **Administrative activity** to see who changed access. Roles apply to one workspace only.

## Ask for a change and check access {#access}

Tell your agent what each person should see or be able to change. For example: “Add a monthly issue report. Let teammates read it, but let only the owner download it. Show me both links as the owner and as a member. Check that neither link opens from another team.” Use two sample inboxes, each with issue 1, so you can spot a report or edit that uses the wrong team’s records.

**New workspace routes are owner-only** unless explicitly shared. Delegated admins are not owners. Adding a staff note to an existing shared page doesn’t make it private.

Ask your agent: “Use a made-up staff note like `hum-private-review42`. Run `hum test changed --json`. Stop if access grew or private data reached a teammate. Tell me which action and role were affected without quoting the data. Don’t approve changes for me.”

In the native inbox, Hum tests the running app with temporary accounts, then compares custom routes with your approval. Without approval, only the owner may use them. If a report meant for owners and delegated admins also opens for a member, `access_expanded` names the route and the newly allowed role. Changing the app and its test expectations together won’t pass this check. Narrower access passes and is listed under `accessChanges`.

**What did the member receive?** Even an approved route can send too much. Native checks flag email addresses, common staff note fields such as `staffNote`, and values marked `hum-private-` in sampled member responses and denials. This includes nested JSON, HTML, text and redirects, even after a save. Use account IDs instead of addresses. Check other views and downloads separately: these tests don’t inspect live traffic or recognize every private value.

## Builder reference: check a new page or API {#preview-reads}

Keep the root membership guard and [workspace row scope](sql.html#row-scope). In `app/src/main.rt`, use `:team` for new routes and keep record and revision checks in place. To share one route, add its exact method and registered pattern to `workspace_access`: `Access::Member` for accepted teammates, `Access::Manager` for the owner and delegated admins. HEAD follows GET. A grant for one page does not grant its API, download or writes. If the [source audit](index.html#audit) stops a preview before it builds, `./hum audit --json` locates the finding.

In `app/preview.json`, record each approved exception separately under `access`. Use `member` for all accepted members or `manager` for owners and delegated admins. This tells the check what to expect; it grants nothing. Omit owner-only routes. Only exact methods and patterns for new routes are accepted. A denied team member must receive `403` without changing any data.

**Approve sharing outside the project.** On native Triage, the owner or a trusted CI administrator sets `HUM_APPROVED_ACCESS` separately. It is a JSON object of exact custom method and route pairs with the widest approved audience: `owner`, `manager` or `member`. Omitted routes are owner-only. Do not copy the agent’s output into it. For example, if the owner approves monthly reports for all members, the owner can run:

```sh
HUM_APPROVED_ACCESS='{"GET /api/workspaces/:team/reports/:month":"member"}' hum test changed --json
```

Keep the same approvals for `hum preview --check`, `./hum pack` and `./hum release`. New native `--ci` projects read the GitHub Actions variable of that name. Protect the workflow and variable from unreviewed edits. Remove retired entries after review. Require `ok: true`, `accessReview: within_policy` and `privacyReview: sampled`. A `private_email` or `private_note` finding means the response must change, not the route approval. `privacy_unchecked` means Hum couldn’t inspect the response.

Preview supplies `:team` and `:issue`. For the monthly report, give it an extra `:month` sample and its expected audience:

```json
{
  "access": {"GET /api/workspaces/:team/reports/:month": "member"},
  "/api/workspaces/:team/reports/:month": {"month": "2026-01"}
}
```

Use the exact registered pattern and only the extra parameter names. Values are strings of 1–128 ASCII letters, digits, underscores, hyphens or periods; no leading period. Use a regular JSON file of at most 64 KiB, with no secrets or real identifiers. Remove obsolete samples. Each owner must reach the intended route and get `200` in their own workspace; nonmembers get `404`.

## Builder reference: check an edit or deletion {#preview-writes}

For every new POST, PUT, PATCH or DELETE, add a sample to the same `app/preview.json`. These examples fit a custom resolve action and a custom delete action; the starter itself does not offer comment deletion. Each test workspace starts with issue 1 at revision 1 and comment 1.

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

- Use the uppercase method, one space and the exact pattern. Use `{}` for an empty request; use `params` only for extra path values. Do not replace the built-in samples or supply team IDs, issue IDs, credentials, headers, URLs or expected statuses.
- Use either `form` with string values or `json` with flat strings, safe integers, booleans or null. A successful example must change rows in the owner’s workspace only. Return `200`, `201` or `204`, or `303` for a non-API page.
- The check expects signed-out requests to get `401` and nonmembers, pending invitees and removed members to get `404` without writing. Invitation acceptance has its own check. Unscoped changes, changes to another workspace or no change on success fail the trial. Keep each sample table to 256 rows or fewer; scheduled job routers are not supported.

Use invented values. Hum rejects common credential names and formats but cannot recognize every secret. Preview rolls back database trials, **not** email, charges or other external effects. Do not connect live integrations. A passing sample does not prove the right issue changed within the team or that deployment is safe. Check the intended record and one that should be untouched.

## Keep an inbox with hosted accounts {#start}

Choose the hosted starter if people should register their own accounts. From a Hum checkout, generate a project with `./hum new --hosted --triage ../team-inbox`. In that generated project, or in the unpacked hosted starter, run:

```sh
HUM_ACCOUNTS=.hum/data/accounts.sqlite ./hum dev
```

Open `http://hum-4317.localhost:4317/` and register. Use that dedicated hostname. This is a new inbox, not a copy of your preview. Anyone admitted by the host can register, so keep the service private. Without an authentication source Triage shows setup instructions, not an anonymous inbox. See [identity and accounts](identity.html) for other sign-in options.

## Use provisioned keys with the native API {#native}

For an inbox that survives restarts without Node, provision a native key for each client. Unlike the throwaway preview, this mode does not offer open registration. From a checkout, run `./hum new --triage ../team-inbox`, then enter the generated project. For a new persistent [SQLite inbox](native.html#sqlite), run these commands on the trusted host:
```sh
private=$(mktemp -d "$HOME/triage-private.XXXXXXXX")
keys="$private/native.keys"
(umask 077; for user in operator responder; do
  printf '%s - ' "$user"; openssl rand -hex 32
done > "$keys")
mkdir -m 700 "$private/db"
HUM_NATIVE_KEYS="$keys" HUM_NATIVE_SQLITE="$private/db" ./hum dev
```

Keep the directory for restarts. Give each client only its own key. In bearer-only mode, `GET http://127.0.0.1:4317/api/workspaces` must return `401` without a key; send the bearer header as in the [key-file guide](native.html#keys) to see your account ID. Keep the listener on loopback: it has no incoming TLS. Never put keys in URLs, browser storage, source or chat. Restart after changing the key file.

A key labeled `responder` signs in as `native:responder`. Reusing a label gives the new key the same identity. Neither a matching hosted username nor a key role grants workspace access: a manager must invite the new ID and its holder must accept. Native and hosted key files are not interchangeable.

To use [local PostgreSQL](native.html#postgres) instead, set `HUM_NATIVE_PG_SOCKET` instead of `HUM_NATIVE_SQLITE`; give only PostgreSQL and Triage access to the socket volume. Use the [verified TLS connector](postgres.html#native-tls) for a remote database. For a [native release image](native.html#image), run `./hum release app hum-triage:native`. The image does not contain keys or a database; with socket PostgreSQL, mount the private key file at `/run/secrets/hum_native_keys` and the socket volume at `/pg` read-only and pass `2 --keys --postgres`. Publish to loopback only on a trusted, isolated Docker network.

## Sign in to native Triage in a browser {#native-login}

On a trusted loopback host with no untrusted services on other ports, stop the bearer-only listener. In the same shell, run:

```sh
HUM_NATIVE_SQLITE="$private/db" HUM_NATIVE_KEYS="$keys" \
  HUM_NATIVE_SESSION_TTL=300 HUM_NATIVE_LOGIN=1 ./hum dev
```

Open `http://127.0.0.1:4317/_hum/native/login` and enter your own provisioned key. This opens a [native browser session](native.html#login), not account registration. **Sign out** ends it. Use a separate profile and different key label to try an invitation. If keeping a PostgreSQL inbox, use its original socket setting instead; a new SQLite directory does not copy or synchronize records.

## Back up or upgrade an existing inbox {#persistence}

Hosted Triage uses `.hum/data/app.sqlite` by default, or the application database set by `HUM_DATABASE`. Back it up **together with the account store**, even when the app uses PostgreSQL. Re-registering a username in a new account store does not recover memberships. For native Triage retain the database and the original key labels for the same people. Do not point Triage at another starter’s database.

Before upgrading, stop all old writers, including app replicas, and back up. Build the updated app and inspect `./hum migrate --status` against the original database. Stop on a history mismatch. Apply the expected migrations with `./hum migrate`, then run `./hum migrate --check` for zero pending steps before restarting. See [hosted migrations](sql.html#migrations) or [native migrations](native.html#migrations). Do not mix old and new writers or remove ledger entries. Returning to an incompatible binary requires restoring a compatible backup, discarding later writes.

An unmodified alpha.19 inbox moving to alpha.20 needs `issue-comments`; existing issues then have empty discussions. Alpha.20 to alpha.21 has no schema change. Alpha.22 native keys do not replace hosted identities; alpha.23 native browser login does not migrate PostgreSQL data. When upgrading an older inbox to metered billing, use its original date convention and time zone to normalize non-ISO opening timestamps before migration. Existing workspaces receive Legacy capacity; once changed, Legacy cannot be reselected.

## Set the issue allowance {#billing}

In **Workspace billing**, the owner can change the subscription; delegated admins can inspect it. Starter allows 20 new issues per database calendar month, Team 200. Members see the allowance in their inbox, not payment details. Edits, comments and rejected submissions consume no units.

Choose **Canceled** and **Save subscription** to pause new reports without closing existing issues. Set it back to **Active** to resume. Neither a plan change nor a pause resets this month’s usage or changes the 24-seat limit. You cannot downgrade below what the team has already used.

## Record a payment made elsewhere {#ledger}

Triage keeps a ledger; it does not charge a card, issue a refund or verify a payment. Use invented references only in a disposable workspace. In a real inbox, record only completed provider actions. Never enter card details or secrets.

For example, record an authorization for `1000` USD cents with reference `auth-84`. Record a capture of `700` against `auth-84` with a new reference `cap-84-1`, then a refund of `200` with another new reference. **History for** that authorization now shows 300 cents still available to capture and 500 available to refund. None of these entries changes the plan.

Use a unique reference for each event in a workspace: 1–64 ASCII letters, digits, hyphens, underscores or periods, case-sensitive. If the reply is lost, read the history before retrying. Do not invent a second reference for one transaction.

## Record a paid Team upgrade {#activate-team}

The starter includes a one-time example price of 2,500 USD cents, not recurring billing. On Starter, the owner can record an authorization such as `team-order-84` for `2500`. Under **Paid Team activation**, enter that authorization and a new capture reference such as `team-cap-84`. Choose **Record capture and activate Team**.

You should see **active** Team, the same usage out of 200 and a capture in the authorization’s history. The capture and plan change succeed or fail together. On a stale form, used reference or insufficient authorization, reload the history. If the capture was already recorded separately, change the plan manually rather than recording it again. A later refund does not downgrade Team.

## Protected JSON API {#api}

Use a signed-in hosted client, a [release proxy](deployment.html#release), or a provisioned [native key](#native). For a separate hosted API using [bearer keys](state.html#keys) instead of local accounts, stop the server, run `./hum key operator .hum/data/triage.keys` and save the key privately. Start `HUM_KEYS=.hum/data/triage.keys HUM_DATABASE=.hum/data/key-inbox.sqlite ./hum serve`. Send credentials in the authorization header, never in the URL.

**Directory and membership.** `GET /api/workspaces` returns your full account ID, workspaces and invites. `POST /api/workspaces` accepts a `name` of 1–64 characters and returns the workspace you own. The paths below are relative to `/api/workspaces/:team`; replace `:team` with the returned ID and `:issue` with a number from that workspace.

- `GET /members` lists accepted teammates; owners and admins also see pending invitations. `GET /admin` returns seats, roles and recent administrative activity for owners and admins.
- `POST /invites`, `/cancel` and `/remove` take the full `account` ID and require owner or admin access. `POST /accept` takes `{}` from the invited account. Only the owner can `POST /grant` or `/revoke` with an `account` ID.

**Issues and discussion.** Use `before` equal to the response’s `next_before` for the next page of a list; `null` means the end. Retain the same filters when paging.

- `GET /issues` lists issues and usage. Combine `status` (`all`, `open`, `active`, `closed`), `scope` (`all`, `mine`, `unassigned`) and `q` (URL-encoded literal title substring, up to 80 characters).
- `POST /issues` takes a one-line `title` (1–100 characters) and `details` (1–1,600). `GET /issues/:issue` returns the issue and its recent activity, not previous versions of the text.
- `PATCH /issues/:issue` takes `title`, `details`, `status`, `assignee` and the integer `revision` you read. Use an accepted member’s full ID or `""` to clear the assignment.
- `GET /issues/:issue/comments` returns a page of comments, newest first. `POST /issues/:issue/comments` takes only a `body` of 1–500 characters; it returns the stored comment with `201`. No issue revision is required.

**Billing.** `GET /billing` returns plan, status, usage, billing revision and history for an owner or admin. Filter by `payment` for one authorization. All billing writes below are owner-only POSTs, take the current billing `revision` and return `204` on success. Read billing again for the next revision.

- `/billing/subscription`: send `plan` (`starter`, `team`, or `legacy` only to retain it) and `status` (`active` or `canceled`).
- `/billing/authorize`: send `reference` and `cents` (1–2,147,483,647 whole USD cents).
- `/billing/settle`: send `payment` (original authorization), `kind` (`capture` or `refund`), a new `reference` and positive integer `cents`.
- `/billing/activate`: send `payment` and a new capture `reference` for the fixed Starter-to-Team upgrade, not a plan or amount.

The server supplies the actor. Do not send a reporter, role or unknown fields. Text limits count Unicode scalar values after trimming. A nonmember gets `404` for workspace data; an accepted member without the required role gets `403`. On `409`, reload the issue, seats or billing state before retrying. [Private JSON field filtering](http.html#private-fields) is not a substitute for checking the actual responses that members receive.
