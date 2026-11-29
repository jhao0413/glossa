import { defineConfig } from 'wxt';
import tailwindcss from '@tailwindcss/vite';

// See https://wxt.dev/api/config.html
export default defineConfig({
  srcDir: 'src',
  modules: ['@wxt-dev/module-react'],
  vite: () => ({
    plugins: [tailwindcss()],
  }),
  hooks: {
    'vite:build:extendConfig': (entrypoints, config) => {
      if (!entrypoints.some((entry) => entry.type === 'background')) return;
      // Markdown 的实体解码依赖有 worker 入口，浏览器入口在加载时就会访问 document。
      config.resolve ??= {};
      config.resolve.conditions = ['worker', ...(config.resolve.conditions ?? ['module', 'browser', 'development|production'])];
    },
  },
  manifest: ({ browser, manifestVersion }) => ({
    name: 'Glossa',
    description: '支持网页划词翻译、双语对照阅读，也能翻译视频字幕和 Markdown 文档。',
    default_locale: undefined,
    [manifestVersion === 2 ? 'browser_action' : 'action']: {
      default_icon: { 16: 'icon/16.png', 32: 'icon/32.png' },
    },
    // offscreen：Chrome 下发音在 offscreen document 播放（Firefox 无此 API，background 直接播）
    // declarativeNetRequestWithHostAccess：给有道网页接口补 Referer/Cookie（fetch 设不了这两个头）
    permissions: [
      'storage',
      'contextMenus',
      'declarativeNetRequestWithHostAccess',
      ...(browser === 'firefox' ? [] : ['offscreen']),
    ],
    host_permissions: ['<all_urls>'],
    commands: {
      'toggle-translate-page': {
        suggested_key: { default: 'Alt+Shift+T' },
        description: '翻译/还原当前页面',
      },
    },
  }),
});
