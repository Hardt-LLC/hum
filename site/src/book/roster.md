# Roster: organization access reviews

Run a private service directory. Two teams can use the same database without seeing each other’s services. Each grant, review, revocation and contact edit leaves an audit entry. The HTML forms and JSON routes call the same Rattle handlers.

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

## Review a teammate’s access {#review}

1. As director, create an organization named **Field Office**. The creator is its permanent owner. The analyst’s directory is still empty.
2. As analyst, copy the **account ID** from the account card. It starts with `acct_`. This is a shareable identifier, not the sign-in key. Verify who sent it before granting access.
3. As director, open **Members** and add the account. A reviewer can inspect members, services and history, but cannot change them. Change the role to editor.
4. As analyst, reload the directory, open Field Office and register a service with a support contact. An editor can maintain services but cannot invite or revoke other members.
5. As director, record an access review. A later role change clears the review. Revoke the membership, then reload the service as analyst. The same address now returns `404`. Check **Audit** as director: the service and its history remain.

A grant stores a syntactically valid account ID; it does not query an external identity directory. For this reason a mistyped ID can be recorded without anyone being able to sign in as that member. Revoke the incorrect grant and add the right one. Never remove the only owner’s credential. There is no owner transfer or administrator bypass.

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
rev=$(owner --json "{\"account\":\"$account\"}" "$url" | jq -er .revision)
owner --json "{\"role\":\"editor\",\"revision\":$rev}" "$url/$account/role"
member --json '{"name":"Intake","contact":"Service desk"}' "$base/$org/services"
owner "$base/$org/audit"
```

Use `GET /api/orgs/:org/members` for the current membership revisions. POST `{"revision":N}` with the observed number to `/api/orgs/:org/members/:member/review` or `/revoke`. A successful revocation has no body (`204`). Reusing an obsolete revision returns `409`, including after a member is added back. Refresh the record rather than blindly retrying. Lists return up to 12 entries; pass `next_before` as `before` until it is null. Run `../hum openapi` inside `roster` for the complete contract.

## Keep authorization inside the transaction {#isolation}

The native listener supplies `req.subject()`. Roster adds the `acct_` prefix for public IDs. It never takes an actor or permission from the submitted body. A native `ops` grant permits gateway metrics, not access to an organization.

Each request looks up the organization through the caller’s membership. A nonmember and a missing organization both get `404`. An existing member without the required role gets `403`. A service lookup uses **both** the organization ID and the local service number. Do not remove the organization predicate even when a form already came from the right page.

Writes also advance the organization’s revision conditionally. The membership check, record change and audit insert share one transaction. Two edits against one revision cannot both win. This favors consistent reviews over high write concurrency within a single organization. The log is application history, not tamper-proof storage against a database administrator.

Stop listeners before [rotating a credential](native.html#accounts). Back up the complete private key directory, including `.owner` bindings, separately from the [database snapshot](platform.html#backup). Rotation preserves membership; deleting and recreating a username does not. Restore the matching identity files when rehearsing recovery.
