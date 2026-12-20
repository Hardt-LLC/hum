# Triage

Triage is a shared issue inbox for a small team. Report a problem, assign it to a teammate and record its resolution. The HTML and JSON routes run the same Rattle application against the same database. All browser workflows use links and native forms, including signup, invitations and conflict recovery.

## Open your first workspace {#start}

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
2. In the owner’s profile open **Team directory**. Paste the ID under **Invite a teammate** and choose **Send invitation**. This creates a pending invitation inside Triage; it does not send email. The ID must match the intended account exactly. For local accounts it includes an immutable identifier as well as the username.
3. Back in the second profile reload **Workspaces** and choose **Accept invitation**. Until acceptance this person sees the invitation but cannot open the inbox, roster or issues. An invitation URL alone grants no access.

Each workspace has one **owner** and up to 23 other seats. An invitation reserves one seat. Owners can cancel pending invitations and remove members; members can create, assign and edit issues but cannot invite or remove anyone. Before removing a member, clear or reassign all issues assigned to them, including resolved ones. Removal does not erase their reports or activity. Workspace roles are independent: owning a second workspace gives no extra rights in this one.

## Work the inbox {#workflow}

The newest issue numbers come first. **Status** filters Incoming, In progress or Resolved. **Assignment** filters everyone, issues assigned to you or unassigned issues. The inbox shows up to twelve issues per page. **Older issues** retains both filters.

Open an issue and choose a member under **Assigned to**. Set **Status** to **In progress** and **Save changes**. The next person sees the assignee and the new revision. Mark it **Resolved** when finished, or return it to **Incoming** to reopen. Reopen a resolved issue before moving it into progress again. Each changed revision records the actor, time, resulting status and assignment in **Activity history**. Saving unchanged fields does not create activity.

To see a conflict, open the same issue in both profiles. Save in the first, then submit a different edit from the second without reloading. The second submission receives `409`, not a silent overwrite. Copy the unsaved text shown on the conflict page, open the latest issue and reconcile the changes. A failed revision or audit write commits neither change.

## Call the protected JSON API {#api}

Use a signed-in client, the [release proxy](deployment.html#release), or configure [bearer access keys](state.html#keys) **instead of** local accounts for a separate API installation. To try keys, stop the server first, run `./hum key operator .hum/data/triage.keys` and save the printed key privately. Start with `HUM_KEYS=.hum/data/triage.keys HUM_DATABASE=.hum/data/key-inbox.sqlite ./hum serve`. In Bash:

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
api "$team/issues?status=active&scope=mine"
api "$team/issues/1"
```

| Method and path | Input or response |
| --- | --- |
| `GET /api/workspaces` | Your account ID, your workspace and invitation rows, and `next_before`. |
| `POST /api/workspaces` | `name` (1–64 characters). Returns the workspace with the caller as owner. |
| `GET /api/workspaces/:team/members` | Members; only the owner also sees pending invitations. |
| `POST /api/workspaces/:team/invites` | Owner only: `account` is the intended recipient’s complete ID. |
| `POST /api/workspaces/:team/accept` | Submit `{}` as the invited account. |
| `POST /api/workspaces/:team/cancel` or `…/remove` | Owner only: `account` identifies a pending invite to cancel or an unassigned member to remove. |
| `GET /api/workspaces/:team/issues` | `issues` and `next_before`. Optional `status=all\|open\|active\|closed` and `scope=all\|mine\|unassigned`. |
| `POST /api/workspaces/:team/issues` | `title` (one line, 1–100 characters) and `details` (1–1,600). Returns the new issue. |
| `GET /api/workspaces/:team/issues/:issue` | `issue`, the latest page of `activity`, and `next_before`. |
| `PATCH /api/workspaces/:team/issues/:issue` | Send `title`, `details`, `status`, `assignee` and the integer `revision` you read. Use an active member’s full ID or `""` to clear assignment. Returns the saved issue; unassigned reads as `null`. |

For workspace, issue and activity lists, pass `before` equal to the previous response’s `next_before` to read the next page. A null cursor means there are no more results. For an issue detail request, `before` pages through activity revisions, not older copies of the issue body. The activity log is not a full text-version archive.

Text limits count Unicode scalar values after trimming surrounding whitespace. Issue details store each line break as LF, whether sent as LF, CRLF or CR. Tabs are allowed in details; other control characters are not. Use the full account ID in the directory to distinguish teammates who have the same username.

The client cannot choose a reporter, audit actor or workspace role. Unknown write fields fail validation; stale revisions return `409`. Nonmembers receive `404` on workspace data routes even if they know a valid URL. A signed-in member who attempts an owner action receives `403`.

## Persistence and tests {#persistence}

The starter uses `.hum/data/app.sqlite` by default. To run the example directly from the checkout, use `HUM_DATABASE=.hum/data/triage.sqlite HUM_ACCOUNTS=.hum/data/triage-accounts.sqlite ./hum dev examples/triage`. Use an empty application database, not a database from another example. For [PostgreSQL](postgres.html), set `HUM_DATABASE` to the application database URL. Accounts still use their own SQLite file. Keep both stores when backing up or restoring. Re-registering the same username in a new account store does not recover membership. Restarting requires signing in again, but does not clear invitations, issues or history.

The Rattle package comprises `src/main.rt` (routes, authorization, schema and transactions), `src/pages.rt` (HTML) and `app.css`. The generated `tests/triage.test.mjs` exercises tenant isolation, roles, conflicting edits, rollback and restart. After building, run `node --test tests/triage.test.mjs`. Set `HUM_TEST_TRIAGE` only to a **separate empty disposable PostgreSQL database** for the optional concurrent-writer test. The checkout also includes `tests/triage-browser.test.mjs`, which runs the two-account handoff in Chromium with JavaScript disabled.
