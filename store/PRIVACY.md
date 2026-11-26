# Glossa 隐私政策

最后更新：2026-10-05

Glossa（以下简称"本扩展"）是一个浏览器翻译扩展。我们重视你的隐私，本政策说明本扩展如何处理数据。

## 我们不收集任何数据

- 本扩展**没有自己的服务器**，不收集、不存储、不出售、不共享任何用户个人信息、浏览记录或使用统计。
- 本扩展不包含任何分析、追踪或广告代码。

## 翻译文本的去向

当你使用划词翻译、全文翻译、YouTube 字幕翻译或翻译工作台时，需要翻译的文本会**直接从你的浏览器发送到你在设置中选择的翻译服务**，例如：

- Google 翻译（translate.googleapis.com）
- 微软翻译（edge.microsoft.com）
- 有道（dict.youdao.com / openapi.youdao.com）
- 百度翻译（fanyi-api.baidu.com）
- OpenAI 兼容服务（你配置的 Base URL，如 api.openai.com、api.deepseek.com 等）
- Google Gemini（generativelanguage.googleapis.com）

这些请求受相应服务提供商自身隐私政策的约束。发音功能会将需要朗读的单词/短语发送至有道（dict.youdao.com）获取音频。

## 本地存储

以下数据仅保存在你本机的浏览器存储（`chrome.storage.local`）中，不会上传到任何地方：

- 扩展设置（目标语言、翻译服务选择、显示偏好等）
- 你填写的翻译服务 API Key
- 翻译结果缓存（用于加速重复翻译）

卸载本扩展即会删除以上全部数据。

## 权限说明

- **读取和更改所有网站上的数据（`<all_urls>`）**：用于在任意网页上提供划词翻译和全文翻译，并向你选择的翻译服务发送请求。
- **storage**：保存设置、API Key 和翻译缓存。
- **contextMenus**：提供右键菜单"翻译选中文本 / 翻译此页面"。
- **declarativeNetRequestWithHostAccess**：仅为本扩展自身发往有道翻译接口的请求补充必要的请求头，不读取或修改你浏览的网页请求。
- **offscreen**：在扩展内部播放发音音频。

## 联系方式

如有问题，请通过 jhao041319@gmail.com 联系。
