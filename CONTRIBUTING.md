# 贡献指南

## 先读这三份

改动内核前请先过一遍——这个项目的很多"看起来多余的代码"是在钉住已定义行为：

1. `README.md` §4（关键实现点）与 `docs/INVARIANTS.md`（I1~I12 不变量）
2. `docs/callgraphs.md`（写入索引 / 检索 / dream 三张函数级调用图）
3. `docs/host-compat-matrix.md`（宿主兼容矩阵，claimed / verified / TBD 三态）

## 规矩

- **不变量是硬的**：任何 PR 若触碰 I1~I12 覆盖的路径（fail-closed 默认、单写者锁、出身链、准入门），必须在 PR 描述里说明"动了哪条、为什么没破坏"。
- **测试跟着行为走**：修 bug 必须带回归钉子（钉住"为什么以前是错的"）；改行为必须先更新或删除旧钉子，不许静默改断言。
- **诚实性**：门禁（`npm test` / `npm run eval:privacy`）红了就是红了，禁止放宽断言或跳过用例来凑绿。CHANGELOG 只写真实发生的变更。
- **默认 fail-closed**：拿不准的错误处理一律选择拒绝，而不是"恰好能跑"的放行。

## 本地验证

```bash
npm ci --ignore-scripts
npm test                       # 全量测试和门面检查
npm run eval:privacy           # 隐私红线 12 项（退出码即门禁）
node --test --test-concurrency=1   # 与发布门禁同款串行模式（wall-clock 断言在并发下会抖）
```

提交前请确认上述命令在你改动后仍然全绿。

### 原生依赖

仓库使用锁定版本随包分发的二进制文件。在 Windows x64 上，npm 11.19.1 会为含 `binding.gyp` 的依赖隐式运行 `node-gyp rebuild`，可能在读到预编译文件前就因缺少 Visual Studio 退出。支持 [安装脚本策略](https://docs.npmjs.com/cli/v11/commands/npm-ci/#strict-allow-scripts) 的 npm 还会读取本项目 `package.json` 里的 `allowScripts`，仅对列出的两个具体版本禁用安装脚本。升级依赖时请重新检查版本和平台覆盖范围。

没有匹配的 SQLite 预编译文件时，请在独立工作副本中准备 Node 头文件、Python 和 C++ 工具链。核对依赖来源后在该副本中移除 `allowScripts` 中对应的条目，执行 `npm rebuild better-sqlite3`。需要自行构建可选加速库时同理。保留用户级 npm 配置。

### 发布前校验

在临时目录生成插件副本，避免覆盖已安装的宿主。下面是 Bash 示例。

```bash
export DSH_PLUGIN_DIR="$(mktemp -d)/dsh-plugin"
node scripts/sync-to-dsh.mjs --stage "$DSH_PLUGIN_DIR"
npm run verify:release
```

`npm run sync:dsh:check` 只核对同步映射内的源码文件，不写入插件目录。匹配时退出码为 0，目标缺失或内容不一致时为 1。已有插件目录中的依赖和额外文件需要另行核实。

也可以向发布检查传入源码 ZIP 路径。校验器使用 Python 3 的 `zipfile` 读取归档，并对照同目录的 `<文件名>.zip.manifest.sha256.txt`。每行包括小写 SHA-256、两个空格和 ZIP 内路径，末行必须写整包哈希与 `(whole-archive)`。

### 精简安装

在独立工作副本中执行。此组验证 SQLite、全文检索和无向量维护路径。全量测试中的向量专项仍要求完整安装。

```bash
npm ci --omit=optional --ignore-scripts
node --test --test-concurrency=1 test/maintenance*.test.js
npm run eval:privacy
```

### Cordis 回放

在已安装完整内核依赖的仓库根目录运行。下面的 PowerShell 示例将 Cordis、Schemastery 和插件副本放在临时目录，不修改仓库依赖。建议在独立终端中执行，避免临时环境变量影响之后的部署。

```powershell
$scratch = Join-Path ([IO.Path]::GetTempPath()) ([Guid]::NewGuid().ToString())
New-Item -ItemType Directory -Path $scratch | Out-Null
Copy-Item -LiteralPath package.json,package-lock.json -Destination $scratch
npm.cmd install --prefix $scratch --ignore-scripts --no-audit --no-fund @deepseek-ai/cordis@4.3.0 @deepseek-ai/schemastery@3.21.0
$env:CORDIS_PATH = Join-Path $scratch 'node_modules/@deepseek-ai/cordis/lib/index.js'
$env:DSH_PLUGIN_DIR = Join-Path $scratch 'plugin'
node scripts/sync-to-dsh.mjs --stage $env:DSH_PLUGIN_DIR
node scripts/sync-to-dsh.mjs --check
node replay/cordis-fiber-replay.mjs
node replay/dsh-apply-fault-replay.mjs
node replay/dsh-session-replay.mjs
```

回放使用实际的 Cordis 和 DSH 插件入口，工具注册、会话和 Web 服务由本地测试桩提供。完整 DSH 客户端的界面、鉴权网关和线上模型需另做验证。

## 提交格式

标题一行说清"动了什么"；正文说明动机与取舍。涉及不变量路径的按上面的规矩附说明。
