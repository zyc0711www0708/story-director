/**
 * 故事导演自动检查分支更新 & 一键更新模块
 *
 * 默认追踪 zyc0711www0708/story-director 的 main 分支 manifest.json。
 * - 自动检查：纯前端 GET（GitHub Raw 优先，jsDelivr 镜像兜底）
 * - 一键更新：复用 SillyTavern 自带的 /api/extensions/discover + /api/extensions/update
 *   直接拉取最新代码，无需用户再打开「扩展管理」列表点更新。
 */

export const UPDATE_REPO = 'zyc0711www0708/story-director';
export const UPDATE_BRANCH = 'main';
export const UPDATE_MANIFEST_SOURCES = [
    { label: 'github-raw', url: `https://raw.githubusercontent.com/${UPDATE_REPO}/${UPDATE_BRANCH}/manifest.json` },
    { label: 'jsdelivr', url: `https://cdn.jsdelivr.net/gh/${UPDATE_REPO}@${UPDATE_BRANCH}/manifest.json` },
];

function parseVersionParts(raw) {
    const cleaned = String(raw ?? '').trim().replace(/^v/i, '').split(/[+-]/)[0];
    if (!cleaned) return [];
    return cleaned.split('.').map(part => {
        const match = part.match(/^\d+/);
        return match ? Number(match[0]) : 0;
    });
}

/** 比较两个语义化版本号：a > b 返回 1，a < b 返回 -1，相等返回 0。 */
export function compareVersions(a, b) {
    const pa = parseVersionParts(a);
    const pb = parseVersionParts(b);
    const len = Math.max(pa.length, pb.length);
    for (let i = 0; i < len; i++) {
        const na = pa[i] ?? 0;
        const nb = pb[i] ?? 0;
        if (na > nb) return 1;
        if (na < nb) return -1;
    }
    return 0;
}

/** 从 import.meta.url 提取已安装的 third-party 扩展目录名。 */
export function detectInstalledFolder(moduleUrl, fallback = 'story-director') {
    const raw = String(moduleUrl ?? '');
    const match = raw.match(/\/third-party\/([^/?#]+)\//i);
    if (!match) return fallback;
    try {
        return decodeURIComponent(match[1]) || fallback;
    } catch {
        return match[1] || fallback;
    }
}

/** 从 /api/extensions/discover 列表匹配当前安装条目（本地优先于全局）。 */
export function selectDiscoveredExtension(list, folderName = 'story-director') {
    const arr = Array.isArray(list) ? list : [];
    const target = String(folderName || 'story-director').trim();
    const matchByFolder = name => arr.filter(item => {
        const entry = String(item?.name || '');
        if (!entry.startsWith('third-party/')) return false;
        const tail = entry.split('/').pop();
        return tail === name;
    });
    let hits = matchByFolder(target);
    if (!hits.length && target !== 'story-director') hits = matchByFolder('story-director');
    if (!hits.length) return null;
    const hit = hits.find(item => item?.type === 'local') || hits[0];
    return {
        ...hit,
        extensionName: String(hit.name).split('/').pop(),
    };
}

function defaultGetContext() {
    return globalThis.window?.SillyTavern?.getContext?.() || null;
}

export async function fetchRemoteManifest({
    sources = UPDATE_MANIFEST_SOURCES,
    signal,
    fetchImpl = globalThis.fetch,
    timeoutMs = 6000,
} = {}) {
    if (typeof fetchImpl !== 'function') throw new Error('当前环境缺少 fetch，无法检查更新。');
    const errors = [];
    for (const src of sources) {
        const sep = src.url.includes('?') ? '&' : '?';
        const url = `${src.url}${sep}t=${Date.now()}`;
        const localCtl = !signal && typeof AbortController === 'function' ? new AbortController() : null;
        const timer = localCtl ? setTimeout(() => localCtl.abort(), timeoutMs) : null;
        try {
            const res = await fetchImpl(url, { cache: 'no-store', signal: signal || localCtl?.signal });
            if (!res.ok) throw new Error(`HTTP ${res.status}`);
            const data = await res.json();
            const version = String(data?.version ?? '').trim();
            if (!version) throw new Error('manifest.json 缺少 version 字段');
            return {
                version,
                displayName: String(data?.display_name ?? '').trim(),
                source: src.label || src.url,
            };
        } catch (err) {
            errors.push(`${src.label || src.url}: ${err?.message || err}`);
        } finally {
            if (timer) clearTimeout(timer);
        }
    }
    throw new Error(`无法获取远端版本（${errors.join('；')}）`);
}

export async function checkForUpdate({
    currentVersion,
    sources = UPDATE_MANIFEST_SOURCES,
    signal,
    fetchImpl = globalThis.fetch,
    timeoutMs = 6000,
} = {}) {
    const remote = await fetchRemoteManifest({ sources, signal, fetchImpl, timeoutMs });
    return {
        currentVersion: String(currentVersion ?? '').trim(),
        latestVersion: remote.version,
        available: compareVersions(remote.version, currentVersion) > 0,
        source: remote.source,
    };
}

export async function runSelfUpdate({
    folderName = 'story-director',
    fetchImpl = globalThis.fetch,
    getContext = defaultGetContext,
} = {}) {
    if (typeof fetchImpl !== 'function') throw new Error('当前环境缺少 fetch，无法执行更新。');
    const ctx = getContext();
    const headers = typeof ctx?.getRequestHeaders === 'function'
        ? ctx.getRequestHeaders()
        : { 'Content-Type': 'application/json' };

    const dRes = await fetchImpl('/api/extensions/discover', { method: 'GET', headers, cache: 'no-store' });
    if (!dRes.ok) {
        throw new Error(`读取已安装扩展列表失败（HTTP ${dRes.status}），请在酒馆「扩展管理」里手动更新。`);
    }
    const list = await dRes.json();
    const hit = selectDiscoveredExtension(list, folderName);
    if (!hit) {
        throw new Error('未在酒馆扩展目录中找到本插件（可能不是通过 Git 链接安装或改过目录名），请在「扩展管理」里更新。');
    }

    const uRes = await fetchImpl('/api/extensions/update', {
        method: 'POST',
        headers,
        body: JSON.stringify({ extensionName: hit.extensionName, global: hit.type === 'global' }),
    });
    if (uRes.status === 403) {
        throw new Error('该扩展为全局安装，需要管理员账号才能一键更新；请用管理员登录或在「扩展管理」里更新。');
    }
    if (!uRes.ok) {
        const detail = await uRes.text().catch(() => '');
        throw new Error(`更新失败（HTTP ${uRes.status}）${detail ? `：${detail.slice(0, 160)}` : ''}`);
    }
    const out = await uRes.json().catch(() => ({}));
    if (out?.isUpToDate) {
        return {
            updated: false,
            isUpToDate: true,
            extensionName: hit.extensionName,
            global: hit.type === 'global',
            shortCommitHash: String(out?.shortCommitHash || ''),
        };
    }
    return {
        updated: true,
        isUpToDate: false,
        extensionName: hit.extensionName,
        global: hit.type === 'global',
        shortCommitHash: String(out?.shortCommitHash || ''),
    };
}
