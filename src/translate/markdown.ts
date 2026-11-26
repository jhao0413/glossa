/**
 * Markdown 结构保留翻译（工作台用）：用 remark（CommonMark + GFM）解析出语法树，
 * 只把段落 / 标题 / 表格单元格里的文字交给翻译服务，其余（语法标记、代码块、HTML）按源码原样保留，译完再拼回。
 * 纯逻辑，无浏览器依赖。
 */
import type { Nodes, Root } from 'mdast';
import remarkGfm from 'remark-gfm';
import remarkParse from 'remark-parse';
import { unified } from 'unified';

const parser = unified().use(remarkParse).use(remarkGfm);

/** 解析为 mdast（节点带源码位置） */
export function parseMarkdown(text: string): Root {
  return parser.parse(text);
}

function* walk(node: Nodes): Generator<Nodes> {
  yield node;
  if ('children' in node) for (const child of node.children) yield* walk(child);
}

/** 根据解析后的语法判断是否使用 Markdown 翻译和预览。 */
export function looksLikeMarkdown(text: string, tree: Root = parseMarkdown(text)): boolean {
  for (const node of walk(tree)) {
    const at = node.position?.start.offset ?? 0;
    switch (node.type) {
      case 'heading':
      case 'blockquote':
      case 'table':
      case 'strong':
      case 'emphasis':
      case 'delete':
      case 'inlineCode':
      case 'image':
      case 'imageReference':
      case 'linkReference':
      case 'definition':
      case 'footnoteDefinition':
      case 'footnoteReference':
      case 'html':
      case 'list':
      case 'thematicBreak':
      case 'break':
        return true;
      case 'code':
        // 缩进代码块也可能是纯文本的缩进，仅识别显式围栏。
        if (/^\s*(\x60{3}|~{3})/.test(text.slice(at))) return true;
        break;
      case 'link':
        if (text[at] === '[' || text[at] === '<') return true;
        break;
    }
  }
  return false;
}

/** 行号区间 [首行, 末行]（含），0 起 */
export type LineRange = readonly [number, number];

/** 行号对应：一个源块（src 行区间）在拼回的译文里占哪些行（out 行区间） */
export interface LineMapEntry {
  src: LineRange;
  out: LineRange;
}

/** parts 中的数字指向待翻译片段，其他内容按原始源码拼回。 */
export interface MarkdownPlan {
  source: string;
  blockShapes: Map<number, string>;
  parts: (string | number)[];
  segments: { text: string; original: string; block: number }[];
  lineMap: LineMapEntry[];
}

export function planMarkdown(source: string): MarkdownPlan {
  const parts: MarkdownPlan['parts'] = [];
  const segments: MarkdownPlan['segments'] = [];
  const blocks = new Map<number, number>();
  let last = 0;

  const visit = (node: Nodes, quoteDepth: number, block: number) => {
    const pos = node.position;
    if (node.type === 'paragraph' || node.type === 'heading') {
      if (pos && pos.start.line < pos.end.line) blocks.set(pos.start.line - 1, pos.end.line - 1);
    }
    if (node.type === 'link' && source[pos?.start.offset ?? 0] !== '[') return; // 自动链接的文字也是地址
    if (node.type === 'linkReference' && node.referenceType !== 'full') return; // 标签同时用作引用 ID
    if (node.type === 'text' && pos?.start.offset !== undefined && pos.end.offset !== undefined) {
      const raw = source.slice(pos.start.offset, pos.end.offset);
      const lines = raw.split(/(\r\n|\r|\n)/);
      // 字符实体可能解码成换行符，此时改用逐行的源码，以免错配源码位置。
      const values = node.value.split(/\r\n|\r|\n/);
      const quotePrefix = new RegExp('^(?:[ \\t]*>[ \\t]?){0,' + quoteDepth + '}');
      let offset = pos.start.offset;
      for (let i = 0; i < lines.length; i += 2) {
        const line = lines[i]!;
        const content = i === 0 ? line : line.replace(quotePrefix, '');
        const original = content.trim();
        const text = (values.length === (lines.length + 1) / 2 ? values[i / 2]! : original).trim();
        if (original && /\p{L}/u.test(text)) {
          const start = offset + line.length - content.trimStart().length;
          parts.push(source.slice(last, start), segments.length);
          segments.push({ text, original, block });
          last = start + original.length;
        }
        offset += line.length + (lines[i + 1]?.length ?? 0);
      }
      return;
    }
    if ('children' in node) {
      const depth = node.type === 'blockquote' ? quoteDepth + 1 : quoteDepth;
      for (const child of node.children) visit(child, depth, block);
    }
  };
  const tree = parseMarkdown(source);
  for (const block of tree.children) visit(block, 0, block.position!.start.line);
  parts.push(source.slice(last));

  const lineMap: LineMapEntry[] = [];
  const lineCount = source.split(/\r\n|\r|\n/).length;
  for (let line = 0; line < lineCount;) {
    const range: LineRange = [line, blocks.get(line) ?? line];
    lineMap.push({ src: range, out: range });
    line = range[1] + 1;
  }
  return { source, blockShapes: blockShapes(tree), parts, segments, lineMap };
}

/**
 * 源码某几行里渲染出来的纯文字（与 DOM textContent 一致：去掉语法标记），map[k] 为第 k 个字符的源码偏移。
 * 原文与译文都按渲染后的文字断句，句子才能一一对应
 */
export function renderedText(source: string, tree: Root, range: LineRange): { text: string; map: number[] } {
  let text = '';
  const map: number[] = [];
  for (const node of walk(tree)) {
    const pos = node.position;
    if (!pos || pos.start.line - 1 < range[0] || pos.start.line - 1 > range[1]) continue;
    const value = node.type === 'text' || node.type === 'inlineCode' ? node.value : node.type === 'image' ? node.alt || '图片' : null;
    if (value === null) continue;
    // 节点值与源码并不逐字对应（转义符、引用续行的 >、续行缩进、行内代码的反引号都被去掉了）：
    // 逐字在源码里向后找同一字符，找不到（如图片的占位文字）就停在当前位置
    const end = pos.end.offset!;
    let p = pos.start.offset!;
    for (let k = 0; k < value.length; k++) {
      const q = source.indexOf(value[k]!, p);
      if (q >= 0 && q < end) p = q;
      map.push(p);
      if (p < end - 1) p++;
    }
    text += value;
  }
  return { text, map };
}

function literalMarkdown(text: string): string {
  const entity = (ch: string) => '&#' + ch.charCodeAt(0) + ';';
  return text
    .replace(/[&\\\x60*_[\]<>|~#=!]/g, entity)
    .replace(/^[-+](?=\s|$)|^\d{1,9}[.)](?=\s|$)|^-{3,}$/,
      (marker) => marker.slice(0, -1) + entity(marker.at(-1)!));
}

/** 比较块的渲染结构，忽略可翻译的文字。 */
function blockShape(node: Nodes): unknown {
  if (node.type === 'text') return 'text';
  const fields = { ...node, position: undefined };
  if ('children' in fields) return { ...fields, children: fields.children.map(blockShape) };
  return fields;
}

function blockShapes(tree: Root): Map<number, string> {
  return new Map(tree.children.map((block) => [
    block.position!.start.line,
    JSON.stringify([block.position!.end.line, blockShape(block)]),
  ]));
}

/** 将译文作为纯文字写回。译文使分隔符失效时，保留受影响的原始块。 */
export function assembleMarkdown(plan: MarkdownPlan, translated: (string | undefined)[]): string {
  const render = (originalBlocks?: ReadonlySet<number>) => plan.parts.map((part) => {
    if (typeof part === 'string') return part;
    const { original, text, block } = plan.segments[part]!;
    const result = translated[part]?.trim().replace(/\s*[\r\n]+\s*/g, ' ');
    return !result || result === text || originalBlocks?.has(block) ? original : literalMarkdown(result);
  }).join('');

  const result = render();
  if (result === plan.source) return result;
  const actual = blockShapes(parseMarkdown(result));
  const changed = new Set<number>();
  for (const [line, shape] of plan.blockShapes) {
    if (actual.get(line) !== shape) changed.add(line);
  }
  if (changed.size === 0 && actual.size === plan.blockShapes.size) return result;
  const restored = render(changed);
  const restoredShapes = blockShapes(parseMarkdown(restored));
  if (restoredShapes.size === plan.blockShapes.size && [...plan.blockShapes].every(([line, shape]) => restoredShapes.get(line) === shape)) {
    return restored;
  }
  return plan.source;
}
