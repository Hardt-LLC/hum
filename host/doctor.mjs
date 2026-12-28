import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { packageStatus } from './package.mjs';

const machine = process.argv[3] === '--json';
const local = Object.hasOwn(process.env, 'HUM_LOCAL_RATTLE');
let failure;
function report(state, detail, code) {
  if (!machine) console.log(`${state.padEnd(5)} ${detail}`);
  if (state === 'FAIL') {
    process.exitCode = 1;
    failure ??= {code, message:detail};
  }
}
function run(command, ...args) {
  const result = spawnSync(command, args, {encoding: 'utf8', timeout: 10000, stdio: ['ignore', 'pipe', 'ignore']});
  return result.status === 0 ? result.stdout.trim() : undefined;
}
const [major, minor] = process.versions.node.split('.').map(Number);
report(major > 22 || major === 22 && minor >= 13 ? 'OK' : 'FAIL', `Node ${process.versions.node} (22.13+ required)`, 'node_unavailable');
const {DatabaseSync} = await import('node:sqlite').catch(() => ({}));
if (DatabaseSync) {
  const db = new DatabaseSync(':memory:');
  const sql = db.setAuthorizer && db.prepare('SELECT char(65,0,66) AS sample').get().sample === 'A\0B';
  db.close();
  report(sql ? 'OK' : 'WARN', sql ? 'SQLite snapshots and SQL routers' : 'Snapshots only. For SQL use Node 24.16+ LTS or 26.1+.');
} else report('FAIL', 'Missing node:sqlite. Install a supported Node build.', 'sqlite_unavailable');
report(run('tar', '--version') === undefined ? 'FAIL' : 'OK', 'tar', 'tar_missing');
function checkDocker() {
  const engine = run('docker', 'info', '--format', '{{.ServerVersion}} {{.MemTotal}}');
  const fields = engine?.match(/^(\d+(?:\.\d+)+)\S* (\d+)$/);
  if (!fields) return report('FAIL', 'Docker Engine unavailable. Start Docker and check the selected context.', 'docker_unavailable');
  const [, version, bytes] = fields;
  report('OK', `Docker ${version}`);
  report(bytes >= 8 * 1024 ** 3 ? 'OK' : 'WARN', `${(bytes / 1024 ** 3).toFixed(1)} GiB visible to Docker; allocate at least 8 GiB for builds.`);
  if (parseInt(version) < 28) report('WARN', 'Use Docker Engine 28+ before publishing native loopback ports.');
  const image = process.argv[2];
  if (!run('docker', 'image', 'inspect', '--format', '{{.Id}}', image)) {
    report('WARN', 'Toolchain not cached. The first build downloads it; linux/amd64 with AVX2 is required.');
  } else {
    const arch = run('docker', 'run', '--rm', '--pull=never', '--network=none', '--platform=linux/amd64',
      '--cap-drop=ALL', '--security-opt=no-new-privileges', image, 'uname', '-m');
    report(arch === 'x86_64' ? 'OK' : 'FAIL', 'Pinned linux/amd64 toolchain launch (build still requires AVX2)', 'docker_launch_failed');
  }
}
if (local) {
  const ok = run('bazel', '--version') !== undefined;
  report(ok ? 'OK' : 'FAIL', ok ? 'Local Bazel available.' : 'Local Bazel unavailable. Check the selected toolchain.', 'bazel_unavailable');
} else checkDocker();
const packages = packageStatus();
if (packages.ok) report(packages.entries.length ? 'OK' : 'INFO', packages.entries.length
  ? `Verified ${packages.entries.length} locked Rattle package(s) offline.` : 'No locked Rattle packages.');
else if (machine) report('FAIL', 'Review locked dependencies privately before building.', 'packages_invalid');
else for (const entry of packages.entries) {
  // Detailed package errors may quote private paths from a malformed lock or
  // an untracked filename. Only missing/altered entries have validated names.
  if (entry.state === 'missing' || entry.state === 'altered') report('FAIL', `${entry.state} package: ${entry.name}. ${entry.advice}`);
  else if (entry.state !== 'verified') report('FAIL', 'Check hum-packages.lock and hum_packages/. Run ./hum package status privately for details.');
}
if (machine) {
  const arch = process.arch === 'x64' ? 'amd64' : process.arch;
  const message = local ? 'Hosted build runs as your account.' : 'The Docker builder can read the entire project and use the network.';
  console.log(JSON.stringify({schemaVersion:1, ok:!failure, platform:`${process.platform}-${arch}`, mode:local ? 'local' : 'docker',
    ...(failure ?? {code:'ready', message}), next:[], requiresApproval:false}));
} else {
  const generator = existsSync('host/new.mjs');
  const modules = generator ? 'node_modules' : 'host/node_modules';
  for (const [feature, names] of [['postgres', ['pg', 'pg-protocol']], ['identity', ['jose', 'oauth4webapi']], ['websocket', ['ws']], ['redis', ['ioredis']], ['s3', ['aws4']]]) {
    const installed = names.every(name => existsSync(`${modules}/${name}/package.json`));
    report(installed ? 'OK' : 'INFO', installed ? `${feature} installed` : `Optional in a project: ./hum add ${feature}`);
  }
  if (!process.exitCode) report('INFO', generator
    ? 'Run ./hum new --list to choose a starter.'
    : existsSync('host/triage-preview.mjs')
      ? 'Run ./hum preview for a private local inbox with disposable data.'
      : 'Run ./hum watch to serve this project on loopback.');
}
