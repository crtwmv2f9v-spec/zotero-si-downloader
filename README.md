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

## 正文和 SI 下载任务

选中一篇或多篇文献，右键选择 **下载正文和 SI**。也可以沿用原来的单独下载按钮和快捷键，完成后在面板里为同一批文献补下另一类附件。单独下载正文时仍支持未选中文献就处理当前目录。

- 右下角显示当前批次。正文和 SI 各算一项，新增文件数另计。先自动下载，再集中处理需要认证的任务。
- 点击题名展开详情。可按正文、SI 或待处理筛选，单独重试某一项，或点击 **重试未完成**。
- **跳过当前** 只跳过这一项。**停止全部** 会取消请求并停止后续任务，已经保存的文件会保留。
- 点标题栏收起。关闭面板后下载继续，可从 **工具 → 正文和 SI 下载任务** 重新打开。只在内存中保留最近一批，退出 Zotero 后清空。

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

### 源码入口

- `content/scripts/publishers.js` 负责识别出版社、查找正文与 SI 候选地址。
- `content/scripts/download-engine.js` 负责发送和取消请求、判断响应与文件格式。
- `content/scripts/si-downloader.js` 负责 Zotero 操作、附件去重与保存、认证和界面交互。

## 准确性评测

使用 Node.js 22。下列命令离线运行，不需要 Zotero 或第三方依赖。

```bash
node --test tests/*.test.mjs
node scripts/benchmark.mjs --fixtures
```

### 固定样例基线

18 个合成附件覆盖含 Si 的论文标题、常见出版商文件名和自定义 SI 命名。测试另用模拟 HTTP 响应验证 Figshare 的 DOI 优先级、合集成员和文件详情，并检查带验证码组件的文章页。

| 附件分类错误 | 9fd786f | 本次修复 |
| --- | ---: | ---: |
| 正文被判为 SI | 3 / 7 | 0 / 7 |
| SI 被判为正文 | 4 / 11 | 0 / 11 |

这组回归样例专门覆盖已知错误，不能据此推算真实文献的误挂率。可在同一套样例上复测旧源码。脚本会执行指定文件，请仅使用可信版本。

```bash
base=$(mktemp)
git show 9fd786f:content/scripts/si-downloader.js > "$base"
node scripts/benchmark.mjs --fixtures "$base"
rm "$base"
```

### 可选的本地只读评测

Zotero 桌面端已开启本地 API 时，运行 `node scripts/benchmark.mjs --zotero`。也可在命令末尾传入可信的旧版 JS 路径。脚本只向本机 23119 端口发送 GET 请求，不跟随重定向，按需读取本地 PDF 前 1024 字节与 Zotero 已有的全文索引。只输出汇总，不保存文献清单、路径、索引或 PDF。

- 在个人库期刊论文中，按插件识别的出版社类别和年份分组，组内按条目键排序，逐组轮取最多 150 篇。未识别的出版社共用一个类别。比较版本时请保持文库不变，出版社识别逻辑变化也可能影响抽样。
- `withMain`、`withSI` 和 `withBoth` 按论文计数。跳过链接网址，仅检查 PDF 类型或扩展名的子附件。不可读文件和文件头异常单列。其余按插件规则分为 `main` 和 `si`，分别按附件计数。
- 只检查索引前 3000 字符。出现父条目 DOI 计为 `parentSeen`。否则，规范化后至少 16 个字符的完整题名命中计为 `titleOnly`。有父 DOI 可比且仅出现一个不同 DOI 时，题名命中计为 `titleWithOtherDOI`，未命中计为 `otherOnly`。剩余计为 `unknown`。其他 DOI 可能来自引用，匹配也不能证明文件归属，需人工核对。
- `p50Ms` 和 `p95Ms` 是单篇检查耗时，包含本地读取。`totalMs` 还包括枚举和抽样。以上口径均不测出版社下载成功率或 Zotero 写入结果。

### 公开直链抽查

可从下列开放文章页面分别选择正文 PDF 和指定的补充 PDF。只检查请求是否成功、文件头和内容是否相符。第三篇的第一份附件是图片，不能按顺序假定首个附件就是 SI PDF。

| 文章 | 补充材料 | 本次直链结果 |
| --- | --- | --- |
| [PLOS ONE 0313713](https://journals.plos.org/plosone/article?id=10.1371/journal.pone.0313713) | S1 File，s001 | 两份 PDF 均通过 |
| [PLOS ONE 0154686](https://journals.plos.org/plosone/article?id=10.1371/journal.pone.0154686) | S1 File，s001 | 两份 PDF 均通过 |
| [PLOS ONE 0270164](https://journals.plos.org/plosone/article?id=10.1371/journal.pone.0270164) | S1 File，s006 | 两份 PDF 均通过 |

这里使用已知公开链接，未运行插件的自动发现、认证窗口或附件挂载流程。
