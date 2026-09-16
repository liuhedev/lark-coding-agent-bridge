# 支持 Pi Coding Agent（`pi`）

为 `lark-coding-agent-bridge` 新增第三个本地 agent 后端 **Pi Coding Agent**
（`@earendil-works/pi-coding-agent`，CLI 命令 `pi`，官网 https://pi.dev），
与已有的 Claude Code、Codex CLI 并列。现在可以在飞书 / Lark 里直接和本机的
`pi` 对话、让它读图、处理文件、改代码。

> 说明：你最初给的链接是 `https://pi.ai/talk`（Inflection 的 Pi 聊天机器人）。
> 那是一个**云端聊天机器人**，没有公开 API、也不能在本地执行代码，因此无法接入
> 本 bridge（bridge 只能 spawn 本机 CLI 编码 agent）。综合项目定位判断，你要的
> 实际是 **Pi Coding Agent**（两者都叫 “Pi”，官网 pi.ai 与 pi.dev 易混）。若你
> 确实想要 pi.ai 聊天机器人，请告诉我，我可以另行说明不可行性及替代方案。

---

## 新增 / 修改的文件

### 新增（核心）
| 文件 | 作用 |
|---|---|
| `src/agent/pi/adapter.ts` | `PiAdapter`：spawn `pi --mode json`（一次性/恢复会话），把 `pi` 的 JSON 事件流桥接为 bridge 的 `AgentEvent` |
| `src/agent/pi/jsonl.ts` | `PiJsonlTranslator`：解析 Pi 的 `--mode json` 协议（`session`/`message_update`/`message_end`/`tool_execution_*`/`turn_end`/`agent_end`/`error`） |
| `tests/unit/agent/pi-jsonl.test.ts` | translator 单元测试（8 例） |

### 修改（把 `pi` 注册为新的 agent kind）
- `src/agent/index.ts`：导出 `PiAdapter`
- `src/agent/capability.ts`：`AgentCapabilityId`/`AgentSessionKind` 加 `pi`；新增 `piCapability`（session 类型 `pi-session`，走 sessionId 持久化）
- `src/agent/models.ts`：`supportedModels` 支持 `pi`（新增 `PI_MODELS`）
- `src/agent/preflight.ts`：`LocalAgentId` 加 `pi`
- `src/config/profile-schema.ts`：`AgentKind` 加 `pi`；新增 `PiConfig`；`normalizeProfileConfig` 校验与 normalize
- `src/config/profile-store.ts`：`StoredProfileConfig` 加 `pi`；`agentKindFromString` 加 `pi`
- `src/config/migrate-v2.ts`：迁移逻辑支持 `pi`
- `src/runtime/agent-runtime.ts`：`createRuntimeAgent` 创建 `PiAdapter`；可用性检查
- `src/runtime/profile-runtime.ts`：pi 默认 binary、展示名、bootstrap 解析
- `src/runtime/registry.ts` / `src/runtime/locks.ts`：agent kind 校验含 `pi`
- `src/cli/agent-detection.ts`：检测本机 `pi`（`LARK_CHANNEL_PI_BIN`）
- `src/cli/profile-bootstrap.ts`：`createBootstrapPiConfig`
- `src/cli/commands/migrate.ts`、`src/cli/commands/service.ts`、`src/cli/index.ts`：CLI 支持 pi
- `src/bot/run-flow.ts`、`src/bot/comments.ts`、`src/bot/channel.ts`、`src/bot/session-catalog-identity.ts`、`src/commands/index.ts`、`src/meeting/orchestrator.ts`、`src/session/catalog.ts`：会话/命令/评论/会议等 agent 分派加 pi（pi 归入 sessionId 类，复用 Claude 的会话恢复与记录机制）
- `src/ui/qr-register.ts`、`src/ui/onboard.ts`：web 创建支持 pi
- `README.zh.md` / `README.md`：支持列表、安装、命令、权限说明
- `tests/unit/runtime/profile-runtime.test.ts`：同步 `--agent <claude|codex|pi>` 文案断言

---

## Pi 的接入方式（与 Claude/Codex 的异同）

现有 Claude / Codex adapter 通过 **stdin** 传用户 prompt（`claude -p`、`codex exec -`）。
**Pi 的 prompt 走 argv positional**（`pi --mode json "prompt"`），stdin 仅用于 TUI 键盘。

为避免 prompt 里的 `<` `>` `&` 等被 shell 解释，系统提示（bridge system prompt）
采用与 Claude adapter 相同的「写临时文件」策略：

```
pi --mode json
   [--session <id>] | --no-session
   [--model <model>]
   --append-system-prompt <临时文件路径>   # Pi 对存在的路径会读取文件内容
   <用户 prompt>                            # argv positional
```

已核对 Pi 源码：`resolvePromptInput()` 在输入为**存在的文件路径**时会 `readFileSync`
读其内容，因此 `--append-system-prompt <path>` 注入系统提示是可靠的。

**会话**：Pi 在首行 `session` 事件上报 `id`；bridge 把它存入 session catalog 并作为
`sessionId` 复用（与 Claude 相同）。下一次运行传 `--session <id>` 即恢复上下文。

**权限**：Pi 没有 `--permission-mode` / `--sandbox` 之类的原生 flag，其工具权限由 Pi
自身的 `AGENTS.md`、交互授权与配置控制。bridge 的 `permissions.defaultAccess/maxAccess`
仍在 policy 层约束哪些请求（读图、文件、跑命令）被放行，但 Pi 子进程内部工具行为不由
bridge 的 sandbox 强制（已在 README 权限章节说明）。

---

## 使用

前置：本机已安装并登录 Pi

```bash
npm install -g --ignore-scripts @earendil-works/pi-coding-agent
pi login   # 或配置 API key / 订阅，参考 https://pi.dev/docs
```

创建并启动 Pi profile：

```bash
lark-channel-bridge profile create pi --agent pi
lark-channel-bridge start --profile pi --agent pi
# 或前台运行
lark-channel-bridge run --profile pi --agent pi --workspace <path>
```

或复用 `--agent pi` 在首次引导时初始化。环境变量 `LARK_CHANNEL_PI_BIN` 可覆盖 `pi` 二进制路径。

---

## 验证结果

- `pnpm typecheck`：✅ 通过（0 错误）
- `pnpm vitest run tests/unit`：✅ 428 例通过（含新增 8 例 pi-jsonl）
- `pnpm build`：✅ 构建成功（ESM + DTS）

未在本环境做端到端验证（需要真实 `pi` 登录 + 模型调用）；请在本机按「使用」一节跑一次
`pi` profile 确认。已知限制：Windows 下若 `pi` 是 npm 全局 `.cmd` shim，且 prompt 含
特殊字符，argv 传参可能被 cmd.exe 解释（与 Claude adapter 注释的坑相同）；主环境为
macOS/Linux 时无此问题。
