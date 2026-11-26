import { sendBg, type BatchTranslateData } from '@/messaging/protocol';
import { extractText, isTranslatable } from './extractor';
import { MODE_ATTR, PARA_ATTR, type Paragraph } from './walker';

/**
 * 懒翻译：IntersectionObserver（rootMargin 600px 前缀区），
 * 进入视口附近的段落进入待译队列，300ms 防抖或满 16 段批量发送。
 * 失败的段落自动重试一次（1.5s 后），仍失败才回调 onFail。
 */

const ROOT_MARGIN = '600px';
const BATCH_SIZE = 16;
const FLUSH_DELAY = 300;
/** 单批字符上限，规避 MV3 service worker 30s 回收 */
const BATCH_CHARS = 3000;
const RETRY_DELAY = 1500;
/** 单段超长时按句子边界分块（子段 id 格式 `<id>:<k>`） */
const PARAGRAPH_CHUNK = 1000;

/** 超长段落分块：优先句子边界，找不到则硬切 */
export function chunkParagraph(id: string, text: string): { id: string; text: string }[] {
  if (text.length <= PARAGRAPH_CHUNK) return [{ id, text }];
  const parts: string[] = [];
  let rest = text;
  while (rest.length > PARAGRAPH_CHUNK) {
    const window = rest.slice(0, PARAGRAPH_CHUNK);
    const cut = Math.max(
      window.lastIndexOf('. '),
      window.lastIndexOf('。'),
      window.lastIndexOf('！'),
      window.lastIndexOf('？'),
      window.lastIndexOf('! '),
      window.lastIndexOf('? '),
      window.lastIndexOf('\n'),
    );
    const at = cut > PARAGRAPH_CHUNK / 2 ? cut + 1 : PARAGRAPH_CHUNK;
    parts.push(rest.slice(0, at).trim());
    rest = rest.slice(at);
  }
  if (rest.trim()) parts.push(rest.trim());
  return parts.map((t, k) => ({ id: `${id}:${k}`, text: t }));
}

export class LazyTranslator {
  private observer: IntersectionObserver;
  private pending = new Map<string, string>(); // id → text
  private els = new Map<string, HTMLElement>(); // id → 元素（重试找回用）
  private retried = new Set<string>();
  private flushTimer: number | null = null;
  private inFlight = false;
  private disposed = false;

  constructor(
    private onResult: (id: string, text: string) => void,
    private onFail: (id: string) => void,
    /** 入队回调：段落后插入加载占位（幂等） */
    private onPending?: (el: HTMLElement, items: { id: string; text: string }[]) => void,
  ) {
    this.observer = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          if (!entry.isIntersecting) continue;
          const el = entry.target as HTMLElement;
          this.observer.unobserve(el);
          this.enqueue(el);
        }
      },
      { rootMargin: ROOT_MARGIN },
    );
  }

  observe(paragraph: Paragraph): void {
    this.els.set(paragraph.id, paragraph.el);
    this.observer.observe(paragraph.el);
  }

  private enqueue(el: HTMLElement): void {
    if (this.disposed) return;
    const id = el.getAttribute(PARA_ATTR);
    if (!id) return;
    const mode = el.getAttribute(MODE_ATTR) === 'inline' ? ('inline' as const) : ('subtree' as const);
    const text = extractText(el, mode).trim();
    if (!text || !isTranslatable(text)) return; // 空段/纯符号不送翻
    const items = chunkParagraph(id, text);
    for (const item of items) this.pending.set(item.id, item.text);
    this.onPending?.(el, items); // 立即出 loading 占位
    this.scheduleFlush();
  }

  /** 失败重试入口（元素还在 DOM 里） */
  private retryLater({ id, text }: { id: string; text: string }): void {
    this.retried.add(id);
    const el = this.els.get(id.split(':')[0]!);
    if (!el?.isConnected) {
      this.onFail(id);
      return;
    }
    window.setTimeout(() => {
      if (this.disposed || !el.isConnected) return;
      this.pending.set(id, text);
      this.scheduleFlush();
    }, RETRY_DELAY);
  }

  private scheduleFlush(): void {
    if (this.flushTimer !== null) {
      // 队列已满则立刻 flush
      if (this.pending.size >= BATCH_SIZE) {
        clearTimeout(this.flushTimer);
        this.flushTimer = null;
        void this.flush();
      }
      return;
    }
    this.flushTimer = window.setTimeout(() => {
      this.flushTimer = null;
      void this.flush();
    }, FLUSH_DELAY);
  }

  private async flush(): Promise<void> {
    if (this.disposed || this.inFlight || this.pending.size === 0) return;
    this.inFlight = true;
    const items: { id: string; text: string }[] = [];
    let chars = 0;
    for (const [id, text] of this.pending) {
      if (items.length >= BATCH_SIZE || chars + text.length > BATCH_CHARS) break;
      this.pending.delete(id);
      items.push({ id, text });
      chars += text.length;
    }
    try {
      const res = await sendBg<BatchTranslateData>({
        type: 'translate/batch',
        items,
        from: 'auto',
        to: this.targetLang,
      });
      if (this.disposed) return;
      if (res.ok) {
        for (const r of res.data.results) this.onResult(r.id, r.text);
        const failed = new Set(res.data.failedIds);
        for (const item of items) {
          if (!failed.has(item.id)) continue;
          if (this.retried.has(item.id)) this.onFail(item.id);
          else this.retryLater(item);
        }
      } else {
        const canRetry = !['NO_KEY', 'BAD_REQUEST', 'INTERNAL'].includes(res.error.code);
        if (!canRetry || items.some(({ id }) => this.retried.has(id))) {
          console.warn('[glossa] 全文翻译请求失败', res.error.code, res.error.message);
        }
        for (const item of items) {
          if (canRetry && !this.retried.has(item.id)) this.retryLater(item);
          else this.onFail(item.id);
        }
      }
    } catch (error) {
      if (this.disposed) return;
      console.warn('[glossa] 全文翻译无法连接扩展后台', error);
      for (const i of items) this.onFail(i.id);
    } finally {
      this.inFlight = false;
      if (this.pending.size > 0) this.scheduleFlush();
    }
  }

  private targetLang = 'zh';
  setTargetLang(lang: string): void {
    this.targetLang = lang;
  }

  /** 关闭时清空队列 */
  dispose(): void {
    this.disposed = true;
    this.observer.disconnect();
    if (this.flushTimer !== null) clearTimeout(this.flushTimer);
    this.flushTimer = null;
    this.pending.clear();
    this.els.clear();
    this.retried.clear();
  }
}
