import type { Element, ElementContent, Root } from 'hast';
import ReactMarkdown, { type Components } from 'react-markdown';
import remarkGfm from 'remark-gfm';
import type { LineRange } from '@/translate/markdown';
import { highlightClass, isHit } from './alignment';

/**
 * 工作台译文预览：react-markdown（CommonMark + GFM），与拆段翻译用同一套 remark 解析，行号一致。
 * 默认不渲染原始 HTML、过滤 javascript: 链接；图片显示为链接，不加载外部图片。
 */

const linkClass =
  'text-brand-700 underline decoration-brand-700/30 underline-offset-2 hover:decoration-brand-700 dark:text-brand-400 dark:decoration-brand-400/30 dark:hover:decoration-brand-400';

const components: Components = {
  a: ({ node: _node, ...props }) => <a {...props} target="_blank" rel="noreferrer" className={linkClass} />,
  // 加载外部图片会把访问暴露给图片所在服务器，改为可点开的链接
  img: ({ src, alt }) =>
    typeof src === 'string' && src ? (
      <a href={src} target="_blank" rel="noreferrer" className={linkClass}>
        {alt || '图片'}
      </a>
    ) : (
      <>{alt}</>
    ),
};

/** hast 元素的 0 起行号区间 */
function linesOf(el: Element): LineRange | null {
  const pos = el.position;
  return pos ? [pos.start.line - 1, pos.end.line - 1] : null;
}

/** 标注可定位元素：data-lines 记行号区间（点击定位、句子高亮查找用），与 highlight 相交的加底色 */
function mark(el: Element, range: LineRange, highlight: LineRange | null | undefined) {
  el.properties.dataLines = `${range[0]}-${range[1]}`;
  if (isHit(range, highlight)) {
    el.properties.dataHl = '';
    el.properties.className = [...((el.properties.className as string[] | undefined) ?? []), ...highlightClass.split(' ')];
  }
}

const isElement = (n: ElementContent | Root['children'][number]): n is Element => n.type === 'element';

/** rehype 插件：顶层块与列表项（不含其子列表的行）加行号与高亮 */
function rehypeLines({ highlight }: { highlight?: LineRange | null }) {
  return (tree: Root) => {
    const markItems = (list: Element) => {
      for (const li of list.children.filter(isElement)) {
        const range = linesOf(li);
        if (!range) continue;
        const sub = li.children.filter(isElement).find((c) => c.tagName === 'ul' || c.tagName === 'ol');
        const subRange = sub && linesOf(sub);
        mark(li, subRange && subRange[0] > range[0] ? [range[0], subRange[0] - 1] : range, highlight);
        if (sub) markItems(sub);
      }
    };
    for (const el of tree.children.filter(isElement)) {
      if (el.tagName === 'ul' || el.tagName === 'ol') markItems(el);
      else {
        const range = linesOf(el);
        if (range) mark(el, range, highlight);
      }
    }
  };
}

/** highlight：要高亮的行号区间（按 text 的行号），相交的顶层块 / 列表项加底色 */
export function Markdown({ text, highlight }: { text: string; highlight?: LineRange | null }) {
  return (
    <div className="markdown">
      <ReactMarkdown remarkPlugins={[remarkGfm]} rehypePlugins={[[rehypeLines, { highlight }]]} components={components}>
        {text}
      </ReactMarkdown>
    </div>
  );
}
