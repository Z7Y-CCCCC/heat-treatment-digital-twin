const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createTreeManifest, verifyFileManifest } = require('./runtime-cache.cjs');
test('mixed-size files hash exactly their own bytes across buffer boundaries', t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cache-read-boundary-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const expected = [2097153, 1, 0, 1048576, 1048575, 17].map((size, i) => {
        const name = String(i), data = Buffer.alloc(size, i + 1);
        fs.writeFileSync(path.join(root, name), data);
        return { name, sha256: require('node:crypto').createHash('sha256').update(data).digest('hex') };
    });
    assert.deepEqual(createTreeManifest(root), expected);
    assert.equal(verifyFileManifest(root, expected), true);
    fs.writeFileSync(path.join(root, '1'), 'x');
    assert.equal(verifyFileManifest(root, expected), false);
});
test('in-output success marker is excluded from the output proof and cannot invalidate itself', t => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'cache-marker-'));
    t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
    fs.writeFileSync(path.join(directory, 'app.dll'), 'output');
    fs.writeFileSync(path.join(directory, '.admin-host-build.json'), 'old');
    const proof = createTreeManifest(directory, ['.admin-host-build.json']);
    fs.writeFileSync(path.join(directory, '.admin-host-build.json'), JSON.stringify({files:proof}));
    assert.equal(verifyFileManifest(directory, proof), true);
    assert.equal(proof.length, 1);
});

test('runtime cache validates nested DLLs and invalidates changed or missing files', t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'runtime-cache-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    fs.mkdirSync(path.join(root, 'locales'));
    fs.writeFileSync(path.join(root, 'runtime.exe'), 'executable');
    const nested = path.join(root, 'locales', 'zh.dll');
    fs.writeFileSync(nested, 'original');
    const manifest = createTreeManifest(root);
    assert.equal(verifyFileManifest(root, manifest), true);
    fs.writeFileSync(nested, 'modified');
    assert.equal(verifyFileManifest(root, manifest), false);
    fs.writeFileSync(nested, 'original');
    assert.equal(verifyFileManifest(root, manifest), true);
    fs.unlinkSync(nested);
    assert.equal(verifyFileManifest(root, manifest), false);
});

test('runtime cache rejects malformed and escaping manifests', () => {
    for (const manifest of [null, [], [{}], [{ name: '../outside', sha256: 'x' }], [{ name: '/absolute', sha256: 'x' }]]) {
        assert.equal(verifyFileManifest(os.tmpdir(), manifest), false);
    }
});
