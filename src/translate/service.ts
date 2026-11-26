import type { BatchTranslateData, DictEntry, MarkdownTranslation, SingleTranslateResult, TranslateItemResult } from '@/messaging/protocol';
import { getSettings, type Settings } from '@/storage/settings';
import { cacheGet, cacheKey, cacheSet } from './cache';
import { isChineseWord, normalizeLang } from './lang';
import { assembleMarkdown, planMarkdown } from './markdown';
import { ProviderError, getProvider } from './provider';

/** 简单并发限制器（每 provider 同时最多 N 个请求在飞） */
function createLimiter(limit: number) {
  let active = 0;
  const queue: (() => void)[] = [];
  return async function run<T>(fn: () => Promise<T>): Promise<T> {
    if (active >= limit) {
      await new Promise<void>((resolve) => queue.push(resolve));
    }
    active++;
    try {
      return await fn();
    } finally {
      active--;
      queue.shift()?.();
    }
  };
}

const limitters = new Map<string, ReturnType<typeof createLimiter>>();
function limiterFor(providerId: string) {
  let l = limitters.get(providerId);
  if (!l) {
    // 微软免费接口给低并发，官方 API 更保守
    const limit = providerId === 'microsoft' ? 4 : 2;
    l = createLimiter(limit);
    limitters.set(providerId, l);
  }
  return l;
}

const OPTIONAL_CFG_KEYS = new Set(['prompt']);

async function resolveProvider(settings: Settings) {
  const provider = getProvider(settings.provider.active);
  if (!provider) throw new ProviderError('PROVIDER_ERROR', `未知翻译服务: ${settings.provider.active}`);
  const cfg = settings.provider.configs[provider.id] as Record<string, string>;
  // 选填项（自定义指令）为空不算没配置，否则大模型服务不写指令就永远报"未配置 API Key"
  if (provider.requiresKey && Object.entries(cfg).some(([k, v]) => !OPTIONAL_CFG_KEYS.has(k) && !v)) {
    throw new ProviderError('NO_KEY', `${provider.name} 未配置 API Key，请在设置页填写`);
  }
  return { provider, cfg };
}

/** 单段翻译（带缓存） */
async function translateOneCached(
  providerId: string,
  cfg: Record<string, string>,
  provider: NonNullable<ReturnType<typeof getProvider>>,
  text: string,
  from: string,
  to: string,
): Promise<string> {
  const key = await cacheKey(providerId, from, to, text);
  const hit = await cacheGet(key);
  if (hit?.trim()) return hit;
  const run = limiterFor(providerId);
  const result = await run(() => provider.translate({ text, from, to }, cfg));
  await cacheSet(key, result.text);
  return result.text;
}

/** 批量翻译：缓存命中 → provider 原生批量（若有）→ 并发逐条。单条失败不整批报错 */
export async function translateBatch(
  items: { id: string; text: string }[],
  from: string,
  to: string,
): Promise<BatchTranslateData> {
  const settings = await getSettings();
  const { provider, cfg } = await resolveProvider(settings);

  // 去重：同文本只翻一次，结果回填到所有相同 id
  const uniqueTexts = [...new Set(items.map((i) => i.text))];
  const textToResult = new Map<string, string>();
  const failedIds: string[] = [];
  const results: TranslateItemResult[] = [];
  let lastError: unknown;

  // 先走缓存
  let uncached: string[] = [];
  for (const text of uniqueTexts) {
    const key = await cacheKey(provider.id, from, to, text);
    const hit = await cacheGet(key);
    if (hit?.trim()) textToResult.set(text, hit);
    else uncached.push(text);
  }

  // provider 原生批量（LLM 一次 prompt 翻多条）
  if (provider.translateBatch && uncached.length > 0) {
    try {
      const batchResult = await limiterFor(provider.id)(() =>
        provider.translateBatch!(uncached.map((text) => ({ text, from, to })), cfg),
      );
      if (batchResult.length !== uncached.length) {
        throw new ProviderError('PROVIDER_ERROR', '批量结果条数不匹配');
      }
      for (let i = 0; i < uncached.length; i++) {
        const translated = batchResult[i]?.text;
        if (!translated?.trim()) continue;
        const source = uncached[i]!;
        const key = await cacheKey(provider.id, from, to, source);
        await cacheSet(key, translated);
        textToResult.set(source, translated);
      }
      uncached = uncached.filter((text) => !textToResult.has(text));
    } catch (e) {
      // 被限流时逐条重试只会更糟，直接报错；其他失败（格式/行数不符）回退逐条
      // Key 无效 / 网络不通同理，逐条也必然失败
      if (e instanceof ProviderError && (e.code === 'RATE_LIMIT' || e.code === 'NO_KEY' || e.code === 'NETWORK')) throw e;
      lastError = e;
    }
  }

  await Promise.all(
    uncached.map(async (text) => {
      try {
        textToResult.set(text, await translateOneCached(provider.id, cfg, provider, text, from, to));
      } catch (e) {
        // 单条失败：对应 id 进 failedIds
        lastError = e;
      }
    }),
  );

  for (const item of items) {
    const text = textToResult.get(item.text);
    if (text === undefined) {
      failedIds.push(item.id);
    } else {
      results.push({ id: item.id, text });
    }
  }
  // 全军覆没时抛出真实原因（如 HTTP 400 模型名错误），否则调用方只能显示笼统的"翻译失败"
  if (results.length === 0 && failedIds.length > 0 && lastError) throw lastError;
  return { results, failedIds };
}

/** 单条翻译（划词 / 工作台），可选词典 */
export async function translateSingle(
  text: string,
  from: string,
  to: string,
  wantDict: boolean,
): Promise<SingleTranslateResult> {
  const settings = await getSettings();
  const { provider, cfg } = await resolveProvider(settings);

  const trimmed = text.trim();
  // 英文单词/短语查英汉；中文词语查汉英（目标是中文时查中文词没意义）
  const isWord =
    /^[a-zA-Z][\w'-]*( [\w'-]+){0,3}$/.test(trimmed) || (isChineseWord(trimmed) && !normalizeLang(to).startsWith('zh'));
  // 词典与翻译并行请求；词典失败不阻塞翻译
  const dictPromise: Promise<DictEntry | undefined> =
    wantDict && isWord && provider.dictLookup
      ? provider.dictLookup(trimmed, cfg, to).then(
          (d) => d ?? undefined,
          () => undefined,
        )
      : Promise.resolve(undefined);

  const [translated, dict] = await Promise.all([
    translateOneCached(provider.id, cfg, provider, text, from, to),
    dictPromise,
  ]);
  return { text: translated, dict };
}

/** markdown 每批最多 64 段、3500 字：LLM 一次 prompt 不宜过长；同时最多 2 批在飞 */
const MARKDOWN_BATCH_ITEMS = 64;
const MARKDOWN_BATCH_CHARS = 3500;
const MARKDOWN_BATCH_CONCURRENCY = 2;

function splitMarkdownSegment(text: string): string[] {
  const pieces: string[] = [];
  while (text.length > MARKDOWN_BATCH_CHARS) {
    let end = MARKDOWN_BATCH_CHARS;
    const space = text.slice(0, end).search(/\s+\S*$/u);
    if (space > end / 2) end = space;
    else if (/[\uDC00-\uDFFF]/u.test(text[end]!)) end--;
    pieces.push(text.slice(0, end));
    text = text.slice(end);
  }
  pieces.push(text);
  return pieces;
}

/** Markdown 结构保留翻译（工作台）：只发送文字片段，缺少译文时保留对应源码。 */
export async function translateMarkdown(text: string, from: string, to: string): Promise<MarkdownTranslation> {
  const plan = planMarkdown(text);
  const batches: { id: string; text: string }[][] = [];
  const pieces = plan.segments.map((segment) => splitMarkdownSegment(segment.text));
  let chars = 0;
  for (const [i, segments] of pieces.entries()) {
    for (const [j, segment] of segments.entries()) {
      const input = segment.trim();
      if (!input) continue;
      const last = batches.at(-1);
      if (!last || last.length >= MARKDOWN_BATCH_ITEMS || chars + input.length > MARKDOWN_BATCH_CHARS) {
        batches.push([]);
        chars = 0;
      }
      batches.at(-1)!.push({ id: `${i}:${j}`, text: input });
      chars += input.length;
    }
  }
  const translations = new Map<string, string>();
  let lastError: unknown;
  let next = 0;
  const worker = async () => {
    while (next < batches.length) {
      const batch = batches[next++]!;
      try {
        const { results } = await translateBatch(batch, from, to);
        for (const { id, text } of results) {
          if (text.trim()) translations.set(id, text.trim());
        }
      } catch (e) {
        lastError = e;
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(MARKDOWN_BATCH_CONCURRENCY, batches.length) }, worker));
  if (batches.length > 0 && translations.size === 0) {
    throw lastError ?? new ProviderError('PROVIDER_ERROR', '翻译服务返回的译文为空');
  }
  const translated = pieces.map((segments, i) => {
    const parts = segments.map((segment, j) => {
      if (!segment.trim()) return segment;
      const translation = translations.get(`${i}:${j}`);
      if (translation === undefined) return undefined;
      const leading = /^\s*/u.exec(segment)![0];
      const trailing = /\s*$/u.exec(segment)![0];
      return leading + translation + trailing;
    });
    return parts.includes(undefined) ? undefined : parts.join('');
  });
  return { text: assembleMarkdown(plan, translated), lineMap: plan.lineMap };
}
