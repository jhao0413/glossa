import type { Root } from 'mdast';
import { renderedText, type LineMapEntry, type LineRange } from '@/translate/markdown';

/** 原文与译文的对齐（工作台高亮对应段落 / 句子用） */

export type { LineRange };
/** 行号对应的哪一侧：原文 / 译文 */
export type Side = keyof LineMapEntry;

/** 高亮底色用 box-shadow 向外扩，不改变布局 */
export const highlightClass =
  'rounded-[3px] bg-brand-50 shadow-[0_0_0_4px_var(--color-brand-50)] box-decoration-clone dark:bg-brand-950 dark:shadow-[0_0_0_4px_var(--color-brand-950)]';

const overlaps = (a: LineRange, b: LineRange) => a[0] <= b[1] && b[0] <= a[1];

/** 元素的行号区间是否落在高亮区间内 */
export const isHit = (range: LineRange, highlight: LineRange | null | undefined) => !!highlight && overlaps(range, highlight);

/** 按空行切段，返回每段的行号区间 */
function paragraphRanges(text: string): LineRange[] {
  const ranges: LineRange[] = [];
  let start = -1;
  const lines = text.split('\n');
  lines.forEach((line, i) => {
    if (line.trim()) {
      if (start < 0) start = i;
    } else if (start >= 0) {
      ranges.push([start, i - 1]);
      start = -1;
    }
  });
  if (start >= 0) ranges.push([start, lines.length - 1]);
  return ranges;
}

/** 纯文本译文的行号对应：行数一致按行对应（翻译服务一般保留换行），否则段数一致按段对应，都不一致则不对齐 */
export function plainLineMap(source: string, translated: string): LineMapEntry[] {
  const a = source.split('\n');
  const b = translated.split('\n');
  if (a.length === b.length) return a.map((_, i) => ({ src: [i, i], out: [i, i] }));
  const pa = paragraphRanges(source);
  const pb = paragraphRanges(translated);
  if (pa.length !== pb.length) return [];
  return pa.map((r, i) => ({ src: r, out: pb[i]! }));
}

/** 与行号区间相交的对应项 */
export function entriesAt(map: LineMapEntry[], side: Side, range: LineRange): LineMapEntry[] {
  return map.filter((e) => overlaps(e[side], range));
}

/** 若干对应项在某一侧覆盖的行号区间 */
export function spanOf(entries: LineMapEntry[], side: Side): LineRange | null {
  if (!entries.length) return null;
  return [Math.min(...entries.map((e) => e[side][0])), Math.max(...entries.map((e) => e[side][1]))];
}

/** 字符偏移所在行号 */
export const lineAt = (text: string, offset: number) => text.slice(0, offset).split('\n').length - 1;

/**
 * 某几行显示出来的文字及每个字符的源码偏移：传入 markdown 语法树时取渲染后的文字（去掉语法标记），否则取原文
 */
export function entryText(text: string, range: LineRange, tree?: Root): { text: string; map: number[] } {
  if (tree) return renderedText(text, tree, range);
  const lines = text.split('\n');
  const start = lines.slice(0, range[0]).reduce((n, l) => n + l.length + 1, 0);
  const slice = lines.slice(range[0], range[1] + 1).join('\n');
  return { text: slice, map: Array.from({ length: slice.length }, (_, k) => start + k) };
}

/** 行号区间在文本中的字符偏移 [start, end)；传入 markdown 语法树时从第一个正文字符开始（跳过列表 / 引用 / 标题标记） */
export function textSpan(text: string, range: LineRange, tree?: Root): [number, number] {
  const raw = entryText(text, range).map;
  const start = (tree && renderedText(text, tree, range).map[0]) ?? raw[0] ?? 0;
  return [start, (raw.at(-1) ?? start - 1) + 1];
}

/**
 * 句子起点偏移（第一句为 0）。英文按 .!? 后接空白断句，中日文按 。！？ 断句，句末引号 / 括号归前一句。
 * 粗略规则（e.g. 之类缩写会多断），原文与译文句数对不上时调用方放弃句子级高亮
 */
export function sentenceStarts(text: string): number[] {
  const starts = [0];
  for (const m of text.matchAll(/[.!?]+["')\]”’]*(?=\s+\S)|[。！？]+[”’」』）)]*(?=\s*\S)/g)) {
    let p = m.index + m[0].length;
    while (/\s/.test(text[p] ?? '')) p++;
    if (p > starts.at(-1)!) starts.push(p);
  }
  return starts;
}

/** 偏移落在第几句 */
export function sentenceAt(starts: number[], offset: number): number {
  let k = 0;
  while (k + 1 < starts.length && starts[k + 1]! <= offset) k++;
  return k;
}

/** 元素内文本偏移 [start, end) → DOM Range（跨行内元素） */
export function textRange(el: Element, start: number, end: number): Range | null {
  const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
  const range = document.createRange();
  let pos = 0;
  let started = false;
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const len = node.textContent!.length;
    if (!started && start <= pos + len) {
      range.setStart(node, start - pos);
      started = true;
    }
    if (started && end <= pos + len) {
      range.setEnd(node, end - pos);
      return range;
    }
    pos += len;
  }
  return null;
}
