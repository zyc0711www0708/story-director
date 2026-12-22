import test from 'node:test';
import assert from 'node:assert/strict';
import {
    normalizeCustomApiConfig,
    normalizeChatUrl,
    normalizeModelsUrl,
    extractModelIds,
    extractNonStreamContent,
    parseSseLine,
    buildBackendForwardPayload,
    buildBackendModelsPayload,
    upsertApiProfile,
    applyApiProfile,
    deleteApiProfile,
    fetchCustomModels,
    runCustomApi,
    testCustomApiConnection,
} from '../custom-api.js';

function makeStreamResponse(chunks, { ok = true, status = 200, statusText = 'OK' } = {}) {
    const encoder = new TextEncoder();
    const stream = new ReadableStream({
        start(controller) {
            for (const c of chunks) controller.enqueue(encoder.encode(c));
            controller.close();
        },
    });
    return { ok, status, statusText, body: stream, text: async () => chunks.join('') };
}

test('URL normalization handles bare host, /v1, /chat/completions, /models, and rawUrl', () => {
    assert.equal(normalizeChatUrl('https://relay.example.com'), 'https://relay.example.com/v1/chat/completions');
    assert.equal(normalizeChatUrl('https://relay.example.com/'), 'https://relay.example.com/v1/chat/completions');
    assert.equal(normalizeChatUrl('https://relay.example.com/v1'), 'https://relay.example.com/v1/chat/completions');
    assert.equal(normalizeChatUrl('https://relay.example.com/custom', true), 'https://relay.example.com/custom/chat/completions');
    assert.equal(normalizeChatUrl('https://relay.example.com/v1/chat/completions'), 'https://relay.example.com/v1/chat/completions');

    assert.equal(normalizeModelsUrl('https://relay.example.com'), 'https://relay.example.com/v1/models');
    assert.equal(normalizeModelsUrl('https://relay.example.com/v1'), 'https://relay.example.com/v1/models');
    assert.equal(normalizeModelsUrl('https://relay.example.com/v1/chat/completions'), 'https://relay.example.com/v1/models');
    assert.equal(normalizeModelsUrl('https://relay.example.com/custom', true), 'https://relay.example.com/custom/models');
    assert.equal(normalizeModelsUrl('https://relay.example.com/v1/models'), 'https://relay.example.com/v1/models');
});

test('extractModelIds, extractNonStreamContent, and parseSseLine handle common formats', () => {
    assert.deepEqual(
        extractModelIds({ data: [{ id: 'gpt-4.1' }, { id: 'gemini-2.5-pro' }, { id: 'gpt-4.1' }, 'claude-4'] }),
        ['claude-4', 'gemini-2.5-pro', 'gpt-4.1'],
    );
    assert.deepEqual(extractModelIds({ models: [{ name: 'm-b' }, { id: 'm-a' }] }), ['m-a', 'm-b']);

    assert.equal(extractNonStreamContent({ choices: [{ message: { content: 'OK' } }] }), 'OK');
    assert.equal(extractNonStreamContent(JSON.stringify({ choices: [{ message: { content: [{ type: 'text', text: 'A' }, { type: 'text', text: 'B' }] } }] })), 'AB');
    assert.equal(extractNonStreamContent('not-json'), '');

    assert.deepEqual(parseSseLine('data: [DONE]'), { done: true, isData: true });
    assert.deepEqual(parseSseLine('data: {"choices":[{"delta":{"content":"你好"},"finish_reason":null}]}'), {
        content: '你好',
        finishReason: '',
        isData: true,
    });
    assert.equal(parseSseLine('data: {"error":{"message":"rate limit"}}').error, 'rate limit');
    assert.deepEqual(parseSseLine(': keepalive'), { skip: true, isData: false });
});

test('backend proxy payloads match SillyTavern custom source format', () => {
    const fwd = buildBackendForwardPayload('https://relay.example.com/v1/chat/completions', 'sk-test', {
        model: 'gemini-2.5-pro',
        messages: [{ role: 'user', content: 'hi' }],
        max_tokens: 4096,
        stream: true,
        temperature: 0.6,
    });
    assert.equal(fwd.chat_completion_source, 'custom');
    assert.equal(fwd.custom_url, 'https://relay.example.com/v1');
    assert.deepEqual(JSON.parse(fwd.custom_include_headers), { Authorization: 'Bearer sk-test' });
    assert.equal(fwd.model, 'gemini-2.5-pro');
    assert.equal(fwd.stream, true);
    assert.equal(fwd.temperature, 0.6);

    const models = buildBackendModelsPayload('https://relay.example.com/custom', 'sk-abc', true);
    assert.equal(models.chat_completion_source, 'custom');
    assert.equal(models.custom_url, 'https://relay.example.com/custom');
    assert.deepEqual(JSON.parse(models.custom_include_headers), { Authorization: 'Bearer sk-abc' });
});

test('profile save, overwrite, switch, and delete work cleanly', () => {
    let cfg = normalizeCustomApiConfig({ mode: 'custom', endpoint: 'https://a.example.com', apiKey: 'sk-1', model: 'model-a' });
    const saved1 = upsertApiProfile(cfg, '配置A');
    assert.equal(saved1.overwritten, false);
    assert.equal(saved1.config.profiles.length, 1);
    const idA = saved1.profile.id;

    cfg = { ...saved1.config, endpoint: 'https://b.example.com', apiKey: 'sk-2', model: 'model-b' };
    const saved2 = upsertApiProfile(cfg, '配置B', { overwriteId: '' });
    assert.equal(saved2.config.profiles.length, 2);
    const idB = saved2.profile.id;

    const overwrittenA = upsertApiProfile({ ...saved2.config, model: 'model-a2' }, '配置A改', { overwriteId: idA });
    assert.equal(overwrittenA.overwritten, true);
    assert.equal(overwrittenA.config.profiles.length, 2);

    const switched = applyApiProfile(overwrittenA.config, idB);
    assert.equal(switched.endpoint, 'https://b.example.com');
    assert.equal(switched.model, 'model-b');
    assert.equal(switched.activeProfileId, idB);

    const deleted = deleteApiProfile(switched, idB);
    assert.equal(deleted.profiles.length, 1);
    assert.equal(deleted.activeProfileId, '');
});

test('fetchCustomModels works via direct fetch and SillyTavern backend proxy', async () => {
    const directCalls = [];
    const modelsDirect = await fetchCustomModels(
        { endpoint: 'https://relay.example.com', apiKey: 'sk-dir', viaBackend: false },
        {
            fetchImpl: async (url, opts) => {
                directCalls.push({ url, opts });
                return { ok: true, json: async () => ({ data: [{ id: 'm-2' }, { id: 'm-1' }] }) };
            },
        },
    );
    assert.deepEqual(modelsDirect, ['m-1', 'm-2']);
    assert.equal(directCalls[0].url, 'https://relay.example.com/v1/models');
    assert.equal(directCalls[0].opts.headers.Authorization, 'Bearer sk-dir');

    const backendCalls = [];
    const modelsBackend = await fetchCustomModels(
        { endpoint: 'https://relay.example.com/v1', apiKey: 'sk-bk', viaBackend: true },
        {
            getContext: () => ({ getRequestHeaders: () => ({ 'X-CSRF-Token': 'tok' }) }),
            fetchImpl: async (url, opts) => {
                backendCalls.push({ url, opts });
                return { ok: true, json: async () => ({ data: [{ id: 'bk-model' }] }) };
            },
        },
    );
    assert.deepEqual(modelsBackend, ['bk-model']);
    assert.equal(backendCalls[0].url, '/api/backends/chat-completions/status');
    assert.equal(backendCalls[0].opts.headers['X-CSRF-Token'], 'tok');

    await assert.rejects(
        () => fetchCustomModels(
            { endpoint: 'https://relay.example.com', viaBackend: true },
            {
                getContext: () => ({ getRequestHeaders: () => ({}) }),
                fetchImpl: async () => ({ ok: true, json: async () => ({ error: true }) }),
            },
        ),
        /酒馆后端代发拉取模型失败/,
    );
});

test('runCustomApi streams cumulative text, falls back from non-SSE JSON, and reports mid-stream errors', async () => {
    const deltas = [];
    const text = await runCustomApi(
        { endpoint: 'https://relay.example.com', apiKey: 'sk-1', model: 'g-1', viaBackend: false, stream: true },
        [{ role: 'user', content: 'hi' }],
        {
            onDelta: full => deltas.push(full),
            fetchImpl: async () => makeStreamResponse([
                'data: {"choices":[{"delta":{"content":"你"}}]}\n\n',
                'data: {"choices":[{"delta":{"content":"好"}}]}\n',
                'data: [DONE]\n',
            ]),
        },
    );
    assert.equal(text, '你好');
    assert.deepEqual(deltas, ['你', '你好']);

    const fallback = await runCustomApi(
        { endpoint: 'https://relay.example.com', apiKey: 'sk-1', model: 'g-1', viaBackend: false, stream: true },
        [{ role: 'user', content: 'hi' }],
        {
            fetchImpl: async () => makeStreamResponse([JSON.stringify({ choices: [{ message: { content: '普通JSON回复' } }] })]),
        },
    );
    assert.equal(fallback, '普通JSON回复');

    await assert.rejects(
        () => runCustomApi(
            { endpoint: 'https://relay.example.com', apiKey: 'sk-1', model: 'g-1', viaBackend: false, stream: true },
            [{ role: 'user', content: 'hi' }],
            {
                fetchImpl: async () => makeStreamResponse([
                    'data: {"choices":[{"delta":{"content":"半截"}}]}\n',
                    'data: {"error":{"message":"upstream_capacity_exhausted"}}\n',
                ]),
            },
        ),
        /upstream_capacity_exhausted/,
    );
});

test('runCustomApi works via SillyTavern backend proxy in both stream and non-stream modes', async () => {
    const deltas = [];
    const streamed = await runCustomApi(
        { endpoint: 'https://relay.example.com', apiKey: 'sk-1', model: 'g-1', viaBackend: true, stream: true },
        [{ role: 'user', content: 'hello' }],
        {
            onDelta: full => deltas.push(full),
            getContext: () => ({
                ChatCompletionService: {
                    processRequest: async (payload) => {
                        assert.equal(payload.chat_completion_source, 'custom');
                        assert.equal(payload.stream, true);
                        assert.equal(payload.max_tokens, 8192);
                        return async function* () {
                            yield { text: '甲' };
                            yield { text: '甲乙' };
                        };
                    },
                },
            }),
        },
    );
    assert.equal(streamed, '甲乙');
    assert.deepEqual(deltas, ['甲', '甲乙']);

    const nonStream = await runCustomApi(
        { endpoint: 'https://relay.example.com', apiKey: 'sk-1', model: 'g-1', viaBackend: true, stream: false, sendTemperature: true, temperature: 0.45 },
        [{ role: 'user', content: 'hello' }],
        {
            getContext: () => ({
                ChatCompletionService: {
                    processRequest: async (payload) => {
                        assert.equal(payload.stream, false);
                        assert.equal(payload.temperature, 0.45);
                        return { content: '完成' };
                    },
                },
            }),
        },
    );
    assert.equal(nonStream, '完成');
});

test('testCustomApiConnection tests chat when model set and models endpoint when model empty', async () => {
    const chatRes = await testCustomApiConnection(
        { endpoint: 'https://relay.example.com', apiKey: 'sk-1', model: 'g-1', viaBackend: false },
        {
            fetchImpl: async () => ({
                ok: true,
                text: async () => JSON.stringify({ choices: [{ message: { content: 'OK' } }] }),
            }),
        },
    );
    assert.equal(chatRes.ok, true);
    assert.equal(chatRes.kind, 'chat');
    assert.match(chatRes.message, /OK/);

    const modelRes = await testCustomApiConnection(
        { endpoint: 'https://relay.example.com', apiKey: 'sk-1', model: '', viaBackend: false },
        {
            fetchImpl: async () => ({
                ok: true,
                json: async () => ({ data: [{ id: 'a' }, { id: 'b' }] }),
            }),
        },
    );
    assert.equal(modelRes.ok, true);
    assert.equal(modelRes.kind, 'models');
    assert.deepEqual(modelRes.models, ['a', 'b']);
});
