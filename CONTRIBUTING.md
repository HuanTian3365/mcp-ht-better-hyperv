# 参与贡献

简体中文 | [English](CONTRIBUTING.en.md)

这个项目直接操作本机 Hyper-V，改动的影响面比普通的 Node 工具大，所以先说明环境与验证要求。

## 环境

- Windows 10/11 或 Windows Server，且已启用 Hyper-V（`vmms` 服务存在、`Get-VM` 可用）
- 运行账户在本地 `Administrators` 组内；首次提权会弹出 UAC（`ConsentPromptBehaviorAdmin` 为静默模式时除外）
- Node.js >= 20
- 需要交互桌面：Session 0、会话断开或锁屏时，UAC 界面无法显示，`hyperv_host_exec` 会直接报 `ELEVATION_UNAVAILABLE`

## 基础检查

```powershell
npm ci
npm run check
```

`npm run check` 会做语法检查 + 全部单元测试。单元测试不需要 Hyper-V，也不接触真实虚拟机，CI 上跑的就是这一套。

## 哪些脚本必须真机

下面三个脚本会接触真实 Hyper-V，不在 CI 里跑：

| 脚本 | 作用 | 注意 |
|---|---|---|
| `npm run live-check` | 真实 `hyperv_vm_list` 与 `hyperv_host_exec` | 只读，不开关机 |
| `npm run screenshot-check` | 真实截图、`region` 裁剪、越界、关机 VM、不存在的 VM | 只读 |
| `npm run input-check` | 真实鼠标点击/双击/右键/拖拽/滚轮、键盘输入、中文剪贴板、编排 | **会操作客机桌面** |

`npm run input-check` 的要求最严格：

- 必须用**你自己完全控制的靶机**，不要对别人的桌面或生产虚拟机运行。
- 靶机必须是基本会话且已登录桌面；增强会话下截图全黑、合成鼠标键盘也到不了，脚本会拒绝。
- 脚本会自己拉起靶子窗口并在结束时按 PID 关闭，不会碰已有的用户窗口；但仍有最小值操作风险，跑之前确认客机里没有未保存的工作。
- 每项最多重试 3 次，3 次仍失败会标 SKIP 并继续，不会中止整轮。

## PR 要求

- 改动任何工具的参数、描述或返回值，必须同步更新 `test/contract.test.js`，否则契约测试会失败。
- 新增工具要同时更新 `README.md` 的工具表和 `src/server/tool-registry.js` 里的 `EXPECTED_TOOL_NAMES`。
- 新增文件要遵循现有分层：协议层放 `src/server/`，Hyper-V 交互放 `src/hyperv/`，数据读写放 `src/data/`，工具定义放 `src/tools/`。
- 保持现有行为语义：错误码、凭证清理策略（只有 `VM_NOT_FOUND` / `AUTH_FAILED` 清除凭证）、超时行为，改动要在 PR 里说明理由。

## 安全问题

不要开公开 issue 贴可复现的利用细节。按 [SECURITY.md](SECURITY.md) 的方式私下报告。
