import assert from 'node:assert/strict';
import test from 'node:test';
import { assembleMarkdown, looksLikeMarkdown, parseMarkdown, planMarkdown } from '../src/translate/markdown.ts';

const source = [
  '# Heading',
  '',
  '> quoted **bold** and _emphasis_  ',
  '> next ``x ` y`` [label](https://example.test/a_(b) "Title")',
  '',
  '- [x] task',
  '  continuation',
  '',
  '| Column | Value |',
  '| :--- | ---: |',
  '| left | right |',
  '',
  '![alt](https://example.test/p.png)',
  '',
  '```js',
  'console.log("keep");',
  '```',
].join('\r\n');

test('translates only visible text and preserves Markdown syntax and line endings', () => {
  const plan = planMarkdown(source);
  assert.deepEqual(plan.segments.map(({ text }) => text), [
    'Heading', 'quoted', 'bold', 'and', 'emphasis', 'next', 'label',
    'task', 'continuation', 'Column', 'Value', 'left', 'right',
  ]);
  const translations = ['标题', '引用', '粗体', '与', '斜体', '下一行', '链接', '任务', '续行', '列', '值', '左', '右|文本'];
  const output = assembleMarkdown(plan, translations);
  assert.equal(output, source
    .replace('# Heading', '# 标题')
    .replace('quoted **bold** and _emphasis_', '引用 **粗体** 与 _斜体_')
    .replace('next ``x ` y`` [label]', '下一行 ``x ` y`` [链接]')
    .replace('task\r\n  continuation', '任务\r\n  续行')
    .replace('Column | Value', '列 | 值')
    .replace('left | right', '左 | 右&#124;文本'));
  const table = parseMarkdown(output).children.find(({ type }) => type === 'table');
  assert.equal(table.children[1].children[1].children[0].value, '右|文本');
  assert.ok(plan.lineMap.every(({ src, out }) => src[0] === out[0] && src[1] === out[1]));
});

test('renders Markdown-looking provider text literally', () => {
  const plan = planMarkdown('# Heading\n\nParagraph');
  const output = assembleMarkdown(plan, ['**literal**', '1. [literal]']);
  const blocks = parseMarkdown(output).children;
  assert.equal(blocks[0].children[0].value, '**literal**');
  assert.equal(blocks[1].type, 'paragraph');
  assert.equal(blocks[1].children[0].value, '1. [literal]');
});

test('keeps the original of a block if the provider introduces a new link', () => {
  const plan = planMarkdown('# Heading\n\nParagraph');
  assert.equal(assembleMarkdown(plan, ['标题', 'Visit https://example.test']), '# 标题\n\nParagraph');
});

test('retains exact source for missing translations and never rewrites reference IDs', () => {
  const input = '> First\n> second [full][ref] [ref][] [ref]\n\n[ref]: /path';
  const plan = planMarkdown(input);
  assert.deepEqual(plan.segments.map(({ text }) => text), ['First', 'second', 'full']);
  assert.equal(assembleMarkdown(plan, [undefined, '', '链接']), input.replace('[full]', '[链接]'));
});

test('recognizes standalone Markdown formatting', () => {
  for (const input of ['_emphasis_', '![alt](/path.png)', 'Title\n---', '- A single item', '```\ncode\n```']) {
    assert.equal(looksLikeMarkdown(input), true, input);
  }
  assert.equal(looksLikeMarkdown('A regular paragraph.'), false);
});
