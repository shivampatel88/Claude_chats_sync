// Fails if manifest.json and package.json disagree on the version (both are bumped by hand).
const manifest = require("../manifest.json");
const pkg = require("../package.json");

if (manifest.version !== pkg.version) {
  console.error(`Version mismatch: manifest.json ${manifest.version}, package.json ${pkg.version}`);
  process.exit(1);
}
console.log(`Version ${pkg.version} matches in manifest.json and package.json`);
