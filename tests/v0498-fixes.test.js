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

function makeFixture({ customApiCfg = null, hasOracle = true } = {}) {
    model.setCoopScene(false);
    model.setInterludeWritesAllowed(false);
    const noop = () => {};
    const host = {
        name: 'chat-v0498',
        characterId: 0,
        groupId: null,
        chat: [],
        chatMetadata: {},
        characters: [{ name: '角色A', avatar: 'a.png' }],
        getCurrentChatId: () => 'chat-v0498',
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
            ...(hasOracle ? { StoryOracleAPI: { run: async () => '<StoryChapters>ok</StoryChapters>' } } : {}),
            setTimeout: () => 1, clearTimeout: noop,
        },
    });
    vm.runInContext(code, c, { filename: 'index.js' });
    const run = s => vm.runInContext(s, c);
    run('settings().run.chatId=chatKey();settings().run.armedAt=0;');
    run(`settings().story.主线={...emptyMain(),标题:'当前章',拍:['第一拍','第二拍','第三拍'],当前拍:1};
        settings().story.史诗={...emptyEpic(),标题:'篇章A',章内容:['章一','章二']};
        settings().story.间章=emptyInterlude();`);
    if (customApiCfg) {
        c.__customApiCfg = customApiCfg;
        run('settings().customApi = __customApiCfg;');
    }
    return { host, run, c };
}

test('v0.49.8 version matches across manifest.json and index.js', () => {
    assert.equal(manifest.version, '0.49.8');
    assert.match(source, /const VERSION = '0\.49\.8';/);
});

test('harvestReviewTag preserves sections III-V when <故事导演自检> is mentioned in inline backticks', () => {
    const f = makeFixture();
    const raw = [
        '<think_nya~>',
        '【三、创作细则与世界边界自查】',
        '3. 篇幅审查：严格按【一】到【五】分块换行，结尾附上`<故事导演自检>`审查块再收束。',
        '',
        '【四、场景空间与动作编排】',
        '荷花池畔晚风吹过，石桌上的冰霜逐渐化开。',
        '',
        '【五、对白语气与剧情起承转合】',
        '起承转合完整规划完毕。',
        '<故事导演自检>',
        '① 注入要我演的：侍女送汤',
        '② 我这一轮实际打算写：侍女送汤',
        '③ 两件事是不是一回事：是',
        '④ 缺的那一步在谁手里：NPC',
        '⑤ 结论：通过</故事导演自检>',
        '</think_nya~>',
        '<game>',
        '正文内容完整保留。',
        '</game>',
    ].join('\n');
    f.host.chat.push({ is_user: false, mes: raw });
    assert.equal(f.run('harvestReviewTag(0)'), true);
    assert.equal(f.run('settings().run.reviewFromReply.state'), '通过');
    const cleaned = f.host.chat[0].mes;
    assert.match(cleaned, /结尾附上`<故事导演自检>`审查块再收束/);
    assert.match(cleaned, /【四、场景空间与动作编排】/);
    assert.match(cleaned, /【五、对白语气与剧情起承转合】/);
    assert.match(cleaned, /<\/think_nya~>/);
    assert.match(cleaned, /<game>\n正文内容完整保留。\n<\/game>/);
    assert.doesNotMatch(cleaned, /⑤ 结论：通过/);
});

test('harvestReviewTag does not truncate on backtick mention without a real block, and still guards real unclosed tags', () => {
    const f1 = makeFixture();
    f1.host.chat.push({
        is_user: false,
        mes: '<think_nya~>\n【三】这里提了一句`<故事导演自检>`。\n【四】完整保留。\n</think_nya~>\n<game>正文</game>',
    });
    assert.equal(f1.run('harvestReviewTag(0)'), false);
    assert.match(f1.host.chat[0].mes, /【四】完整保留/);

    const f2 = makeFixture();
    f2.host.chat.push({
        is_user: false,
        mes: '<think_nya~>\n【五】规划。\n<故事导演自检>\n① 未闭合的自检\n</think_nya~>\n<game>正文保留</game>',
    });
    assert.equal(f2.run('harvestReviewTag(0)'), false);
    assert.match(f2.host.chat[0].mes, /<\/think_nya~>\n<game>正文保留<\/game>/);
    assert.doesNotMatch(f2.host.chat[0].mes, /未闭合的自检/);
});

test('normalizeReviewState and harvestReviewTag map rejection synonyms to 驳回 without matching 通过', () => {
    assert.equal(model.normalizeReviewState('不通过'), '驳回');
    assert.equal(model.normalizeReviewState('未通过（已换地点）'), '驳回');
    assert.equal(model.normalizeReviewState('已过时，无法执行'), '驳回');
    assert.equal(model.normalizeReviewState('不成立，需重排'), '驳回');
    assert.equal(model.normalizeReviewState('需要微调'), '调整');
    assert.equal(model.normalizeReviewState('缺少铺垫'), '缺铺垫');
    assert.equal(model.normalizeReviewState('通过'), '通过');

    const f = makeFixture();
    f.host.chat.push({ is_user: false, mes: '<故事导演自检>① 场景已切到魔都\n⑤ 结论：不通过</故事导演自检><game>正文</game>' });
    assert.equal(f.run('harvestReviewTag(0)'), true);
    assert.equal(f.run('settings().run.reviewFromReply.state'), '驳回');
});

test('handleBeatReview keeps reviewFromReply during redesignGap throttle and consumes it once gap passes', async () => {
    const f = makeFixture();
    f.host.chat.push(
        { is_user: false, is_system: false, mes: '1' },
        { is_user: false, is_system: false, mes: '2' },
        { is_user: false, is_system: false, mes: '3' },
        { is_user: false, is_system: false, mes: '4' },
    );
    f.run(`
        globalThis.replanCalls = [];
        generateChapter = async (opts) => { replanCalls.push(opts); return true; };
        Object.assign(settings(), { autoDirector: true, autoRedesign: true, redesignGap: 3 });
        settings().run.redesignAt = 3; // aiMessageCount() = 4 -> gap 1 < 3
        settings().run.reviewFromReply = { state: '驳回', note: '已跨时间换地点', chapterId: currentChapterId(), at: 4 };
    `);
    const throttled = await f.run('handleBeatReview()');
    assert.equal(throttled, false);
    assert.equal(f.run('settings().run.reviewFromReply?.state'), '驳回', 'throttled verdict must not be dropped');
    assert.equal(f.run('replanCalls.length'), 0);

    // Push 2 more AI replies so count = 6, 6 - 3 >= 3
    f.host.chat.push(
        { is_user: false, is_system: false, mes: '5' },
        { is_user: false, is_system: false, mes: '6' },
    );
    const triggered = await f.run('handleBeatReview()');
    assert.equal(triggered, true);
    assert.equal(f.run('settings().run.reviewFromReply'), null);
    assert.equal(f.run('replanCalls.length'), 1);
    assert.equal(f.run('replanCalls[0].rejected.state'), '驳回');
});

test('evaluateDirector auto-replans after 3 stalled rounds on the same beat and escalates stuck setup holds', async () => {
    const f = makeFixture();
    for (let i = 0; i < 6; i++) f.host.chat.push({ is_user: false, is_system: false, mes: '第' + i + '楼' });
    f.run(`
        globalThis.replanCalls = [];
        generateChapter = async (opts) => { replanCalls.push(opts); return true; };
        Object.assign(settings(), { autoDirector: true, autoRedesign: true, autoBeat: true, redesignGap: 3 });
        Object.assign(settings().run, { focusBeat: 1, focusBeatSince: 3, lastCount: 6, redesignAt: 0 });
    `);
    await f.run('evaluateDirector()');
    assert.equal(f.run('replanCalls.length'), 1);
    assert.equal(f.run('replanCalls[0].regenerate'), true);
    assert.equal(f.run('replanCalls[0].keep'), 0);

    const fSetup = makeFixture();
    for (let i = 0; i < 6; i++) fSetup.host.chat.push({ is_user: false, is_system: false, mes: '第' + i + '楼' });
    fSetup.run(`
        globalThis.replanCalls = [];
        generateChapter = async (opts) => { replanCalls.push(opts); return true; };
        Object.assign(settings(), { autoDirector: true, autoRedesign: true, redesignGap: 3 });
        Object.assign(settings().run, {
            focusBeat: 1,
            focusBeatSince: 3,
            redesignAt: 0,
            reviewFromReply: { state: '缺铺垫', note: '人已经不在博城了', chapterId: currentChapterId(), at: 6 },
        });
    `);
    const escalated = await fSetup.run('handleBeatReview()');
    assert.equal(escalated, true);
    assert.equal(fSetup.run('replanCalls.length'), 1);
    assert.equal(fSetup.run('replanCalls[0].rejected.state'), '驳回');
});

test('canRunDirectorModel recognizes standalone custom API without StoryOracleAPI', () => {
    const fCustom = makeFixture({
        hasOracle: false,
        customApiCfg: { mode: 'custom', endpoint: 'https://api.example.com/v1', model: 'gpt-test' },
    });
    assert.equal(fCustom.run('canRunDirectorModel()'), true);

    const fIncomplete = makeFixture({
        hasOracle: false,
        customApiCfg: { mode: 'custom', endpoint: '', model: 'gpt-test' },
    });
    assert.equal(fIncomplete.run('canRunDirectorModel()'), false);
});
