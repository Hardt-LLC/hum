import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { previewWrite, readSamples, workspacePath } from '../host/triage-samples.mjs';

function project(t, ...options) {
  const cwd = join(mkdtempSync(join(tmpdir(), 'hum-audit-')), 'new project');
  t.after(() => rmSync(join(cwd, '..'), {recursive:true, force:true}));
  execFileSync('./hum', ['new', ...options, cwd]);
  return cwd;
}

// None of these checks should need a compiler, the server, or a database.
function run(cwd, ...args) {
  return spawnSync('./hum', args, {cwd, encoding:'utf8', timeout:5000,
    env:{PATH:process.env.PATH, HUM_LOCAL_RATTLE:'/does/not/exist', HUM_DATABASE:'not-a-database'}});
}

function audit(cwd, status, ...args) {
  const result = run(cwd, 'audit', ...args, '--json');
  assert.equal(result.status, status, result.stderr || result.stdout);
  assert.equal(result.stderr, '');
  assert.doesNotMatch(result.stdout, /PRIVATE_MARKER|does\/not\/exist|not-a-database/);
  const report = JSON.parse(result.stdout);
  assert.equal(report.ok, status === 0);
  return report;
}

test('an inbox audits offline on both transports and reports the package actually checked', t => {
  for (const args of [['--hosted','--triage'], ['--triage']]) {
    const cwd = project(t, ...args);
    const report = audit(cwd, 0);
    assert.equal(report.package, 'app');
    assert.equal(report.files, 3);
    assert.deepEqual(report.findings, []);
    assert.equal(existsSync(join(cwd, '.hum')), false);
  }
  assert.equal(audit('.', 0).package, 'examples/triage');
  assert.equal(audit('.', 0, 'examples/relay').package, 'examples/relay');
});

test('nested source findings identify the fix and line without disclosing values in either format', t => {
  const cwd = project(t, '--server');
  const src = join(cwd, 'app/src/reports');
  mkdirSync(src);
  const file = 'app/src/reports/export.rt';
  const source = `const API_KEY: &str = r#"PRIVATE_MARKER"#;
fn report(db: &Database, req: &Request) -> Reply {
    let password = "PRIVATE_MARKER".to_string();
    eprintln!("subscription: {}",
        password);
    let rows = db.query(
        r#"select distinct
           account.* from accounts account"#, vec![])?;
    Ok(Response::text(200,
        &Json::Array(rows).encode()))
}
`;
  writeFileSync(join(cwd, file), source);
  const result = audit(cwd, 1);
  assert.deepEqual(result.findings.map(f => [f.code,f.file,f.line]), [
    ['hardcoded-credential',file,1], ['hardcoded-credential',file,3], ['sensitive-log',file,4],
    ['wildcard-select',file,7], ['encoded-response',file,9],
  ]);
  for (const finding of result.findings) {
    assert.ok(finding.message && finding.fix);
    assert.ok(!finding.fix.includes('PRIVATE_MARKER'));
  }
  const plain = run(cwd, 'audit');
  assert.equal(plain.status, 1);
  assert.match(plain.stdout, /app\/src\/reports\/export.rt:9/);
  assert.match(plain.stdout, /Response::json/);
  assert.doesNotMatch(plain.stdout + plain.stderr, /PRIVATE_MARKER|does\/not\/exist|not-a-database/);
  assert.equal(readFileSync(join(cwd, file), 'utf8'), source);
});

// These identifiers also exercise public response filtering in http_tests.rt.
const credentialNames = ['api_key', 'accessToken', 'clientSecret', 'password_hash', 'sessionId', 'bearer', 'OTP',
  'SSORefreshToken', 'requestCSRFToken', 'totp_seed', 'oneTimeCode', 'one_time_code', 'accountSignInPrivateKey', 'ssoAPIKey',
  'API_kEy', 'passwordDigest', 'toKen'];
const publicNames = ['author', 'authorized', 'status', 'secretary', 'tokenizer', 'keyboard', 'adopted'];
const credentialValues = ['Bearer PRIVATE_MARKER', 'Authorization: bEARer PRIVATE_MARKER==',
  '-----BEGIN OPENSSH PRIVATE KEY-----', 'https://reviewer:PRIVATE_MARKER@example.invalid/demo', 'redis://:PRIVATE_MARKER@cache.invalid',
  'eyJhbGciOiJub25lIn0.eyJzdWIiOiJzYW1wbGUifQ.PRIVATE_MARKER'];

test('offline audit finds credential literals and captured values without substring matches or disclosure', t => {
  const cwd = project(t, '--native', '--server');
  const lines = credentialNames.map(name => `let ${name} = "PRIVATE_MARKER";`);
  lines.push(...credentialNames.map(name => `eprintln!("{${name}:?}");`));
  lines.push(...credentialValues.map(value => `let sample = "${value}";`));
  const expected = lines.map((_, i) => [i + 1, i >= credentialNames.length && i < credentialNames.length * 2 ? 'sensitive-log' : 'hardcoded-credential']);
  lines.push(...publicNames.map(name => `let ${name} = "static/token.css"; eprintln!("{${name}}");`));
  lines.push('let prefix = "Bearer ";', 'let address = "https://example.invalid/a:b@c";');
  writeFileSync(join(cwd, 'app/src/sample.rt'), lines.join('\n'));
  assert.deepEqual(audit(cwd, 1).findings.map(f => [f.line, f.code]), expected);
});

test('preview reserves credential and workspace fields in every input, not public names or static assets', () => {
  const base = '/workspaces/:team/issues/:issue';
  for (const key of [...credentialNames, 'workspaceId', 'team_id', 'TEAM', 'Issue', 'session']) {
    const fields = {[key]:'sample'};
    assert.equal(workspacePath(`${base}/:${key}`, 2, 7, fields), null, key);
    for (const source of ['form', 'json']) assert.equal(previewWrite(base, 2, 7, {[source]:fields}), null, key);
  }
  for (const value of credentialValues) {
    assert.equal(workspacePath(`${base}/:note`, 2, 7, {note:value}), null);
    for (const source of ['form', 'json']) assert.equal(previewWrite(base, 2, 7, {[source]:{note:value}}), null);
  }
  for (const key of publicNames) {
    assert.equal(workspacePath(`${base}/:${key}`, 2, 7, {[key]:'token.css'}), '/workspaces/2/issues/7/token.css');
    assert.deepEqual(previewWrite(base, 2, 7, {json:{[key]:'static/token.css'}}).data, {[key]:'static/token.css'});
  }
  assert.equal(workspacePath('/workspaces/:Team/test', 2, 7, {Team:'5'}), null);
});

test('malformed preview JSON cannot expose a sample in parser diagnostics', t => {
  const dir = mkdtempSync(join(tmpdir(), 'hum-samples-'));
  t.after(() => rmSync(dir, {recursive:true, force:true}));
  writeFileSync(join(dir, 'preview.json'), '{"note":PRIVATE_MARKER}');
  assert.throws(() => readSamples(dir), error => !String(error).includes('PRIVATE_MARKER') && /preview/i.test(error.message));
});

test('a database address containing a password is reported without disclosing the address', t => {
  const cwd = project(t);
  writeFileSync(join(cwd,'app/src/config.rt'), `const LOCAL: &str = "postgres://localhost:5432/demo";
const DATABASE: &str = "postgresql://user:PRIVATE_MARKER@db.invalid/demo";`);
  const report = audit(cwd, 1);
  assert.deepEqual(report.findings.map(f => [f.code, f.line]), [['hardcoded-credential',2]]);
});

test('safe examples, nested comments, count queries and storage encoding do not trip app-output checks', t => {
  const cwd = project(t, '--native', '--server');
  const src = join(cwd, 'app/src');
  const file = join(src, 'sample.rt');
  const source = String.raw`/* outer /* inner */ let token = "PRIVATE_MARKER"; */
// Response::text(200, &data.encode());
fn sample<'a>(db: &Database, req: &'a Request, data: &Json) -> Reply {
    let quote = '"';
    let guide = r##"A raw string: "# // not a comment
        eprintln!("{}", password); /* "##;
    let escaped = "say \"let password = 1\"";
    let sign_in_hint = "Not a password";
    eprintln!("request={}", req.request_id().unwrap_or("-"));
    let snapshot = data.encode();
    let rows = db.query("SELECT COUNT(*) AS total FROM contacts", vec![])?;
    Ok(Response::json(200, Json::Array(rows)))
}`;
  writeFileSync(file, source);
  mkdirSync(join(src,'vendor'));
  writeFileSync(join(src,'vendor/BUILD'), '');
  writeFileSync(join(src,'vendor/other.rt'), 'let token = "PRIVATE_MARKER";');
  assert.deepEqual(audit(cwd, 0).findings, []);
  writeFileSync(file, source + `
fn bad(req: &Request) -> Response {
    eprintln!("{:?}", req.json());
    eprintln!("session={access_token:?}");
    Response::json(200, req.json().unwrap().clone())
}`);
  assert.deepEqual(audit(cwd, 1).findings.map(f => f.code), ['sensitive-log','sensitive-log','request-echo']);
});

test('Triage cannot lose its default guard, owner restriction or membership scope unnoticed', t => {
  const cwd = project(t, '--hosted', '--triage');
  const file = join(cwd, 'app/src/main.rt');
  const source = readFileSync(file, 'utf8');
  writeFileSync(file, source.replace('app.provide_route("workspace"', '// app.provide_route("workspace"')
    .replace('_ => Access::Owner,', '_ => Access::Member,')
    .replace('db.scope_workspace("triage_workspaces", num(&space', '// db.scope_workspace("triage_workspaces", num(&space'));
  assert.deepEqual(audit(cwd, 1).findings.map(f => f.code).sort(), ['triage-guard','triage-owner','triage-scope']);
  const preview = spawnSync('./hum', ['preview','--check'], {cwd, encoding:'utf8', timeout:5000, env:{PATH:process.env.PATH}});
  assert.equal(preview.status, 1);
  assert.match(preview.stderr, /triage-guard/);
  assert.equal(existsSync(join(cwd, '.hum')), false);
  writeFileSync(file, source);
  assert.deepEqual(audit(cwd, 0).findings, []);
});

test('missing, unreadable or ambiguous source never produces an empty pass or follows links', t => {
  const cwd = project(t);
  for (const arg of ['missing', '../escape', 'app/../app', '--bad', '--json']) assert.ok(audit(cwd, 2, arg).error);
  symlinkSync('app', join(cwd, 'alias'));
  assert.ok(audit(cwd, 2, 'alias').error);
  const src = join(cwd, 'app/src');
  const outside = join(cwd, 'outside.rt');
  writeFileSync(outside, 'let token = "PRIVATE_MARKER";');
  for (const [name, target] of [['linked.rt', outside], ['folder', cwd]]) {
    const link = join(src, name);
    symlinkSync(target, link);
    assert.match(audit(cwd, 2).error, /link/i);
    rmSync(link);
  }
  const file = join(src, 'main.rt');
  for (const bad of ['/* unclosed', 'let token = r#"PRIVATE_MARKER', 'let x = "unfinished']) {
    writeFileSync(file, bad);
    assert.match(audit(cwd, 2).error, /unfinished|unterminated/i);
  }
  rmSync(file);
  assert.ok(audit(cwd, 2).error);
});
