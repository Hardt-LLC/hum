import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { principal } from './policy.mjs';
import { error } from './worker.mjs';

export const callbackEndpoint = '/_hum/callback';
// Loopback sessions need a dedicated hostname; cookies are not scoped by port.
export const sessionHost = port => `hum-${port}.localhost:${port}`;
class ConfigError extends TypeError {}
const invalid = message => new ConfigError(message);
const hostname = /^(?:[a-z0-9_.-]+|\[[0-9a-f:]+\])$/;
const adapterError = () => invalid('Install the identity adapters with ./hum add identity and use the supported Node version.');
const denied = () => error(401, 'Authentication required.');
const role = /^[A-Za-z0-9_-]{1,48}$/;
const transactionSeconds = 300;
export const maxTransactions = 128;
const opaque = value => typeof value === 'string' && /^[\x21-\x7e]{1,255}$/.test(value);
function fields(value, allowed, name) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).some(k => !allowed.includes(k)))
    throw invalid(`${name}: expected an object with only these fields: ${allowed.join(', ')}.`);
}

// The operator pins every endpoint, key source, client and algorithm. Users are
// unique across the entire configuration, even when two issuers share a sub.
function createIssuer(config, secure, origin, users, namespaced) {
  fields(config, ['issuer', 'jwksUri', 'algorithm', 'audience', 'oauth', 'accounts', 'allowLoopbackHttp'], 'provider');
  const {issuer, jwksUri, algorithm = 'RS256', audience, oauth, allowLoopbackHttp = false} = config;
  if (typeof allowLoopbackHttp !== 'boolean') throw invalid('allowLoopbackHttp must be a boolean.');
  if (!['RS256', 'PS256', 'ES256'].includes(algorithm)) throw invalid('algorithm must be RS256, PS256 or ES256.');
  if (audience === undefined && oauth === undefined) throw invalid('Configure audience for bearer tokens, oauth for browser login, or both.');
  if (audience !== undefined && !opaque(audience)) throw invalid('audience must be 1–255 printable ASCII characters without spaces.');
  function url(value, name, endpoint = false) {
    const bad = () => invalid(`${name}: expected an absolute HTTPS URL without credentials or a fragment.`);
    if (typeof value !== 'string' || !/^https?:\/\//.test(value) || /[^\x21-\x7e]|[#\\]/.test(value) ||
        !endpoint && value.includes('?')) throw bad();
    let target;
    try { target = new URL(value); } catch { throw bad(); }
    if (!hostname.test(target.hostname) || target.username || target.password || target.protocol !== 'https:' &&
        !(allowLoopbackHttp && target.protocol === 'http:' && ['127.0.0.1', '[::1]'].includes(target.hostname))) throw bad();
    return target;
  }
  url(issuer, 'issuer');
  const keys = url(jwksUri, 'jwksUri', true), accounts = new Map();
  if (!Array.isArray(config.accounts) || !config.accounts.length) throw invalid('accounts must contain at least one subject-to-user mapping.');
  for (const [index, record] of config.accounts.entries()) {
    const name = `accounts[${index}]`;
    fields(record, ['subject', 'user', 'roles'], name);
    const {subject, user, roles} = record;
    if (!opaque(subject) || accounts.has(subject)) throw invalid(`${name}.subject must be valid and unique within the issuer.`);
    if (typeof user !== 'string' || !principal.test(user) || users.has(user)) throw invalid(`${name}.user must be a valid principal, unique across all providers.`);
    if (!Array.isArray(roles) || roles.length > 16 || roles.some(s => typeof s !== 'string' || !role.test(s)) ||
        new Set(roles).size !== roles.length) throw invalid(`${name}.roles must contain at most 16 distinct role names of 1–48 letters, digits, underscores or hyphens.`);
    const account = {user, roles:Object.freeze(roles)};
    if (namespaced) {
      // OIDC identity is the pair (iss, sub), never a profile claim, button or proxy alias.
      account.principal = 'oidc.' + createHash('sha256').update(JSON.stringify([issuer, subject])).digest('hex');
      account.method = 'oidc';
    }
    accounts.set(subject, account);
    users.add(user);
  }
  const metadata = {issuer, jwks_uri: jwksUri};
  let secret, scope = 'openid';
  if (oauth !== undefined) {
    fields(oauth, ['authorizationEndpoint', 'tokenEndpoint', 'clientId', 'redirectUri', 'clientSecretEnv', 'scopes'], 'oauth');
    const {authorizationEndpoint, tokenEndpoint, clientId, redirectUri, clientSecretEnv, scopes} = oauth;
    if (!opaque(clientId) || clientId === audience) throw invalid('oauth.clientId must be valid and distinct from audience.');
    if (scopes !== undefined) {
      // RFC 6749 scope-token excludes space, double quote and backslash. OIDC requires openid.
      if (!Array.isArray(scopes) || scopes.length > 16 || !scopes.includes('openid') || new Set(scopes).size !== scopes.length ||
          scopes.some(s => typeof s !== 'string' || !/^[\x21\x23-\x5b\x5d-\x7e]{1,128}$/.test(s)))
        throw invalid('oauth.scopes must include openid and contain at most 16 distinct OAuth scope tokens, each 1–128 ASCII characters.');
      scope = scopes.join(' ');
    }
    const authorization = url(authorizationEndpoint, 'oauth.authorizationEndpoint', true);
    for (const key of ['client_id', 'redirect_uri', 'response_type', 'scope', 'code_challenge_method', 'code_challenge', 'state', 'nonce']) {
      if (authorization.searchParams.has(key)) throw invalid(`oauth.authorizationEndpoint: remove the reserved ${key} query parameter.`);
    }
    metadata.authorization_endpoint = authorization.href;
    metadata.token_endpoint = url(tokenEndpoint, 'oauth.tokenEndpoint', true).href;
    if (clientSecretEnv !== undefined) {
      if (typeof clientSecretEnv !== 'string' || !/^[A-Z_][A-Z0-9_]*$/.test(clientSecretEnv)) throw invalid('oauth.clientSecretEnv must name an uppercase environment variable.');
      if (!(secret = process.env[clientSecretEnv])) throw invalid('Set the nonempty host environment variable named by oauth.clientSecretEnv.');
    }
    if (secure) {
      const redirect = url(redirectUri, 'oauth.redirectUri');
      if (redirect.protocol !== 'https:' || redirect.pathname !== callbackEndpoint || redirect.href !== redirectUri ||
          origin !== undefined && redirect.origin !== new URL(origin).origin) throw invalid(`Set oauth.redirectUri to the exact HTTPS app origin plus ${callbackEndpoint}.`);
    } else if (redirectUri !== undefined) throw invalid('Omit oauth.redirectUri in development; for a release check supply --origin.');
  }

  // Fail at startup rather than advertising a login method we cannot serve.
  try {
    import.meta.resolve('jose');
    if (oauth) import.meta.resolve('oauth4webapi');
  } catch { throw adapterError(); }
  let jose, jwks, client, authenticate, library;
  const loadJose = () => jose ??= import('jose');
  const loadOAuth = () => library ??= import('oauth4webapi').then(api => {
    client = {client_id: oauth.clientId, id_token_signed_response_alg: algorithm, [api.clockTolerance]: 0};
    authenticate = secret === undefined ? api.None() : api.ClientSecretBasic(secret);
    return api;
  });
  function verifiedAccount(claims, proxyUser) {
    const account = accounts.get(claims.sub), expires = claims.exp * 1000;
    if (!account || secure && account.user !== proxyUser || !Number.isFinite(expires) || expires <= Date.now()) throw denied();
    return {...account, expires};
  }
  async function verify(token, proxyUser) {
    if (!audience || !token) throw denied();
    const api = await loadJose();
    jwks ??= api.createRemoteJWKSet(keys);
    let checked;
    try { checked = await api.jwtVerify(token, jwks, {algorithms: [algorithm], issuer, audience,
      typ: 'at+jwt', requiredClaims: ['exp', 'sub']}); } catch { throw denied(); }
    // A sender-constrained token needs proof of possession, not bearer semantics.
    if (checked.payload.cnf !== undefined) throw denied();
    return verifiedAccount(checked.payload, proxyUser);
  }

  const redirectFor = host => {
    const incoming = new URL(`${secure ? 'https' : 'http'}://${host}${callbackEndpoint}`).href;
    if (secure && incoming !== oauth.redirectUri) throw denied();
    return incoming;
  };
  async function start(host, browser) {
    const redirectUri = redirectFor(host), api = await loadOAuth();
    const verifier = api.generateRandomCodeVerifier(), challenge = await api.calculatePKCECodeChallenge(verifier);
    const state = api.generateRandomState(), nonce = api.generateRandomNonce(), binding = browser ?? api.generateRandomState();
    const location = new URL(metadata.authorization_endpoint);
    const params = {client_id: client.client_id, redirect_uri: redirectUri, response_type: 'code',
      scope, code_challenge_method: 'S256', code_challenge: challenge, state, nonce};
    for (const [key, value] of Object.entries(params)) location.searchParams.set(key, value);
    return {binding, location:location.href, tx:{state, nonce, verifier, redirectUri}};
  }
  async function finish(tx, query, proxyUser) {
    const api = await loadOAuth(), signatures = await loadJose();
    jwks ??= signatures.createRemoteJWKSet(keys);
    try {
      const params = api.validateAuthResponse(metadata, client, query, tx.state);
      const response = await api.authorizationCodeGrantRequest(metadata, client, authenticate, params, tx.redirectUri, tx.verifier,
        {[api.allowInsecureRequests]: allowLoopbackHttp, signal: AbortSignal.timeout(5000)});
      const tokens = await api.processAuthorizationCodeResponse(metadata, client, response, {expectedNonce: tx.nonce, requireIdToken: true});
      // The code-flow library validates OIDC claims under token-endpoint TLS.
      // Independently require the issuer's actual signature, even on loopback.
      const {protectedHeader} = await signatures.compactVerify(tokens.id_token, jwks, {algorithms: [algorithm]});
      const claims = api.getValidatedIdTokenClaims(tokens);
      if (protectedHeader.typ !== undefined && !/^(?:application\/)?jwt$/i.test(protectedHeader.typ) ||
          claims.azp !== undefined && claims.azp !== client.client_id) throw denied();
      return {account: verifiedAccount(claims, proxyUser), sessionId: tx.sessionId};
    } catch { throw denied(); }
  }
  // Load the same installed adapters as a real request, without fetching keys,
  // starting a transaction, or printing operator-supplied URLs and identifiers.
  async function check() {
    try {
      // Constructing the resolver is local; only token verification fetches keys.
      jwks ??= (await loadJose()).createRemoteJWKSet(keys);
      if (oauth) await loadOAuth();
    } catch { throw adapterError(); }
    const methods = [];
    if (oauth) methods.push(`browser (${secret === undefined ? 'public PKCE' : 'client_secret_basic + PKCE'})`);
    if (audience) methods.push('bearer JWT');
    return `${methods.join(' and ')}; ${algorithm}; mapped accounts: ${accounts.size}`;
  }
  return {issuer, verify, start, finish, redirectFor, oauth:!!oauth, check};
}

export function createIdentity(source, secure, origin, shared, namespaced = false) {
  let config;
  try { config = JSON.parse(source); } catch { throw invalid('Expected a valid JSON identity file.'); }
  const named = config && Object.hasOwn(config, 'providers');
  if (named) {
    fields(config, ['providers'], 'configuration');
    const map = config.providers;
    if (!map || typeof map !== 'object' || Array.isArray(map) || !Object.keys(map).length || Object.keys(map).length > 16 ||
        !Object.keys(map).every(id => /^[a-z][a-z0-9-]{0,31}$/.test(id))) throw invalid('Use 1–16 providers with lowercase names starting with a letter (up to 32 letters, digits or hyphens).');
  }
  const choices = [], providers = new Map(), issuers = new Map(), users = new Set();
  for (const [id, record] of named ? Object.entries(config.providers) : [['',config]]) {
    let adapter;
    try { adapter = createIssuer(record, secure, origin, users, namespaced); }
    catch (err) {
      if (named && err instanceof ConfigError) throw invalid(`Provider ${id}: ${err.message}`);
      throw err;
    }
    if (issuers.has(adapter.issuer)) throw invalid('Each configured provider must have a distinct issuer.');
    issuers.set(adapter.issuer, adapter); providers.set(id, adapter);
    if (adapter.oauth) choices.push(id);
  }
  async function verify(token, proxyUser) {
    let adapter = providers.get('');
    if (named) {
      // This unverified hint only indexes a fixed map; it never supplies a URL,
      // authenticates claims, or changes the verifier's expected issuer/audience.
      const {decodeJwt} = await import('jose');
      try { adapter = issuers.get(decodeJwt(token).iss); } catch { throw denied(); }
      if (!adapter) throw denied();
    }
    return adapter.verify(token, proxyUser);
  }
  // One aggregate bound, one cookie and one atomic consume for all issuers.
  const pending = shared ?? new Map();
  // Combined forms share a one-use browser binding before either method
  // starts. Idle forms must not consume the provider transaction budget.
  const forms = namespaced ? new Map() : null;
  const active = binding => (forms?.get(binding) ?? pending.get(binding)?.until) > performance.now();
  function prepare(binding, seconds) {
    if (forms.size >= maxTransactions) forms.delete(forms.keys().next().value);
    forms.set(binding, performance.now() + seconds * 1000);
  }
  const cancel = binding => shared ? pending.remove(binding) : pending.delete(binding) || forms?.delete(binding);
  async function start(id, host, previous, proxyUser, sessionId) {
    const adapter = providers.get(id);
    if (!adapter?.oauth) throw denied();
    const {binding, location, tx} = await adapter.start(host, namespaced ? previous : undefined);
    Object.assign(tx, {provider:id, proxyUser, sessionId});
    if (shared) await pending.put(binding, tx, transactionSeconds * 1000, previous, false);
    else {
      const now = performance.now();
      for (const [key, entry] of pending) { if (entry.until > now) break; pending.delete(key); }
      // A local login can complete while PKCE is being prepared. Never
      // recreate a consumed binding or accept a client-chosen one.
      if (namespaced && previous !== undefined && !active(previous)) throw denied();
      pending.delete(previous);
      if (pending.size >= maxTransactions) throw error(503, 'Too many sign-in attempts in progress.');
      forms?.delete(previous);
      pending.set(binding, {...tx, until:now + transactionSeconds * 1000});
    }
    return {binding, seconds:transactionSeconds, location};
  }
  async function finish(host, query, binding, proxyUser) {
    const tx = await pending.get(binding), adapter = providers.get(tx?.provider ?? (named ? undefined : ''));
    if (!tx || !adapter?.oauth || !shared && tx.until <= performance.now() || tx.proxyUser !== proxyUser ||
        tx.redirectUri !== adapter.redirectFor(host) || query.getAll('state').length !== 1 || query.get('state') !== tx.state ||
        named && (query.getAll('iss').length !== 1 || query.get('iss') !== adapter.issuer)) throw denied();
    // RFC 9207: check the authorization server identity BEFORE exchanging a code. Neither
    // the query nor a token may redirect the verifier or client secret to another endpoint.
    if (shared) {
      if (!await cancel(binding)) throw denied();
      return adapter.finish(tx, query, proxyUser);
    }
    // Claim before exchanging the code, but leave this claim cancellable while the IdP responds.
    if (pending.get(binding) !== tx || tx.exchanging) throw denied();
    tx.exchanging = true;
    try {
      const result = await adapter.finish(tx, query, proxyUser);
      if (pending.get(binding) !== tx || tx.until <= performance.now()) throw denied();
      return result;
    } finally { if (pending.get(binding) === tx) pending.delete(binding); }
  }
  async function check() {
    const lines = [];
    for (const [id, provider] of providers) lines.push(`${id || 'default'}: ${await provider.check()}`);
    if (choices.length) {
      const host = secure ? new URL(origin).host : sessionHost(4317);
      lines.push(`${secure ? 'Callback' : 'Callback (default development port)'}: ${providers.get(choices[0]).redirectFor(host)}`);
      if (named) lines.push('Named browser providers must return iss in the authorization response (RFC 9207).');
    }
    return lines.join('\n');
  }
  return {verify, start, finish, cancel, check, ...(namespaced ? {prepare, active} : {}),
    oauth:choices.length > 0, choices:named ? choices : undefined};
}

function releaseOrigin(value) {
  const bad = () => invalid('--origin must be the exact public HTTPS origin, without credentials, a path, query or fragment.');
  let url;
  try { url = new URL(value); } catch { throw bad(); }
  if (!hostname.test(url.hostname) || url.protocol !== 'https:' ||
      (value !== url.origin && value !== `https://${url.hostname}:443`)) throw bad();
  return url.origin;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [command, path, flag, value] = process.argv.slice(2);
  if (command !== 'check' || !path || path.startsWith('--') ||
      !(process.argv.length === 4 || process.argv.length === 6 && flag === '--origin')) {
    console.error('Usage: ./hum identity check <config> [--origin https://app.example]');
    process.exitCode = 2;
  } else {
    try {
      const origin = flag ? releaseOrigin(value) : undefined;
      let source;
      try { source = readFileSync(path, 'utf8'); } catch { throw invalid('Cannot read the identity file. Check the path and file permissions.'); }
      const identity = createIdentity(source, origin !== undefined, origin);
      console.log(`Identity configuration OK (offline).\n${await identity.check()}`);
    } catch (err) {
      // Parser, filesystem and module loader errors may contain raw configuration or paths.
      console.error(err instanceof ConfigError ? err.message : 'Identity check failed. Check the host configuration and adapters.');
      process.exitCode = 1;
    }
  }
}
