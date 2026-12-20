import { principal } from './policy.mjs';
import { error } from './worker.mjs';

export const callbackEndpoint = '/_hum/callback';
const invalid = () => new TypeError('Invalid Hum identity configuration.');
const denied = () => error(401, 'Authentication required.');
const role = /^[A-Za-z0-9_-]{1,48}$/;
const transactionSeconds = 300;
export const maxTransactions = 128;
const opaque = value => typeof value === 'string' && /^[\x21-\x7e]{1,255}$/.test(value);
function fields(value, allowed) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).some(k => !allowed.includes(k))) throw invalid();
}

// The operator pins every endpoint, key source, client and algorithm. Users are
// unique across the entire configuration, even when two issuers share a sub.
function createIssuer(config, secure, origin, users) {
  fields(config, ['issuer', 'jwksUri', 'algorithm', 'audience', 'oauth', 'accounts', 'allowLoopbackHttp']);
  const {issuer, jwksUri, algorithm = 'RS256', audience, oauth, allowLoopbackHttp = false} = config;
  if (typeof allowLoopbackHttp !== 'boolean' || !['RS256', 'PS256', 'ES256'].includes(algorithm) ||
      audience === undefined && oauth === undefined || audience !== undefined && !opaque(audience)) throw invalid();
  function url(value, endpoint = false) {
    if (typeof value !== 'string' || !/^https?:\/\//.test(value) || /[^\x21-\x7e]|[#\\]/.test(value) ||
        !endpoint && value.includes('?')) throw invalid();
    let target;
    try { target = new URL(value); } catch { throw invalid(); }
    if (!/^(?:[a-z0-9_.-]+|\[[0-9a-f:]+\])$/.test(target.hostname) || target.username || target.password || target.protocol !== 'https:' &&
        !(allowLoopbackHttp && target.protocol === 'http:' && ['127.0.0.1', '[::1]'].includes(target.hostname))) throw invalid();
    return target;
  }
  url(issuer);
  const keys = url(jwksUri, true), accounts = new Map();
  if (!Array.isArray(config.accounts) || !config.accounts.length) throw invalid();
  for (const record of config.accounts) {
    fields(record, ['subject', 'user', 'roles']);
    const {subject, user, roles} = record;
    if (!opaque(subject) || accounts.has(subject) || typeof user !== 'string' || !principal.test(user) || users.has(user) ||
        !Array.isArray(roles) || roles.length > 16 || roles.some(s => typeof s !== 'string' || !role.test(s)) ||
        new Set(roles).size !== roles.length) throw invalid();
    accounts.set(subject, {user, roles: Object.freeze(roles)});
    users.add(user);
  }
  const metadata = {issuer, jwks_uri: jwksUri};
  let secret;
  if (oauth !== undefined) {
    fields(oauth, ['authorizationEndpoint', 'tokenEndpoint', 'clientId', 'redirectUri', 'clientSecretEnv']);
    const {authorizationEndpoint, tokenEndpoint, clientId, redirectUri, clientSecretEnv} = oauth;
    if (!opaque(clientId) || clientId === audience) throw invalid();
    const authorization = url(authorizationEndpoint, true);
    for (const key of ['client_id', 'redirect_uri', 'response_type', 'scope', 'code_challenge_method', 'code_challenge', 'state', 'nonce']) {
      if (authorization.searchParams.has(key)) throw invalid();
    }
    metadata.authorization_endpoint = authorization.href;
    metadata.token_endpoint = url(tokenEndpoint, true).href;
    if (clientSecretEnv !== undefined) {
      if (typeof clientSecretEnv !== 'string' || !/^[A-Z_][A-Z0-9_]*$/.test(clientSecretEnv) || !(secret = process.env[clientSecretEnv])) throw invalid();
    }
    if (secure) {
      const redirect = url(redirectUri);
      if (redirect.protocol !== 'https:' || redirect.pathname !== callbackEndpoint || redirect.href !== redirectUri ||
          origin !== undefined && redirect.origin !== new URL(origin).origin) throw invalid();
    } else if (redirectUri !== undefined) throw invalid(); // Always derive the dedicated loopback hostname in development.
  }

  // Fail at startup rather than advertising a login method we cannot serve.
  import.meta.resolve('jose');
  if (oauth) import.meta.resolve('oauth4webapi');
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
  async function start(host) {
    const redirectUri = redirectFor(host), api = await loadOAuth();
    const verifier = api.generateRandomCodeVerifier(), challenge = await api.calculatePKCECodeChallenge(verifier);
    const state = api.generateRandomState(), nonce = api.generateRandomNonce(), binding = api.generateRandomState();
    const location = new URL(metadata.authorization_endpoint);
    const params = {client_id: client.client_id, redirect_uri: redirectUri, response_type: 'code',
      scope: 'openid', code_challenge_method: 'S256', code_challenge: challenge, state, nonce};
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
  return {issuer, verify, start, finish, redirectFor, oauth:!!oauth};
}

export function createIdentity(source, secure, origin, shared) {
  let config;
  try { config = JSON.parse(source); } catch { throw invalid(); }
  const named = config && Object.hasOwn(config, 'providers');
  if (named) {
    fields(config, ['providers']);
    const map = config.providers;
    if (!map || typeof map !== 'object' || Array.isArray(map) || !Object.keys(map).length || Object.keys(map).length > 16 ||
        !Object.keys(map).every(id => /^[a-z][a-z0-9-]{0,31}$/.test(id))) throw invalid();
  }
  const choices = [], providers = new Map(), issuers = new Map(), users = new Set();
  for (const [id, record] of named ? Object.entries(config.providers) : [['',config]]) {
    const adapter = createIssuer(record, secure, origin, users);
    if (issuers.has(adapter.issuer)) throw invalid();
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
  const cancel = binding => shared ? pending.remove(binding) : pending.delete(binding);
  async function start(id, host, previous, proxyUser, sessionId) {
    const adapter = providers.get(id);
    if (!adapter?.oauth) throw denied();
    const {binding, location, tx} = await adapter.start(host);
    Object.assign(tx, {provider:id, proxyUser, sessionId});
    if (shared) await pending.put(binding, tx, transactionSeconds * 1000, previous, false);
    else {
      const now = performance.now();
      for (const [key, entry] of pending) { if (entry.until > now) break; pending.delete(key); }
      pending.delete(previous);
      if (pending.size >= maxTransactions) throw error(503, 'Too many sign-in attempts in progress.');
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
    if (!await cancel(binding)) throw denied();
    return adapter.finish(tx, query, proxyUser);
  }
  return {verify, start, finish, cancel, oauth:choices.length > 0, choices:named ? choices : undefined};
}
