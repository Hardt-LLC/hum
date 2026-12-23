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

## Upgrade an existing directory from alpha.27 {#upgrade}

Keep the old bundle until you have verified the upgrade. Stop the gateway, listeners and any separate database driver. From the **old** `roster` directory, [back up SQLite](platform.html#backup) or take a PostgreSQL backup with the database’s own tools. Save the entire private key directory separately, including `.owner` bindings. Do not create new accounts for existing users.

From the **new** `roster` directory, keep `HUM_NATIVE_KEYS` and your database setting pointed at the original absolute paths. Run `../hum migrate --plan` before starting a listener. A fully migrated alpha.27 directory has 11 applied steps and two pending: `service-accounts` and `active-service-accounts`. If upgrading directly from alpha.26, expect eight applied and five pending, starting with `invitations`, `sent-invitations` and `received-invitations`. If the plan differs, check the database and bundle before proceeding. Check `../hum account list "$HUM_NATIVE_KEYS"`: `machine-only` is now reserved. Resolve any existing use of that role before restarting; do not give it to a human account.

```sh
../hum migrate && ../hum migrate --check
```

Expect 13 applied steps and none pending. Restart with the new bundle. Check an existing member’s account ID, organizations and audit history before accepting new writes. The service account register starts empty; existing memberships and invitations do not change.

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

## Give a machine access to services {#service-accounts}

Use a separate identity for each organization and integration. An operator provisions the credential offline; the organization owner decides what it may do. Neither can grant machine access alone. Do not repurpose a human account, add `machine-only` to an existing member, or later remove the reserved role to use a bot as a person. Keep service accounts out of browser gateway mappings. Give the machine only the raw bearer credential, through your usual secret store, and the intended organization's service API URL.

**1. Provision.** Stop the gateway and every listener that reads the key file. From the bundle root, using the same private absolute `HUM_NATIVE_KEYS` path as above:

```sh
umask 077
./hum account add directory-sync "$HUM_NATIVE_KEYS" --roles machine-only > directory-keys/directory-sync
bot_id="acct_$(./hum account id directory-sync "$HUM_NATIVE_KEYS")"
printf '%s\n' "$bot_id"
```

Restart the listeners and gateway. Give the verified public `acct_…` ID to the intended owner before sharing it more broadly. The first grant binds the identity permanently to that organization, even after revocation. Roster cannot look up the offline username or validate the operator's choice of role when the owner submits the ID. A matching ID without `machine-only` receives **no machine rights**; a `machine-only` identity without a grant receives **no organization rights**. An incorrect binding cannot be transferred: revoke it and provision a fresh identity for the intended tenant.

**2. Grant and review.** Open the intended organization → **Service accounts**, paste the public ID and choose **Grant service access**. The default, **Read services**, allows list and detail reads only. **Read and write services** also allows registering a service and editing its name or contact at its observed revision. Neither scope permits organization creation, invitations, members, access totals, audit history or any HTML register. Native browser login and derived bearer sessions are not available for `machine-only` accounts. Use a trusted native API listener (loopback, a private tunnel or a secured TLS endpoint), not the human gateway. Never put the raw key in a URL, JSON, form, audit note or service description.

The owner may instead use the JSON API. With the `owner` helper, `$base` and `$org` from the preceding example and the public `$bot_id` from provisioning:

```sh
grants="$base/$org/service-accounts"
rev=$(owner --json "{\"account\":\"$bot_id\",\"scope\":\"read\"}" "$grants" | jq -er .revision)
owner "$grants"                         # service_accounts, next_before
awk '{print "Authorization: Bearer " $1}' directory-keys/directory-sync > directory-keys/directory-sync.header
curl -fsS -H @directory-keys/directory-sync.header "$base/$org/services"
rev=$(owner --json "{\"scope\":\"write\",\"revision\":$rev}" "$grants/$bot_id/scope" | jq -er .revision)
owner --json "{\"revision\":$rev}" "$grants/$bot_id/revoke"   # 204, no body
```

Under **Change directory access**, choose **Allow service writes** or **Make read-only**. A stale update or revoke returns `409`; refresh before deciding again. **Remove this grant → Revoke service access** permanently stops reads and writes for that public ID. Replaying the original grant returns `409`, even in the original organization. Restoring access requires a newly provisioned identity with a different public ID and a new owner grant. The owner can review grants, scope changes and revocations in **Audit log**. Service edits are attributed to the machine's public account ID, not its credential. No service client can read the audit log.

**3. Rotate an active key or retire an identity.** For routine rotation of an **active** grant, stop every listener and gateway, back up the key directory including `.owner` files, and run `./hum account rotate directory-sync "$HUM_NATIVE_KEYS" > directory-keys/directory-sync` with `umask 077`. Rotation preserves the public ID and `machine-only` role. Replace private header files or secret-store values and restart the listeners and gateway. Verify the new credential works only for the intended scope and the old credential returns `401`. Rotation does **not** undo revocation. To retire a key or respond to suspected exposure, revoke the grant immediately, stop the listeners and gateway, run `./hum account remove directory-sync "$HUM_NATIVE_KEYS"`, remove stale client credentials, then restart. If the integration must continue, provision a fresh identity and grant its new ID the minimum scope. Removing and re-adding the username creates a new ID; it does not inherit the old grant.

## Keep authorization inside the transaction {#isolation}

Only the owner sees sent, canceled and declined invitations in the audit log. Members can see accepted invitations because they grant access. Gaps in the revision numbers of a member’s audit feed are normal.

The native listener supplies `req.subject()`. Roster adds the `acct_` prefix for public IDs. It never takes an actor or permission from the submitted body. A native `ops` grant permits gateway metrics, not access to an organization.

For people, organization routes look up the organization through the caller’s membership. A nonmember and a missing organization both get `404`. An existing member without the required role gets `403`. Machine service calls instead check the active service grant for **both** the organization and the authenticated subject; they never fall back to a membership. A service lookup also uses both the organization ID and the local service number. A recipient need not be a member to see an invitation: the inbox filters on the signed-in account, and each decision checks that account, the organization and the invitation revision. It does not authorize reading the organization itself.

Writes also advance the organization’s revision conditionally. The membership check, record change and audit insert share one transaction. Two edits against one revision cannot both win. This favors consistent reviews over high write concurrency within a single organization. The log is application history, not tamper-proof storage against a database administrator.

Stop listeners before [rotating a credential](native.html#accounts). Back up the complete private key directory, including `.owner` bindings, separately from the [database snapshot](platform.html#backup). Rotation preserves membership; deleting and recreating a username does not. Restore the matching identity files when rehearsing recovery.
