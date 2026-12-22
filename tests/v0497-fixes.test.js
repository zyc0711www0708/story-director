import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import * as model from '../model.js';
import * as customApi from '../custom-api.js';
import * as selfUpdate from '../self-update.js';
import * as contextBudget from '../context-budget.js';
import { FIELD_PROMPTS } from '../prompt-fields.js';
import { createMessageRefreshQueue } from '../message-render.js';
import { directorFixture } from './prompt-fixture.js';

const source = fs.readFileSync(new URL('../index.js', import.meta.url), 'utf8');
const manifest = JSON.parse(fs.readFileSync(new URL('../manifest.json', import.meta.url), 'utf8'));
const bundledBook = JSON.parse(fs.readFileSync(new URL('../worldbook/story-director.json', import.meta.url), 'utf8'));
const code = source.slice(0, source.indexOf('\nlet appReady = false;'))
    .replace(/^import [\s\S]*? from ['"][^'"]+['"];\s*/gm, '')
    .replaceAll('import.meta.url', JSON.stringify(new URL('../index.js', import.meta.url).href));

function makeVmFixture({ worldNames = ['故事导演'], selected = [], installedVersion = '0.49.7', bundledVersion = '0.49.7', wiText = '', transcript = '' } = {}) {
    const selectedBooks = selected.slice();
    const worldInfo = { 故事导演: { srVersion: installedVersion, entries: {} } };
    const noop = () => {};
    const host = {
        name: 'chat-v0497',
        characterId: 0,
        groupId: null,
        chat: [],
        chatMetadata: {},
        characters: [{ name: '角色A', avatar: 'a.png' }],
        getCurrentChatId: () => 'chat-v0497',
        getMaxContextSize: () => 262144,
        loadWorldInfo: async () => ({ srVersion: installedVersion, entries: { 0: { comment: 't', content: 'c' } } }),
    };
    const mountCalls = [];
    const c = vm.createContext({
        ...model, ...customApi, ...selfUpdate, ...contextBudget,
        createMessageRefreshQueue, AbortController, URL, queueMicrotask,
        extension_settings: {},
        chat: host.chat,
        world_names: worldNames.slice(),
        selected_world_info: selectedBooks,
        world_info: worldInfo,
        onWorldInfoChange: (opts, name) => {
            mountCalls.push({ state: opts.state, name });
            const idx = selectedBooks.indexOf(name);
            if (opts.state === 'on' && idx === -1) selectedBooks.push(name);
            if (opts.state === 'off' && idx !== -1) selectedBooks.splice(idx, 1);
        },
        updateWorldInfoList: async () => {},
        loadWorldInfo: async () => ({ srVersion: installedVersion, entries: {} }),
        saveWorldInfo: async () => {},
        saveSettings: noop,
        saveSettingsDebounced: noop,
        saveChatDebounced: noop,
        updateMessageBlock: noop,
        setExtensionPrompt: noop,
        extension_prompt_types: { IN_CHAT: 1 },
        extension_prompt_roles: { SYSTEM: 0 },
        event_types: {},
        eventSource: { on: noop, removeListener: noop, emit: noop },
        mvuApiFor: () => ({ getMvuData: () => ({ stat_data: { [model.NS]: {} } }), replaceMvuData: async () => {} }),
        console: { info: noop, debug: noop, warn: noop, error: noop },
        fetch: async () => ({ ok: true, json: async () => ({ srVersion: bundledVersion, entries: { 0: { comment: 't', content: 'c' } } }) }),
        document: {
            querySelector: () => null,
            getElementById: () => null,
            createElement: () => ({
                textContent: '',
                get innerHTML() { return this.textContent.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;'); },
            }),
        },
        setInterval: () => 1, clearInterval: noop, setTimeout: () => 1, clearTimeout: noop,
        window: {
            SillyTavern: { getContext: () => host },
            StoryOracleAPI: {
                run: async () => '<StoryChapters>ok</StoryChapters>',
                context: {
                    getContext: () => host,
                    buildWorldInfo: async () => wiText,
                    buildTranscript: () => transcript,
                },
            },
            setTimeout: () => 1, clearTimeout: noop,
        },
    });
    vm.runInContext(code, c, { filename: 'index.js' });
    const run = s => vm.runInContext(s, c);
    return { run, mountCalls, selectedBooks };
}

test('v0.49.7 version is synchronized across manifest, index.js, and bundled worldbook', () => {
    assert.equal(manifest.version, '0.49.7');
    assert.match(source, /const VERSION = '0\.49\.7';/);
    assert.equal(bundledBook.srVersion, '0.49.7');
});

test('anti-omniscience and anti-ant-provoking-elephant rules are present in director and injection prompts', () => {
    const f = directorFixture();
    const chapterPrompt = f.build('buildChapterSystemPrompt');
    const epicPrompt = f.build('buildEpicSystemPrompt');
    const header = model.renderInjectionHeader({ mode: 'main' }).join('\n');

    assert.match(chapterPrompt, /防全知与信息边界/);
    assert.match(chapterPrompt, /表面暴露/);
    assert.match(chapterPrompt, /蚂蚁挑衅大象/);
    assert.match(chapterPrompt, /信息边界与实力位阶/);
    assert.match(epicPrompt, /主轴张力/);
    assert.match(header, /信息边界 · 防全知/);
    assert.match(header, /表面暴露/);
    assert.match(FIELD_PROMPTS.epic_line.content, /不必强行塞入敌对反派或低级挑衅/);
    assert.match(FIELD_PROMPTS.epic_chapters.content, /蚂蚁挑衅大象/);
    assert.match(FIELD_PROMPTS.chapter_goal.content, /不必强行制造敌对阻挠/);
});

test('installBundledWorldbook auto-mounts existing up-to-date book only when autoMountBook and autoDirector are enabled and not onlyCoop', async () => {
    const on = makeVmFixture({ selected: [] });
    on.run('Object.assign(settings(), { autoMountBook: true, autoDirector: true, onlyCoop: false });');
    const resOn = await on.run('installBundledWorldbook({ notify: false, ifMissing: true, ifOlderVersion: true })');
    assert.equal(resOn, 'up-to-date');
    assert.deepEqual(on.mountCalls, [{ state: 'on', name: '故事导演' }]);
    assert.ok(on.selectedBooks.includes('故事导演'));

    const paused = makeVmFixture({ selected: [] });
    paused.run('Object.assign(settings(), { autoMountBook: true, autoDirector: false, onlyCoop: false });');
    const resPaused = await paused.run('installBundledWorldbook({ notify: false, ifMissing: true, ifOlderVersion: true })');
    assert.equal(resPaused, 'up-to-date');
    assert.equal(paused.mountCalls.length, 0);

    const coopOnly = makeVmFixture({ selected: [] });
    coopOnly.run('Object.assign(settings(), { autoMountBook: true, autoDirector: true, onlyCoop: true });');
    const resCoop = await coopOnly.run('installBundledWorldbook({ notify: false, ifMissing: true, ifOlderVersion: true })');
    assert.equal(resCoop, 'up-to-date');
    assert.equal(coopOnly.mountCalls.length, 0);

    const existsBranch = makeVmFixture({ selected: [] });
    existsBranch.run('Object.assign(settings(), { autoMountBook: true, autoDirector: true, onlyCoop: false });');
    const resExists = await existsBranch.run('installBundledWorldbook({ notify: false, ifMissing: true, ifOlderVersion: false })');
    assert.equal(resExists, 'exists');
    assert.deepEqual(existsBranch.mountCalls, [{ state: 'on', name: '故事导演' }]);
});

test('collectContextBlocks uses full ST budget for worldbook without 0.75 cap and records hostSource', async () => {
    // 262144 - 4096(systemReserve) - default outputReserve(~16384 or 8192) => >230k tokens available.
    // Build a worldbook of ~200k tokens (well above 75% of 230k = 172.5k, below 100% available).
    const bigWi = '世界设定。\n'.repeat(55000); // 275,000 chars -> ~210,000 tokens
    const fx = makeVmFixture({ wiText: bigWi, transcript: '最近一轮对话正文。' });
    fx.run('Object.assign(settings(), { contextBudgetMode: "st", oracleWorldInfo: "st", storyTranscript: true });');
    await fx.run('collectContextBlocks("chapter")');
    const stats = fx.run('lastContextStats');
    assert.equal(stats.hostTokens, 262144);
    assert.equal(stats.hostSource, 'ST getMaxContextSize');
    assert.equal(stats.wiTruncated, false, 'worldbook must not be truncated by 0.75 cap');
    assert.ok(stats.wiTokens > 190000, `expected >190k tokens, got ${stats.wiTokens}`);
});
