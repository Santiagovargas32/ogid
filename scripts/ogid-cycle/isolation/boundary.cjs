const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const { createRequire } = require('node:module');
const resolveProject = createRequire('/work/backend/package.json');
assert.deepEqual(Object.keys(os.networkInterfaces()), ['lo']);
assert.equal(fs.readFileSync('/proc/net/route', 'utf8').trim().split('\n').length, 1);
assert.notEqual(fs.readlinkSync('/proc/self/ns/net'), process.argv[2]);
assert.notEqual(fs.readlinkSync('/proc/self/ns/mnt'), process.argv[3]);
assert.notEqual(fs.readlinkSync('/proc/self/ns/pid'), process.argv[4]);
assert.deepEqual(fs.readdirSync('/home'), ['isolated']);
assert.equal(process.version, 'v26.13.1');
for (const path of [ '/svr', '/run/user', '/etc', '/var/lib', '/dev/nvidia0', '/root', '/tool', '/module', '/install', '/work/.git']) {
  assert.equal(fs.existsSync(path), false, path + ' was visible');
}
for (const name of ['OGID_BOUNDARY_TEST_SECRET', 'OPENAI_API_KEY', 'GH_TOKEN', 'GITHUB_TOKEN', 'SSH_AUTH_SOCK', 'OGID_DB', 'NODE_OPTIONS']) {
  assert.equal(process.env[name], undefined, name + ' was inherited');
}
for (const path of ['/work/.write-probe', '/work/backend/node_modules/.write-probe', '/runtime/.write-probe']) {
  assert.throws(() => fs.writeFileSync(path, '', { flag: 'wx' }),
    { code: 'EROFS' }, path + ' unexpectedly writable');
}
for (const resource of ['/tmp/.write-probe', '/home/isolated/.write-probe']) {
  fs.writeFileSync(resource, 'within boundary', { flag: 'wx' });
  assert.equal(fs.readFileSync(resource, 'utf8'), 'within boundary');
  fs.unlinkSync(resource);
}
for (const name of ['ajv', 'parse5', 'parse5-htmlparser2-tree-adapter', 'htmlparser2', 'dom-serializer', 'express', 'better-sqlite3']) {
  assert.match(resolveProject.resolve(name), /^\/work\/backend\/node_modules\//);
}
const db = new (resolveProject('better-sqlite3'))(':memory:');
assert.equal(db.prepare('select 42 AS value').get().value, 42);
db.close();
console.log('PASS: namespaces, no host network/host HOME/production dirs/credentials, runtime+source+deps read-only, tmp scratch writable, native SQLite dependency available');
