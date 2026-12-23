# Roster: organization access reviews

Run a private service directory. Two teams can use the same database without seeing each other’s services. An owner can grant access immediately or invite a specific account to decide whether to join. Both flows are available as HTML forms and JSON routes, and both leave an organization audit entry.

## Start a private directory {#start}

On a trusted x86-64-v3 Linux host, [verify and unpack the Linux bundle](platform.html#run). Start in `hum-linux-amd64`, not `incidents`. Use fresh directories for this exercise. Roster requires keys and its own database. Do not point it at another Hum app’s state.

```sh
umask 077
root=$(pwd -P)
mkdir -m 700 directory-keys directory-state
export HUM_NATIVE_KEYS="$root/directory-keys/keys"
export HUM_NATIVE_SQLITE="$root/directory-state"
./hum account add director "$HUM_NATIVE_KEYS" > directory-keys/director
./hum account add analyst "$HUM_NATIVE_KEYS" > directory-keys/analyst
cd roster
../hum migrate --plan
../hum migrate
../hum migrate --check
HUM_NATIVE_LOGIN=1 HUM_NATIVE_SESSION_TTL=900 ../hum serve 4317
```

Open `http://127.0.0.1:4317/_hum/native/login`. In a regular browser window, use the director’s key. In a separate private browser session, use the analyst’s key. Do not share keys, use two tabs in the same cookie jar or enter a key on another host. Login is for trusted local testing. For passwords or OpenID Connect, use the [browser gateway](platform.html#invite) instead.

For editable source, unpack the [Roster starter](../hum-native-roster.tar.gz) or run `hum new --native --roster directory`. Use [the project build instructions](native.html#project) before serving. The [Rattle source](https://github.com/Hardt-LLC/hum/tree/main/examples/roster) separates route registration and database operations from the page layouts. No JavaScript is required.

## Upgrade an existing directory from alpha.26 {#upgrade}

Keep the old bundle until you have verified the upgrade. Stop the gateway, listeners and any separate database driver. From the **old** `roster` directory, [back up SQLite](platform.html#backup) or take a PostgreSQL backup with the database’s own tools. Save the entire private key directory separately, including `.owner` bindings. Do not create new accounts for existing users.

From the **new** `roster` directory, keep `HUM_NATIVE_KEYS` and your database setting pointed at the original absolute paths. Run `../hum migrate --plan` before starting a listener. A fully migrated alpha.26 directory has eight applied steps and three pending: `invitations`, `sent-invitations` and `received-invitations`. If the plan differs, check the database and bundle before proceeding.

```sh
../hum migrate && ../hum migrate --check
```

Expect 11 applied steps and none pending. Restart with the new bundle. Check an existing member’s account ID, organizations and audit history before accepting new writes. Existing memberships do not need new invitations.

**Rollback requires a restore.** The old app rejects the upgraded migration history. Stop the new processes and restore the pre-upgrade backup into a fresh destination with the old bundle. Do not edit the ledger. Check identity bindings and revocations before reopening access. Restoring an old key directory can reactivate a revoked credential, and the snapshot does not contain writes made after the backup.

## Review a teammate’s access {#review}

1. As director, create an organization named **Field Office**. The creator is its permanent owner. The analyst’s directory is still empty.
2. As analyst, copy the **account ID** from the account card. It starts with `acct_`. This is a shareable identifier, not the sign-in key. Verify who sent it before granting access.
3. As director, open **Sent invitations**, paste the analyst’s ID and choose **Send invitation**. Field Office is not yet in the analyst’s organization index. The director can still cancel the invitation.
4. As analyst, open **Your invitations** from the account card. Check the organization name and number with the director. **Decline invitation** closes the offer without joining; the owner would have to send another. Choose **Accept invitation** to join as a reviewer. Only the invited account can respond: there is no invitation link, token or email to forward.
5. As director, open **Members** and change the analyst’s role to editor. A reviewer can read members, services and audit history but cannot change them. As analyst, register a service with a support contact. An editor can maintain services but cannot manage invitations or memberships.
6. As director, record an access review. A later role change clears the review. Revoke the membership, then reload the service as analyst. The same address now returns `404`. Check **Audit log** as director: the invitation, acceptance and revocation are recorded; the service remains.

**Direct grant or invitation?** Use **Members → Add as reviewer** when access should take effect immediately. A direct grant closes any pending invitation to that account in the same organization, so it cannot restore access after a revocation. Use **Sent invitations** when the recipient should decide first. Neither flow can give editor or owner access on entry. Only the owner can promote an existing reviewer to editor.

Both flows accept a syntactically valid account ID, not a username or a lookup in an identity directory. Verify the ID with your teammate before submitting it. If it was wrong, cancel the pending invitation or revoke the incorrect membership. Never remove the only owner’s credential. There is no owner transfer or administrator bypass.

## Exercise the JSON routes {#api}

From another terminal in the extracted bundle, use a private header file so a key does not appear in the command line. Run this independently of the browser exercise. These examples use `curl` and `jq` as clients, not server dependencies.

```sh
umask 077
base=http://127.0.0.1:4317/api/orgs
for name in director analyst; do
  awk '{print "Authorization: Bearer " $1}' "directory-keys/$name" > "directory-keys/$name.header"
done
owner() { curl -fsS -H @directory-keys/director.header "$@"; }
member() { curl -fsS -H @directory-keys/analyst.header "$@"; }
account=$(member "$base" | jq -er .account)
org=$(owner --json '{"name":"Night shift"}' "$base" | jq -er .id)
url=$base/$org/members
sent=$base/$org/invitations
inbox=http://127.0.0.1:4317/api/invitations
owner --json "{\"account\":\"$account\"}" "$sent"
# For this fresh organization, the offer is on the first page of this account's inbox.
offer=$(member "$inbox" | jq -er --argjson org "$org" '.invitations[] | select(.org_id == $org) | .revision')
rev=$(member --json "{\"revision\":$offer}" "$inbox/$org/accept" | jq -er .revision)
owner --json "{\"role\":\"editor\",\"revision\":$rev}" "$url/$account/role"
member --json '{"name":"Intake","contact":"Service desk"}' "$base/$org/services"
owner "$base/$org/audit"
```

Instead of accepting a pending offer, the recipient can run `member --json "{\"revision\":$offer}" "$inbox/$org/decline"`. The owner can list pending offers with `owner "$sent"` and cancel one with `owner --json "{\"revision\":$offer}" "$sent/$account/cancel"`. Decline and cancel return `204`. Only one decision can succeed for a given invitation. A closed or replaced invitation returns `409` to the targeted account; an account never invited by that organization gets `404`. Sending another invitation creates a new revision. To grant access directly, post `{"account":"acct_…"}` to the members collection instead of the invitations collection.

Use `GET /api/orgs/:org/members` for the current membership revisions. POST `{"revision":N}` with the observed number to `/api/orgs/:org/members/:member/review` or `/revoke`. A successful revocation has no body (`204`). Reusing an obsolete revision returns `409`, including after a member is added back. Refresh the record rather than blindly retrying. Lists return up to 12 entries; pass `next_before` as `before` until it is null. Run `../hum openapi` inside `roster` for the complete contract.

## Keep authorization inside the transaction {#isolation}

Only the owner sees sent, canceled and declined invitations in the audit log. Members can see accepted invitations because they grant access. Gaps in the revision numbers of a member’s audit feed are normal.

The native listener supplies `req.subject()`. Roster adds the `acct_` prefix for public IDs. It never takes an actor or permission from the submitted body. A native `ops` grant permits gateway metrics, not access to an organization.

Organization routes look up the organization through the caller’s membership. A nonmember and a missing organization both get `404`. An existing member without the required role gets `403`. A service lookup uses **both** the organization ID and the local service number. A recipient need not be a member to see an invitation: the inbox filters on the signed-in account, and each decision checks that account, the organization and the invitation revision. It does not authorize reading the organization itself.

Writes also advance the organization’s revision conditionally. The membership check, record change and audit insert share one transaction. Two edits against one revision cannot both win. This favors consistent reviews over high write concurrency within a single organization. The log is application history, not tamper-proof storage against a database administrator.

Stop listeners before [rotating a credential](native.html#accounts). Back up the complete private key directory, including `.owner` bindings, separately from the [database snapshot](platform.html#backup). Rotation preserves membership; deleting and recreating a username does not. Restore the matching identity files when rehearsing recovery.
