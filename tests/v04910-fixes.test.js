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

function makeFixture({ oracleReply = '' } = {}) {
    model.setCoopScene(false);
    model.setInterludeWritesAllowed(false);
    const noop = () => {};
    const host = {
        name: 'chat-v04910',
        characterId: 0,
        groupId: null,
        chat: [],
        chatMetadata: {},
        characters: [{ name: '角色A', avatar: 'a.png' }],
        getCurrentChatId: () => 'chat-v04910',
    };
    const data = { stat_data: { [model.NS]: {} } };
    const api = {
        getMvuData: () => structuredClone(data),
        replaceMvuData: async value => { Object.assign(data, structuredClone(value)); },
    };
    const nowHost = { innerHTML: '', querySelector: () => null, querySelectorAll: () => [] };
    const panelStub = { hidden: false, querySelector: sel => (sel === '.sd-now-tab' ? nowHost : null), querySelectorAll: () => [] };
    const c = vm.createContext({
        ...model, ...customApi, ...selfUpdate, ...contextBudget,
        createMessageRefreshQueue, AbortController, URL, queueMicrotask,
        extension_settings: {},
        selected_world_info: ['故事导演'],
        chat: host.chat,
        mvuApiFor: () => api,
        console: { info: noop, debug: noop, warn: noop, error: noop },
        saveSettingsDebounced: noop, saveChatDebounced: noop, updateMessageBlock: noop,
        setExtensionPrompt: noop, extension_prompt_types: { IN_CHAT: 1 }, extension_prompt_roles: { SYSTEM: 0 },
        event_types: {}, eventSource: { on: noop, removeListener: noop, emit: noop },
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
            Mvu: api,
            StoryOracleAPI: { run: async () => oracleReply },
            setTimeout: () => 1, clearTimeout: noop,
        },
    });
    vm.runInContext(code, c, { filename: 'index.js' });
    c.__panelStub = panelStub;
    vm.runInContext('panel = __panelStub;', c);
    const run = s => vm.runInContext(s, c);
    run('settings().run.chatId=chatKey();settings().run.armedAt=0;');
    run(`settings().story.主线={...emptyMain(),标题:'旧章',拍:['旧拍一','旧拍二','旧拍三'],当前拍:2};
        settings().story.史诗={...emptyEpic(),标题:'篇章A',章内容:['章一','章二'],更新到第几章:0};
        settings().story.间章=emptyInterlude();
        settings().story.支线={t3:{标题:'旧支线',状态:'进行中',已落:false}};`);
    return { host, run, nowHost, c };
}

test('v0.49.10 version matches across manifest.json and index.js', () => {
    assert.equal(manifest.version, '0.49.10');
    assert.match(source, /const VERSION = '0\.49\.10';/);
});

test('generateChapter auto-fills missing anchors in normal mode and strictly rejects in strengthened mode', async () => {
    const noAnchorReply = [
        '<StoryChapters>',
        '章标题: 新章无锚点',
        '篇章: 篇章A',
        '范围: 魔都',
        '章目标: 自然推进新剧情',
        '拍:',
        '1. 第一拍正文',
        '2. 第二拍正文',
        '3. 第三拍正文',
        '</StoryChapters>',
    ].join('\n');

    const normal = makeFixture({ oracleReply: noAnchorReply });
    normal.run('settings().strengthenOutline = false; askOracle = async () => ' + JSON.stringify(noAnchorReply) + ';');
    const okNormal = await normal.run('generateChapter({ quiet: true, force: true, restart: true })');
    assert.equal(okNormal, true);
    assert.equal(normal.run('settings().story.主线.标题'), '新章无锚点');
    assert.deepEqual(normal.run('settings().story.主线.剧情锚点'), ['第一拍正文', '第二拍正文', '第三拍正文']);

    const strict = makeFixture({ oracleReply: noAnchorReply });
    strict.run('settings().strengthenOutline = true; askOracle = async () => ' + JSON.stringify(noAnchorReply) + ';');
    const okStrict = await strict.run('generateChapter({ quiet: true, force: true, restart: true })');
    assert.equal(okStrict, false);
    assert.equal(strict.run('settings().story.主线.标题'), '旧章');
});

test('third strike evolves epic, retires stale sides and restarts chapter; failure rolls back cooldown and strikes', async () => {
    const fOk = makeFixture();
    for (let i = 0; i < 6; i++) fOk.host.chat.push({ is_user: false, is_system: false, mes: `楼${i}` });
    fOk.run(`
        globalThis.calls = { epic: [], chapter: [] };
        generateEpic = async (opts) => { calls.epic.push(opts); return true; };
        generateChapter = async (opts) => { calls.chapter.push(opts); return true; };
        Object.assign(settings(), { autoDirector: true, autoRedesign: true, redesignGap: 3 });
        settings().run.reviewStrikesFor = currentChapterId();
        settings().run.reviewStrikes = 2;
        settings().run.redesignAt = 0;
        settings().run.epicRewroteFor = '';
        settings().run.reviewFromReply = { state: '驳回', note: '旧章彻底失效', chapterId: currentChapterId(), at: 6 };
    `);
    const handled = await fOk.run('handleBeatReview()');
    assert.equal(handled, true);
    await new Promise(r => setImmediate(r));
    assert.equal(fOk.run('calls.epic.length'), 1);
    assert.equal(fOk.run('calls.epic[0].mode'), 'evolve');
    assert.equal(fOk.run('calls.chapter.length'), 1);
    assert.equal(fOk.run('calls.chapter[0].restart'), true);
    assert.equal(fOk.run('calls.chapter[0].keep'), 0);
    assert.equal(fOk.run('settings().story.支线.t3.状态'), '已收尾');

    const fFail = makeFixture();
    for (let i = 0; i < 6; i++) fFail.host.chat.push({ is_user: false, is_system: false, mes: `楼${i}` });
    fFail.run(`
        generateEpic = async () => true;
        generateChapter = async () => false;
        Object.assign(settings(), { autoDirector: true, autoRedesign: true, redesignGap: 3 });
        settings().run.reviewStrikesFor = currentChapterId();
        settings().run.reviewStrikes = 2;
        settings().run.redesignAt = 0;
        settings().run.epicRewroteFor = '';
        settings().run.reviewFromReply = { state: '驳回', note: '生成失败回滚测试', chapterId: currentChapterId(), at: 6 };
    `);
    await fFail.run('handleBeatReview()');
    await new Promise(r => setImmediate(r));
    assert.equal(fFail.run('settings().run.redesignAt'), 0);
    assert.equal(fFail.run('settings().run.reviewStrikes'), 2);
    assert.equal(fFail.run('settings().run.epicRewroteFor'), '');
});

test('renderNowTab surfaces cooldown and recent failure hints clearly', () => {
    const f = makeFixture();
    for (let i = 0; i < 4; i++) f.host.chat.push({ is_user: false, is_system: false, mes: `楼${i}` });
    f.run(`
        Object.assign(settings(), { redesignGap: 3 });
        settings().run.redesignAt = 3;
        settings().run.reviewFromReply = { state: '驳回', note: '等待冷却', chapterId: currentChapterId(), at: 4 };
        settings().run.lastError = { at: Date.now(), task: '下一章', kind: 'provider', 上游: 'timeout' };
        renderNowTab();
    `);
    assert.match(f.nowHost.innerHTML, /驳回重排冷却中：还差 2 轮/);
    assert.match(f.nowHost.innerHTML, /上次自动生成失败（下一章）：timeout/);
});
