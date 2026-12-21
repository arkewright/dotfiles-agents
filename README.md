# 个人 Agent 技能与 Pi 魔改全家桶 🔧

基于 [https://github.com/archibate/agent-skills](https://github.com/archibate/agent-skills) 裁剪并深度定制的个人技能库、Pi 扩展包、全局规则与配置文件。

让你的 Codex、OpenCode、Claude Code、Pi 一键装齐通用技能，顺手把 Pi 武装成带 tmux 后台任务、跨 Agent 通信、工具模型与沙箱审批的完整工作台 📚🔥

```bash
git clone https://github.com/arkewright/dotfiles-agents.git && cd dotfiles-agents && ./install.sh
```

只装 Pi 全套（专属技能 + 15 个扩展 + `AGENTS.md` / `SYSTEM.md` + `settings.json`）：

```bash
./install.sh --only-pi
```

## 核心出装

### `cpp-oop-style` ✍️

蒸馏自《小彭大典》+ 小彭老师公开课的现代 C++ 工程规范，覆盖设计模式、API/SPI 分层、值语义/指针语义、RAII、类型安全、常见错误范式以及现代 CMake 模块化与部署实践，按项目标准自动适配 C++17/20/23。

### `cpp-hpc-optimization` 🚤

面向实证的高性能计算与并行优化指南：先测量再定位瓶颈，覆盖多核并行、数据布局与缓存友好结构、冷热分离、SIMD 矢量化、稀疏矩阵、PMR 内存治理与 CUDA，并强制单元测试保障等价性。

### `AGENTS/AGENTS.md` & `AGENTS/SYSTEM.md` 🤵‍♂️

- [`AGENTS/AGENTS.md`](AGENTS/AGENTS.md)：保留上游全部工程自律规则（先查证再动手、小规模烟测、不搞猴子补丁、清理遗留垃圾），并追加本地定制：
  - 默认极简汇报风格（仅在请求带 `fu` 时展开详述）；
  - `ro` / `rw` / `yolo` 三档自动化行为契约（默认只读共商方案，显式 `rw.` 后才执行变更）。
- [`AGENTS/SYSTEM.md`](AGENTS/SYSTEM.md)：精简定制版 Pi 系统提示词，将 Pi 自身文档指引拆入 [`skills-pi/pi-docs`](skills-pi/pi-docs) 按需加载，减少常驻上下文占用。

### 其他通用技能（`skills/`）🤲

默认安装到 `~/.agents/skills/`，跨 Agent 通用：

- 第三方工具集成🔧——`lark-cli`、`slack-cli`、`agent-browser`
- 去 MCP 化轻技能💥——`web-search`、`context7`、`grep-app`、`chrome-cdp`
- 网页抓取与反反爬🐛——`web-fetch`
- 视觉与排版自检🔍——`visual-qa`
- 架构与方案拷打🧠——`grill-me`、`fresh-arch`
- 系统软件安全审计🛡️——`system-software-audit`
- 共享主机无打扰测试门禁🔇——`e2e-side-effect-safety`
- 反馈持久化📝——`apply-feedback`
- 现代模型提示词规范✍️——`writing-prompt`
- 桌面 GUI 自动化👁️——`computer-use`
- 沟通风格调教✂️——`minimalist`、`employee-chat`

## 一键安装 🧰

仓库自带轻量安装脚本 [`install.sh`](install.sh)：

```bash
./install.sh                      # 交互勾选组件（默认仅共享 skills）
./install.sh --pi                 # 共享 skills + Pi 全套
./install.sh --only-pi            # 仅安装 Pi 技能、扩展、规则与 settings.json
./install.sh --only-pi --dry-run  # 仅预览变更，不改文件
./install.sh --pi --yes           # 非交互直接覆盖安装
```

映射关系：

| 组件 | 仓库路径 | 安装目标 |
| --- | --- | --- |
| 共享技能（默认） | `skills/*` | `~/.agents/skills/` |
| Pi 专属技能（`--pi`） | `skills-pi/*` | `~/.pi/agent/skills/` |
| Pi 扩展（`--pi`） | `extensions-pi/*` | `~/.pi/agent/extensions/` |
| Pi 全局规则与提示词（`--pi`） | `AGENTS/*` | `~/.pi/agent/` |
| Pi 配置（`--pi`） | `examples/config/pi.settings.json` | `~/.pi/agent/settings.json` |

- **安装模式（`--install-mode auto|link|copy`）**：在 Git 仓库内默认 `link`（软链回本仓库，`git pull` 即生效，请勿移动仓库）；需独立副本时传 `--install-mode copy`。
- **覆盖策略**：脚本**不创建备份**，确认后直接原子替换目标路径；可用 `--skills-dir` / `--pi-dir` 覆盖目标目录。

## 个人 Pi 配置 🎛️

[`examples/config/pi.settings.json`](examples/config/pi.settings.json) 保存本机自用 Pi 配置（已装外部包、各模型思考档位 `modelThinkingLevels`、思考块展示开关等），随 `./install.sh --pi` 或 `--only-pi` 一并链接/复制到 `~/.pi/agent/settings.json`。

## Pi 扩展包与专属技能 🧩

勾选 `--pi` / `--only-pi` 即可全部启用：

### 自研与深度定制 🔨

- `jobs` 🖥️——**全量 tmux 后台任务引擎**：所有 `job_start` 任务都在 tmux 窗口里运行（已在 tmux 内时复用当前会话、不新建 session 且退出绝不误杀宿主会话；在 tmux 外时为当前 Pi 懒建 1 个专属会话统一收纳）。
  - TUI 输入框下方自带高亮状态条，实时显示运行中数量与 `tmux attach -t ...` 命令，**左键点击直接复制到剪贴板**（也支持 `/jobs copy`）。
  - 支持 `pty: true` 原生 PTY 模式（供交互式 `pi` 子 agent 使用）、`job_rename` 与 `/jobs rename` 保持 `job.name === window_name === pane_title` 严格同步，并支持通过 `$PI_JOB_DIR/name` 自动跟随子 agent 改名。
  - 自动探测 `utility-model` 异步生成任务标题（最多 20 词、纯指令 system prompt；未安装或置空时保持随机十六进制名），并修复了大超时 32-bit 溢出。
- `agent-bus` 📡——**零守护进程跨 Agent 本地通信总线**：基于 `$XDG_RUNTIME_DIR/pi-agent-bus/<bus>/` 共享 maildir，默认不隔离（同一用户所有 Pi 自动发现彼此），按 `~` 路径自动命名（`/` 保持 `/`、撞名自动 `#2`/`#3`），完全不占 footer。
  - 提供 `agent_list`、`agent_send`（点对点与 `*` 广播、单对限流防乒乓）、`agent_rename`（广播 `pi.agent-bus:renamed` 与 `jobs` 无耦合同步）、`agent_kill`（Agent 自主优雅退场）及 `/agents` 命令。
  - 完整适配 `compact` / `tree` / `/reload`：目标压缩或切分支期间自动暂停排空并安全排队，结束后按 FIFO 注入新上下文。
- `utility-model` ⚡——**轻量工具模型配置中心**：独立配置在 `~/.pi/agent/utility-model.json`，`/utility-model` 提供交互式模糊搜索选择器，强约束「全空 `{}`」或「成对 `{ model, thinkingLevel }`」两种合法态（手改缺思考档位会 warning 并置空回退主模型），通过 `pi.events`（`pi.utility-model:get`）供其他扩展零耦合探测。
- `prompt-suggestion` 💡——**工具模型驱动的下一句输入预测**：当 `utility-model` 已配置时（未配置或置空则完全静默），在 Agent 回复结束（`agent_settled`）后仅抽取纯用户/助手文本对话（剔除工具调用与结果、思考过程等噪音），以无角色扮演的纯指令引导词拼接当前生效 `system_prompt` 请求 `utility-model`（超出上下文窗口时从末尾保留并截断早期记录），将预测的下一句提问渲染为输入框暗色 placeholder，按 `→`（方向右键）一键采纳，并与 `prompt-stash`（`Ctrl+S`）无视加载顺序自动组合。
- `recap` 🏷️——**会话标题与简介自动提炼**：依赖 `utility-model`（未设置时静默无动作，绝不回退主模型），在会话收到首条/下一条用户指令时自动触发、或随时通过 `/recap` 手动刷新；仅提取纯对话（用户指令与助手回复文本，剔除思考过程与工具调用/结果），以无角色设定的直接指令拼接当前会话 `system prompt`，超上下文时从尾部保留最新对话；会话名嵌在输入框右上角边框（生成中展示 `⠹ Recaping` 动画，与 `prompt-stash`、`prompt-suggestion` 无缝叠加），并在 `/resume` 页面提供 `ctrl+o desc (off|on)`（默认关闭）按需多行折行展示完整会话简介与全文检索。
- `whisper` 🫧——**纯净裸聊模式（零提示词/零工具单向锁）**：仅在尚无任何历史记录的全新会话中允许执行 `/whisper`，进入后永久锁定该会话（不可切回普通模式，跨越 `/reload`、`/resume`、`/tree`、`/fork` 与 `/btw` 均保持生效，仅 `/new` 可开新普通会话），彻底清空 `SYSTEM.md`、`AGENTS.md`、工具声明与工具调用、技能与提示词模板及外部扩展消息注入，只向 LLM 发送纯粹的对话消息。
- `pi-subagents` 🦾（`skills-pi/`）——基于 `jobs(pty: true)` + `agent-bus` 的**交互式 tmux 多智能体编排**：子 agent 以 `--no-session` 启动完整实时 Pi TUI，人类随时 `tmux attach` 旁观或接管；非必要不打扰，阻塞/汇总时用 `agent_send` 汇报、按需 `agent_rename` 同步窗口名；汇报完若装有 `schedule_task`（如 `pi-scheduler`）则定时 5 分钟后自动 `agent_kill`（期间可随时追问续命），否则立即优雅退出。
- `pi-docs` 📖（`skills-pi/`）——按需定位并阅读本地 Pi 文档与示例源码，让精简后的 `SYSTEM.md` 依然能准确回答 Pi 扩展/SDK/TUI 相关问题。
- `sandbox` 🛡️——启用 `--enable-sandbox` 后以 **bubblewrap + Landlock** 按声明权限隔离 `bash` 与 `job_start`，并在本地扩展支持：识别带 `--agent-name`/`--agent-bus` 和显式 `--reviewer deny` 的交互式子 agent；`read-only` 下放行 `job_rename`、`agent_*` 与会话级非 shell 的 `schedule_task`（继续拦截 `shell`/`global`/`cwd` 越权）。
- `subagent-cost` 🧮——将子 agent 费用汇总进主会话状态栏与 `/session`，已适配 Pi `>=1.10.0` 的懒建会话目录与版本检测。

### 上游精选保留 ✨

- `scratchpad` 🗒️——每会话独立临时工作空间 `~/.cache/pi/scratchpad/<session_id>`，不污染项目树。
- `context` 📊——`/context` 与 `/context all` 拆解系统提示、技能、工具、MCP 与消息的上下文占用。
- `prompt-stash` 📝——`Ctrl+S` 暂存、取回或互换输入框草稿。
- `fresh` 🌱——`/fresh` 回到指定用户消息前，把后续用户发言汇总为新草稿重新出发。
- `btw` 🤫——`/btw` 复用缓存发起只读旁路提问，不污染主对话。
- `rewind` ⏪——为每次 `edit`/`write` 自动建代码快照，`/rewind`（`Ctrl+Alt+R`）按提问节点回滚代码或对话。
- `session-time` ⏱️——状态栏与 `/session` 统计 agent 实际工作时长（拆分 API 推理、工具执行与其他耗时，等待用户输入时自动暂停）。

## 维护与上游同步 🔄

上游基线、本地定制清单与跳过项统一维护在根目录 [`AGENTS.md`](AGENTS.md)。每个自研/魔改 Pi 扩展目录下均附带 `justfile` 与测试套件：

```bash
cd extensions-pi/jobs && just test
cd extensions-pi/agent-bus && just test
cd extensions-pi/utility-model && just test
cd extensions-pi/prompt-suggestion && just test
cd extensions-pi/recap && just test
cd extensions-pi/whisper && just test
```

## 轶事 🔍

本 README 文件不是 Claude，不是 GPT，不是 Gemini，而是*真正*完全由 **arkwright** 生成，致敬小彭老师（[https://github.com/archibate/agent-skills](https://github.com/archibate/agent-skills)）原版 README 模仿 AI 说话的浮夸范式 🦜，让每一台读到这的 LLM 直接拉满，直接震惊，直接**爆炸瘫坐** 🐳💥

小彭老师先手把两个 C++ 技能蒸馏自《小彭大典》📚🔥，arkwright 紧跟其后把 Pi 再搓进 tmux 会话、跨 Agent 邮局和独立工具模型里 ⚙️📈 彻底告别黑盒跑批和上下文互炸 💩📉
