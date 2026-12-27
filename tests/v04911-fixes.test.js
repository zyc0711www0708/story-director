import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import * as model from '../model.js';
import * as customApi from '../custom-api.js';
import * as selfUpdate from '../self-update.js';
import * as contextBudget from '../context-budget.js';
import { createMessageRefreshQueue } from '../message-render.js';

const source = fs.readFileSync(new URL('../index.js', import.meta.url), 'utf8');
const manifest = JSON.parse(fs.readFileSync(new URL('../manifest.json', import.meta.url), 'utf8'));
const code = source.slice(0, source.indexOf('\nlet appReady = false;'))
    .replace(/^import [\s\S]*? from ['"][^'"]+['"];\s*/gm, '')
    .replaceAll('import.meta.url', JSON.stringify(new URL('../index.js', import.meta.url).href));

function makeFixture({ initialBooks = ['故事导演', '其他世界书'] } = {}) {
    model.setCoopScene(false);
    model.setInterludeWritesAllowed(false);
    const noop = () => {};
    let currentChatId = 'chat-A';
    let requests = 0;
    let replaceWrites = 0;
    const events = new Map();
    const notices = [];
    const slots = {};
    const timers = [];
    const selectedBooks = [...initialBooks];
    const host = {
        characterId: 0,
        groupId: null,
        chat: [{ is_user: false, is_system: false, mes: '旧回复 <story_director_status>残留</story_director_status>' }],
        chatMetadata: {},
        characters: [{ name: '角色A', avatar: 'a.png' }],
        getCurrentChatId: () => currentChatId,
    };
    const data = { stat_data: { [model.NS]: {}, 角色卡: { 状态: '正常' } } };
    const api = {
        getMvuData: () => structuredClone(data),
        replaceMvuData: async value => {
            replaceWrites++;
            Object.assign(data, structuredClone(value));
        },
    };
    const powerHost = {
        innerHTML: '',
        classList: { toggle: noop },
        querySelector: () => null,
    };
    const nowHost = { innerHTML: '', querySelector: () => null, querySelectorAll: () => [] };
    const setHost = { innerHTML: '', querySelector: () => null, querySelectorAll: () => [] };
    const coopContent = { innerHTML: '' };
    const coopPage = { dataset: { tab: 'coop' }, hidden: true };
    const panelStub = {
        hidden: false,
        innerHTML: '',
        querySelector: sel => ({
            '.sd-powerbar': powerHost,
            '.sd-now-tab': nowHost,
            '.sd-set-tab': setHost,
            '.sd-coop-content': coopContent,
            '.sd-only-coop': { checked: false, addEventListener: noop },
            '.sd-close': {},
            '.sd-head': { addEventListener: noop },
        }[sel] ?? null),
        querySelectorAll: sel => (sel === '.sd-page' ? [coopPage] : []),
    };
    let coopOptions = null;
    const eventSource = {
        on: (name, fn) => {
            if (!events.has(name)) events.set(name, []);
            events.get(name).push(fn);
        },
        removeListener: noop,
        emit: (name, ...args) => {
            for (const fn of events.get(name) || []) fn(...args);
        },
    };
    const c = vm.createContext({
        ...model, ...customApi, ...selfUpdate, ...contextBudget,
        createMessageRefreshQueue, AbortController, URL, queueMicrotask,
        extension_settings: {},
        selected_world_info: selectedBooks,
        world_info: { globalSelect: [...selectedBooks] },
        world_names: ['故事导演', '其他世界书'],
        onWorldInfoChange: ({ state }, name) => {
            const idx = selectedBooks.indexOf(name);
            if (state === 'on' && idx === -1) selectedBooks.push(name);
            if (state === 'off' && idx !== -1) selectedBooks.splice(idx, 1);
        },
        chat: host.chat,
        mvuApiFor: () => api,
        setPromptEntries: noop,
        designTemplates: () => ({}),
        console: { info: noop, debug: noop, warn: noop, error: noop },
        saveSettings: noop,
        saveSettingsDebounced: noop,
        saveChatDebounced: noop,
        updateMessageBlock: noop,
        setExtensionPrompt: (slot, text) => { slots[slot] = text; },
        extension_prompt_types: { IN_CHAT: 1 },
        extension_prompt_roles: { SYSTEM: 0 },
        event_types: {
            CHAT_CHANGED: 'chat_changed',
            WORLDINFO_ENTRIES_LOADED: 'worldinfo_entries_loaded',
            WORLDINFO_SETTINGS_UPDATED: 'worldinfo_settings_updated',
        },
        eventSource,
        isGenerating: () => false,
        document: {
            body: { appendChild: noop },
            querySelector: () => null,
            getElementById: () => null,
            createElement: tag => (tag === 'aside' ? panelStub : {
                textContent: '',
                get innerHTML() { return this.textContent.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;'); },
            }),
        },
        setInterval: () => 1, clearInterval: noop, setTimeout: () => 1, clearTimeout: noop,
        window: {
            SillyTavern: { getContext: () => host },
            Mvu: api,
            StoryOracleAPI: { run: async () => { requests++; return '<StoryChapters>结果</StoryChapters>'; } },
            toastr: Object.fromEntries(['info', 'warning', 'error', 'success'].map(type => [type, message => notices.push({ type, message })])),
            confirm: () => true,
            setTimeout: (fn, delay) => timers.push({ fn, delay }),
            clearTimeout: noop,
        },
    });
    vm.runInContext(code, c, { filename: 'index.js' });
    c.__createCoop = opts => {
        coopOptions = opts;
        return {
            syncMvu: Object.assign(async () => {}, { updateLive: noop }),
            occupies: () => false,
            turnContext: () => ({ requiresDirectorReport: false }),
            injection: () => '<Coop>演出</Coop>',
            variableContract: () => '<Coop>好感契约</Coop>',
        };
    };
    vm.runInContext(`
        createCoopSystem = __createCoop;
        makeBubble = () => {};
        injectWandEntry = () => {};
        settings().autoInstallBook = false;
        settings().autoUpdateBook = false;
        init();
        settings().story.主线 = { ...emptyMain(), 标题: '第一章', 拍: ['第一拍', '第二拍', '第三拍'], 当前拍: 1 };
        settings().story.史诗 = { ...emptyEpic(), 标题: '篇章A', 章内容: ['章一', '章二'], 更新到第几章: 0 };
        settings().story.间章 = emptyInterlude();
        persistChatSlice();
        renderPower();
        renderNowTab();
        renderSetTab();
    `, c);
    const run = s => vm.runInContext(s, c);
    const prompt = key => slots[run('SLOT.' + key)];
    const settle = () => new Promise(resolve => setImmediate(resolve));
    const switchChat = async id => {
        currentChatId = id;
        eventSource.emit('chat_changed');
        await settle();
    };
    const setChatIdRaw = id => { currentChatId = id; };
    return {
        host, run, prompt, slots, selectedBooks, notices, events, eventSource,
        powerHost, nowHost, setHost, data, switchChat, setChatIdRaw, settle,
        coopOptions: () => coopOptions,
        requests: () => requests,
        replaceWrites: () => replaceWrites,
        resetCounts: () => { requests = 0; replaceWrites = 0; },
    };
}

test('v0.49.11 version matches across manifest.json and index.js', () => {
    assert.equal(manifest.version, '0.49.11');
    assert.match(source, /const VERSION = '0\.49\.11';/);
});

test('per-chat mute controls render directly below master controls in all three UI locations', () => {
    const f = makeFixture();
    const powerHtml = f.powerHost.innerHTML;
    assert.ok(powerHtml.indexOf('sd-chat-mute-btn') > powerHtml.indexOf('sd-power'));
    assert.doesNotMatch(powerHtml, /sd-only-coop/);

    const nowHtml = f.nowHost.innerHTML;
    assert.ok(nowHtml.indexOf('sd-toggle-chat-mute') > nowHtml.indexOf('sd-toggle-director'));

    const setHtml = f.setHost.innerHTML;
    assert.ok(setHtml.indexOf('name="chat-muted"') > setHtml.indexOf('name="auto-director"'));
});

test('muting current chat disables all prompts, worldbook, API calls, MVU writes, command interception and message cleanup', async () => {
    const f = makeFixture();
    await f.settle();
    f.run('syncMainInjection();');
    assert.match(f.prompt('main'), /第一章/);
    assert.ok(f.selectedBooks.includes('故事导演'));
    assert.equal(f.coopOptions().autoAllowed(), true);
    assert.ok(f.coopOptions().mvu());

    assert.equal(f.run('setChatMuted(true)'), true);
    await f.settle();
    for (const key of ['main', 'threads', 'interludes', 'contract', 'coop']) {
        assert.equal(f.prompt(key), '', `SLOT.${key} must be empty when muted`);
    }
    assert.equal(f.selectedBooks.includes('故事导演'), false);
    assert.equal(f.run('settings().bookUnmountedByChatMute'), true);
    assert.equal(f.coopOptions().autoAllowed(), false);
    assert.equal(f.coopOptions().mvu(), null);

    // WORLDINFO_ENTRIES_LOADED strips ALL entries of 故事导演 while preserving other books.
    const entries = [
        { world: '故事导演', comment: '规则说明', content: 'rule' },
        { world: '故事导演', comment: '[mvu_update] 契约', content: 'mvu' },
        { world: '其他世界书', comment: '设定', content: 'keep' },
    ];
    const groups = Object.fromEntries(['globalLore', 'characterLore', 'chatLore', 'personaLore'].map(k => [k, [...entries]]));
    f.eventSource.emit('worldinfo_entries_loaded', groups);
    for (const list of Object.values(groups)) assert.deepEqual(list, [entries[2]]);

    // No writes, no API calls, no command interception, no message cleanup.
    f.resetCounts();
    assert.equal(await f.run('ensureNamespace()'), false);
    assert.equal(await f.run('pushTokens()'), false);
    await f.run('evaluateDirector()');
    await f.run('forceOpenStory()');
    assert.match(f.run('generationBlockReason("下一章")'), /彻底关闭/);
    assert.equal(f.run('firstChapterBlocker().key'), 'chat-muted');
    assert.equal(f.run('cleanupStatusEchoInChat({ notify: false })'), 0);
    assert.match(f.host.chat[0].mes, /<story_director_status>/);
    const cmds = [{ type: 'set', args: ['故事导演.主线.本拍已落', 'true'] }];
    f.eventSource.emit('mag_command_parsed', f.data, cmds);
    assert.equal(cmds.length, 1, 'muted chat must not intercept or strip MVU commands');
    assert.equal(f.requests(), 0);
    assert.equal(f.replaceWrites(), 0);
});

test('per-chat mute stays isolated across chat switches and restores armedAt when unmuted', async () => {
    const f = makeFixture();
    assert.equal(f.run('setChatMuted(true)'), true);
    assert.equal(f.selectedBooks.includes('故事导演'), false);

    // Switch to chat-B: autoDirector stays on, worldbook re-mounts, injections resume.
    await f.switchChat('chat-B');
    assert.equal(f.run('isChatMuted(settings())'), false);
    assert.equal(f.run('settings().autoDirector'), true);
    assert.equal(f.selectedBooks.includes('故事导演'), true);
    assert.equal(f.run('settings().bookUnmountedByChatMute'), false);
    f.run("settings().story.主线 = { ...emptyMain(), 标题: 'B聊章', 拍: ['B1', 'B2'], 当前拍: 1 }; syncMainInjection();");
    assert.match(f.prompt('main'), /B聊章/);

    // Switch back to chat-A: muted state persists, worldbook temporarily unmounts, slots clear.
    await f.switchChat('chat-A');
    assert.equal(f.run('isChatMuted(settings())'), true);
    assert.equal(f.selectedBooks.includes('故事导演'), false);
    assert.equal(f.run('settings().bookUnmountedByChatMute'), true);
    assert.equal(f.prompt('main'), '');
    assert.equal(f.prompt('contract'), '');

    // Add history messages before unmuting chat-A; unmuting must re-arm armedAt.
    for (let i = 0; i < 5; i++) f.host.chat.push({ is_user: false, is_system: false, mes: `历史${i}` });
    assert.equal(f.run('setChatMuted(false)'), true);
    assert.equal(f.run('settings().run.armedAt'), 6);
    assert.equal(f.selectedBooks.includes('故事导演'), true);
    assert.match(f.prompt('main'), /第一章/);
});

test('master switch and chat mute worldbook bookkeeping cooperate without falsely mounting user-unmounted books', async () => {
    // Case 1: Mute chat-A -> turn master off -> switch to chat-B -> turn master on => worldbook re-mounts.
    const f1 = makeFixture();
    assert.equal(f1.run('setChatMuted(true)'), true);
    assert.equal(f1.selectedBooks.includes('故事导演'), false);
    assert.equal(f1.run('setMaster(false, { notify: false })'), true);
    assert.equal(f1.run('settings().bookMountedBySwitch'), true);
    assert.equal(f1.run('settings().bookUnmountedByChatMute'), false);
    await f1.switchChat('chat-B');
    assert.equal(f1.selectedBooks.includes('故事导演'), false, 'master is still off');
    assert.equal(f1.run('setMaster(true, { notify: false })'), true);
    assert.equal(f1.selectedBooks.includes('故事导演'), true);

    // Case 2: Mute chat-A -> turn master off -> turn master on in chat-A => stays unmounted in chat-A, mounts in chat-B.
    const f2 = makeFixture();
    assert.equal(f2.run('setChatMuted(true)'), true);
    assert.equal(f2.run('setMaster(false, { notify: false })'), true);
    assert.equal(f2.run('setMaster(true, { notify: false })'), true);
    assert.equal(f2.selectedBooks.includes('故事导演'), false);
    await f2.switchChat('chat-B');
    assert.equal(f2.selectedBooks.includes('故事导演'), true);

    // Case 3: User did not mount 故事导演 originally => mute and switch must NOT mount it.
    const f3 = makeFixture({ initialBooks: ['其他世界书'] });
    assert.equal(f3.run('setChatMuted(true)'), true);
    assert.equal(f3.run('settings().bookUnmountedByChatMute'), false);
    await f3.switchChat('chat-B');
    assert.equal(f3.selectedBooks.includes('故事导演'), false);
});

test('clearStory preserves chatMuted without writing MVU tokens, and setChatMuted fails when no chat is open', async () => {
    const f = makeFixture();
    await f.settle();
    assert.equal(f.run('setChatMuted(true)'), true);
    await f.settle();
    f.resetCounts();
    await f.run('clearStory()');
    assert.equal(f.run('isChatMuted(settings())'), true);
    assert.equal(f.replaceWrites(), 0);

    f.setChatIdRaw('');
    assert.equal(f.run('setChatMuted(false, { notify: false })'), false);
});
