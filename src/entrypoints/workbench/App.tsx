import { useEffect, useMemo, useRef, useState, type MouseEvent, type ReactNode } from 'react';
import { sendBg, type MarkdownTranslation, type Response, type SingleTranslateResult } from '@/messaging/protocol';
import { getSettings, updateSettings, watchSettings } from '@/storage/settings';
import { LANGUAGES, normalizeLang } from '@/translate/lang';
import { looksLikeMarkdown, parseMarkdown, type LineMapEntry } from '@/translate/markdown';
import { entriesAt, entryText, lineAt, plainLineMap, sentenceAt, sentenceStarts, spanOf, textRange, textSpan } from '@/ui/alignment';
import { Markdown } from '@/ui/Markdown';
import { LangSelect } from '@/ui/LangSelect';
import { PROVIDER_LIST, type ProviderId } from '@/ui/providerList';
import { SpeakerButton } from '@/ui/SpeakerButton';
import { selectBaseClass } from '@/ui/styles';
import { TranslateResult } from '@/ui/TranslateResult';

/** 长文本按 3500 字符切块顺序翻译 */
const CHUNK = 3500;

/** 按行切块，joiner 为与上一块之间的分隔（换行；超长单行硬切处为空），拼回后行数不变 */
function chunkByLines(text: string): { text: string; joiner: string }[] {
  const pieces = text.split('\n').flatMap((line, i) =>
    (line.match(new RegExp(`[\\s\\S]{1,${CHUNK}}`, 'g')) ?? ['']).map((piece, k) => ({
      text: piece,
      joiner: k > 0 ? '' : i > 0 ? '\n' : '',
    })),
  );
  const chunks: { text: string; joiner: string }[] = [];
  for (const piece of pieces) {
    const last = chunks.at(-1);
    if (last && last.text.length + piece.joiner.length + piece.text.length <= CHUNK) last.text += piece.joiner + piece.text;
    else chunks.push({ ...piece });
  }
  return chunks;
}

/** 工作台译文。source：产生它的原文，与当前输入不一致（译文过期）时不做对应；lineMap：原文行 ↔ 译文行 */
interface WorkbenchResult extends SingleTranslateResult {
  source: string;
  lineMap: LineMapEntry[];
  markdown: boolean;
}

/** 中文为主：汉字数 ≥ 拉丁单词数（中英混排"我在用 React 写 extension"算中文）；含假名的是日文 */
function looksChinese(text: string): boolean {
  if (/[\u3040-\u30ff]/.test(text)) return false;
  const han = (text.match(/[\u4e00-\u9fff\u3400-\u4dbf]/g) ?? []).length;
  const words = (text.match(/[a-zA-Z]+/g) ?? []).length;
  return han > 0 && han >= words;
}

/** 目标语言为「自动」时中⇄英互译：源语言（指定的或从文本判断的）是中文就译成英文，否则译成中文 */
function autoTarget(from: string, text: string): 'zh' | 'en' {
  const src = from === 'auto' ? (looksChinese(text) ? 'zh' : 'other') : normalizeLang(from);
  return src === 'zh' || src === 'zh-TW' ? 'en' : 'zh';
}

const langSelectClass =
  'min-w-0 max-w-44 cursor-pointer appearance-none truncate rounded-lg bg-transparent bg-[url("data:image/svg+xml,%3Csvg%20xmlns%3D%27http%3A//www.w3.org/2000/svg%27%20viewBox%3D%270%200%2016%2016%27%20fill%3D%27none%27%20stroke%3D%27%2371717a%27%20stroke-width%3D%271.5%27%3E%3Cpath%20d%3D%27M4%206l4%204%204-4%27/%3E%3C/svg%3E")] bg-[length:16px] bg-[right_6px_center] bg-no-repeat py-1.5 ps-2.5 pe-7 text-sm font-medium text-zinc-900 transition-colors duration-150 hover:bg-zinc-100 focus-visible:outline-2 focus-visible:outline-brand-600 dark:text-zinc-100 dark:hover:bg-white/5 [&>option]:bg-white [&>option]:dark:bg-zinc-800';

const iconButtonClass =
  'inline-flex h-7 items-center justify-center gap-1 rounded-full px-1.5 text-xs text-zinc-500 transition-[color,background-color,scale] duration-150 hover:bg-zinc-100 hover:text-zinc-800 focus-visible:outline-2 focus-visible:outline-brand-600 active:scale-[0.96] disabled:pointer-events-none disabled:opacity-40 dark:text-zinc-400 dark:hover:bg-white/5 dark:hover:text-zinc-100';

function Icon({ children, className = 'size-4' }: { children: ReactNode; className?: string }) {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.5}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden
      className={className}
    >
      {children}
    </svg>
  );
}

function App() {
  const [input, setInput] = useState('');
  const [from, setFrom] = useState('auto');
  const [to, setTo] = useState('auto');
  const [result, setResult] = useState<WorkbenchResult | null>(null);
  /** 原文光标 / 选区（字符偏移），用来高亮译文中对应的段落；打字时清空 */
  const [caret, setCaret] = useState<{ start: number; end: number } | null>(null);
  /** 最近一次输入后的值与光标位置：紧随其后的那次选区变化是打字引起的，不算选中 */
  const typed = useRef<{ value: string; at: number } | null>(null);
  const resultRef = useRef<HTMLDivElement>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [copied, setCopied] = useState(false);
  const [provider, setProvider] = useState<ProviderId>('google');
  /** markdown 译文切到查看源码 */
  const [mdSource, setMdSource] = useState(false);
  const seq = useRef(0);
  const copiedTimer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const inputRef = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    void getSettings().then((s) => {
      setFrom(s.general.sourceLang);
      setProvider(s.provider.active);
    });
    watchSettings((s) => setProvider(s.provider.active)); // popup / 设置页切换服务时同步
  }, []);

  const effectiveTo = to === 'auto' ? autoTarget(from, input) : to;
  // 解析一次，markdown 判断与句子对齐共用；分块数只给底栏显示
  const inputTree = useMemo(() => parseMarkdown(input), [input]);
  const inputIsMd = useMemo(() => looksLikeMarkdown(input, inputTree), [input, inputTree]);
  const chunkCount = useMemo(() => (input.length > CHUNK ? chunkByLines(input).length : 1), [input]);

  // 输入防抖 500ms 自动翻译；切换服务也重新翻译
  useEffect(() => {
    if (!input.trim()) {
      seq.current++; // 作废在途请求，防止过期结果写回
      setResult(null);
      setError(null);
      setLoading(false);
      return;
    }
    const mySeq = ++seq.current;
    const timer = setTimeout(async () => {
      setLoading(true);
      setError(null); // 重试时不再挂着上一次的错误
      try {
        if (inputIsMd) {
          // markdown 交给 background 拆块批量翻译后拼回
          const res: Response<MarkdownTranslation> = await sendBg({ type: 'translate/markdown', text: input, from, to: effectiveTo });
          if (mySeq !== seq.current) return; // 输入已更新，丢弃过期结果
          if (!res.ok) {
            setError(res.error.message);
            setResult(null);
            return;
          }
          setResult({ ...res.data, source: input, markdown: true });
          return;
        }
        const chunks = chunkByLines(input);
        const parts: string[] = [];
        let dict: SingleTranslateResult['dict'];
        for (const chunk of chunks) {
          // 只有空行的块不送翻译（翻译服务不收空文本），原样拼回保持行数
          if (!chunk.text.trim()) {
            parts.push(chunk.joiner + chunk.text);
            continue;
          }
          const res: Response<SingleTranslateResult> = await sendBg({
            type: 'translate/single',
            text: chunk.text,
            from,
            to: effectiveTo,
            wantDict: chunks.length === 1,
          });
          if (mySeq !== seq.current) return; // 输入已更新，丢弃过期结果
          if (!res.ok) {
            setError(res.error.message);
            setResult(null);
            return;
          }
          parts.push(chunk.joiner + res.data.text);
          dict ??= res.data.dict;
        }
        setError(null);
        const text = parts.join('');
        setResult({ text, dict, source: input, lineMap: plainLineMap(input, text), markdown: false });
      } catch (e) {
        if (mySeq === seq.current) setError(e instanceof Error ? e.message : String(e));
      } finally {
        if (mySeq === seq.current) setLoading(false);
      }
    }, 500);
    return () => clearTimeout(timer);
  }, [input, from, effectiveTo, provider, inputIsMd]);

  const changeProvider = async (id: ProviderId) => {
    setProvider(id);
    await updateSettings({ provider: { active: id } });
  };

  // 互换语言时把译文搬到左侧，接着反向翻译。目标为「自动」时方向随文本自动翻转，只需搬译文（源语言是指定的则改成刚才的目标）
  const canSwap = to === 'auto' ? !!result?.text : from !== 'auto';
  const swap = () => {
    if (!canSwap) return;
    if (to === 'auto') {
      if (from !== 'auto') setFrom(effectiveTo);
    } else {
      setFrom(to);
      setTo(from);
    }
    if (result?.text) setInput(result.text);
    setCaret(null);
    inputRef.current?.focus();
  };

  const copyResult = async () => {
    if (!result?.text) return;
    await navigator.clipboard.writeText(result.text);
    setCopied(true);
    clearTimeout(copiedTimer.current);
    copiedTimer.current = setTimeout(() => setCopied(false), 1500);
  };

  // 段落对应：光标 / 选区所在的原文行 → 译文对应行高亮。有多个非空块才有意义（只有一段时整段高亮没信息量）
  const lineMap = result?.source === input ? result.lineMap : [];
  const srcLines = input.split('\n');
  const aligned = lineMap.filter((e) => srcLines.slice(e.src[0], e.src[1] + 1).some((l) => l.trim())).length > 1;
  const selected = caret ? entriesAt(lineMap, 'src', [lineAt(input, caret.start), lineAt(input, caret.end)]) : [];
  const highlight = aligned ? spanOf(selected, 'out') : null;
  // markdown 两侧的语法树：取渲染后的文字断句、定位正文起点
  const isMd = !!result?.markdown && lineMap.length > 0;
  const srcTree = isMd ? inputTree : undefined;
  const dstTree = useMemo(() => (isMd && result ? parseMarkdown(result.text) : undefined), [isMd, result]);
  /** 译文按渲染显示（预览）时两侧都按渲染文字断句；看源码时两侧都按原文 */
  const rendered = isMd && !mdSource;

  // 高亮段落滚进译文区可见范围；只滚译文区自身（scrollIntoView 会连带滚动整个页面）
  useEffect(() => {
    const box = resultRef.current;
    const el = box?.querySelector('[data-hl]');
    if (!box || !el) return;
    const b = box.getBoundingClientRect();
    const r = el.getBoundingClientRect();
    if (r.top < b.top) box.scrollTop += r.top - b.top;
    else if (r.bottom > b.bottom) box.scrollTop += Math.min(r.bottom - b.bottom, r.top - b.top);
  }, [highlight?.[0], highlight?.[1]]);

  // 句子级：光标落在单个块内时，加深高亮对应的句子（两侧按渲染后的文字断句，句数一致才做）。用 CSS Highlight API，不改 DOM
  useEffect(() => {
    const highlights = typeof CSS !== 'undefined' ? CSS.highlights : undefined;
    if (!highlights) return;
    highlights.delete('parrot-sentence');
    const entry = selected.length === 1 ? selected[0]! : null;
    if (!entry || !caret || !result || !resultRef.current) return;
    const src = entryText(input, entry.src, rendered ? srcTree : undefined);
    const dst = entryText(result.text, entry.out, rendered ? dstTree : undefined);
    const srcStarts = sentenceStarts(src.text);
    const dstStarts = sentenceStarts(dst.text);
    if (srcStarts.length < 2 || srcStarts.length !== dstStarts.length) return;
    // 源码偏移 → 渲染文字偏移
    const plainAt = (offset: number) => src.map.filter((o) => o < offset).length;
    const first = sentenceAt(srcStarts, plainAt(caret.start));
    const last = sentenceAt(srcStarts, Math.max(plainAt(caret.start), plainAt(caret.end) - 1));
    const sentence = dst.text.slice(dstStarts[first], dstStarts[last + 1] ?? dst.text.length).trimEnd();
    // 在译文对应元素里找这句（表格不做句子级）
    for (const el of resultRef.current.querySelectorAll('[data-lines]')) {
      const [a, b] = el.getAttribute('data-lines')!.split('-').map(Number);
      if (a! > entry.out[1] || b! < entry.out[0] || el.tagName === 'TABLE') continue;
      const at = el.textContent?.indexOf(sentence) ?? -1;
      const range = at >= 0 ? textRange(el, at, at + sentence.length) : null;
      if (range) return void highlights.set('parrot-sentence', new Highlight(range));
    }
    // selected 由 caret / result / input 推出；highlight 变化会重绘译文 DOM，需重新定位
  }, [caret, result, input, rendered, srcTree, dstTree, highlight?.[0], highlight?.[1]]);

  // 紧随输入的那次选区变化（光标停在刚输入处）是打字引起的，不算选中；点击 / 方向键 / 拖选才算
  const onInputSelect = (el: HTMLTextAreaElement) => {
    const t = typed.current;
    typed.current = null;
    if (t && t.value === el.value && el.selectionStart === el.selectionEnd && el.selectionStart === t.at) return;
    setCaret({ start: el.selectionStart, end: el.selectionEnd });
  };

  // 点译文段落 → 选中原文对应的正文（光标随之高亮译文）。点链接、拖选文字时不干预
  const onResultClick = (e: MouseEvent) => {
    if (!aligned || !inputRef.current) return;
    const target = e.target as Element;
    if (target.closest('a') || window.getSelection()?.toString()) return;
    const lines = target.closest('[data-lines]')?.getAttribute('data-lines')?.split('-').map(Number);
    const src = lines && spanOf(entriesAt(lineMap, 'out', [lines[0]!, lines[1]!]), 'src');
    if (!src) return;
    const [start, end] = textSpan(input, src, srcTree);
    inputRef.current.focus();
    inputRef.current.setSelectionRange(start, end);
    setCaret({ start, end });
  };

  const clear = () => {
    setInput('');
    setCaret(null);
    inputRef.current?.focus();
  };

  return (
    <div className="flex min-h-screen flex-col bg-zinc-50 text-zinc-900 antialiased dark:bg-zinc-950 dark:text-zinc-100">
      <div className="mx-auto flex w-full max-w-6xl flex-1 flex-col gap-5 px-4 py-5 md:px-8 md:py-8">
        <header className="flex flex-wrap items-center justify-between gap-3 px-1">
          <div className="flex items-center gap-2.5">
            <img src="/logo.png" alt="" className="size-7" />
            <div className="leading-tight">
              <h1 className="text-sm font-semibold tracking-tight">Glossa</h1>
              <div className="text-xs text-zinc-500 dark:text-zinc-400">工作台</div>
            </div>
          </div>
          <div className="flex items-center gap-2">
            <label htmlFor="provider" className="text-[13px] text-zinc-500 max-sm:sr-only dark:text-zinc-400">
              翻译服务
            </label>
            <select
              id="provider"
              value={provider}
              onChange={(e) => void changeProvider(e.target.value as ProviderId)}
              className={`w-40 ${selectBaseClass}`}
            >
              {PROVIDER_LIST.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name}
                </option>
              ))}
            </select>
            <a
              href={browser.runtime.getURL('/options.html')}
              target="_blank"
              title="设置"
              aria-label="设置"
              className="inline-flex size-8 items-center justify-center rounded-lg text-zinc-500 transition-colors duration-150 hover:bg-zinc-200/60 hover:text-zinc-900 focus-visible:outline-2 focus-visible:outline-brand-600 dark:text-zinc-400 dark:hover:bg-white/5 dark:hover:text-zinc-100"
            >
              <Icon className="size-[18px]">
                <path d="M9.67 4.14a2.34 2.34 0 0 1 4.66 0 2.34 2.34 0 0 0 3.32 1.92 2.34 2.34 0 0 1 2.33 4.03 2.34 2.34 0 0 0 0 3.83 2.34 2.34 0 0 1-2.33 4.03 2.34 2.34 0 0 0-3.32 1.92 2.34 2.34 0 0 1-4.66 0 2.34 2.34 0 0 0-3.32-1.92 2.34 2.34 0 0 1-2.33-4.03 2.34 2.34 0 0 0 0-3.83 2.34 2.34 0 0 1 2.33-4.03 2.34 2.34 0 0 0 3.32-1.92" />
                <circle cx="12" cy="12" r="3" />
              </Icon>
            </a>
          </div>
        </header>

        <main className="flex flex-1 flex-col overflow-hidden rounded-2xl bg-white shadow-[0_0_0_1px_rgb(0_0_0/0.05),0_1px_2px_rgb(0_0_0/0.04),0_4px_12px_-4px_rgb(0_0_0/0.06)] dark:bg-zinc-900 dark:shadow-[0_0_0_1px_rgb(255_255_255/0.07)]">
          {/* 语言栏：左右两半与下方两栏对齐，互换按钮骑在分隔线上 */}
          <div className="relative grid grid-cols-2 border-b border-zinc-100 dark:border-white/5">
            <div className="flex min-w-0 items-center px-3 py-2 md:px-4">
              <LangSelect value={from} onChange={setFrom} includeAuto className={langSelectClass} />
            </div>
            <div className="flex min-w-0 items-center px-3 py-2 ps-8 md:px-4 md:ps-8">
              <LangSelect value={to} onChange={setTo} includeAuto autoLabel="自动（中⇄英）" className={langSelectClass} />
              {to === 'auto' && input.trim() && (
                <span className="ms-1 truncate text-xs text-zinc-500 dark:text-zinc-400">→ {LANGUAGES[autoTarget(from, input)]}</span>
              )}
            </div>
            <button
              type="button"
              title={canSwap ? '互换语言' : to === 'auto' ? '有译文后可互换' : '源语言为自动检测时无法互换'}
              aria-label="互换语言"
              disabled={!canSwap}
              onClick={swap}
              className="absolute top-1/2 left-1/2 inline-flex size-8 -translate-x-1/2 -translate-y-1/2 items-center justify-center rounded-full bg-white text-zinc-500 shadow-[0_0_0_1px_rgb(0_0_0/0.08),0_1px_2px_rgb(0_0_0/0.06)] transition-[color,background-color,scale] duration-150 hover:bg-zinc-50 hover:text-zinc-900 focus-visible:outline-2 focus-visible:outline-brand-600 active:scale-[0.96] disabled:cursor-not-allowed disabled:opacity-40 disabled:hover:bg-white disabled:hover:text-zinc-500 dark:bg-zinc-800 dark:text-zinc-400 dark:shadow-[0_0_0_1px_rgb(255_255_255/0.1)] dark:hover:bg-zinc-700 dark:hover:text-zinc-100 dark:disabled:hover:bg-zinc-800"
            >
              <Icon>
                <path d="M7 7h12l-3.5-3.5M17 17H5l3.5 3.5" />
              </Icon>
            </button>
          </div>

          <div className="grid flex-1 grid-cols-1 divide-y divide-zinc-100 md:grid-cols-2 md:divide-x md:divide-y-0 dark:divide-white/5">
            {/* 原文 */}
            <section aria-label="原文" className="flex min-h-[260px] flex-col">
              <textarea
                ref={inputRef}
                autoFocus
                value={input}
                onChange={(e) => {
                  setInput(e.target.value);
                  setCaret(null);
                  typed.current = { value: e.target.value, at: e.target.selectionEnd };
                }}
                onSelect={(e) => onInputSelect(e.currentTarget)}
                placeholder="输入或粘贴要翻译的文本"
                aria-label="原文"
                className="min-h-0 flex-1 resize-none border-0 bg-transparent px-4 pt-4 pb-2 text-[15px] leading-7 text-zinc-900 placeholder:text-zinc-400 focus:outline-none md:px-5 md:pt-5 dark:text-zinc-100 dark:placeholder:text-zinc-500"
              />
              <div className="flex items-center justify-between gap-2 px-3 pb-3 md:px-4">
                <div className="flex items-center gap-0.5">
                  <SpeakerButton text={input} title="朗读原文" />
                  {input && (
                    <button type="button" onClick={clear} title="清空" aria-label="清空" className={iconButtonClass}>
                      <Icon>
                        <path d="M18 6 6 18M6 6l12 12" />
                      </Icon>
                    </button>
                  )}
                </div>
                <span className="text-xs text-zinc-500 tabular-nums dark:text-zinc-400">
                  {input.length.toLocaleString()} 字符
                  {inputIsMd ? ' · Markdown' : chunkCount > 1 && ` · 分 ${chunkCount} 段翻译`}
                </span>
              </div>
            </section>

            {/* 译文：背景略深，区分可编辑与只读 */}
            <section aria-label="译文" aria-busy={loading} className="flex min-h-[260px] flex-col bg-zinc-50/60 dark:bg-white/[0.02]">
              <div
                ref={resultRef}
                onClick={onResultClick}
                className={`min-h-0 flex-1 overflow-auto px-4 pt-4 pb-2 md:px-5 md:pt-5 ${aligned ? '[&_[data-lines]]:cursor-pointer' : ''}`}
              >
                {error ? (
                  <div role="alert" className="flex gap-2 text-sm leading-6 text-red-600 dark:text-red-400">
                    <Icon className="mt-1 size-4 shrink-0">
                      <circle cx="12" cy="12" r="8.5" />
                      <path d="M12 8v4.5M12 16h.01" />
                    </Icon>
                    <div className="min-w-0">
                      <p className="break-words">{error}</p>
                      <a
                        href={browser.runtime.getURL('/options.html#provider')}
                        target="_blank"
                        className="text-[13px] text-zinc-500 underline decoration-zinc-300 underline-offset-2 hover:text-zinc-800 dark:text-zinc-400 dark:decoration-zinc-600 dark:hover:text-zinc-200"
                      >
                        检查翻译服务设置
                      </a>
                    </div>
                  </div>
                ) : result ? (
                  // 重新翻译时保留旧译文并淡化，避免内容闪烁
                  <div className={`transition-opacity duration-150 ${loading ? 'opacity-50' : ''}`}>
                    {result.markdown && !mdSource ? (
                      <Markdown text={result.text} highlight={highlight} />
                    ) : (
                      <TranslateResult text={result.text} dict={result.dict} highlight={highlight} />
                    )}
                  </div>
                ) : loading ? (
                  <div className="space-y-3 pt-1.5" aria-hidden>
                    <div className="h-3 w-4/5 animate-pulse rounded-full bg-zinc-200/80 dark:bg-white/10" />
                    <div className="h-3 w-3/5 animate-pulse rounded-full bg-zinc-200/80 dark:bg-white/10" />
                  </div>
                ) : (
                  <p className="text-[15px] leading-7 text-zinc-400 dark:text-zinc-500">译文</p>
                )}
              </div>
              <div className="flex items-center justify-between gap-2 px-3 pb-3 md:px-4">
                <div className="flex items-center gap-0.5">
                  <SpeakerButton text={result?.text ?? ''} title="朗读译文" />
                  <button
                    type="button"
                    onClick={() => void copyResult()}
                    disabled={!result?.text}
                    title="复制译文"
                    aria-label={copied ? '已复制' : '复制译文'}
                    className={iconButtonClass}
                  >
                    {/* 两个图标常驻 DOM，交叉淡入淡出 */}
                    <span className="relative size-4">
                      <Icon
                        className={`absolute inset-0 size-4 transition-[opacity,scale,filter] duration-200 ease-[cubic-bezier(0.2,0,0,1)] ${copied ? 'scale-25 opacity-0 blur-[4px]' : ''}`}
                      >
                        <rect x="8.5" y="8.5" width="12" height="12" rx="2" />
                        <path d="M15.5 8.5V5.5a2 2 0 0 0-2-2h-8a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2h3" />
                      </Icon>
                      <Icon
                        className={`absolute inset-0 size-4 text-brand-700 transition-[opacity,scale,filter] duration-200 ease-[cubic-bezier(0.2,0,0,1)] dark:text-brand-400 ${copied ? '' : 'scale-25 opacity-0 blur-[4px]'}`}
                      >
                        <path d="m5 12.5 4.5 4.5L19 7.5" />
                      </Icon>
                    </span>
                    {copied && <span className="pe-0.5 text-brand-700 dark:text-brand-400">已复制</span>}
                  </button>
                </div>
                <div className="flex items-center gap-2">
                  <span role="status" className="text-xs text-zinc-500 dark:text-zinc-400">
                    {loading ? '翻译中…' : ''}
                  </span>
                  {result?.markdown && (
                    <div role="group" aria-label="译文显示方式" className="inline-flex rounded-full bg-zinc-100 p-0.5 text-xs dark:bg-white/5">
                      {[
                        { source: false, label: '预览' },
                        { source: true, label: '源码' },
                      ].map((o) => (
                        <button
                          key={o.label}
                          type="button"
                          aria-pressed={mdSource === o.source}
                          onClick={() => setMdSource(o.source)}
                          className={`rounded-full px-2.5 py-1 transition-colors duration-150 focus-visible:outline-2 focus-visible:outline-brand-600 ${mdSource === o.source ? 'bg-white text-zinc-900 shadow-[0_0_0_1px_rgb(0_0_0/0.06),0_1px_2px_rgb(0_0_0/0.06)] dark:bg-zinc-700 dark:text-zinc-100' : 'text-zinc-500 hover:text-zinc-800 dark:text-zinc-400 dark:hover:text-zinc-200'}`}
                        >
                          {o.label}
                        </button>
                      ))}
                    </div>
                  )}
                </div>
              </div>
            </section>
          </div>
        </main>
      </div>
    </div>
  );
}

export default App;
