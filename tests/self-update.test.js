import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {
    UPDATE_REPO,
    UPDATE_BRANCH,
    compareVersions,
    detectInstalledFolder,
    selectDiscoveredExtension,
    fetchRemoteManifest,
    checkForUpdate,
    runSelfUpdate,
} from '../self-update.js';

test('manifest.json version matches index.js VERSION constant', () => {
    const manifest = JSON.parse(fs.readFileSync(new URL('../manifest.json', import.meta.url), 'utf8'));
    const indexSrc = fs.readFileSync(new URL('../index.js', import.meta.url), 'utf8');
    const match = indexSrc.match(/const VERSION = '([^']+)';/);
    assert.ok(match, 'VERSION constant found in index.js');
    assert.equal(manifest.version, match[1]);
    assert.match(manifest.version, /^\d+\.\d+\.\d+$/);
});

test('compareVersions handles patch, minor, major, leading v, and equal versions', () => {
    assert.equal(compareVersions('0.49.5', '0.49.4'), 1);
    assert.equal(compareVersions('v0.50.0', '0.49.9'), 1);
    assert.equal(compareVersions('1.0.0', '0.99.99'), 1);
    assert.equal(compareVersions('0.49.4', '0.49.4'), 0);
    assert.equal(compareVersions('0.49.4', '0.49.5'), -1);
    assert.equal(compareVersions('0.49', '0.49.0'), 0);
    assert.equal(compareVersions('0.49.5-beta', '0.49.4'), 1);
});

test('detectInstalledFolder and selectDiscoveredExtension handle local/global layouts', () => {
    assert.equal(
        detectInstalledFolder('http://127.0.0.1:8000/scripts/extensions/third-party/story-director/index.js'),
        'story-director',
    );
    assert.equal(
        detectInstalledFolder('http://127.0.0.1:8000/scripts/extensions/third-party/story-director-aqua/index.js'),
        'story-director-aqua',
    );
    assert.equal(detectInstalledFolder('file:///E:/custom/index.js', 'story-director'), 'story-director');

    const pickedLocal = selectDiscoveredExtension([
        { name: 'third-party/story-director', type: 'global' },
        { name: 'third-party/story-director', type: 'local' },
    ], 'story-director');
    assert.equal(pickedLocal.type, 'local');
    assert.equal(pickedLocal.extensionName, 'story-director');

    const pickedGlobal = selectDiscoveredExtension([
        { name: 'third-party/story-director-custom', type: 'global' },
    ], 'story-director-custom');
    assert.equal(pickedGlobal.type, 'global');
    assert.equal(pickedGlobal.extensionName, 'story-director-custom');

    assert.equal(selectDiscoveredExtension([{ name: 'third-party/other', type: 'local' }], 'story-director'), null);
});

test('fetchRemoteManifest and checkForUpdate fall back to mirror source', async () => {
    assert.equal(UPDATE_REPO, 'zyc0711www0708/story-director');
    assert.equal(UPDATE_BRANCH, 'main');

    const seen = [];
    const res = await checkForUpdate({
        currentVersion: '0.49.4',
        sources: [
            { label: 'primary', url: 'https://primary.example/manifest.json' },
            { label: 'mirror', url: 'https://mirror.example/manifest.json' },
        ],
        fetchImpl: async (url) => {
            seen.push(url);
            if (url.startsWith('https://primary.example')) throw new Error('network down');
            return { ok: true, json: async () => ({ version: '0.49.6', display_name: '故事导演' }) };
        },
    });
    assert.equal(seen.length, 2);
    assert.equal(res.available, true);
    assert.equal(res.latestVersion, '0.49.6');
    assert.equal(res.source, 'mirror');

    const upToDate = await fetchRemoteManifest({
        sources: [{ label: 'primary', url: 'https://primary.example/manifest.json' }],
        fetchImpl: async () => ({ ok: true, json: async () => ({ version: '0.49.5' }) }),
    });
    assert.equal(upToDate.version, '0.49.5');
});

test('runSelfUpdate discovers folder, updates local/global, handles isUpToDate, 403, and missing folder', async () => {
    const calls = [];
    const okRes = await runSelfUpdate({
        folderName: 'story-director',
        getContext: () => ({ getRequestHeaders: () => ({ 'X-CSRF-Token': 'abc' }) }),
        fetchImpl: async (url, opts) => {
            calls.push({ url, opts });
            if (url === '/api/extensions/discover') {
                return { ok: true, json: async () => [{ name: 'third-party/story-director', type: 'local' }] };
            }
            return { ok: true, json: async () => ({ isUpToDate: false, shortCommitHash: '1234abc' }) };
        },
    });
    assert.equal(okRes.updated, true);
    assert.equal(okRes.global, false);
    assert.equal(okRes.shortCommitHash, '1234abc');
    assert.equal(calls[1].url, '/api/extensions/update');
    assert.deepEqual(JSON.parse(calls[1].opts.body), { extensionName: 'story-director', global: false });

    const sameRes = await runSelfUpdate({
        folderName: 'story-director',
        getContext: () => ({ getRequestHeaders: () => ({}) }),
        fetchImpl: async (url) => url === '/api/extensions/discover'
            ? { ok: true, json: async () => [{ name: 'third-party/story-director', type: 'global' }] }
            : { ok: true, json: async () => ({ isUpToDate: true }) },
    });
    assert.equal(sameRes.updated, false);
    assert.equal(sameRes.isUpToDate, true);
    assert.equal(sameRes.global, true);

    await assert.rejects(
        () => runSelfUpdate({
            folderName: 'story-director',
            getContext: () => ({ getRequestHeaders: () => ({}) }),
            fetchImpl: async (url) => url === '/api/extensions/discover'
                ? { ok: true, json: async () => [{ name: 'third-party/story-director', type: 'global' }] }
                : { ok: false, status: 403, text: async () => 'forbidden' },
        }),
        /管理员账号/,
    );

    await assert.rejects(
        () => runSelfUpdate({
            folderName: 'story-director',
            getContext: () => ({ getRequestHeaders: () => ({}) }),
            fetchImpl: async () => ({ ok: true, json: async () => [] }),
        }),
        /未在酒馆扩展目录中找到本插件/,
    );
});
