const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const {
  findOffendingResolvedUrls,
  checkLockfile
} = require('./scripts/check-lockfile-registry');

const SCRIPT = path.join(__dirname, 'scripts', 'check-lockfile-registry.js');
const REPO_LOCKFILE = path.join(__dirname, 'package-lock.json');

function writeTempLockfile(contents) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lockfile-registry-'));
  const filePath = path.join(dir, 'package-lock.json');
  fs.writeFileSync(filePath, contents);
  return filePath;
}

function runScript(filePath) {
  return spawnSync(process.execPath, [SCRIPT, filePath], { encoding: 'utf8' });
}

test('current package-lock.json only uses https://registry.npmjs.org/', () => {
  expect(checkLockfile(REPO_LOCKFILE)).toEqual([]);
  const result = runScript(REPO_LOCKFILE);
  expect(result.status).toBe(0);
  expect(result.stdout).toContain('Lockfile registry URLs OK.');
});

test('fails when a resolved URL is not on the npm registry', () => {
  const lockfile = {
    lockfileVersion: 3,
    packages: {
      '': { name: 'fixture' },
      'node_modules/foo': {
        version: '1.0.0',
        resolved: 'https://npm.pkg.example.com/foo.tgz'
      }
    }
  };
  const filePath = writeTempLockfile(`${JSON.stringify(lockfile, null, 2)}\n`);
  expect(findOffendingResolvedUrls(lockfile)).toEqual([
    { name: 'node_modules/foo', resolved: 'https://npm.pkg.example.com/foo.tgz' }
  ]);

  const result = runScript(filePath);
  expect(result.status).toBe(1);
  expect(result.stderr).toContain('ERROR:');
  expect(result.stderr).toContain('https://npm.pkg.example.com/foo.tgz');
});

test('fails for http registry URLs and nested lockfile v1 dependencies', () => {
  const lockfile = {
    lockfileVersion: 1,
    dependencies: {
      foo: {
        version: '1.0.0',
        resolved: 'http://registry.npmjs.org/foo/-/foo-1.0.0.tgz',
        dependencies: {
          bar: {
            version: '2.0.0',
            resolved: 'https://registry.example.com/bar.tgz'
          }
        }
      }
    }
  };
  expect(findOffendingResolvedUrls(lockfile).map((entry) => entry.resolved)).toEqual([
    'http://registry.npmjs.org/foo/-/foo-1.0.0.tgz',
    'https://registry.example.com/bar.tgz'
  ]);
});

test('allows packages without a resolved URL', () => {
  const lockfile = {
    lockfileVersion: 3,
    packages: {
      '': { name: 'fixture' },
      'node_modules/local': {
        version: '1.0.0',
        resolved: 'file:../local'
      }
    }
  };
  expect(findOffendingResolvedUrls(lockfile)).toEqual([]);
});
