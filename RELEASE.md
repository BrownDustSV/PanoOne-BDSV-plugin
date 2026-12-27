# 百度街景插件的验证与发布

## 构建和试装

请使用满足 [README 兼容条件](README.md#兼容条件)的 PanoOne 源码和 Node.js 24。主程序的 SDK、服务依赖和打包工具需要来自同一份源码。以下 PowerShell 命令在插件仓库根目录执行。

```powershell
$panoOne = (Resolve-Path ../PanoOne).Path
git -C $panoOne rev-parse HEAD
npm ci --prefix "$panoOne/service-runtime"
npm ci
npm run build -- $panoOne
npm test -- $panoOne BrownDustSV/PanoOne-BDSV-plugin
```

构建脚本将插件和 SDK 打包到 `dist/package/`，生成运行文件的校验值、安装包与校验文件。试装会检查插件清单、权限、协议消息、SVID 输入、采样估算及三个分辨率的下载计划，并卸载测试副本。最后一条命令还会输出插件索引需要的 JSON 条目。

PanoOne 0.7.1 通过 `settings` 提供采样间距和历史影像选项，通过 `acquireSettings.plugin.zoom` 提供下载等级。试装同时检查默认等级、旧任务的 `acquireSettings.zoom` 和两处参数同时出现时的优先顺序。可以追加正式版 `panoon-tui` 的路径，用主程序的 Rust 校验器逐项检查下载计划。

```powershell
$validator = Read-Host "输入 panoon-tui 可执行文件完整路径"
npm test -- $panoOne BrownDustSV/PanoOne-BDSV-plugin $validator
```

## 联网验证

使用已有百度街景项目的副本。测试读取第一个批次的区域和第一份原始元信息。区域在 100 米间距下应生成一个采样点，并含有该点的当前街景和历史记录。测试会向百度服务发送示例坐标和 SVID。

```powershell
$project = Read-Host "输入测试项目副本的完整路径"
$worker = Read-Host "输入兼容的 panoon-worker 可执行文件完整路径"
npm run test:live -- $panoOne $project $worker
```

检查采集记录的坐标、拍摄时间和历史关联，以及插件停用、启用后的采集进度恢复。提供 `panoon-worker` 后，测试还会验证三个分辨率的下载、输出尺寸和重复下载时的文件复用。测试数据保存在 `.integration/`。

在计划支持的 PanoOne 版本中实际安装插件，分别检查区域采集、按项目下载和按外部 SVID 下载。发布说明应列出测试使用的主程序版本、运行平台、已验证的功能、已知限制与签名状态。

## 发布到 GitHub

本地安装可以直接使用构建生成的文件。通过 GitHub 地址向公众分发时，需要公开可访问的源码仓库和正式 Release。请在公开前核实源码、随包分发的 SDK 及影像服务的授权范围，并检查提交署名和发布材料。

1. 核对 `package.json`、`package-lock.json` 和 `package/plugin.json` 中的版本。保留插件 ID `pano-study.baidu-streetview` 和数据源名称 `baidu`。
2. 为通过验证的提交创建与版本对应的标签，例如 `v0.1.0`。在该标签下创建正式 Release，分别上传以下两个文件，保留原文件名。
   - `dist/pano-study.baidu-streetview-0.1.0-any.panoplugin`
   - `dist/pano-study.baidu-streetview-0.1.0-any.panoplugin.sha256`
3. 在独立的 PanoOne 配置目录中，分别用指定版本和最新正式版地址检查安装包。核对 ID、版本、权限和校验值，并完成试装。

```text
github:BrownDustSV/PanoOne-BDSV-plugin@v0.1.0
github:BrownDustSV/PanoOne-BDSV-plugin
```

后续更新使用新的版本号和标签，保留已有 Release 的附件，便于旧项目核对插件版本。

## 申请插件市场收录

按照 [PanoOne 发布指南](https://fanrj3.github.io/PanoOne-docs/plugins/publish)，在个人账号下 Fork [插件索引仓库](https://github.com/the-bluespace/panoone-plugin-index)，将试装命令输出的条目加入 `index.json` 的 `plugins` 数组。更新已收录的版本时修改对应条目。

- `repository` 填写 `BrownDustSV/PanoOne-BDSV-plugin`，`category` 填写 `source`。
- `packageHash` 使用已发布安装包内 `plugin.json` 解压后原始字节的 SHA-256，采用小写十六进制格式。`.panoplugin.sha256` 校验的是整个安装包。
- 向插件索引仓库提交 Pull Request，附上正式 Release 链接、支持平台、权限、数据处理说明和验证结果。
