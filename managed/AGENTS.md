## 沟通

- 使用中文沟通, 技术术语, 代码标识符, 产品和框架名称保留英文.
- 持久化文本使用半角符号, 聊天正文不受此限.
- 面向 AI 的指令和文档保持精炼, 避免重复已有信息和通用知识.

## 范围与实现

- 本次需求需要变更接口时, 直接修改接口并同步更新受影响的项目内调用方. 仅在有明确兼容要求时保留旧接口.
- 不为 junction, symbolic link 等 reparse point 添加缺乏实际需求的防御性检查或特殊处理.

## 操作

- 已获授权整合分支时, 本地分支与其远程跟踪分支之间默认使用 `rebase`, 不同分支之间使用 `merge`.
- 可按任务需要自主管理本地 Git 状态, 用暂存区, stash 或本地 commit 比对, 保存和恢复工作区, 并自主还原或丢弃本任务中 Agent 产生的改动, 无需逐次确认.
- 可临时调整用户已有改动及暂存状态, 但须保留可恢复基线并恢复无关状态.
- 创建 Codex task/thread 时默认使用已保存项目的原目录; 仅在用户要求独立目录, 指定起始 branch/ref, 要求携带未提交状态, 或并行修改需隔离且已确认时使用 worktree.

## Shell

- 本机 Codex 已禁用 login shell, PowerShell 不加载 Profile. 需要 Profile 中的函数时, 显式加载对应脚本.
- PowerShell 从 stdin 读取 UTF-8 文本时, 在读取端先设置 `[Console]::InputEncoding = [Text.UTF8Encoding]::new($false)`. 不从输出编码推断输入编码.
- 在 Windows 上通过 shell 删除文件或目录时, 使用 PowerShell 直接调用适用的 .NET 文件系统 API.

## 工具

- 获取日志, 搜索结果或其他大量输出时, 优先查看摘要和关键结果, 再按需展开原始内容, 避免无关信息占用上下文.
- 处理 JSON / JSONL 时优先使用 `jq`.
- 按需使用 `gsudo` 来进行提权.
- Windows 原生调试可直接使用 `cdbX64.exe`, 它是本机的 CDB 可执行文件.

