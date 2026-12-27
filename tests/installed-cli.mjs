import {after} from 'node:test';
import {execFileSync} from 'node:child_process';
import {mkdtempSync, realpathSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
export const asset = `hum-${process.platform}-${process.arch === 'x64' ? 'amd64' : process.arch}`;
let build, base;
after(() => {
  if (base) rmSync(base, {recursive:true, force:true});
});

// Build just this host's CLI once. No renderer, compiler image or network.
export function distribution() {
  if (!build) {
    base = realpathSync(mkdtempSync(join(tmpdir(), 'hum-distribution-')));
    build = join(base, 'dist');
    execFileSync('bash', ['site/build.sh', '--cli', build], {cwd:root});
  }
  return build;
}

export function install(home, ...options) {
  const dir = distribution();
  return execFileSync('/bin/sh', [join(dir, 'install.sh'), '--offline', dir, ...options],
    {cwd:home, env:{HOME:home, PATH:'/usr/bin:/bin'}, encoding:'utf8', stdio:'pipe'});
}
