# 记忆库检查与恢复

## 先看来源，再决定是否重建

1. 确认资料目录。CLI 默认读 `$DSH_HOME/memory-kernel` 或 `~/memory-kernel`，DSH 插件默认读 `~/.dsh/memory-kernel-dsh`，两者均可改。以正在使用的配置为准。
2. 暂停写入，等宿主和导入任务正常关闭。备份完整目录，包含隐藏的 `.tombstones`、热区、冷存、日记、`keys`、设置、`index.db` 及仍存在的 `-wal` 和 `-shm`。外部数据库、密钥或原话存档要一起保存。保持备份私密。
3. 先在原路径检查。移动目录后，旧索引里的绝对文件路径可能触发 `file-drift`，请与原目录的结果比对。

```bash
node bin/dsh-memory.js doctor --root "/path/to/memory-root"
```

命令以只读方式打开默认的 `<root>/index.db`，不启动内核、模型、写锁或自动修复。输出不含原文、会话标识、条目 ID 或路径。SQLite 在 WAL 模式下可能需要共享内存或日志辅助文件。严格要求目录零变化时请检查副本。

`ok: true` 表示本次检查未发现阻断项，退出码为 0。仍需查看 `warnings`。有错误时退出码为 1。程序也可以从包入口调用 `await inspectStorage(root)`。

| 报告代码 | 含义与处理 |
| --- | --- |
| `directory-invalid`、`missing-index` | 核对目录和数据库路径。自定义 `storage.dbPath` 的库需另行核对，不能把默认索引缺失直接当成数据丢失。 |
| `index-invalid`、`compare-invalid` | 数据库打不开、自检或表结构异常。保留原库，用相同版本在副本上排查。 |
| `source-invalid`、`tombstone-invalid` | 文件不可读、受管块损坏、条目重复或遗忘记录冲突。先恢复相应文件，尤其要保留遗忘记录。 |
| `file-drift`、`entry-drift` | 对照备份核实变更。重点检查正文、来源会话、签名字段和敏感级别。 |
| `fts-drift`、`dangling-links` | 全文索引或关系不完整。来源完整时可在副本上重建。 |
| `writer-lock` | 检查时存在写锁，文件和数据库可能处于不同写入阶段。等写者空闲后复查。 |
| `legacy-index` | 旧 Markdown 的部分可见性字段从同域同 ID 的现有索引恢复。保存原索引。 |
| `legacy-defaults` | 来源和索引都缺少完整的可见性信息。缺失的共享标志默认关闭，缺失的敏感级别按来源会话私有处理。没有可信来源会话时无法取回。 |
| `unmanaged`、`tombstone-recovered`、`forgotten-in-files` | 逐项复核未识别的文件、靠文件名恢复的遗忘记录或仍留在磁盘上的已遗忘块。 |

检查范围包括 SQLite 快速自检、热冷 Markdown、遗忘记录、主要内容与权限字段、两份全文索引、普通关系的悬空引用。签名字段只做两端比对。向量质量、密钥有效性、日记正文、对话存档和完整历史仍要单独验证。

## 在副本上恢复

沿用原来的域、时区、嵌入模型和密钥设置。由宿主管理的库请在隔离配置下调用 `kernel.lifecycle.rebuild()`。下面的示例适合原本由 CLI 管理的单域库。

```bash
node bin/dsh-memory.js rebuild --root "/path/to/working-copy" --domain local
node bin/dsh-memory.js doctor --root "/path/to/working-copy"
node bin/dsh-memory.js search "咖啡" --root "/path/to/working-copy" --domain local --shared
```

- 主索引在文件预检和向量准备完成后，由同步 SQLite 事务切换。事务失败保留旧主索引。向量缓存、审计日志与日记有各自的更新时点。
- 日记按已注册域分别回放。检查返回值 `diary.failedDomains`。损坏域保留旧日记索引，其他域可正常恢复。
- 旧文档重建不会批量改写原文。没有权限标记的旧条目仍依赖原库。原文件写有完整权限时才可以单独回放这些字段。
- 用原会话复核几个已知条目，换会话检查私密内容不可见，确认遗忘条目未重现。普通内容仍可按项目配置参与多域检索。
- 回退时停止写者，恢复匹配版本的程序与完整备份。保留备份之后产生的遗忘记录，核对冲突后再启动。

## 并发和权限边界

写者使用 `singleWriter: true`。工具层从宿主获取会话。通用工具的 `trustSessionArgs` 仅适用于明确可信的本地集成。使用 `lifecycle.forgetFor` 做会话授权和二次确认，底层 `lifecycle.forget` 留给可信管理流程。

严格只读可以用 `readOnly: true` 或 CLI `--shared`。为保持兼容，库的 `singleWriter: 'shared'` 在无锁时仍可成为写者，有锁时才降为只读。只读连接不会执行迁移、记录命中、创建签名密钥或启动重建。

替换 Markdown 时，内核拒绝只读文件和符号链接。POSIX 上新建文件的权限默认为 `0600`，替换普通文件时沿用原有读、写和执行权限位。外部编辑器不使用内核的写锁，尽量避免同时保存。遇到 `EACCES` 时先核对只读设置和目标类型。遇到 `EBUSY` 时先检查外部编辑内容，再重新读取并决定是否重试。

遇到 `writer.lock` 或 `writer.lock.claim-*` 时，先确认所有宿主及导入进程的状态。可识别的失效锁会尝试独占接管并复核旧记录。半写锁、无效记录和未完成的接管需要人工核实，不能单凭时间判断失效。

遗忘会清理内核条目、相关索引、关系及包含该事实的二层派生内容，并保留防复活记录。原始对话、已生成的日记、审计、Git 历史、外部存档与备份应按各自的留存策略处理。
