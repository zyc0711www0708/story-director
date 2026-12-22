/**
 * 上下文与世界书 token 预算管理模块
 *
 * 目标：
 *   1. 不再把命中的世界书硬砍到 40,000 字符、不再把近期对话硬砍到 12,000 / 60,000 字符；
 *   2. 默认跟随酒馆当前设置的上下文 token 上限（保留输出与系统提示词余量），
 *      全量带入已激活的世界书，并用剩余 token 预算从最新楼层往前装满对话；
 *   3. 组装近期对话时自动剥离 <think_nya~> / <report_nya~> / <think> / <UpdateVariable> 等非正文块，
 *      防止长思维链挤掉正文上下文。
 */

export const CONTEXT_BUDGET_MODES = {
    st: { label: '跟随酒馆当前上下文 token（推荐，不硬砍世界书与对话）' },
    manual: { label: '手动指定字符上限（0 = 不限制）' },
};

export const DEFAULT_HOST_CONTEXT_TOKENS = 1048576;

/** 快速估算混合中英文文本的 token 数。 */
export function estimateTokens(text) {
    const s = String(text ?? '');
    if (!s) return 0;
    let cjk = 0;
    let ws = 0;
    let other = 0;
    for (let i = 0; i < s.length; i++) {
        const code = s.charCodeAt(i);
        if (code === 32 || code === 9 || code === 10 || code === 13) ws++;
        else if (code >= 0x2e80) cjk++;
        else other++;
    }
    return Math.ceil(cjk * 0.75 + other * 0.3 + ws * 0.15);
}

/** 剥离思维链、变量更新与导演内部控制标签，保留纯净正文（包括 <game>...</game> 内部）。 */
export function stripThinkingForContext(text) {
    let out = String(text ?? '');
    if (!out) return '';
    out = out
        .replace(/<(think_nya|report_nya|think|thinking|thought|reasoning|reflection|cot)~?(?:\s[^>]*)?>[\s\S]*?<\/\1~?\s*>/gi, '')
        .replace(/<story_director_status\b[^>]*>[\s\S]*?<\/story_director_status\s*>/gi, '')
        .replace(/<!--\s*故事导演自检[\s\S]*?-->/gi, '')
        .replace(/<(故事导演(?:自检|审查|审查说明))>[\s\S]*?<\/\1\s*>/gi, '')
        .replace(/<UpdateVariable\b[^>]*>[\s\S]*?<\/UpdateVariable\s*>/gi, '')
        .replace(/<CoopReport\b[^>]*>[\s\S]*?<\/CoopReport\s*>/gi, '');
    return out.replace(/\n{3,}/g, '\n\n').trim();
}

/** 解析酒馆当前生效的上下文 token 上限及来源（避开文本补全模式遗留的 2048 旧滑块默认值）。 */
export function resolveHostContextLimit(ctx, extras = {}) {
    const pickPositive = (fn, source, min = 1) => {
        try {
            const v = Number(fn());
            if (Number.isFinite(v) && v >= min) return { tokens: Math.round(v), source };
        } catch { /* try next source */ }
        return null;
    };
    const doc = extras?.doc ?? globalThis.document;
    const candidates = [
        () => pickPositive(() => (typeof extras?.getMaxPromptTokens === 'function' ? extras.getMaxPromptTokens() : ctx?.getMaxPromptTokens?.()), 'ST getMaxPromptTokens'),
        () => pickPositive(() => (typeof extras?.getMaxContextTokens === 'function' ? extras.getMaxContextTokens() : ctx?.getMaxContextTokens?.()), 'ST getMaxContextTokens'),
        () => pickPositive(() => (typeof ctx?.getMaxContextSize === 'function' ? ctx.getMaxContextSize() : 0), 'ST getMaxContextSize'),
        () => pickPositive(() => extras?.oaiSettings?.openai_max_context ?? ctx?.chatCompletionSettings?.openai_max_context ?? ctx?.oai_settings?.openai_max_context, 'ST openai_max_context'),
        () => pickPositive(() => doc?.getElementById?.('openai_max_context')?.value, 'ST DOM #openai_max_context', 8192),
        () => pickPositive(() => ctx?.maxContext, 'ST maxContext', 8192),
    ];
    for (const get of candidates) {
        const hit = get();
        if (hit) return hit;
    }
    return { tokens: DEFAULT_HOST_CONTEXT_TOKENS, source: '1M 默认兜底' };
}

export function resolveHostContextTokens(ctx, extras = {}) {
    return resolveHostContextLimit(ctx, extras).tokens;
}

/** 按 token 上限截断文本；fromEnd=true 时优先保留末尾（最新内容）。 */
export function trimTextToTokenBudget(text, maxTokens, { fromEnd = false, countTokens = estimateTokens } = {}) {
    const raw = String(text ?? '');
    if (!raw) return { text: '', tokens: 0, chars: 0, truncated: false };
    const totalTokens = countTokens(raw);
    const limit = Number(maxTokens);
    if (!Number.isFinite(limit) || limit <= 0 || totalTokens <= limit) {
        return { text: raw, tokens: totalTokens, chars: raw.length, truncated: false };
    }
    const targetChars = Math.max(1, Math.floor(raw.length * (limit / Math.max(1, totalTokens))));
    let lo = 1;
    let hi = Math.min(raw.length, Math.max(targetChars * 2, targetChars + 256));
    let best = '';
    let bestTokens = 0;

    // 简单二分找到不超预算的最大切片
    while (lo <= hi) {
        const mid = (lo + hi) >> 1;
        const slice = fromEnd ? raw.slice(raw.length - mid) : raw.slice(0, mid);
        const tk = countTokens(slice);
        if (tk <= limit) {
            best = slice;
            bestTokens = tk;
            lo = mid + 1;
        } else {
            hi = mid - 1;
        }
    }
    if (!best) {
        best = fromEnd ? raw.slice(-1) : raw.slice(0, 1);
        bestTokens = countTokens(best);
    }
    const marker = fromEnd ? '（…较早内容已按上下文预算省略…）\n' : '\n（…后续内容已按上下文预算省略…）';
    const finalText = fromEnd ? `${marker}${best.trimStart()}` : `${best.trimEnd()}${marker}`;
    return { text: finalText, tokens: bestTokens, chars: finalText.length, truncated: true };
}

/** 按 token 预算从最新楼层往前装填近期对话（每轮先剥离思维链与控制标签）。 */
export function packRecentTurnsByTokens(turns, maxTokens, { countTokens = estimateTokens } = {}) {
    const cleaned = [];
    for (const turn of (Array.isArray(turns) ? turns : [])) {
        if (!turn || typeof turn.text !== 'string') continue;
        const body = stripThinkingForContext(turn.text);
        if (!body) continue;
        const name = String(turn.name ?? '').trim();
        const line = name ? `${name}: ${body}` : body;
        cleaned.push(line);
    }
    const totalTurns = cleaned.length;
    if (!totalTurns) return { text: '', keptTurns: 0, totalTurns: 0, tokens: 0, chars: 0, truncated: false };

    const limit = Number(maxTokens);
    if (!Number.isFinite(limit) || limit <= 0) {
        const text = cleaned.join('\n\n');
        return { text, keptTurns: totalTurns, totalTurns, tokens: countTokens(text), chars: text.length, truncated: false };
    }

    const picked = [];
    let usedTokens = 0;
    for (let i = cleaned.length - 1; i >= 0; i--) {
        const entry = cleaned[i];
        const entryTokens = countTokens(entry) + (picked.length ? 2 : 0);
        if (picked.length === 0 && entryTokens > limit) {
            const trimmed = trimTextToTokenBudget(entry, limit, { fromEnd: true, countTokens });
            picked.push(trimmed.text);
            return {
                text: trimmed.text,
                keptTurns: 1,
                totalTurns,
                tokens: trimmed.tokens,
                chars: trimmed.text.length,
                truncated: true,
            };
        }
        if (usedTokens + entryTokens > limit) break;
        picked.unshift(entry);
        usedTokens += entryTokens;
    }

    const truncated = picked.length < totalTurns;
    const text = truncated
        ? `（…已按当前上下文预算保留最近 ${picked.length}/${totalTurns} 楼正文…）\n\n${picked.join('\n\n')}`
        : picked.join('\n\n');
    return {
        text,
        keptTurns: picked.length,
        totalTurns,
        tokens: countTokens(text),
        chars: text.length,
        truncated,
    };
}

/** 世界书容量裁剪：st 模式遵循酒馆预算（不硬砍 4 万），manual 模式按字符数（0 = 不限）。 */
export function capWorldInfoText(body, { mode = 'st', manualLimit = 0, maxTokens = 0, countTokens = estimateTokens } = {}) {
    const raw = String(body ?? '');
    if (!raw) return { text: '', chars: 0, tokens: 0, truncated: false };
    if (mode === 'manual') {
        const limit = Math.max(0, Math.round(Number(manualLimit) || 0));
        if (!limit || raw.length <= limit) {
            return { text: raw, chars: raw.length, tokens: countTokens(raw), truncated: false };
        }
        const trimmed = `${raw.slice(0, limit)}\n（…已按手动字符上限 ${limit} 截断…）`;
        return { text: trimmed, chars: trimmed.length, tokens: countTokens(trimmed), truncated: true };
    }
    const tkLimit = Number(maxTokens);
    if (!Number.isFinite(tkLimit) || tkLimit <= 0) {
        return { text: raw, chars: raw.length, tokens: countTokens(raw), truncated: false };
    }
    return trimTextToTokenBudget(raw, tkLimit, { fromEnd: false, countTokens });
}
