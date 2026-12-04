# DSH任务浮窗 (dsh-task-float)

给 DeepSeek Harness（DSH）用的 **Windows 置顶任务浮窗**：始终浮在窗口最前面，显示正在运行的会话，并且可以**直接在浮窗里批准或拒绝权限申请**。

> 平台：Windows 10/11 + DSH Desktop 0.2.x。不依赖额外运行时——浮窗由系统自带的 Windows PowerShell 5.1 + WPF 渲染。

## 截图

浮窗本体（工作区分组 + 运行中行前的旋转加载圈 + 已运行时长）：

<img src="docs/preview-window.png" alt="任务浮窗：按工作区分组显示运行中的会话" width="483">

设置抽屉（面板大小 / 浮窗宽度 / 背景透明度）：

<img src="docs/preview-settings.png" alt="浮窗设置抽屉：三个滑条" width="420">

接管权限审批（申请卡片直接出现在浮窗里，DSH 页面内不再重复弹窗）：

<img src="docs/preview-in-dsh.png" alt="权限申请卡片直接出现在浮窗里" width="400">

## 功能

### 独立置顶窗

- 无边框、`Topmost`、不进任务栏；标题栏可拖动，**靠近屏幕四边自动吸附**，贴底时整窗停在工作区上沿（不会被任务栏盖住）。
- 按**工作区分组**显示任务：工作区标题一行（如「默认工作区」），任务缩进列在其下。归属顺序：`sessionIds` 精确匹配 → 最长路径前缀 → 目录名 → 「未分组」。
- 运行中：绿色**旋转加载圈** + `已运行 X`（从本轮 `turn/start` 开始计时；插件加载前就已开始的会话退化为首次观测时间），子代理会话带「子代理」标记。
- 已完成：任务结束后**不会立刻消失**，改为灰点 + `已完成 · 用时 X`；切回 DSH 窗口时自动清掉；该会话重新开始运行会自动转回「运行中」；兜底 30 分钟过期，最多显示 5 条。
- 顶部状态：`N 待确认 · N 运行中` / `N 已完成` / `空闲`。

### 权限审批接管

- 浮窗健康（进程在且最近 6 秒内轮询过）时，Host 会抢先接管 `approval/request`：申请卡片出现在浮窗里（琥珀色「需要确认」+ 工具名 + 会话名 + 原因），按钮为 **允许一次 / 拒绝**，点击后请求立即以该结果结束。
- 此时 **DSH 页面内不会再弹审批**，也不会出现重复浮层。
- 浮窗被关闭、崩溃或停止轮询时立即回退：审批回到 DSH 原生提示，同时页面里出现一个兜底浮层。
- 只有一次性决定，不写入持久权限，也不改变会话的权限模式。

### 设置

- 浮窗内 `...` 打开设置抽屉，三个滑条：
  - **面板大小** 80%–180%：缩放字号、间距、圆角、图标；
  - **浮窗宽度** 240–560px：只改可视宽度，字号不变；
  - **背景透明度** 35%–100%：只改背景 alpha，文字与图标保持完全不透明。
- 偏好保存在 `%LOCALAPPDATA%\dsh-task-float\panel.json`（不可写时回退 `%TEMP%`）。
- 自动开启（默认开）在 **DSH 设置 → DSH任务浮窗** 里切换；关闭后 DSH 启动不再自动弹窗，需要点左侧栏按钮打开。该偏好保存在 `%LOCALAPPDATA%\dsh-task-float\host-prefs.json`。

### 入口

- 左侧栏底部：**打开任务浮窗** 按钮（窗口图标 + 文字；侧栏收起为窄栏时只显示图标）。
- 命令（会话内输入或由按钮调用）：

| 命令 | 作用 |
|---|---|
| `/taskfloat open` | 打开置顶窗 |
| `/taskfloat close` | 关闭置顶窗（审批回到对话内提示） |
| `/taskfloat config` | 查询自动开启状态（返回 `autostart=on\|off`） |
| `/taskfloat autostart on\|off` | 设置下次启动是否自动打开 |

## 安装

1. 克隆本仓库到本地任意目录；
2. 在 DSH 打开 **Plugins** 页面 → **Add plugin**，选择该目录；或调用 Host 工具
   `plugin_manager install_bundle <该目录绝对路径>`；
3. 安装后自动启用并弹出置顶窗（可在设置里关闭自动开启）。

卸载：Plugins 页面停用即可，浮窗进程会随插件卸载结束。

## 隐私与副作用

- 只读使用 DSH 已提供的 Host 能力：`agents`、`sessionTitle`、`workspaceRegistry`、`approval/request`、`agent/status`、`session/event`。
- 回环服务只绑定 `127.0.0.1` 的随机端口，所有请求携带随机 token；不访问网络、不上报任何数据。
- 不发起模型请求、不新增工具、不改会话状态（审批决定仅由你在浮窗里的点击产生）。

## 已知限制

- **仅 Windows**；非 win32 时 Host 半直接跳过，只保留页面内的兜底浮层。
- 置顶窗会挡住其矩形范围内的点击（包括全屏游戏里的点击）；请拖到不挡操作的位置，或用 `v` 收起列表。
- 审批接管依赖 `approval/request` 的 `prepend` 监听顺序；DSH 若改变该链路的路由方式，接管可能失效（届时会自然回退到原生提示）。
- 浮窗只在 DSH 运行时存在；DSH 退出后约 12 秒自动关闭。
- 「已完成」列表在 DSH 重启后清空。

## 目录结构

```
package.json        # DSH bundle 清单（dsh.bundle.patch + dsh.client）
cordis.patch.yml    # 插件行（id: task-float）
index.js            # Host 半：状态服务、审批接管、侧车守护、/taskfloat 命令
client.js           # 客户端半：兜底浮层、侧栏按钮、设置页
sidecar/panel.ps1   # Windows 置顶窗（WPF，纯 ASCII）
locale/en.json      # 插件显示名与描述
locale/zh.json
icon.svg            # 插件图标
```

## 许可证

[MIT](LICENSE)
