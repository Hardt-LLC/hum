# Triage

Triage is a team SaaS starter with password signup, private workspaces and a shared issue inbox. Each workspace is a separate team: it has one owner, its own seat budget, delegated admins and an access log. The HTML and JSON routes use the same permissions and database. Signup, administration and issue handoff all work with JavaScript disabled.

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
`GET /api/workspaces/:team/issues`
: Returns `issues` and `next_before`. Filter by `status` (`all`, `open`, `active` or `closed`) and `scope` (`all`, `mine` or `unassigned`). Both filters are optional.
`POST /api/workspaces/:team/issues`
: Send `title` (one line, 1–100 characters) and `details` (1–1,600 characters). Returns the new issue.
`GET /api/workspaces/:team/issues/:issue`
: Returns `issue`, the latest page of `activity` and `next_before`.
`PATCH /api/workspaces/:team/issues/:issue`
: Send `title`, `details`, `status`, `assignee` and the integer `revision` you read. Set `assignee` to an active member’s full ID or `""` to clear it. Returns the saved issue with `null` for an unassigned issue.

For workspace, issue and activity lists, pass `before` equal to the previous response’s `next_before` to read the next page. A null cursor means there are no more results. For an issue detail request, `before` pages through activity revisions, not older copies of the issue body. The activity log is not a full text-version archive.

Text limits count Unicode scalar values after trimming surrounding whitespace. Issue details store each line break as LF, whether sent as LF, CRLF or CR. Tabs are allowed in details; other control characters are not. Use the full account ID in the directory to distinguish teammates who have the same username.

The client cannot choose a reporter or audit actor, or submit a role when accepting an invitation. Unknown write fields fail validation. Stale revisions, a full workspace or an ineligible role change return `409`. Nonmembers receive `404` on workspace data routes even if they know a valid URL. A signed-in member who attempts an administrative action receives `403`; so does a delegated admin who attempts an owner-only action.

## Persistence and tests {#persistence}

The starter uses `.hum/data/app.sqlite` by default. To run the example directly from the checkout, use `HUM_DATABASE=.hum/data/triage.sqlite HUM_ACCOUNTS=.hum/data/triage-accounts.sqlite ./hum dev examples/triage`. Use an empty application database, not a database from another example. For [PostgreSQL](postgres.html), set `HUM_DATABASE` to the application database URL. Accounts still use their own SQLite file. Keep both stores when backing up or restoring. Re-registering the same username in a new account store does not recover membership. Restarting requires signing in again, but does not clear invitations, issues or history.

The Rattle package comprises `src/main.rt` (routes, authorization, schema and transactions), `src/pages.rt` (HTML) and `app.css`. From a generated project, run `./hum build` followed by `node --test tests/triage.test.mjs` for isolation, delegation, seats, rollback and restart coverage. Set `HUM_TEST_TRIAGE` only to a **separate empty disposable PostgreSQL database** for the optional concurrent-writer test. From the framework checkout, build with `./hum build examples/triage`. With Chromium installed for Playwright, run `node --test tests/triage-browser.test.mjs` for the real two-account signup, admin handoff, revocation and issue workflow with JavaScript disabled.
