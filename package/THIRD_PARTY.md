# 运行依赖与许可

插件自身的许可标识为 `LicenseRef-Proprietary`。下列组件保留各自的许可和版权声明。构建工具 esbuild 将这些 JavaScript 模块合并到 `main.mjs`。

- PanoOne Node.js SDK 来自构建时指定的 PanoOne 仓库，使用 `sdk/node/src` 的协议、检查点和地理处理模块。SDK 的使用与分发遵循 PanoOne 项目权利人提供的许可。
- JSTS 2.12.1 由 Björn Harrtell 等人开发，源自 JTS Topology Suite。插件与 SDK 均使用 JSTS，本包选用 Eclipse Distribution License 1.0，见 `LICENSE-jsts.txt`。
- FastPriorityQueue.js 0.7.5 由 Daniel Lemire 开发，随 SDK 的几何处理模块提供，使用 Apache-2.0，见 `LICENSE-fastpriorityqueue.txt`。
- gcoord 1.0.8、proj4 2.22.0、mgrs 1.0.0、wkt-parser 1.9.0、p-limit 2.3.0 和 p-try 2.2.0 使用 MIT 许可。安装包的 `LICENSE-<依赖名>.txt` 保留各组件的原始声明。
