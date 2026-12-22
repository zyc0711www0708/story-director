import test from 'node:test';
import assert from 'node:assert/strict';
import {
    DEFAULT_HOST_CONTEXT_TOKENS,
    estimateTokens,
    stripThinkingForContext,
    resolveHostContextLimit,
    resolveHostContextTokens,
    trimTextToTokenBudget,
    packRecentTurnsByTokens,
    capWorldInfoText,
} from '../context-budget.js';

test('estimateTokens returns positive proportional counts for CJK and ASCII text', () => {
    assert.equal(estimateTokens(''), 0);
    const zh = estimateTokens('这是一段中文测试内容，用来估算上下文 token 数量。');
    const en = estimateTokens('This is an English test paragraph used to estimate context tokens.');
    assert.ok(zh > 15 && zh < 40, `unexpected zh tokens: ${zh}`);
    assert.ok(en > 10 && en < 35, `unexpected en tokens: ${en}`);
});

test('stripThinkingForContext removes thinking/control tags while keeping <game> body', () => {
    const raw = [
        '<think_nya~>',
        '1600字长思考不应该挤占正文上下文。',
        '<故事导演自检>⑤ 结论：通过</故事导演自检>',
        '</think_nya~>',
        '<game>',
        '雨丝斜打在青石板上，她撑开油纸伞停在廊下。',
        '</game>',
        '<UpdateVariable>_.set("a", 1);</UpdateVariable>',
        '<CoopReport>{"ok":true}</CoopReport>',
    ].join('\n');
    const cleaned = stripThinkingForContext(raw);
    assert.equal(cleaned, '<game>\n雨丝斜打在青石板上，她撑开油纸伞停在廊下。\n</game>');

    const reportOnly = '<report_nya~>规划内容</report_nya~>\n<think>内部思考</think>\n正文保留。';
    assert.equal(stripThinkingForContext(reportOnly), '正文保留。');
});

test('resolveHostContextLimit follows priority order and falls back to 1M ignoring stale 2048 default', () => {
    assert.equal(DEFAULT_HOST_CONTEXT_TOKENS, 1048576);
    assert.deepEqual(
        resolveHostContextLimit(
            { getMaxContextSize: () => 200000, chatCompletionSettings: { openai_max_context: 100000 } },
            { getMaxPromptTokens: () => 290000, getMaxContextTokens: () => 300000 },
        ),
        { tokens: 290000, source: 'ST getMaxPromptTokens' },
    );
    assert.deepEqual(
        resolveHostContextLimit(
            { getMaxContextSize: () => 200000 },
            { getMaxContextTokens: () => 310000 },
        ),
        { tokens: 310000, source: 'ST getMaxContextTokens' },
    );
    assert.deepEqual(
        resolveHostContextLimit({ getMaxContextSize: () => 200000, chatCompletionSettings: { openai_max_context: 100000 } }),
        { tokens: 200000, source: 'ST getMaxContextSize' },
    );
    assert.deepEqual(
        resolveHostContextLimit({ getMaxContextSize: () => 0, chatCompletionSettings: { openai_max_context: 256000 } }),
        { tokens: 256000, source: 'ST openai_max_context' },
    );
    assert.deepEqual(
        resolveHostContextLimit({ maxContext: 2048 }, { oaiSettings: { openai_max_context: 280000 } }),
        { tokens: 280000, source: 'ST openai_max_context' },
    );
    assert.deepEqual(
        resolveHostContextLimit({ maxContext: 2048 }, { doc: { getElementById: id => (id === 'openai_max_context' ? { value: '262144' } : null) } }),
        { tokens: 262144, source: 'ST DOM #openai_max_context' },
    );
    assert.deepEqual(
        resolveHostContextLimit({ maxContext: 2048 }, { doc: { getElementById: () => ({ value: '4096' }) } }),
        { tokens: 1048576, source: '1M 默认兜底' },
    );
    assert.equal(resolveHostContextTokens({ maxContext: 2048 }), 1048576);
    assert.equal(resolveHostContextTokens({ maxContext: 65536 }), 65536);
    assert.equal(resolveHostContextTokens(null), 1048576);
});

test('capWorldInfoText keeps full 120k worldbook in st mode when within token budget and supports manual 0=unlimited', () => {
    const bigWi = '世界观设定条目。\n'.repeat(13000); // ~117,000 chars (~78k-88k tokens)
    const stFull = capWorldInfoText(bigWi, { mode: 'st', maxTokens: 200000 });
    assert.equal(stFull.truncated, false);
    assert.equal(stFull.text, bigWi);
    assert.ok(stFull.chars > 100000);

    const stTrimmed = capWorldInfoText(bigWi, { mode: 'st', maxTokens: 1000 });
    assert.equal(stTrimmed.truncated, true);
    assert.ok(stTrimmed.tokens <= 1000);

    const manualUnlimited = capWorldInfoText(bigWi, { mode: 'manual', manualLimit: 0 });
    assert.equal(manualUnlimited.truncated, false);
    assert.equal(manualUnlimited.text, bigWi);

    const manualCapped = capWorldInfoText(bigWi, { mode: 'manual', manualLimit: 5000 });
    assert.equal(manualCapped.truncated, true);
    assert.ok(manualCapped.text.includes('5000'));
});

test('packRecentTurnsByTokens strips thinking and packs newest turns within budget', () => {
    const turns = [
        { name: '你', text: '第一轮输入' },
        { name: '角色A', text: '<think_nya~>' + '思考'.repeat(600) + '</think_nya~>\n<game>第一轮正文</game>' },
        { name: '你', text: '第二轮输入' },
        { name: '角色A', text: '<think_nya~>' + '思考'.repeat(600) + '</think_nya~>\n<game>第二轮正文</game>' },
        { name: '你', text: '最新一轮输入' },
        { name: '角色A', text: '<think_nya~>' + '思考'.repeat(600) + '</think_nya~>\n<game>最新一轮正文</game>' },
    ];
    const packed = packRecentTurnsByTokens(turns, 120);
    assert.equal(packed.keptTurns, 6);
    assert.equal(packed.truncated, false);
    assert.doesNotMatch(packed.text, /think_nya/);
    assert.match(packed.text, /最新一轮正文/);

    const tight = packRecentTurnsByTokens(turns, 35);
    assert.equal(tight.truncated, true);
    assert.match(tight.text, /最新一轮正文/);
    assert.doesNotMatch(tight.text, /第一轮输入/);

    const tail = trimTextToTokenBudget('旧内容'.repeat(200) + '最新结尾', 40, { fromEnd: true });
    assert.equal(tail.truncated, true);
    assert.match(tail.text, /最新结尾/);
});
