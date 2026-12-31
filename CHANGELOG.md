# CHANGELOG

本文是**面向公开仓库的技术变更精选**：按里程碑聚合，只保留结论。完整的逐版本开发记录见 git 提交历史。

版本说明：内核实现版本为 `4.31.x` 链（当前 `4.31.21.1`）；npm 包版本（`package.json` 的 `0.1.0`）是独立的 API 包版本，两者不是一个东西。

## 2027-01-01 · 记忆库恢复、会话隔离与发布检查

本次维护基于 [R-164](https://github.com/SJMakima/dsh-memory-kernel/commit/0abf302a175dbd3e68fbbf353450908f398616f9)，随仓库源码提供。内核里程碑与 npm 包版本号保持不变。

### 升级前请保留原索引

先停止写入，备份完整数据目录和外部密钥，再按[检查与恢复](docs/recovery.md)验证副本。新命令可以在启动内核前比对文件和索引。

```bash
node bin/dsh-memory.js doctor --root "/path/to/memory-root"
```

- `legacy-index` 表示旧条目的部分权限仍依赖同域、同 ID 的原索引。不要先删除 `index.db`。
- `legacy-defaults` 表示文件和索引都缺少部分权限。未记录的共享标记默认关闭。敏感级别缺失时仅来源会话可见，没有可信来源时无法取回。
- DSH 工具从宿主取得会话身份。缺少会话时返回禁用结果。普通记忆仍按项目配置参与多域检索。
- CLI 的 `--shared` 始终只读。库调用方需要同样行为时使用 `readOnly: true`。为兼容已有集成，`singleWriter: 'shared'` 在空闲时仍可取得写锁。

### 数据与权限

- `doctor` 以只读方式检查默认索引、Markdown、遗忘记录与全文索引，只报告数量和处理建议。它不自动修复，也不会创建缺失的记忆库。
- 修复 Linux 上目录可写时可能覆盖只读 Markdown 的问题。替换前复核文件状态，保留 POSIX 普通权限位，写入失败后清理本次临时文件。
- Markdown 保存可见性与确认证据。重建预检热冷来源、重复 ID 和遗忘记录，主索引经同步事务替换。日记按域单独回放，报告失败域。
- 冷存优先写好目标文件。追加证据和人工身份对齐刷新文件校验值。遗忘后清理关联向量、已派生的事实副本和词表，重放日志时排除已失效的边。
- 接管失效写锁时独占并复核旧记录。写入和关闭有明确的收尾顺序，插件注册失败释放已创建的资源。
- DSH 工具使用宿主会话身份。禁止在工具参数中自报读写权限，工具遗忘先核对可见性和确认串。清除历史通知，阻止禁用会话继续写入流式回复。
- 各资料目录独立维护同义词和主体词表。跨域检索只记录最后返回的条目。人工确认避免并发重复入库。
- 认知规则升级至 1.3，按不同来源计数。读取时复核证据，未变化的场景和画像保持版本稳定。

### 安装与持续集成

- 修复 GitHub Actions 的 YAML 语法和 Node 24 测试统计。测试发现跳过、取消或待办项时，发布检查失败。
- 将源码锁文件与 DSH 新装模板的 `better-sqlite3` 对齐到 13.2.0。支持的平台使用随包分发的预编译文件，避免无须编译时仍要求 Windows 编译工具链。
- `sync:dsh:check` 检测到映射内文件不同或缺失时返回失败。错误参数会阻止写入。发布清单拒绝格式错误、重复路径和缺失的整包指纹。

### 验证与边界

- Windows x64 上的 Node 22.24.0 和 24.22.3 各通过 406 项测试，均无跳过。新增 51 项，原有一条固定会话断言已改为验证宿主身份来源。隐私检查 12/12，省略可选向量依赖后新增测试 51/51。
- 使用原版创建带签名的测试库，验证保留旧索引与缺失旧索引两种恢复路径。4 个进程竞争失效写锁，240 轮均只有一个写者。
- Cordis 回放覆盖插件重载、注册失败和会话隔离。完整 DSH 客户端和线上模型需另行验证。复测命令见[贡献指南](CONTRIBUTING.md)，云端结果见 [GitHub Actions](https://github.com/SJMakima/dsh-memory-kernel/actions/workflows/ci.yml)。
- 同一组合成查询共 25 条，默认检索配置的 NDCG@5 为 0.3938，MRR 为 0.3767，Recall@5 为 0.4600，均与原版一致。这些结果使用确定性哈希嵌入，无法衡量真实语义模型的召回质量。

### 设计参考

参考 [Basic Memory 的文件与索引分层](https://docs.basicmemory.com/reference/technical-information)完善重建前检查，参考 [Mem0 的身份范围过滤](https://github.com/mem0ai/mem0/blob/01e71093f862b7a76d83384433f7be3a955da06e/mem0/memory/main.py)统一工具会话判定，参考 [Graphiti 的来源追踪与失效机制](https://github.com/getzep/graphiti/blob/f406e9281278a8ee75cdd4b59c73b07d2ec9484a/README.md)复核场景及画像证据。仍使用本地 Markdown 和 SQLite，未增加运行时依赖。

## 4.31.21.1（2026-11-03）

### Fixed
- Forget：正常删除成功时不再误报 degraded（诚实性判定移到删除尝试之后）。
- 冷存遗忘：跨月归档场景的 md 残留（候选月排序 last_decay_at → recorded_at → persistence_at_decay + 整冷区目录兜底扫描）。
- Rebuild：热区重灌后 `embedding_pending` 默认置 1，向量批次成功逐条清 0，杜绝"假向量"。
- Remember：入口参数校验（缺 sourceRef/provenance 时给出可读错误，不再深层 TypeError）。

### Reliability
- Writer lock 释放失败后的恢复语义（R-159.6/.7）：异常分类、失败保留引用可重试、构造回滚留痕。
- cordis 宿主生命周期：apply 全周期 effect 回收、fiber 异步 dispose 强等待、锁竞态 fail-closed（R-159.1~159.5）。
- verify-release 门禁 `--test-concurrency=1` 串行跑，消除并发抖动假红。

### Verification
- 331 项测试全绿（含 18 条故障注入 + 9 条评审回归 + cordis fiber 重放）。
- 宿主兼容矩阵（docs/host-compat-matrix.md）区分 claimed / verified / TBD。

## 4.31 系列（2026-10-31 ~ 2026-11-03）

- 安全收口：单写者 root-lock 全生命周期（获取 / stale 接管 / 释放 / 竞态窗口 fail-closed）；tombstone 四态防绕过（改名 / 扫描统一 / ULID 严格化 / 双来源身份冲突）；锁结构校验 + 并发接管竞态修复。
- 架构收口（R-152~R-159）：facade 语义、健康检查、任务积压、forget 诚实性、trace、契约测试、动态域 id 校验下沉。
- 工程化：发布门禁（逐文件 SHA256 清单 + 整包指纹 + 冒烟）、安全不变量清单（docs/INVARIANTS.md I1~I12）、API 权限矩阵、故障注入测试集、cordis fiber 重放脚本。

## 4.29 ~ 4.30（2026-10-31）

- 安全补丁集成与架构增补第一批：门禁闸门（Phase 1）、健康 API、任务积压、会话开关、设置页读口。

## 4.19 ~ 4.28（2026-10-28 ~ 2026-10-29）

- 抽取管线自灭根因修复（R-140）。
- 原话向量路（R-141）：补 FTS 的语义盲区。
- 情绪日志层（R-142）：记录双方情绪 + 情绪转录。
- 连锁记忆（R-144）：evidence_links 落地。
- importance / activation 解耦（R-144 三轴收尾）。
- L3 语义对账（R-120，只告警不清理）。
- 记忆对用户可见（R-63）：产品侧最久的缺口关闭。

## 更早（P0-0 → P3+ 分期）

- 纯函数基线、单进程骨架、Markdown 真相源 + SQLite 派生层、四路召回 + 加权 RRF、三段组装、dream、全量重建、embedding worker、补嵌闭环、LLM 抽取全链（四分类判重）、评测 harness、verified 上线、FTS optimize、身份分叉采集、pattern 提炼、人工确认式身份对齐、bili/douyin Adapter、cross-encoder 重排钩子（可插拔，默认关）、差分衰减 A/B、内存精确索引。
