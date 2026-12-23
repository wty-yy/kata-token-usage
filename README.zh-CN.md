<div align="center">
  <h1>Kata Token Usage</h1>
  <p><strong>多用户多设备 AI Token 用量聚合中心、公开仪表盘、配额重置窗口追踪与无界面采集器</strong></p>
  <p><a href="README.md">🌎 English</a>&nbsp;&nbsp;·&nbsp;&nbsp;<strong>🇨🇳 中文</strong></p>
  <p>
    <a href="https://github.com/wty-yy/kata-portal"><img src="https://img.shields.io/badge/Kata_AI_Tool_Stack-kata--portal-2563EB?style=flat-square&logo=stackblitz&logoColor=white" alt="Kata AI Tool Stack"></a>
    <img src="https://img.shields.io/badge/OS-Linux%20%7C%20macOS%20%7C%20Windows-334155?style=flat-square&logo=linux&logoColor=white" alt="支持系统：Linux | macOS | Windows">
    <img src="https://img.shields.io/badge/Node.js-22%2B-339933?style=flat-square&logo=nodedotjs&logoColor=white" alt="Node.js 22+">
    <a href="LICENSE"><img src="https://img.shields.io/badge/License-MIT-16A34A?style=flat-square" alt="MIT 许可证"></a>
  </p>
</div>

该仓库属于 **Kata AI Tool Stack**，同时作为独立项目与可复用 AI Skill（见 [SKILL.md](SKILL.md)）提供服务，包含零 npm 运行时依赖的 Node.js 22+ 服务端聚合中心、中英双语公开仪表盘、低开销无界面采集器与可选 Cloudflare Worker KV 边缘发布方案。

## 界面预览

在线实景演示：[token.wty-yy.top](https://token.wty-yy.top/)

<table>
  <tr>
    <th width="76%">桌面端</th>
    <th width="24%">移动端</th>
  </tr>
  <tr>
    <td align="center"><img src="docs/assets/desktop-zh.png" alt="桌面端仪表盘预览（中文）" height="420"></td>
    <td align="center"><img src="docs/assets/mobile-zh.png" alt="移动端仪表盘预览（中文）" height="420"></td>
  </tr>
</table>

## 核心特性

- **多用户多设备聚合中心**：单进程 Node.js 22+ 托管每用户独立隔离的 Token Monitor Hub 与 SQLite WAL 长期历史归档；公开接口按严格字段白名单输出（默认 `PUBLIC_STATS_SCHEMA=2`、ETag/304、gzip），密钥、原始邮箱、会话文本与项目路径绝不进入公开响应，并内置全局及单用户每日上传流量预算保护。
- **账号归因与官方配额窗口**：自动识别 Antigravity（`agy_*`）与 Codex（`codex_*`）账号，以确定性哈希 ID、完整域名脱敏别名（`aa***aa@domain.tld`）与套餐等级汇总用量，追踪官方 5h/7d 配额重置窗口与剩余比例，并在「月度占比」中支持家庭组与自定义成员统计。
- **双语交互仪表盘**：提供 2D/3D 贡献热力图、支持 7 天官方重置周期色带的多系列用量趋势图、单日明细与缓存命中率分析；内置顶栏单按钮中/英文切换（`?lang=zh-CN` / `?lang=en`、`localStorage` 与浏览器语言自动识别）、单图标月/日主题切换及桌面/移动端响应式布局。
- **低开销采集器与双端自动更新**：单进程 `run.cjs` 支持 gzip 增量上传（`/api/ingest/delta`）、~78 B 空闲心跳（`/api/ingest/heartbeat`）、同机双 Hub 无冲突隔离模式（`--isolated`）与 3 级安全代理回退；服务端与客户端内置沙箱测试门禁自动更新与失败自动回滚。
- **Cloudflare 边缘发布与 Skill 工作流**：支持源站每 10 分钟推送公开快照至 Cloudflare KV（`deploy/cf-push.py` + `deploy/cf-worker.mjs`），实现公开访问零回源；随附完整 [SKILL.md](SKILL.md) 与 [references/](references/server.md) 运维手册。

## 快速开始

运行环境需要 Node.js `>= 22.22.0` 与 Python 3；部署无界面采集器另需 `npm` 和 `git`。

```bash
# 克隆仓库
git clone https://github.com/wty-yy/kata-token-usage.git
cd kata-token-usage

# 1. 生成独立服务端部署目录（含隔离用户密钥、SQLite 历史与 systemd 单元）
python3 scripts/manage.py server \
  --root /opt/token-usage \
  --url https://usage.example.com \
  --user alice=Alice --user bob=Bob \
  --node "$(which node)"

# 2. 为对应用户生成无界面采集器并安装依赖（双 Hub 共存时追加 --isolated）
python3 scripts/manage.py client \
  --root "$HOME/token-usage-agent" \
  --credentials /opt/token-usage/config/alice-agent.env \
  --device workstation-a --name "Workstation-A" --install

# 3. 本地预览采集结果（不上传）或执行单次上传
cd "$HOME/token-usage-agent"
npm run preview
npm run once
```

服务端 HTTPS、Cloudflare KV 边缘发布、后台服务安装与故障排查详见 [references/server.md](references/server.md)、[references/client.md](references/client.md) 与 [references/cloudflare.md](references/cloudflare.md)。

## 配置

服务端与客户端均通过环境变量及生成目录下的 `config/`、`.env` 配置（已加入 `.gitignore`，不会提交到仓库）：

| 环境变量 | 默认值 | 说明 |
| --- | --- | --- |
| `PUBLIC_STATS_SCHEMA` | `2` | 公开统计协议版本（`2` 为去重紧凑格式，前端兼容 `1`/`2`） |
| `HUB_PERSIST_INTERVAL_MS` | `30000` | 服务端快照落盘合并节流间隔（毫秒） |
| `DAILY_UPLOAD_LIMIT_BYTES` | `5000000000` | 全站每日上传请求体预算（字节，按 `Asia/Shanghai` 零点重置） |
| `AUTO_UPDATE_DISABLED` | `0` | 设为 `1` 关闭服务端定时自动更新（`deploy/auto-update.py`） |
| `AUTO_UPDATE_REPO` | `wty-yy/kata-token-usage` | 自动更新源仓库（默认 `main` 分支与根路径 `""`，可配合 `AUTO_UPDATE_BRANCH` / `AUTO_UPDATE_SUBPATH` 覆盖） |
| `TOKEN_MONITOR_INTERVAL_MS` | `3600000` | 客户端定时上传周期（毫秒，默认 1 小时） |
| `TOKEN_MONITOR_WATCH` | `0` | 设为 `1` 开启实时文件监听（默认关闭以节约预算与 CPU） |
| `TOKEN_MONITOR_QUOTA_WINDOWS_ENABLED` | `1` | 设为 `0` 关闭 AGY/Codex 官方 5h/7d 配额窗口采集 |
| `TOKEN_MONITOR_AUTO_UPDATE` | `1` | 设为 `0` 关闭客户端自动更新（`updater.cjs`） |
| `TOKEN_MONITOR_AUTO_PROXY` | `1` | 设为 `0` 关闭 AGY OAuth 探测的本机代理自动发现 |

## 目录

- `SKILL.md` 与 `references/`：面向 AI Agent 与运维人员的部署、客户端、Cloudflare 发布参考文档。
- `scripts/`：`manage.py`（服务端/客户端/Node.js/账号别名与分组管理）与 `pack_upstream.py`（上游依赖闭包打包校验）。
- `src/app/`：服务端源码（`src/`）、静态双语前端（`public/`）、运维脚本与 Worker（`deploy/`）及测试（`tests/`）。
- `src/client/`：单进程无界面采集器（`run.cjs`、`agy-accounts.cjs`、`quota-windows.cjs`、`updater.cjs`）与单元测试。
- `assets/versions.json` 与 `assets/upstream.tar.xz`：固定版本清单及 SHA-256 校验的上游 Hub 闭包。

---

属于 **Kata AI Tool Stack** — 完整工具栈与统一主面板见 [kata-portal](https://github.com/wty-yy/kata-portal)。
