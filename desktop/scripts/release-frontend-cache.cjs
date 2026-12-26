'use strict';
const fs = require('node:fs'), path = require('node:path'), crypto = require('node:crypto');
const { createTreeManifest, sha256 } = require('./runtime-cache.cjs');
const { prepareResourceDirectory } = require('./resource-preparation.cjs');
function inputFingerprint(frontend, env) {
  const hash = crypto.createHash('sha256');
  hash.update('release-vite-v2\0' + process.version + '\0' + fs.readFileSync(__filename));
  function visit(file, entry) {
    // Only top-level inputs are optional. A file that vanishes after readdir
    // must fail the scan rather than silently disappearing from its proof.
    if (!entry && !fs.existsSync(file)) return;
    const info = !entry || entry.isSymbolicLink() ? fs.statSync(file) : entry;
    if (info.isDirectory()) {
      const children = fs.readdirSync(file, { withFileTypes: true });
      children.sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
      for (const child of children) visit(path.join(file, child.name), child);
    } else hash.update(path.relative(frontend,file) + '\0' + sha256(file) + '\0');
  }
  // Test screenshots, running dev logs and editor output are NOT Vite inputs.
  // Traversing all of frontend/ made a cache check cost tens of seconds and
  // diagnostic output alone invalidated an otherwise identical release.
  for (const name of ['src','public','scripts']) visit(path.join(frontend,name));
  visit(path.resolve(frontend,'../shared'));
  for (const name of fs.readdirSync(frontend).sort()) {
    if (/^(?:index\.html|package(?:-lock)?\.json|vite\.config\.[cm]?[jt]s|(?:postcss|tailwind)\.config\.[cm]?[jt]s|tsconfig.*\.json|\.env(?:\..*)?|\.npmrc)$/.test(name)) visit(path.join(frontend,name));
  }
  for (const name of ['.package-lock.json','vite/package.json','vite/bin/vite.js']) visit(path.join(frontend,'node_modules',name));
  hash.update(JSON.stringify(Object.keys(env).filter(k=>/^(VITE_|NODE_ENV$|NODE_OPTIONS$)/.test(k)).sort().map(k=>[k,env[k]])));
  return hash.digest('hex');
}
async function buildReleaseFrontend(frontend, destination, build, { force = false, env = process.env } = {}) {
  const marker = destination + '.json';
  const fingerprint = inputFingerprint(frontend, env);
  let proof;
  try { proof = JSON.parse(fs.readFileSync(marker)); } catch { }
  if (!force && proof?.fingerprint === fingerprint && Array.isArray(proof.files) && proof.files.length) {
    // The complete manifest comparison already hashes every output. A separate
    // verifyFileManifest pass used to read the entire frontend twice per hit.
    try {
      if (JSON.stringify(createTreeManifest(destination)) === JSON.stringify(proof.files)) return { reused: true };
    } catch { /* Missing, corrupt or linked output: replace the complete tree. */ }
  }
  await prepareResourceDirectory(destination, async staging => {
    await build(staging);
    if (inputFingerprint(frontend, env) !== fingerprint) throw new Error('Frontend inputs changed during release build');
  });
  const temporary = marker + '.' + process.pid + '.tmp';
  fs.writeFileSync(temporary, JSON.stringify({ fingerprint, files: createTreeManifest(destination) }));
  fs.renameSync(temporary, marker);
  return { reused: false };
}
module.exports = { buildReleaseFrontend, inputFingerprint };
