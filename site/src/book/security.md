# Origins and request limits

Use an origin allowlist when a separate browser application needs to call a Hum HTTP router. Keep cookie sign-in and live connections on the app’s own origin. A permitted browser origin is not an authenticated account.

## Allow a browser client {#cors}

By default a foreign `Origin` is rejected. For example, to let a trusted console call the [task server](http.html#start) on loopback:

```
HUM_CORS_ORIGINS=https://console.example HUM_REQUESTS_PER_MINUTE=60 ./hum dev examples/server
```

List more than one origin with commas. Use the exact serialized `http` or `https` origin: lowercase host, non-default port if needed, no path or trailing slash. Wildcards, credentials, `null` and patterns are not accepted. Trust all scripts served at each listed origin; this setting applies to the router, not just one path. Leave it unset if the client and server already share an origin.

From a listed origin, make an ordinary CORS fetch with `credentials: 'omit'`. With [access keys](state.html#keys), explicitly send the account’s `Authorization: Bearer …` header. Do not put the key in the URL or embed it in a distributed browser bundle. Hum never grants credentialed CORS, and refuses foreign requests carrying **any** Cookie header, even for a read.

Before sending a PATCH with JSON, a browser can ask what the transport permits. With the example running, inspect that exchange:

```
curl -i -X OPTIONS http://127.0.0.1:4317/api/tasks/1 \
  -H 'Origin: https://console.example' \
  -H 'Access-Control-Request-Method: PATCH' \
  -H 'Access-Control-Request-Headers: content-type'
```

A permitted preflight gets `204`, the exact allowed origin and the requested method. It does not run a handler, authenticate an app access key, or guarantee that the route exists. Allowed methods are GET, HEAD, POST, PUT, PATCH and DELETE. The only extra request headers a preflight may request are `Authorization` and `Content-Type`. An ordinary same-origin OPTIONS still goes to the router. Host-owned endpoints, live-document apps, event subscriptions and WebSocket upgrades are not cross-origin APIs.

On an allowed actual request the browser can read the response, including normal `401`, `404`, `405` or `429` errors and a `Retry-After` header when supplied. An origin, header or proxy rejection gets no cross-origin read permission. The browser may report that as a network error instead of exposing the server’s `403`.

## Keep browser writes on the right origin {#csrf}

Local mode checks Host against loopback names and the listening port; access-key apps may also use their dedicated session hostname. Release mode checks the configured HTTPS authority and the proxy’s secret and principal, **including on a preflight**. A forwarding header cannot replace any of those checks. A proxy that cannot authenticate a browser’s credentialless preflight cannot serve that CORS flow; do not anonymously forward OPTIONS to work around it.

On unsafe methods, a cookie, a session operation, or a `Sec-Fetch-Site` header requires an Origin. A cookie or session operation needs the server’s own origin, not a sibling site or a CORS allowlist entry. Conflicting fetch metadata is rejected. A local command-line client without cookies or browser metadata can still call a regular API without supplying Origin. Behind the proxy, writes require an approved Origin even for native clients. Upgrades with a cookie or proxy identity require the server’s own Origin because subsequent messages may write.

Keep GET and HEAD handlers free of side effects. Browser checks do not authenticate native clients, and an origin allowlist does not replace route-level authorization. The host sends framing, opener and resource isolation headers even on errors, alongside its content, referrer and cache policies. Keep this experimental server on a [private network](deployment.html#release).

## Bound requests per account {#quota}

`HUM_REQUESTS_PER_MINUTE` takes a positive integer. Without it, local development has no request-rate limit and a release host allows 240 app requests per verified proxy user per minute. Locally, keyed application requests use the authenticated account; without accounts, callers share the local budget. Preflights run before application authentication and use the transport budget. A preflight and its subsequent request can therefore cost two admissions.

Each identity’s minute starts on its first admitted request. On `429`, wait the number of seconds in `Retry-After`; another denial does not extend the deadline. Limits are per server process, not shared across replicas. When all identity slots are occupied, a new identity must wait rather than evict an existing one. Closing a live document remains possible after its request budget is exhausted. These limits are separate from session capacity and concurrent request limits.
