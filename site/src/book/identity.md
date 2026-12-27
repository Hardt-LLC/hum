# Identity and roles

Choose how people sign in and which roles they receive. These persistent account workflows use the hosted HTTP server.

## Choose a sign-in method {#choose}

Create a project with `hum new --hosted --fieldnotes journal` to follow this guide. For native sign-in, see [the gateway](platform.html#invite) or [private Triage previews](triage.html#preview).

A hosted Hum HTTP app can use local password accounts, administrator-issued access keys, or OpenID Connect and signed JWTs. By default, configure **one** source: `HUM_ACCOUNTS`, `HUM_KEYS` or `HUM_IDENTITY`. To offer a password and an identity provider on the same sign-in page, explicitly enable [local and provider sign-in](#combined). Provider subjects receive only the roles you map. Local accounts can use mailbox verification and password recovery without giving the app SMTP credentials.

## Local accounts with mail {#local-mail}

With only `HUM_ACCOUNTS` set, registration still takes a username and password and signs the user in immediately. There is no email requirement or password recovery. To enable both, set `HUM_MAIL_DIR` to the **absolute path of an existing private outgoing mail directory**. For example, on a development machine in the Hum repository:

```sh
install -d -m 700 "$HOME/.local/state/hum/outgoing"
HUM_ACCOUNTS=.hum/data/accounts.sqlite \
  HUM_MAIL_DIR="$HOME/.local/state/hum/outgoing" ./hum dev examples/fieldnotes
```

In a standalone Fieldnotes starter, omit `examples/fieldnotes`. Use a separate persistent SQLite file for `HUM_ACCOUNTS`, never the application database or `:memory:`. Stop the host and back up both databases **before upgrading**. The new host migrates the account file in place without changing usernames, passwords, ownership IDs or drafts. Do not expect an older binary to read the migrated file; restore the matching backup when rolling back. Local accounts do not support shared Redis sessions or MFA. Behind the release proxy, the authenticated proxy identity must match the local username, including on signup, verification and reset.

**Deliver the messages.** Hum writes complete CRLF-delimited plain-text mail (`To`, `From`, `Date`, `Message-ID`, `Subject` and body) to private `*.eml` files. It does **not** contact an SMTP server. In production run a trusted relay under the same OS identity, or a separate privileged mail service with narrowly scoped spool access. Set the envelope sender and configure an authorized sender domain, SMTP authentication, TLS and signing at the relay. The default `From` is `no-reply` at the app hostname when that is a valid mail domain; rewrite it at the relay if necessary. Never send development mail from a `.localhost` identity to the public Internet.

As a minimal handoff to an already configured local MTA, run the following as **one relay consumer**, under the spool owner. Set `HUM_MAIL_DIR` in the relay environment too. Replace the envelope sender with one your MTA accepts:

```sh
for message in "$HUM_MAIL_DIR"/*.eml; do
  [ -f "$message" ] || continue
  if /usr/sbin/sendmail -i -t -f accounts@board.example < "$message"; then
    rm -- "$message"
  fi
done
```

Schedule the relay frequently. Remove a message only after the MTA accepts it; a relay crash after acceptance can deliver a duplicate, not a second usable code. Monitor queue depth, age and relay failures. Files are published by atomic rename with mode `0600`; ignore hidden temporary files. Use a dedicated `0700` directory owned by the host UID, with trusted parent directories. Do not use a symlink, source checkout, web root, shared upload directory or publicly accessible volume. The spool must not overlap `HUM_STATIC_DIR` or `HUM_UPLOAD_DIR` in either direction, or contain the account database. A container needs a writable, persistent mount at the configured path (in the bundled setup the app runs as UID 1000). Do not mount it into the proxy or make it world-readable for delivery. Spool contents, mailboxes and backups are sensitive; never log bodies, passwords or codes.

**Use the account page.** Open `/_hum/session` on the dedicated session host (default development URL: `http://hum-4317.localhost:4317/_hum/session`). These are plain HTML forms; JavaScript is not required.

1. **New account:** choose **Create an account**, enter a username and email, then **Send email code**. No account, reservation, password or session exists from this step alone. Paste the code, enter the same username and choose your own new password on **Verify email and create account**. Only successful verification creates the account and signs you in. If the username becomes unavailable, start again with another. Usernames start with a lowercase letter and contain 3–32 lowercase letters, digits, hyphens or underscores. Passwords have 12–128 characters. Email addresses must be single, unquoted ASCII addresses at a dotted domain (254 characters maximum); Hum lowercases the domain, preserves the local part, and does not fold provider aliases. An already registered address cannot be attached to another account.
2. **Existing account without an email:** sign in normally, return to the account page and choose **Add a recovery email**. Request a code at your own address. While signed in as that account, paste the code and enter your **current password** to finish. Verification does not replace the password. Re-registering a username is not an enrollment path. Accounts without a verified email cannot reset by email. The interface does not replace an already verified mailbox; do not enroll an address you do not control long term.
3. **Forgot password:** from the signed-out page choose **Forgot password**, enter the username and send the request. The response is the same whether the account exists, has a verified mailbox or can receive mail. If eligible, only its previously verified address receives a code. Enter the username, code and **new password**, then sign in again. Reset ends **all** Hum sessions for that account; signing out one browser is not sufficient to test this. Changing the local password does not change a proxy password.

The code is for one purpose and account, valid for **15 minutes** and usable **once**. Only its hash is kept in the account database. No sensitive value goes in a URL: open the site yourself and paste the code; use **I already have a code** if you closed the original tab. Ignore messages you did not request. Wait at least a minute before requesting another code for the same purpose, username and address. A newly issued code replaces the previous one. Mail requests are capped at four per username and four per recipient per minute, with a host-wide cap of 60 per minute. When throttled or when the spool is full (1,024 entries), the acknowledgement still does not disclose account status. Check the relay and host diagnostics, wait, then request a fresh code. Use `HUM_REQUESTS_PER_MINUTE` for an additional HTTP quota. `HUM_SESSION_SECONDS` bounds the cookie lifetime (default one hour).

Set the same `HUM_ACCOUNTS` and `HUM_MAIL_DIR` on each start to keep these flows enabled. Omitting `HUM_MAIL_DIR` disables mail and restores password-only signup; existing users can still sign in with their passwords. Do not enable public registration merely to test delivery.

## Offer local and provider sign-in {#combined}

Use this mode when people can create an account on your site and other people sign in through an organization. Both enter at `/_hum/session`, but they do not share an account. Signing in with the same name or verified email by a different method never transfers drafts, roles or a recovery mailbox.

1. Set up a [local account store and private outgoing mail directory](#local-mail). Set up [one browser provider](#configure) or [named providers](#providers), register the callback, and run the [offline provider check](#check). A standalone starter needs `./hum add identity`. Use the Node HTTP host with a SQLite-capable Node version (24.16+ LTS or 26.1+).
2. Stop the host, back up your databases, then start it with `HUM_AUTH_MODE=local-oidc`, **both** source paths and your existing mail settings. For example, from the Hum repository:

```sh
HUM_AUTH_MODE=local-oidc \
  HUM_ACCOUNTS=.hum/data/accounts.sqlite \
  HUM_MAIL_DIR="$HOME/.local/state/hum/outgoing" \
  HUM_IDENTITY="$HOME/.config/hum/identity.json" ./hum dev examples/fieldnotes
```

3. Open the dedicated session hostname. **Local account** offers username and password, **Create an account** and (with mail) **Forgot password**. **Identity provider** offers a separate sign-in button. After sign-in the account page identifies the method. Choose **Sign out** before switching methods. Use the provider’s own recovery service for a provider account, not the local **Forgot password** form.

The mode requires at least one provider with `oauth`. You may omit `HUM_MAIL_DIR` for password-only signup, but then new local accounts do **not** prove mailbox ownership and cannot recover a forgotten password by mail. Do not set `HUM_KEYS`, `HUM_REDIS` or `HUM_REDIS_NAMESPACE`. Removing the mode without removing one source is an error, not a fallback. The mode is for one HTTP host, not a static export, live document or native server. Keep credential files, the SQLite database and all sidecars and backups outside published assets and uploads.

Tabs in the same browser share a sign-in attempt. If you start both methods, only the first successful sign-in opens a session. A taken local username does not cancel a pending provider login. If the provider declines the request, return to the sign-in page to try either method again.

**Ownership and roles.** A local password still opens the same immutable `local.` principal it used before. In combined mode a provider gets an `oidc.` principal derived from its exact issuer and stable subject. Renaming the button, changing the mapped username or changing a role does not change that principal. Changing the issuer or subject means a different account. Browser and API credentials for the same provider subject resolve to the same principal. Only the provider account receives the operator-mapped roles; a local account has none. A local password reset revokes local sessions only, not sessions for the matching provider name. Behind a release proxy, use the local username or mapped provider `user` as the proxy login, **not** the generated principal. The proxy name alone does not sign anyone in.

Use `req.user()` for ownership checks. In combined mode the JSON response from `GET /_hum/session` contains `user` (the same immutable principal), `username` (the display/proxy name), `method` (`local` or `oidc`) and `roles`. Never authorize on `username` or join accounts by email. A prior **provider-only** deployment used the mapped username as `req.user()`. Combined mode does not claim records created under that old ID. Before switching an existing application, audit stored ownership and plan a backed-up, explicit migration for each verified subject. Do not mass-link records by matching names or email addresses.

## Connect one issuer {#configure}

Register Hum with a provider that supports the authorization code flow with S256 PKCE and signed ID tokens. Register one **exact** redirect URI: for example `https://board.example/_hum/callback` in a release, or `http://hum-4317.localhost:4317/_hum/callback` on the default development port. Do not register a wildcard. For API access, register a resource audience distinct from the browser client ID.

In a standalone starter, run `./hum add identity` to install the identity dependencies. Put the operator JSON outside the project and static directories. Here is a release configuration allowing one account to edit the board:

```json
{
  "issuer": "https://login.example/tenant",
  "jwksUri": "https://login.example/tenant/keys",
  "algorithm": "RS256",
  "audience": "urn:board:api",
  "oauth": {
    "authorizationEndpoint": "https://login.example/tenant/authorize",
    "tokenEndpoint": "https://login.example/tenant/token",
    "clientId": "board-web",
    "clientSecretEnv": "BOARD_OIDC_SECRET",
    "redirectUri": "https://board.example/_hum/callback"
  },
  "accounts": [
    {"subject": "acct-6821", "user": "alex", "roles": ["editor"]}
  ]
}
```

Copy the issuer identifier and endpoint URLs from the provider's trusted metadata. Hum uses only the configured endpoints, not URL hints inside tokens. `algorithm` defaults to `RS256`; `PS256` and `ES256` are also supported. Use an asymmetric signing key published in the configured JWKS. Issuer identifiers, audiences, client IDs and subjects are case-sensitive.

Use the provider's stable `sub` identifier for `subject`, not a display name or email alias. Each subject maps to one distinct Hum `user`. Give read-only accounts `"roles": []`; an unmapped subject cannot sign in. Each account may have up to 16 different role names, each 1–48 ASCII letters, digits, underscores or hyphens. Provider groups, role claims, client headers, URL parameters and form fields never grant local roles.

Set `HUM_IDENTITY` to the JSON file path and, for a confidential client, supply the named secret through the host environment or your secret manager. The confidential client uses `client_secret_basic`. Omit `clientSecretEnv` for a public PKCE client. Never write client secrets, tokens or authorization codes in source, logs, URLs you share, or frontend assets. Do not configure `HUM_KEYS` and `HUM_IDENTITY` together.

## Check before deploying {#check}

Run the check with the same secret environment variables as the service. Use the public origin for a release, without a trailing slash. From your project:

```sh
./hum identity check /private/board/identity.json --origin https://board.example
```

Inside the running release container, use the bundled host directly:

```sh
node /opt/hum/host/identity.mjs check "$HUM_IDENTITY" --origin "$HUM_ORIGIN"
```

The check uses the host’s configuration parser and loads the installed identity adapters. It reports each provider’s sign-in methods, signing algorithm, number of mapped accounts and the callback to register. It never contacts the provider, exchanges tokens, or prints secrets, subject IDs or endpoint query strings. A successful check cannot confirm that the provider accepts the client secret, serves the expected keys, or has registered the callback; finish with a real sign-in. The command exits nonzero on a configuration or adapter error.

For a development config, omit both `--origin` and `oauth.redirectUri`. The check shows the callback for the default port (4317). If serving on another port, replace **both** instances of the port in the displayed development URL before registering it.

Hum requests only `openid` by default. If your provider requires additional scopes, pin the exact list under `oauth`, for example `"scopes": ["openid", "profile"]`. Specify `openid` explicitly in a custom list. Use at most 16 distinct OAuth scope tokens of 1–128 printable ASCII characters each (no spaces, double quotes or backslashes). Request only what the provider requires. Scopes never grant local roles or replace the account mapping.

## Sign in from a browser {#browser}

For development omit `oauth.redirectUri` from the JSON: Hum constructs it from its dedicated loopback session hostname, never a forwarded header. Keep the provider endpoints on HTTPS. For a local test issuer only, `"allowLoopbackHttp": true` also permits HTTP provider URLs at literal `127.0.0.1` or `[::1]`. Do not enable this option for a public deployment.

```
HUM_IDENTITY=/private/board/identity.json ./hum dev
```

Open the board and choose **Sign in with identity provider**. The same-origin form POSTs to `/_hum/session`. Choose **Continue to identity provider**. The link includes a fresh S256 PKCE challenge, state and nonce. Your browser must allow host-only cookies. The provider must return the code and state as a top-level **GET** to `/_hum/callback`; fragment responses and `form_post` are not supported.

A separate `HttpOnly; SameSite=Lax` cookie identifies the browser that started the flow. The code verifier stays on the host. A transaction expires after five minutes and cannot be redeemed twice; at most 128 transactions can be pending. The callback checks the signed ID token, issuer, client audience, nonce, expiry and account mapping before setting a new `HttpOnly; SameSite=Strict` session cookie. Follow **Continue to the app** to enter. The application sees the mapped account and its roles, not the cookie or the provider tokens.

Behind a [release proxy](deployment.html#release), set `oauth.redirectUri` to the exact HTTPS origin of the app plus `/_hum/callback`. Both cookies are `Secure` and host-prefixed. The proxy must authenticate even the return navigation and forward the **same local account ID** as the verified provider mapping. Do not disable proxy authentication for the callback. Exclude the callback query, credentials and cookies from proxy and upstream access logs.

For the bundled Caddy setup, place the release JSON at `identity.json` inside `HUM_SECRETS_DIR` and make it readable by the app’s UID 1000. For a confidential client use `"clientSecretEnv": "HUM_OIDC_CLIENT_SECRET"` and supply that variable to Compose. Install the identity adapter before building the image. After setting the [release variables](deployment.html#release), use these files together for every Compose command:

```
docker compose -f deploy/compose.yaml -f deploy/identity.yaml up -d --wait
```

The overlay mounts the configuration and gives the app a second network for outbound requests. This permits general egress, not just access to the issuer. Restrict it at your network boundary. Do not combine the overlay with `keys.yaml` or publish the app port. The base proxy still checks its own password and consumes the Authorization header.

## Offer multiple providers {#providers}

Keep the single-issuer file above for one provider; it needs no changes. To offer a choice, use a `providers` object **instead of** the single-issuer fields. Each key names a separate complete issuer configuration. For example, these two browser-only public PKCE clients may both sign in, but as different accounts:

```json
{
  "providers": {
    "staff": {
      "issuer": "https://staff.example",
      "jwksUri": "https://staff.example/keys",
      "oauth": {
        "authorizationEndpoint": "https://staff.example/authorize",
        "tokenEndpoint": "https://staff.example/token",
        "clientId": "board-staff",
        "redirectUri": "https://board.example/_hum/callback"
      },
      "accounts": [{"subject": "91245", "user": "alex-staff", "roles": ["editor"]}]
    },
    "community": {
      "issuer": "https://members.example",
      "jwksUri": "https://members.example/jwks",
      "oauth": {
        "authorizationEndpoint": "https://members.example/authorize",
        "tokenEndpoint": "https://members.example/token",
        "clientId": "board-members",
        "redirectUri": "https://board.example/_hum/callback"
      },
      "accounts": [{"subject": "91245", "user": "alex-community", "roles": []}]
    }
  }
}
```

Register the exact callback URI separately at every provider. In development omit each `redirectUri` and register the dedicated loopback callback. Named browser providers **must** return the issuer identifier as `iss` in the authorization response ([RFC 9207](https://www.rfc-editor.org/rfc/rfc9207)); look for `authorization_response_iss_parameter_supported: true` in their metadata. A provider lacking this feature can still use the original single-issuer format. Use OpenID Connect: a generic OAuth provider that issues only an access token is not supported for browser login.

Choose **Sign in with staff** or **Sign in with community**, then **Continue to identity provider**. There is no implicit first choice. The transaction remembers the choice; the callback must match that issuer as well as the browser, state and proxy identity before the host sends a code to the configured token endpoint. Normal signature, nonce, audience and account checks still apply. Starting another flow in the same browser replaces its pending flow. The 128-pending-flow limit is shared across providers.

Use 1–16 provider names of 1–32 lowercase ASCII letters, digits or hyphens, starting with a letter. Issuers must be distinct and each mapped Hum `user` must be unique **across every provider**. Equal subjects, email addresses or display names do not merge accounts or transfer roles. A confidential provider can name its own `clientSecretEnv`; pass **each** named variable to the host, adding them to your Compose environment if needed. Never share client secrets between registrations. A provider with `audience` can verify bearer tokens for its own issuer, and a provider without `oauth` has no browser button. The unverified `iss` on an API token can only select a preconfigured verifier; it never supplies a key URL or grants access.

## Call a protected API {#bearer}

Send `Authorization: Bearer` with a signed access token whose `typ` is `at+jwt`, `iss` is the configured issuer, `aud` includes the configured resource audience, and whose `sub` is mapped. `exp` is required; `nbf`, if present, is enforced. An ID token, opaque token or sender-constrained token is not a bearer credential for this API. An absent, expired or invalid credential gets `401`; there is no fallback to a user or roles named in a request.

For a JWT-only API omit the entire `oauth` object. For browser-only OIDC omit `audience`. At least one must be configured. With API authentication enabled, an empty same-origin POST to `/_hum/session` with a valid bearer token issues a session on the dedicated host. Do not combine an Authorization header with a Hum session cookie. A proxy that consumes the Authorization header for its own authentication cannot also forward it as an app bearer token; use the browser flow or configure an appropriate trusted gateway.

## Enforce a role {#authorize}

Protect the route that does the work, not just the button. Import `hum::Policy` and add requirements **before** registering a protected route inside a `group` or `scope`. Successive requirements must all pass. The gateway example protects **both** ends of a separate staff announcements channel:

```rt Gateway route registration
app.group("/staff", |staff| {
    staff.require(Policy::AnyRole(&["reader", "editor"]));
    staff.read("/events", |_, _| Response::events("staff"));
    staff.scope(|writers| {
        writers.require(Policy::Session);
        writers.require(Policy::AllRoles(&["editor", "publisher"]));
        writers.try_post("/events", |_, req| announcement(req, "staff"));
    });
});
```

A reader or editor may subscribe at `GET /staff/events`. Publishing to the same path requires a host-managed session **and** both `editor` and `publisher`. The original public `/events` and `/socket` use a different channel. For a route that only needs a signed-in principal, use `require(Policy::User)`. It accepts a verified bearer, proxy identity or session. `Policy::Session` alone rejects a bearer-only or proxy-only request. A missing user gets `401`; an authenticated user missing a required role or cookie session gets `403`. Host authentication or origin checks can reject an invalid request before routing (or show a browser sign-in page).

At the root, `require` protects **all** registered routes. Use `scope` to protect one route without altering its path. Each policy occupies its normal place among guards and middleware; a denial skips the handler and later layers, then runs already-entered after hooks in reverse. HEAD uses the GET policy; automatic OPTIONS advertises allowed methods, not permission. Empty role lists and invalid role names are rejected at registration.

`req.user()` identifies the trusted local principal. `req.has_role("editor")` checks an exact, case-sensitive mapped role. Query parameters, bodies, context labels and token role claims do not grant authority. Route roles do not establish ownership of individual records: check the stored owner (for example with `req.can_manage(owner, "moderator")`) before a protected write. A proxy alone grants no roles. [Hosted access keys](state.html#keys) can carry roles explicitly assigned at issuance.

## End access {#revoke}

Choose **Sign out** on the account page or send a same-origin DELETE to `/_hum/session` with the session cookie. This invalidates the host session, including subsequent requests with a copy of the cookie. Sessions expire at the earlier of the configured `HUM_SESSION_SECONDS` lifetime (one hour by default) and the verified credential expiry. Activity does not renew either deadline. A full account gets `429` at session issuance; a full host gets `503`. Existing sessions are not evicted to make room.

Signing out of Hum does not log out of the provider or revoke an independently held bearer token. Signed bearer verification does not introspect a token on each request: use short-lived tokens. Signing keys are fetched from the issuer's JWKS and cached; publish replacement keys before using them.

By default, login, callback and cookie requests must reach the same host. Restarting drops its sessions and pending sign-ins. With [shared Redis sessions](redis.html#sessions) a callback can reach another replica. To change roles or remove access, update the operator mapping and replace every host. The new mapping uses a separate set of sessions. Drain the old hosts before relying on the change.
