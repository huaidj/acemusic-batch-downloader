# ACE Music 批量下载器 · ACE Music Batch Downloader

[繁體中文](README.md#中文) ｜ [English](README.md#english) ｜ [简体中文](#简体中文)

把 [acemusic.ai](https://acemusic.ai/create/) 歌曲库的歌**一次下载完**：分轨（stems）、MIDI、MusicXML、MP3、WAV、封面，自动改名与分类；同时提供 **CLI / MCP / 常驻 Hub** 给 agent 使用。

[Releases](https://github.com/huaidj/acemusic-batch-downloader/releases) · [完整功能介绍 Project guide](docs/PROJECT.md) · [隐私政策 / Privacy](https://huaidj.github.io/acemusic-batch-downloader/privacy.html) · [MIT License](LICENSE)

> 只在自己登录的 session 下操作自己的歌曲；不下载他人内容、不改站点数据。

---

## 简体中文

### 这是什么

在 ACE Music 的 Create 页面（`https://acemusic.ai/create/`）右下角加入「批量下载」面板；勾选要的文件类型后，一键下载整首或全部歌曲，并按类型改名分文件夹。另外提供三种给自动化／agent 的接入方式。

### 画面

隔离 mock 站的实际截图（合成歌名如 Neon Drive／Paper Sky，不含个人数据；拍摄于 2026-11，面板细节可能与 1.10.7 略有差异）：

![批量下载面板（隔离 mock 站截图）](docs/images/panel-download.png)

![整理完成状态（隔离 mock 站截图）](docs/images/panel-tidy-result.png)

### 架构

```mermaid
flowchart LR
  Site["acemusic.ai/create"] --> Panel["面板 content.js"]
  Panel -->|chrome.downloads| Worker["service worker<br/>worker-1.10.7.js → background.js"]
  Worker -->|native messaging| Host["native host（host.cs）"]
  Host -->|browser-intake| Intake["agent/lib/browser-intake.mjs"]
  Intake --> Library["下载目录 ai音樂/ + 本机索引"]
  CLI["agent/cli.mjs"] --> Hub["Hub 127.0.0.1:8788"]
  MCP["agent/mcp.mjs · stdio"] --> Hub
  Hub --> Library
  Panel -.->|创作中枢／播放器（选用）| Hub
```

数据流示意；端点、CLI 与 Hub 细节见 [docs/PROJECT.md](docs/PROJECT.md) 与 [agent/HUB.md](agent/HUB.md)。

### 三种接入方式

| 方式 | 入口 | 适合 |
| --- | --- | --- |
| **① ACE 网站面板** | Chrome／Edge 扩展，`chrome://extensions` 加载未封装 | 手动操作：勾选、下载、整理、命名炉、播放器 |
| **② MCP** | 本机 `node agent\mcp.mjs`（stdio）＋**官方远程 MCP 兜底**（OAuth 2.1） | Claude／Codex／DSH 等 agent 直接调用工具 |
| **③ CLI + Hub** | `node agent\cli.mjs …`；常驻 Hub `127.0.0.1:8788` | 脚本、排程、多 agent 共用、异步下载任务 |

### 重点功能

- **批量下载**：分轨、MIDI、MusicXML、MP3、WAV、封面；可全选或单曲
- **自动命名／分文件夹**：`<歌名>/<歌名> - Vocals.mp3`、`- MIDI.mid`、`- MusicXML.musicxml`
- **WAV 不冒充**：依站点模型能力与原始音源判断；以 FLAC 存储的歌判为 `WAV_UNSUPPORTED` 跳过，不会把 FLAC 存成 `.wav`
- **一键整理**：旧档 → 成品 MP3 → 成品 WAV → 采样包（MP3／WAV 分轨）→ 文件分类 → 内容去重 → 空壳清理 → 音频属性分类（BPM／调性／能量）→ 收藏夹 → 指纹清除 → 已点赞（AI 命名）
- **整理不会叠罗汉**：连续触发只跑一轮；跑动时的新触发只登记「结束后补一轮」（`tidy-run.lock`／`tidy-pending.json`）
- **收藏夹**：站点拇指点赞与面板爱心，每首只留一个无损母带，平铺 `ai音樂\收藏\<歌名>.wav`
- **指纹清除**：就地抹掉 ACE metadata（WAV `LIST/INFO`、MP3 `TSSE`／`COMM`／`WOAS`）；文件长度不变、可 `--restore` 还原
- **不重复下载**：比对本地文件、下载记录、去重记录；同名歌曲互不继承记录
- **实时同步＋新歌自动下载**：订阅站点推送，新歌完成约 50 ms 出现
- **老歌新增分轨**：检测已有歌曲新增／更新的就绪分轨并下载（不主动购买；MIDI／MusicXML 仅在已授权乐谱生成时）
- **独立播放器**：BPM／Camelot 字段与筛选、队列、M3U8 导出／导入、收藏、历史、睡眠计时、键盘快捷键、系统媒体键
- **命名炉（默认显示）**：面板「维护 → 命名炉」，同首的分轨／版本共用一个名字，可直接套用改名并重建索引
- **HuaiDJ 创作中枢**：音乐意图、版本化词典、提示词编译、有限授权生成、产物回收与人评（`music_*`、`ace_create_*`；默认不提交付费生成）

### 最新版本 v1.10.7（自动下载回执安全与浏览器本机入库）

自 v1.10.2 起的累计更新（1.10.3–1.10.7）：

- **1.10.3–1.10.5**：下载完成后按 Chrome 回报的实际路径整理本批，WAV／FLAC 分开存放、同名异内容各自保留；面板保留已下载未整理的文件，重开分页或浏览器后可用「补整理」重新核对；本机工具重连或曲库空出后自动补整理可核对的下载，忙碌时延长重试间隔、一次小批，面板显示下次尝试时间并可暂停。
- **1.10.6**：同一文件同时多请求或重启 Chrome 时核对已有下载，多分页同歌／分轨只派发一次；修正未封装升级后沿用旧后台 worker 的问题（版本化 worker 入口），保留大曲库下载记录；自动下载先保存排程，结果未知保留待核对。
- **1.10.7**：已有但损坏（`null`、空数组或指纹无效）的自动下载回执会整批阻止派发，不再当成「没有记录」；自动任务丢失回复时不再重发下载命令；手动普通重试、强制覆盖与分轨修订维持原行为。
- 测试：单元 **603/603**、隔离 Chromium e2e **36/36**（本地 mock 站、无登录；见 [docs/PROJECT.md](docs/PROJECT.md)）。

### 较早版本

- **v1.10.2（商店包修正）**：`npm run pack` 的 store zip 会剥掉 manifest 的 `key`（与 `update_url`）；完整包保留固定 ID。
- **v1.10.1（启动与 Hub 缓存优化）**：`create`／`music` 大契约改按需加载，`status --json` 约 290 ms → **190–250 ms**；Hub `/library`、`/download-index` 4 秒短效缓存，面板轮询 300–600 ms → **9–35 ms**（当时单元 563/563、e2e 31/31）。

完整版本记录：[CHANGELOG.md](CHANGELOG.md)。

### 安装

**方式 A：Chrome 线上应用商店**（上架流程准备中）

**方式 B：加载未封装（开发版）**

1. Clone 或下载此 repo
2. Chrome／Edge 打开 `chrome://extensions`（Edge：`edge://extensions`）
3. 开启「开发者模式」
4. 「加载未封装项目」→ 选 **repo 根目录**（含 `manifest.json` 的那一层）
5. 打开 <https://acemusic.ai/create/> 并登录；右下角出现「批量下载」按钮

> 更新版本后到 `chrome://extensions` 按「重新加载」，并重新整理站点分页。
> 完整包可执行 `更新本機工具.cmd` 同步本机 Hub／Native／播放器（先备份并校验哈希，不强行停止下载）。

### 使用

1. 面板勾选文件类型（分轨／MIDI／MusicXML／MP3／封面），选歌或全选
2. 按「下载选中」；面板显示当前文件与完成／跳过／失败数
3. 文件在 `<downloadDir>\ai音樂\<歌名>\`（默认 `%USERPROFILE%\Downloads`；可用 `<stateDir>\config.json` 的 `"downloadDir": "D:\\"` 指到别的磁盘，硬链接视图也会建在同一颗盘）

### Agent 接入（CLI／MCP／Hub）

```powershell
# 先让面板按「同步 Agent」导出登录状态（%LOCALAPPDATA%\AceMusicDL\session.json）
node agent\cli.mjs doctor
node agent\cli.mjs list --undownloaded
node agent\cli.mjs download --all --types stems,midi,cover
node agent\cli.mjs tidy-all
node agent\cli.mjs favorites --dry-run
```

**本机 MCP（stdio）**：`node <repo>\agent\mcp.mjs`

主要工具：`ace_overview`、`ace_list_songs`、`ace_download`、`ace_job_status`、`ace_download_index`、`ace_organize`、`ace_warm`、`ace_locate`、`ace_player`、`ace_wait_new_song`、`ace_events`、`ace_favorites`、`ace_site_likes`、`ace_tidy`、`ace_backups`、`ace_masters`、`ace_probe`、`ace_hub_status`、`ace_generate`、`ace_generation_status`，以及 HuaiDJ 创作中枢的 `music_*`／`ace_create_*` 系列。

**常驻 Hub**（多 agent 共用、单写入者、job 队列、SSE）：

```powershell
node agent\cli.mjs hub --background   # http://127.0.0.1:8788
node agent\cli.mjs hub --status
node agent\cli.mjs hub --stop
```

设计与 API：[agent/HUB.md](agent/HUB.md)；Agent 详细文档：[agent/README-AGENT.md](agent/README-AGENT.md)。

### MCP：官方远程兜底（站点 session 失效时）

站点登录（面板「同步 Agent」导出的 cookie）失效时，能走的改走 [官方远程 MCP](https://acemusic.ai/mcp)：OAuth 2.1 授权一次，之后自动续约（token 在 `<stateDir>\official-auth.json`）。

```powershell
node agent\cli.mjs official login      # 浏览器按一次同意
node agent\cli.mjs official status     # 授权、方案、额度
node agent\cli.mjs official list       # 不用浏览器 session 也能列歌
node agent\cli.mjs official download --song so_xxx --format mp3
```

| 能力 | 站点 session | 官方 MCP | 两边都没有时 |
| --- | --- | --- | --- |
| 歌单／单曲状态 | ✅ | ✅（兜底） | 用页面快照／旧缓存，仍失败才报错 |
| mp3／wav／midi | ✅ | ✅（兜底） | 该项失败并记原因 |
| 分轨（stems） | ✅ | ❌ | 明确标「需要站点 session」 |
| MusicXML | ✅ | ❌ | 同上 |
| 生成（v1.1） | ✅ | ✅（`official create`） | — |

官方通道可用 `ACE_OFFICIAL=0` 关闭。本机直接生成 v1.1：`ace_generate` 默认只预览；实际提交需明确额度上限、防重送 key 与支持生成的 Hub；`ace_generation_status` 查询实际模型与音频进度。参数见 [agent/DIRECT-GENERATION.md](agent/DIRECT-GENERATION.md)。

### 开发

```
src/naming.js      命名纯函数
src/planner.js     下载清单纯函数
src/content.js     面板 UI／站点 API／排程
naming/            命名炉页面
src/background.js  service worker（chrome.downloads）
src/worker-1.10.7.js  版本化 service worker 入口（importScripts background.js）
agent/             CLI／MCP／Hub／watcher／音频分析
native/            native messaging host（C#，选用）
test/              单元测试＋Playwright e2e（mock 站）
```

```powershell
npm i -D playwright          # 或设置 PLAYWRIGHT_PATH 指向既有安装
npm run test:unit
npm run test:e2e             # 会打开一个测试用 Chromium 窗口
npm run pack                 # 产生 dist/ store 与完整包
```

### 隐私

- 只在 `acemusic.ai` 页面执行；只读自己的歌曲与登录 Cookie
- 不连第三方服务器、不外传歌单或 Cookie（见 [PRIVACY.md](PRIVACY.md)）
- 设置与记录存在 `chrome.storage.local` 与 `%LOCALAPPDATA%\AceMusicDL\`

### 授权

[MIT](LICENSE)。本项目与 ACE Music／ACE Studio 无隶属关系，为非官方工具。
