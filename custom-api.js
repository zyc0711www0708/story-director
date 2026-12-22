/**
 * 故事导演内置独立 API 模块（OpenAI 兼容接口）
 *
 * 与故事神谕 Story Oracle 的连接配置完全隔离，支持：
 *   - 自定义 API 地址、API 密钥、模型名称
 *   - 多套已保存配置（新增 / 覆盖保存 / 切换 / 删除）
 *   - 自动拉取 `/models` 模型列表（支持酒馆后端代理防 CORS 或浏览器直连）
 *   - 流式 / 非流式对话请求（onDelta 遵循宿主约定：传入累计全文）
 *   - 连接测试
 */

export const DEFAULT_CUSTOM_API = {
    mode: 'oracle',        // 'oracle' | 'custom'
    endpoint: '',
    apiKey: '',
    model: '',
    rawUrl: false,         // true = 地址原样使用（不自动补 /v1）
    viaBackend: true,      // true = 经酒馆后端转发（防浏览器 CORS）
    stream: true,
    maxTokens: 8192,
    sendTemperature: false,
    temperature: 0.7,
    activeProfileId: '',
    profiles: [],
    cachedModels: [],
};

export const MIN_DESIGN_MAX_TOKENS = 4096;

function cleanStr(value) {
    return typeof value === 'string' ? value.trim() : '';
}

function clampMaxTokens(value, fallback = DEFAULT_CUSTOM_API.maxTokens) {
    const n = Number(value);
    if (!Number.isFinite(n) || n <= 0) return fallback;
    return Math.max(1, Math.min(131072, Math.round(n)));
}

function clampTemperature(value, fallback = DEFAULT_CUSTOM_API.temperature) {
    const n = Number(value);
    if (!Number.isFinite(n)) return fallback;
    return Math.max(0, Math.min(2, Math.round(n * 100) / 100));
}

function normalizeModelList(list) {
    if (!Array.isArray(list)) return [];
    const seen = new Set();
    const out = [];
    for (const item of list) {
        const id = cleanStr(item);
        if (!id || seen.has(id)) continue;
        seen.add(id);
        out.push(id);
    }
    return out;
}

function normalizeProfile(raw, index = 0) {
    if (!raw || typeof raw !== 'object') return null;
    const id = cleanStr(raw.id) || `profile_${Date.now().toString(36)}_${index}`;
    const name = cleanStr(raw.name) || cleanStr(raw.model) || `配置 ${index + 1}`;
    return {
        id,
        name,
        endpoint: cleanStr(raw.endpoint),
        apiKey: typeof raw.apiKey === 'string' ? raw.apiKey.trim() : '',
        model: cleanStr(raw.model),
        rawUrl: !!raw.rawUrl,
        viaBackend: raw.viaBackend !== false,
        stream: raw.stream !== false,
        maxTokens: clampMaxTokens(raw.maxTokens),
        sendTemperature: !!raw.sendTemperature,
        temperature: clampTemperature(raw.temperature),
    };
}

export function normalizeCustomApiConfig(raw = {}) {
    const src = raw && typeof raw === 'object' ? raw : {};
    const profiles = Array.isArray(src.profiles)
        ? src.profiles.map((item, idx) => normalizeProfile(item, idx)).filter(Boolean)
        : [];
    const activeProfileId = cleanStr(src.activeProfileId);
    return {
        mode: src.mode === 'custom' ? 'custom' : 'oracle',
        endpoint: cleanStr(src.endpoint),
        apiKey: typeof src.apiKey === 'string' ? src.apiKey.trim() : '',
        model: cleanStr(src.model),
        rawUrl: !!src.rawUrl,
        viaBackend: src.viaBackend !== false,
        stream: src.stream !== false,
        maxTokens: clampMaxTokens(src.maxTokens),
        sendTemperature: !!src.sendTemperature,
        temperature: clampTemperature(src.temperature),
        activeProfileId: profiles.some(p => p.id === activeProfileId) ? activeProfileId : '',
        profiles,
        cachedModels: normalizeModelList(src.cachedModels),
    };
}

export function normalizeChatUrl(endpoint, rawUrl = false) {
    const u = cleanStr(endpoint).replace(/\/+$/, '');
    if (!u) return '';
    if (/\/chat\/completions$/i.test(u)) return u;
    if (/\/v\d+$/i.test(u)) return `${u}/chat/completions`;
    if (rawUrl) return `${u}/chat/completions`;
    return `${u}/v1/chat/completions`;
}

export function normalizeModelsUrl(endpoint, rawUrl = false) {
    const u = cleanStr(endpoint).replace(/\/+$/, '');
    if (!u) return '';
    if (/\/chat\/completions$/i.test(u)) return u.replace(/\/chat\/completions$/i, '/models');
    if (/\/models$/i.test(u)) return u;
    if (/\/v\d+$/i.test(u)) return `${u}/models`;
    if (rawUrl) return `${u}/models`;
    return `${u}/v1/models`;
}

export function extractModelIds(data) {
    const list = Array.isArray(data)
        ? data
        : (Array.isArray(data?.data) ? data.data : (Array.isArray(data?.models) ? data.models : []));
    const seen = new Set();
    const ids = [];
    for (const item of list) {
        const raw = typeof item === 'string' ? item : (item?.id ?? item?.name ?? '');
        const id = cleanStr(raw);
        if (!id || seen.has(id)) continue;
        seen.add(id);
        ids.push(id);
    }
    ids.sort((a, b) => a.localeCompare(b));
    return ids;
}

function contentToText(content) {
    if (typeof content === 'string') return content;
    if (Array.isArray(content)) {
        return content.map(part => {
            if (typeof part === 'string') return part;
            if (typeof part?.text === 'string') return part.text;
            return '';
        }).join('');
    }
    return '';
}

export function extractNonStreamContent(rawOrObj) {
    if (rawOrObj == null) return '';
    let data = rawOrObj;
    if (typeof rawOrObj === 'string') {
        const trimmed = rawOrObj.trim();
        if (!trimmed) return '';
        try { data = JSON.parse(trimmed); } catch { return ''; }
    }
    if (!data || typeof data !== 'object') return '';
    const msgContent = data?.choices?.[0]?.message?.content;
    if (msgContent !== undefined && msgContent !== null) return contentToText(msgContent);
    const textField = data?.choices?.[0]?.text;
    return typeof textField === 'string' ? textField : '';
}

function errorMessageOf(err) {
    if (!err) return '';
    if (typeof err === 'string') return err;
    if (typeof err.message === 'string' && err.message.trim()) return err.message.trim();
    if (typeof err.code === 'string' && err.code.trim()) return err.code.trim();
    try { return JSON.stringify(err).slice(0, 240); } catch { return '未知错误'; }
}

export function parseSseLine(line) {
    const trimmed = String(line ?? '').trim();
    if (!trimmed.startsWith('data:')) return { skip: true, isData: false };
    const payload = trimmed.slice(5).trim();
    if (!payload) return { skip: true, isData: true };
    if (payload === '[DONE]') return { done: true, isData: true };
    let data;
    try { data = JSON.parse(payload); } catch { return { skip: true, isData: true }; }
    if (data?.error) return { error: errorMessageOf(data.error), isData: true };
    const choice = data?.choices?.[0];
    const delta = choice?.delta?.content ?? choice?.message?.content ?? choice?.text ?? '';
    return {
        content: contentToText(delta),
        finishReason: choice?.finish_reason || '',
        isData: true,
    };
}

export function buildDirectHeaders(apiKey) {
    const headers = { 'Content-Type': 'application/json' };
    const key = cleanStr(apiKey);
    if (key) headers.Authorization = `Bearer ${key}`;
    return headers;
}

export function buildBackendForwardPayload(url, apiKey, body) {
    const customUrl = String(url || '').replace(/\/chat\/completions\/?$/i, '');
    const key = cleanStr(apiKey);
    const headers = key ? { Authorization: `Bearer ${key}` } : {};
    const { model, messages, max_tokens, stream, ...rest } = body || {};
    return {
        chat_completion_source: 'custom',
        custom_url: customUrl,
        custom_include_headers: JSON.stringify(headers),
        model,
        messages,
        max_tokens,
        stream: !!stream,
        ...rest,
    };
}

export function buildBackendModelsPayload(endpoint, apiKey, rawUrl = false) {
    const customUrl = normalizeModelsUrl(endpoint, rawUrl).replace(/\/models\/?$/i, '');
    const key = cleanStr(apiKey);
    const headers = key ? { Authorization: `Bearer ${key}` } : {};
    return {
        chat_completion_source: 'custom',
        custom_url: customUrl,
        custom_include_headers: JSON.stringify(headers),
    };
}

export function upsertApiProfile(config, name, { overwriteId = '' } = {}) {
    const cfg = normalizeCustomApiConfig(config);
    const profileName = cleanStr(name) || cleanStr(cfg.model) || `配置 ${cfg.profiles.length + 1}`;
    const existingIdx = overwriteId ? cfg.profiles.findIndex(p => p.id === overwriteId) : -1;
    const id = existingIdx >= 0
        ? cfg.profiles[existingIdx].id
        : `sd_api_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
    const snapshot = {
        id,
        name: profileName,
        endpoint: cfg.endpoint,
        apiKey: cfg.apiKey,
        model: cfg.model,
        rawUrl: cfg.rawUrl,
        viaBackend: cfg.viaBackend,
        stream: cfg.stream,
        maxTokens: cfg.maxTokens,
        sendTemperature: cfg.sendTemperature,
        temperature: cfg.temperature,
    };
    const profiles = [...cfg.profiles];
    if (existingIdx >= 0) profiles[existingIdx] = snapshot;
    else profiles.push(snapshot);
    return {
        config: {
            ...cfg,
            activeProfileId: id,
            profiles,
        },
        profile: snapshot,
        overwritten: existingIdx >= 0,
    };
}

export function applyApiProfile(config, profileId) {
    const cfg = normalizeCustomApiConfig(config);
    const found = cfg.profiles.find(p => p.id === profileId);
    if (!found) return null;
    return {
        ...cfg,
        endpoint: found.endpoint,
        apiKey: found.apiKey,
        model: found.model,
        rawUrl: found.rawUrl,
        viaBackend: found.viaBackend,
        stream: found.stream,
        maxTokens: found.maxTokens,
        sendTemperature: found.sendTemperature,
        temperature: found.temperature,
        activeProfileId: found.id,
    };
}

export function deleteApiProfile(config, profileId) {
    const cfg = normalizeCustomApiConfig(config);
    const nextProfiles = cfg.profiles.filter(p => p.id !== profileId);
    return {
        ...cfg,
        profiles: nextProfiles,
        activeProfileId: cfg.activeProfileId === profileId ? '' : cfg.activeProfileId,
    };
}

function defaultGetContext() {
    return globalThis.window?.SillyTavern?.getContext?.() || null;
}

export async function fetchCustomModels(config, { signal, fetchImpl = globalThis.fetch, getContext = defaultGetContext } = {}) {
    const cfg = normalizeCustomApiConfig(config);
    const url = normalizeModelsUrl(cfg.endpoint, cfg.rawUrl);
    if (!url) throw new Error('请先填写 API 地址。');
    if (typeof fetchImpl !== 'function') throw new Error('当前环境缺少 fetch，无法拉取模型。');

    let data;
    if (cfg.viaBackend) {
        const ctx = getContext();
        if (typeof ctx?.getRequestHeaders !== 'function') {
            throw new Error('当前 SillyTavern 版本不支持经后端转发拉取模型；请取消勾选「经酒馆后端转发」或手动填写模型名。');
        }
        const res = await fetchImpl('/api/backends/chat-completions/status', {
            method: 'POST',
            headers: ctx.getRequestHeaders(),
            body: JSON.stringify(buildBackendModelsPayload(cfg.endpoint, cfg.apiKey, cfg.rawUrl)),
            signal,
        });
        if (!res.ok) throw new Error(`HTTP ${res.status} ${res.statusText || ''}`.trim());
        data = await res.json();
        if (data?.error) {
            throw new Error(`酒馆后端代发拉取模型失败：${typeof data.error === 'string' ? data.error : '请核对 API 地址与密钥（酒馆控制台有详情）'}`);
        }
    } else {
        const headers = {};
        if (cfg.apiKey) headers.Authorization = `Bearer ${cfg.apiKey}`;
        const res = await fetchImpl(url, { method: 'GET', headers, signal });
        if (!res.ok) {
            const detail = await res.text().catch(() => '');
            throw new Error(`HTTP ${res.status} ${res.statusText || ''} ${detail.slice(0, 200)}`.trim());
        }
        data = await res.json();
    }

    return extractModelIds(data);
}

export async function runCustomApi(config, messages, {
    signal,
    onDelta,
    maxTokens,
    exactMaxTokens = false,
    streamOverride,
    fetchImpl = globalThis.fetch,
    getContext = defaultGetContext,
} = {}) {
    const cfg = normalizeCustomApiConfig(config);
    const url = normalizeChatUrl(cfg.endpoint, cfg.rawUrl);
    if (!url) throw new Error('请先在「设定 → 模型连接」填写独立 API 地址。');
    if (!cfg.model) throw new Error('请先在「设定 → 模型连接」填写或拉取选择模型名。');

    const useStream = streamOverride !== undefined ? !!streamOverride : !!cfg.stream;
    const requestedMax = clampMaxTokens(maxTokens, cfg.maxTokens);
    const finalMaxTokens = exactMaxTokens ? requestedMax : Math.max(MIN_DESIGN_MAX_TOKENS, requestedMax);

    const body = {
        model: cfg.model,
        messages: Array.isArray(messages) ? messages : [],
        max_tokens: finalMaxTokens,
        stream: useStream,
    };
    if (cfg.sendTemperature) body.temperature = cfg.temperature;

    if (cfg.viaBackend) {
        const ctx = getContext();
        if (typeof ctx?.ChatCompletionService?.processRequest !== 'function') {
            throw new Error('当前 SillyTavern 版本缺少 ChatCompletionService，无法经后端转发；请取消勾选「经酒馆后端转发」改用浏览器直连。');
        }
        const payload = buildBackendForwardPayload(url, cfg.apiKey, body);
        if (useStream) {
            const gen = await ctx.ChatCompletionService.processRequest(payload, { presetName: undefined }, true, signal);
            const iterator = typeof gen === 'function' ? gen() : gen;
            let full = '';
            for await (const chunk of iterator) {
                if (chunk && typeof chunk.text === 'string') {
                    full = chunk.text;
                    if (typeof onDelta === 'function') onDelta(full);
                }
            }
            return full;
        }
        const result = await ctx.ChatCompletionService.processRequest(payload, { presetName: undefined }, true, signal);
        const text = typeof result?.content === 'string' ? result.content : contentToText(result?.content);
        if (text && typeof onDelta === 'function') onDelta(text);
        return text;
    }

    if (typeof fetchImpl !== 'function') throw new Error('当前环境缺少 fetch，无法调用独立 API。');
    const res = await fetchImpl(url, {
        method: 'POST',
        headers: buildDirectHeaders(cfg.apiKey),
        body: JSON.stringify(body),
        signal,
    });
    if (!res.ok) {
        const detail = await res.text().catch(() => '');
        throw new Error(`HTTP ${res.status} ${res.statusText || ''} ${detail.slice(0, 300)}`.trim());
    }

    if (!useStream) {
        const raw = await res.text();
        let data = null;
        try { data = JSON.parse(raw); } catch { /* handled below */ }
        if (data?.error) throw new Error(`上游报错：${errorMessageOf(data.error)}`);
        const text = extractNonStreamContent(data ?? raw);
        if (text && typeof onDelta === 'function') onDelta(text);
        return text;
    }

    if (!res.body || typeof res.body.getReader !== 'function') {
        const raw = await res.text();
        let data = null;
        try { data = JSON.parse(raw); } catch { /* handled below */ }
        if (data?.error) throw new Error(`上游报错：${errorMessageOf(data.error)}`);
        const text = extractNonStreamContent(data ?? raw);
        if (text && typeof onDelta === 'function') onDelta(text);
        return text;
    }

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    let raw = '';
    let full = '';
    let sawData = false;
    let doneSeen = false;
    let streamErr = '';

    while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        const chunk = decoder.decode(value, { stream: true });
        raw += chunk;
        buffer += chunk;
        const lines = buffer.split('\n');
        buffer = lines.pop() ?? '';
        for (const line of lines) {
            const parsed = parseSseLine(line);
            if (parsed.isData) sawData = true;
            if (parsed.error && !streamErr) streamErr = parsed.error;
            if (parsed.done) { doneSeen = true; break; }
            if (parsed.skip) continue;
            if (parsed.content) {
                full += parsed.content;
                if (typeof onDelta === 'function') onDelta(full);
            }
        }
        if (doneSeen) break;
    }

    if (!doneSeen && buffer.trim()) {
        const parsed = parseSseLine(buffer);
        if (parsed.isData) sawData = true;
        if (parsed.error && !streamErr) streamErr = parsed.error;
        if (!parsed.done && !parsed.skip && parsed.content) {
            full += parsed.content;
            if (typeof onDelta === 'function') onDelta(full);
        }
    }

    if (streamErr) {
        throw new Error(full.trim() ? `中转中途报错（回复可能不完整）：${streamErr}` : `中转报错：${streamErr}`);
    }
    if (!sawData && !full) {
        const fallback = extractNonStreamContent(raw);
        if (fallback) {
            if (typeof onDelta === 'function') onDelta(fallback);
            return fallback;
        }
    }
    return full;
}

export async function testCustomApiConnection(config, opts = {}) {
    const cfg = normalizeCustomApiConfig(config);
    if (!cfg.endpoint) throw new Error('请先填写 API 地址。');
    if (cfg.model) {
        const text = await runCustomApi(cfg, [{ role: 'user', content: '请只回复：OK' }], {
            ...opts,
            maxTokens: 16,
            exactMaxTokens: true,
            streamOverride: false,
        });
        const preview = String(text ?? '').replace(/\s+/g, ' ').trim().slice(0, 60);
        return {
            ok: true,
            kind: 'chat',
            reply: preview,
            message: preview ? `连接成功，模型回复：「${preview}」` : '接口已连通（但返回内容为空，请确认模型名或输出上限）。',
        };
    }
    const models = await fetchCustomModels(cfg, opts);
    return {
        ok: true,
        kind: 'models',
        models,
        message: models.length
            ? `连接成功，已拉取到 ${models.length} 个模型，请选择或填写一个模型名。`
            : '接口已连通，但未返回模型列表，请手动填写模型名。',
    };
}
