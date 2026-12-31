const fs = require('fs');
const path = require('path');

const ALLOWED_PREFIX = 'https://registry.npmjs.org/';
const DEFAULT_LOCKFILE = 'package-lock.json';

function isHttpUrl(value) {
  return typeof value === 'string' && /^https?:\/\//i.test(value);
}

function collectResolvedEntries(lockfile) {
  const entries = [];

  function add(name, pkg) {
    if (pkg && typeof pkg.resolved === 'string') {
      entries.push({ name, resolved: pkg.resolved });
    }
  }

  function walkDependencies(dependencies, prefix) {
    if (!dependencies || typeof dependencies !== 'object') return;
    for (const [name, pkg] of Object.entries(dependencies)) {
      const id = prefix ? `${prefix} > ${name}` : name;
      add(id, pkg);
      if (pkg && pkg.dependencies) {
        walkDependencies(pkg.dependencies, id);
      }
    }
  }

  if (lockfile && typeof lockfile === 'object') {
    if (lockfile.packages && typeof lockfile.packages === 'object') {
      for (const [name, pkg] of Object.entries(lockfile.packages)) {
        add(name || '(root)', pkg);
      }
    }
    walkDependencies(lockfile.dependencies, '');
  }

  return entries;
}

function findOffendingResolvedUrls(lockfile) {
  return collectResolvedEntries(lockfile).filter(
    ({ resolved }) => isHttpUrl(resolved) && !resolved.startsWith(ALLOWED_PREFIX)
  );
}

function checkLockfile(filePath) {
  const raw = fs.readFileSync(filePath, 'utf8');
  const lockfile = JSON.parse(raw);
  return findOffendingResolvedUrls(lockfile);
}

function formatError(offenders, filePath) {
  const lines = [
    `ERROR: ${filePath} contains non-npmjs.org registry URLs. Remove private or inaccessible registry entries before merging.`,
    ...offenders.map(({ name, resolved }) => `  ${name}: ${resolved}`)
  ];
  return lines.join('\n');
}

function main(argv = process.argv.slice(2)) {
  const filePath = argv[0] || path.resolve(process.cwd(), DEFAULT_LOCKFILE);
  try {
    const offenders = checkLockfile(filePath);
    if (offenders.length > 0) {
      console.error(formatError(offenders, filePath));
      process.exitCode = 1;
      return 1;
    }
    console.log('Lockfile registry URLs OK.');
    return 0;
  } catch (error) {
    console.error(`ERROR: failed to validate lockfile registry URLs in ${filePath}: ${error.message}`);
    process.exitCode = 1;
    return 1;
  }
}

if (require.main === module) {
  main();
}

module.exports = {
  ALLOWED_PREFIX,
  collectResolvedEntries,
  findOffendingResolvedUrls,
  checkLockfile,
  formatError,
  main
};
