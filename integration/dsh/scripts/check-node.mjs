// Keep this dependency-free so unsupported runtimes get an actionable error.
const [major, minor] = process.versions.node.split('.').map(Number);
if (major < 24 || (major === 24 && minor < 9)) {
  console.error('dsh-self-improvement requires Node >=24.9.0 (tested: 24.15.0). Switch Node versions before installing, building or testing; see README.dsh.md, Pinned host.');
  process.exit(1);
}
