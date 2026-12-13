<div align="center">

# Lyra

**把散落在硬盘里的歌，重新排成一张能听的地图。**

`Windows 10/11 x64` · `离线优先` · `本地曲库` · `桌面歌词`

[下载](#下载) · [界面](#界面) · [从源码构建](#从源码构建) · [文档](#文档)

</div>

---

## 先说结论

Lyra 不是“又一个网页套壳播放器”。它只做一件事：把你已经拥有、但被文件夹、乱码标签和缺失封面埋掉的音乐，重新变成一套顺手、安静、不联网的播放体验。

- 不登录、不推送、不统计，运行期不碰网络
- 扫描、搜索、播放、歌词、转码全部在本机完成
- 界面按桌面程序做：自绘标题栏、可拖列宽、虚拟表格，不是把网页塞进窗口

![Lyra 音乐库](source/docs/screenshots/01-library.png)

## 它适合谁

你的音乐可能来自很多地方：旧硬盘、下载站、CD 抓轨、朋友拷来的文件夹。它们通常有几个共同点：

- 文件名比标签更可信
- 专辑封面一半缺失，一半重复
- 同一个歌手有七八种写法
- 想听歌时，先要在一堆文件夹里找

Lyra 的工作，就是把这些东西整理到“可以随手点开”的程度，而不是要求你先把曲库重新整理一遍。

## 能做什么

### 曲库：先扫干净，再谈好听

递归扫描、增量更新、标签补全、封面抽取、缩略图缓存。判断依据是 `路径 + 大小 + 修改时间`，几千首歌重扫通常只要几秒。

缺标签就用文件名和文件夹名兜底；同名专辑会正确分组；移除扫描目录后，已入库的歌不会莫名其妙消失。

### 播放：一条完整的链路

- 自写 `lyra-media://` 协议直读本地文件，支持 Range，进度条随便拖
- 单一 Web Audio 图，切歌换源不重建，声音不会断一下再回来
- 音频与视频各用一条媒体元素；离开视频页暂停，回来接着放
- 双击歌曲：插入当前曲后面并立刻播放
- 系统媒体面板、锁屏、蓝牙耳机媒体键可用，曲名与封面同步

### 歌词：可以离开主窗口

不是右下角弹一条黑边，而是一个真正透明、置顶、可拖动的歌词窗口。

主界面收进托盘、最小化、被游戏盖住，它都还在。双击暂停，右键调字号，锁定后鼠标穿透。`Ctrl + Alt + D` 全局开关，`Ctrl + Alt + L` 锁定/解锁。

![正在播放](source/docs/screenshots/11-now-playing.png)

### 转码：不是“能转就行”

MP3 / M4A / FLAC / WAV / Opus / OGG / MP4，码率、采样率、声道、输出目录、命名模板、冲突策略都能调。两条并发队列、逐条进度、单条取消。

参数按编码器真实能力收口：Opus 固定 48 kHz，MP3 上限 48 kHz，Ogg/Opus 不硬塞封面。失败时把 ffmpeg 的报错翻成人话，而不是甩一屏日志。

加密格式（ncm / qmc / mflac / mgg / kgm / kwm / tm\*）在扫描、播放、转码三处统一拒绝。不实现、不引导、不“帮你找工具”。

![格式转码](source/docs/screenshots/07-tools.png)

### 扩展：不跑 JS，跑一门为它设计的小语言

扩展写 **Lys**：长得像 JS，但不是 JS。没有 `eval`、没有 `require`、没有 Promise、没有原型链、没有文件与网络。能做什么，由 manifest 权限逐条决定；每次执行还有步数预算，写坏也坏不出框。

这不是为了炫技，而是因为“把 JS 关进沙箱”永远是在追漏洞。换一门从根上没有这些能力的语言，边界才是真的。

`source/examples/extensions/` 里有两个能直接导入的例子：一个水墨主题，一个“45 分钟后暂停”。

![扩展设置](source/docs/screenshots/09-settings-extensions.png)

### C++ 只出现在该出现的地方

`source/native/` 是一个 Node-API 原生模块，做两件 Electron 不擅长、但真实路径上用得上的事：

- `sniff(path)`：每次扫描判断文件时，读前 512 字节，认出 NCM / QMC 加密容器和常见音视频容器头
- `audioInfo()`：通过 Windows Core Audio 读取默认输出设备、共享模式采样率、位深和声道数，设置页「关于」直接显示

扫描侧加载失败会自动回退 TypeScript；音频信息取不到则安静显示“不可用”。小，但都在真实路径上。

## 界面

按桌面程序做，不是把网页塞进窗口：

- 44 px 自绘标题栏 + 原生菜单
- 232 px 可拖侧栏、340 px 可折叠右栏
- 32 px 行高虚拟表格，列宽可拖、表头吸顶
- 80 px 播放条、24 px 状态栏
- 深浅双主题 × 三种强调色
- 扩展只能覆盖颜色 token，改不了尺寸和布局

![专辑](source/docs/screenshots/02-albums.png)

## 下载

到 [Releases](https://github.com/yunfan007/lyra-player/releases/tag/v1.0.0) 取最新版；仓库里的 [`release/`](release/) 也保留同一份产物。

| 包 | 适合谁 |
| --- | --- |
| [`Lyra-1.0.0-Setup.exe`](https://github.com/yunfan007/lyra-player/releases/download/v1.0.0/Lyra-1.0.0-Setup.exe) | **安装版**。Rust 原生安装器，装进当前用户目录或自选目录，有开始菜单和桌面快捷方式，卸载走系统设置。 |
| [`Lyra-1.0.0-portable-x64.zip`](https://github.com/yunfan007/lyra-player/releases/download/v1.0.0/Lyra-1.0.0-portable-x64.zip) | **便携版**。解压即用，不安装、不写注册表。数据在 exe 旁边的 `LyraData\`。 |

两个包都**没有代码签名**。首次运行若被 SmartScreen 拦下，点“更多信息 → 仍要运行”。

### 三步开始

1. 运行 `Lyra-1.0.0-Setup.exe`，或解压便携包后双击 exe
2. 左侧「添加文件夹」，选你的音乐目录
3. 双击任意一首

安装版数据在 `%APPDATA%\lyra\`：`lyra.db`、`covers\`、`extensions\`。便携版同样的东西在 `LyraData\`。

## 从源码构建

```bash
cd source
npm ci
npm run build:native   # C++ 原生模块
npm run dev            # 开发模式

npm run build          # 编译到 source/out/
npm run pack:win       # 原生模块 + 安装版 + 便携版到 source/release/
```

需要 Node 20+、VS Build Tools（`better-sqlite3` 与 MSVC 链接）和 Rust stable（安装器）。完整依赖、原生模块 ABI、图标替换与排错见 [`source/latex/编译指南.tex`](source/latex/编译指南.tex)。

## 源码与产物

| 路径 | 内容 |
| --- | --- |
| `source/src/main/` | Electron 主进程、窗口、托盘、媒体键 |
| `source/src/preload/` | 隔离的 preload API |
| `source/src/shared/` | 共享类型、LRC、队列与 Lys 解释器 |
| `source/src/renderer/` | Vue 3 界面、播放器、歌词窗 |
| `source/native/` | C++ Node-API：文件头嗅探 + Windows 音频硬件信息 |
| `source/installer/` | Rust 原生 Windows 安装器与卸载器 |
| `source/latex/` | 使用、编译、部署三份文档源 |
| `source/docs/screenshots/` | README 与文档使用的界面截图 |
| `source/examples/` | 可直接导入的 Lys 示例扩展 |
| `source/build/` | 图标、托盘图与品牌资源 |
| `release/` | 1.0.0 安装包与便携包 |

## 文档

| 文档 | 内容 |
| --- | --- |
| [`source/latex/使用指南.tex`](source/latex/使用指南.tex) | 建库、播放、歌单、歌词、快捷键 |
| [`source/latex/编译指南.tex`](source/latex/编译指南.tex) | 环境、门禁、两种包、离线与排错 |
| [`source/latex/部署文档.tex`](source/latex/部署文档.tex) | 安装、便携、数据迁移与发布验收 |

三份主文档用 XeLaTeX 编译，源文件都在 `source/latex/`。

## 已知边界

这些是设计选择，不是藏起来的 bug：

- 安装包与便携版未签名，首次运行可能有 SmartScreen 提示
- 便携版数据写在 exe 旁边；只读介质上会退回默认用户目录
- 视频不直放 mkv / avi / ts / flv / wmv / mov / rmvb，会登记进「不支持的文件」
- 转码队列不跨会话续传，已完成文件不会丢
- 移除扫描目录只影响之后的扫描，已入库曲目保留
- `.lrc` 只按 UTF-8 读，GBK 歌词请先转码
- 旧版 JS 扩展不再加载，需要按 Lys 重写
- 没有开发者工具，排障走 TestMode 或命令行 stderr

## 许可

使用作者自订的 [**Dfrisc 开放内容协议（DOCA）1.0**](LICENSE.md)，不属于 MIT / Apache / GPL，以中文文本为唯一正式版本。

用人话说：**随便用，可商用，改完可以闭源，署名不是义务，也没有“改了必须开源”的传染条款。** 只保留一条底线：不要拿作者的名义或商标做背书。具体以 [`LICENSE.md`](LICENSE.md) 为准。

---

如果这个播放器让你的某个文件夹重新变得好听了一点，那它就完成任务了。
