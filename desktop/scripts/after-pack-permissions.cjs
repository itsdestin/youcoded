// afterPack: nothing in the packaged app may be writable by other users. Electron's Linux download
// ships 0666 files, which packages would keep. Runs before fuses and signing.
// Pinned by tests/after-pack-permissions.test.ts.
const fs = require('node:fs');
const path = require('node:path');

function removeOthersWrite(root) {
  const fix = (p, st) => { if (st.mode & 0o022) fs.chmodSync(p, st.mode & 0o7755); };
  const walk = (dir) => {
    fix(dir, fs.lstatSync(dir));
    for (const name of fs.readdirSync(dir)) {
      const p = path.join(dir, name);
      const st = fs.lstatSync(p);
      if (st.isSymbolicLink()) continue; // a link's own mode is ignored; its target is fixed where it lives
      if (st.isDirectory()) walk(p); else fix(p, st);
    }
  };
  walk(root);
}

async function afterPack(context) {
  if (context.electronPlatformName === 'win32') return;
  removeOthersWrite(context.appOutDir);
}

module.exports = afterPack;
module.exports.default = afterPack;
module.exports.removeOthersWrite = removeOthersWrite;
