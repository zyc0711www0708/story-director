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

function makeFixture() {
    model.setCoopScene(false);
    model.setInterludeWritesAllowed(false);
    const noop = () => {};
    const host = {
        name: 'chat-v0499',
        characterId: 0,
        groupId: null,
        chat: [],
        chatMetadata: {},
        characters: [{ name: '角色A', avatar: 'a.png' }],
        getCurrentChatId: () => 'chat-v0499',
    };
    const data = { stat_data: { [model.NS]: {} } };
    const api = {
        getMvuData: () => structuredClone(data),
        replaceMvuData: async value => { Object.assign(data, structuredClone(value)); },
    };
    const c = vm.createContext({
        ...model, ...customApi, ...selfUpdate, ...contextBudget,
        createMessageRefreshQueue, AbortController, URL, queueMicrotask,
        extension_settings: {},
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
            StoryOracleAPI: { run: async () => '<StoryChapters>ok</StoryChapters>' },
            setTimeout: () => 1, clearTimeout: noop,
        },
    });
    vm.runInContext(code, c, { filename: 'index.js' });
    const run = s => vm.runInContext(s, c);
    run('settings().run.chatId=chatKey();settings().run.armedAt=0;');
    run(`settings().story.主线={...emptyMain(),标题:'陆家嘴酒店',拍:['第一拍','第二拍','第三拍'],当前拍:2};
        settings().story.史诗={...emptyEpic(),标题:'篇章A',章内容:['章一','章二'],更新到第几章:0};
        settings().story.间章=emptyInterlude();
        settings().story.支线={
            t3:{标题:'酒店旧支线',状态:'进行中',已落:false},
            t4:{标题:'九月约会支线',状态:'进行中',已落:false},
        };`);
    return { host, run, data };
}

test('v0.49.9 version matches across manifest.json and index.js', () => {
    assert.equal(manifest.version, '0.49.9');
    assert.match(source, /const VERSION = '0\.49\.9';/);
});

test('extractStoryDate reads visible header / MVU time while ignoring thinking block history and fantasy text', () => {
    const withThink = '<think_nya~>回想2015年9月1日入学那天…</think_nya~>\n<game>\n【2018年 | 11月17日 | 星期六 | 14:18 | 魔都·青天猎所】\n正文\n</game>';
    const d1 = model.extractStoryDate(withThink, null);
    assert.equal(d1?.label, '2018-11-17');

    const fromMvu = model.extractStoryDate('<game>没有时间栏的正文</game>', {
        世界状态: { 个人手札: { 时间: '2018年10月26日 星期五 09:00' } },
        人类NPC: { 穆宁雪: { 追踪信息: { 最后出现时间: '2016年07月15日' } } },
        故事导演: { 时间: '2025年01月01日' },
    });
    assert.equal(fromMvu?.label, '2018-10-26');

    assert.equal(model.extractStoryDate('<game>微风拂过古老的森林。</game>', { 角色: { 名字: '艾丽' } }), null);

    const sep = model.extractStoryDate('【2018年 | 09月22日 | 星期六 | 12:00】');
    const oct = model.extractStoryDate('【2018年 | 10月26日 | 星期五 | 12:00】');
    assert.equal(model.storyTimeJumpDays(sep.dayNumber, oct.dayNumber), 34);
    assert.equal(model.storyTimeJumpDays(oct.dayNumber, sep.dayNumber), 0);
});

test('evaluateDirector syncs focusBeat so 3-round stale auto-replan actually fires when focusBeat was desynced', async () => {
    const f = makeFixture();
    f.run(`
        globalThis.replanCalls = [];
        generateChapter = async (opts) => { replanCalls.push(opts); return true; };
        Object.assign(settings(), { autoDirector: true, autoRedesign: true, autoBeat: true, redesignGap: 3 });
        // Simulate legacy/desynced state: beat=2 but focusBeat=0
        Object.assign(settings().run, { focusBeat: 0, focusBeatSince: 0, redesignAt: 0 });
    `);
    for (let i = 1; i <= 4; i++) {
        f.host.chat.push({ is_user: false, is_system: false, mes: `第${i}楼` });
        await f.run('evaluateDirector()');
        if (i === 1) {
            assert.equal(f.run('settings().run.focusBeat'), 2, 'focusBeat must sync immediately to current beat');
            assert.equal(f.run('settings().run.focusBeatSince'), 1);
            assert.equal(f.run('replanCalls.length'), 0);
        }
    }
    assert.equal(f.run('replanCalls.length'), 1, 'stale auto-replan must fire after 3 stalled rounds');
    assert.equal(f.run('replanCalls[0].keep'), 1);
});

test('large time jump closes stale threads, archives chapter, evolves epic and restarts chapter immediately without affecting normal day-by-day play', async () => {
    const f = makeFixture();
    f.run(`
        globalThis.replanCalls = [];
        globalThis.epicCalls = [];
        generateChapter = async (opts) => { replanCalls.push(opts); return true; };
        generateEpic = async (opts) => { epicCalls.push(opts); return true; };
        Object.assign(settings(), { autoDirector: true, autoRedesign: true, autoBeat: true, autoEpic: true, redesignGap: 3 });
        settings().story.主线.当前拍 = 1;
        settings().story.主线.拍 = ['拍一','拍二','拍三','拍四'];
        settings().run.focusBeat = 1;
    `);
    // Normal progression: Day 1 -> Day 2 (beat lands each day) must NOT trigger time jump restart
    f.host.chat.push({ is_user: false, is_system: false, mes: '<game>【2018年 | 09月22日 | 10:00】第一天</game>' });
    await f.run('evaluateDirector()');
    assert.equal(f.run('settings().run.beatStoryDate'), '2018-09-22');
    assert.equal(f.run('replanCalls.length'), 0);

    f.host.chat.push({ is_user: false, is_system: false, mes: '<game>【2018年 | 09月24日 | 10:00】第三天</game>\n<UpdateVariable>_.set("故事导演.主线.本拍已落", true);</UpdateVariable>' });
    await f.run('evaluateDirector()');
    assert.equal(f.run('settings().story.主线.当前拍'), 2);
    assert.equal(f.run('settings().run.beatStoryDate'), '2018-09-24');
    assert.equal(f.run('replanCalls.length'), 0);

    // Big jump (+32 days) without landing beat -> must immediately close t3/t4 and restart chapter
    f.host.chat.push({ is_user: false, is_system: false, mes: '<game>【2018年 | 10月26日 | 10:00】杭州</game>' });
    await f.run('evaluateDirector()');
    await new Promise(r => setImmediate(r));
    assert.equal(f.run('settings().story.支线.t3.状态'), '已收尾');
    assert.equal(f.run('settings().story.支线.t4.状态'), '已收尾');
    assert.equal(f.run('epicCalls.length'), 1);
    assert.equal(f.run('epicCalls[0].mode'), 'evolve');
    assert.equal(f.run('replanCalls.length'), 1);
    assert.equal(f.run('replanCalls[0].restart'), true);
    assert.equal(f.run('replanCalls[0].keep'), 0);
    assert.equal(f.run('settings().run.beatStoryDate'), '2018-10-26');
});

test('second stale replan upgrades to full chapter restart and failed replan rolls back cooldown', async () => {
    const f = makeFixture();
    f.run(`
        globalThis.replanCalls = [];
        globalThis.nextOk = false;
        generateChapter = async (opts) => { replanCalls.push(opts); return nextOk; };
        Object.assign(settings(), { autoDirector: true, autoRedesign: true, autoBeat: true, redesignGap: 3 });
        Object.assign(settings().run, { focusBeat: 2, focusBeatSince: 1, redesignAt: 0, staleReplanCount: 0 });
    `);
    for (let i = 0; i < 4; i++) f.host.chat.push({ is_user: false, is_system: false, mes: `楼${i}` });

    // First stale replan fails -> cooldown rolled back and staleReplanCount restored
    await f.run('evaluateDirector()');
    await new Promise(r => setImmediate(r));
    assert.equal(f.run('replanCalls.length'), 1);
    assert.equal(f.run('replanCalls[0].keep'), 1);
    assert.equal(f.run('settings().run.redesignAt'), 0);
    assert.equal(f.run('settings().run.staleReplanCount'), 0);

    // Succeed first stale replan
    f.run('nextOk = true; settings().run.focusBeatSince = 1;');
    await f.run('evaluateDirector()');
    await new Promise(r => setImmediate(r));
    assert.equal(f.run('replanCalls.length'), 2);
    assert.equal(f.run('replanCalls[1].keep'), 1);
    assert.equal(f.run('settings().run.staleReplanCount'), 1);

    // Advance 3 stalled rounds -> second stale replan upgrades to full restart and retires stale sides
    for (let i = 0; i < 3; i++) f.host.chat.push({ is_user: false, is_system: false, mes: `新楼${i}` });
    await f.run('evaluateDirector()');
    await new Promise(r => setImmediate(r));
    assert.equal(f.run('replanCalls.length'), 3);
    assert.equal(f.run('replanCalls[2].restart'), true);
    assert.equal(f.run('replanCalls[2].keep'), 0);
    assert.equal(f.run('settings().story.支线.t3.状态'), '已收尾');
    assert.equal(f.run('settings().story.支线.t4.状态'), '已收尾');
});
