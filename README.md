# Zotero 正文与 SI PDF 一键下载插件 (`zotero-si-downloader` v2.0.2)

面向 Zotero 7–10 的原生 Bootstrap 双模插件，一站式解决两大文献下载痛点：

1. **批量补全缺失正文 PDF（`PDF↓` / `⌥⌘P`）**：自动跳过已有正文的条目，优先走免验证直链后台静默补全（Wiley 官方 TDM API、arXiv、EuropePMC/PMC、OpenAlex/Unpaywall 开放仓储、Semantic Scholar OA 与出版社直链）；仅对撞上 Cloudflare / 机构登录墙的极少数篇目按队列弹出内嵌认证窗，勾选验证后流式截获真 PDF 自动挂载并切至下一篇。
2. **一键下载 Supporting Information PDF（`SI↓` / `⌥⌘S`）**：自动探测并下载当前条目的 SI PDF（若出版社仅提供 Word 版 SI 且本机装有 LibreOffice，可自动无损转为 PDF），写入正文同目录并挂为子附件。

## 30 秒安装（无需编程）

1. 打开右侧 **[Releases 页面](https://github.com/crtwmv2f9v-spec/zotero-si-downloader/releases/latest)**，下载 `zotero-si-downloader.xpi`。
2. 打开 Zotero → 顶部菜单 **工具 → 插件（Tools → Add-ons）** → 点击右上角齿轮 → **从文件安装插件（Install Add-on From File…）** → 选中刚下载的 `.xpi` 文件即可生效。

## 主要入口

- **顶部工具栏双按钮**：
  - 绿色 `PDF↓`（`⌥⌘P`）：补全缺失正文 PDF（有选中条目时处理选中项，未选中时批量处理当前分类目录）。
  - 蓝色 `SI↓`（`⌥⌘S`）：下载当前选中条目的 Supporting Information PDF。
- **分类目录右键**：右键任意分类目录 → **「补全本目录缺失正文 PDF」**（两阶段批处理，支持跳过单篇与随时停止）。
- **条目右键 / PDF 阅读器右上角**：均提供快捷下载入口。
- **可选配置 Wiley TDM Token**：Zotero 顶部菜单 **「工具 → 配置 Wiley TDM Token（自动下载免验证）…」**，填入从 Wiley 免费申请的个人 TDM Token 即可在校园网下免 Cloudflare 直下 Wiley 全文。

## 触发人工认证时的工作流

遇到 Cloudflare Turnstile 或机构登录墙时会自动弹出辅助窗口，提供 3 种方式：
1. **窗口内完成验证（推荐）**：验证通过后自动截获 `%PDF-` 字节流挂载并切至下一篇。
2. **系统浏览器打开（监听下载）**：复用 Chrome 校园网/WebVPN 登录态，自动监听 `~/Downloads` 并将新下载 PDF 归入当前条目。
3. **选择本地文件直挂**：直接选取已手动下载的 PDF/SI 文件挂载。

## 从源码打包

```bash
python3 build_and_install.py
# 生成 dist/zotero-si-downloader.xpi 并自动运行 XML + JS 语法校验
```
