# 我的应用

一套适用于 Windows x64 的本地应用，共用一个启动器。

| 应用 | 用途 | 启动文件 |
| --- | --- | --- |
| 声伴 | 实时英语对话、发音复盘、曲库、歌词与跟唱音高对照 | `SpeakEasy/声伴.exe` |
| 页间 | EPUB 阅读与本机书架 | `epub-reader/页间.exe` |
| 我的应用 | 统一启动入口，支持数字键 1 和 2 | `我的应用.exe` |

## 下载与更新

在 GitHub 的 **Releases** 下载带有 `win-x64` 的 ZIP，完整解压到当前用户可写的文件夹，双击「我的应用.exe」。保持两个子目录的相对位置。首次使用唱歌练习可直接点「试用示例」。

更新前结束通话和录制，关闭应用。建议先备份本地数据，再将压缩包内的程序和说明覆盖到原位置。不要删除整个应用目录。历史、书架、电子书和 API 密钥均不包含在发布包中。此项目未签名，请只从本人仓库下载并核对 SHA-256。

- [声伴使用说明](SpeakEasy/使用说明.md) · [更新日志](CHANGELOG.md)
- 声伴使用 Edge 或 Chrome，英语对话和可选 AI 点评需要个人 OpenAI API 密钥。唱歌的导入、录制、音高比较与历史在本机运行。
- 在「唱歌练习 → 我的曲库」添加文件夹，选歌后可切换录制伴奏。在线歌曲资料查询默认关闭，只在手动查询或开启自动补全时访问第三方服务。
- Codex 英语复盘为可选功能。需要已登录的本机 Codex、专用对话，以及只保存在本机的 `SpeakEasy/复盘连接.local.json`。绑定文件的 `projectPath` 为仓库根目录绝对路径，`threadId` 为本人授权的专用对话 ID。缺少配置时仅保存本地记录。不要将绑定文件发给他人。
- 页间需要 Windows 的 Microsoft Edge WebView2 Runtime。启动器与应用使用 .NET Framework 4.8。

## 从源码构建

在 Windows PowerShell 5.1 中进入仓库根目录运行以下命令。页间构建时会从 NuGet 下载锁定版本的 WebView2 SDK 并校验 SHA-256，也可用 `-WebView2Package` 指定离线包。

```powershell
.\SpeakEasy\build.ps1
.\epub-reader\windows\Build.ps1
.\launcher\build.ps1
```

在有 Git 的工作副本中，执行 `powershell.exe -NoProfile -File .\tools\Build-Release.ps1 -Version 1.4.0`，从当前提交的干净源码生成 ZIP 和校验文件。输出位于 `dist`，该目录不纳入版本控制。更改源码后先测试、更新 CHANGELOG.md，再提交和创建对应版本的发布。

## 验证

仅开发测试需要 Node.js 24，浏览器用例还需要 Playwright 和 Edge，可用 `BROWSER_PATH` 指定兼容的浏览器。以下命令从 SpeakEasy 目录运行，均使用合成媒体或本地替身。

```powershell
node --test tests/segments.test.mjs tests/pitch.test.mjs tests/vocals.test.mjs tests/backing.test.mjs tests/lrc.test.mjs tests/server.test.cjs
node tests/browser.cjs
node tests/pitch-chart.cjs
```

测试目录还包括 C# 模拟 API、Windows 加密、记忆、文件锁、队列以及打包资源校验。请勿把录音、导入的歌曲、书籍、凭据或练习记录加入 Git。
