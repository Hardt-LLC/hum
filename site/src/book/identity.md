# Identity and roles

Let an OpenID Connect provider sign people in to a Hum HTTP app, or accept signed JWT access tokens from API clients. You decide which provider accounts may enter and which local roles they receive.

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

## Call a protected API {#bearer}

Send `Authorization: Bearer` with a signed access token whose `typ` is `at+jwt`, `iss` is the configured issuer, `aud` includes the configured resource audience, and whose `sub` is mapped. `exp` is required; `nbf`, if present, is enforced. An ID token, opaque token or sender-constrained token is not a bearer credential for this API. An absent, expired or invalid credential gets `401`; there is no fallback to a user or roles named in a request.

For a JWT-only API omit the entire `oauth` object. For browser-only OIDC omit `audience`. At least one must be configured. With API authentication enabled, an empty same-origin POST to `/_hum/session` with a valid bearer token issues a session on the dedicated host. Do not combine an Authorization header with a Hum session cookie. A proxy that consumes the Authorization header for its own authentication cannot also forward it as an app bearer token; use the browser flow or configure an appropriate trusted gateway.

## Enforce a role {#authorize}

Check the role where the protected operation happens, not just where a button is rendered. For example, place this before modifying a task:

```rt Inside a write handler
if !req.has_role("editor") {
    return Response::error(403, "An editor role is required.");
}
```

`req.user()` identifies the mapped local account for ownership checks. `req.has_session()` distinguishes a cookie session from a direct bearer request. Neither identity nor a role determines which rows a user owns: check that separately. Applications using only access keys or a proxy have no mapped roles.

## End access {#revoke}

Choose **Sign out** on the account page or send a same-origin DELETE to `/_hum/session` with the session cookie. This invalidates the host session, including subsequent requests with a copy of the cookie. Sessions expire at the earlier of the configured `HUM_SESSION_SECONDS` lifetime (one hour by default) and the verified credential expiry. Activity does not renew either deadline. A full account gets `429` at session issuance; a full host gets `503`. Existing sessions are not evicted to make room.

Signing out of Hum does not log out of the provider or revoke an independently held bearer token. Signed bearer verification does not introspect a token on each request: use short-lived tokens. Signing keys are fetched from the issuer's JWKS and cached; publish replacement keys before using them.

By default, login, callback and cookie requests must reach the same host. Restarting drops its sessions and pending sign-ins. With [shared Redis sessions](redis.html#sessions) a callback can reach another replica. To change roles or remove access, update the operator mapping and replace every host. The new mapping uses a separate set of sessions. Drain the old hosts before relying on the change.
