# 小艺Work for Magpie

把华为小艺Work 接入 Magpie，使用小艺Work 模型，并在本机工作台管理账号、积分与活动权益。

插件提供 `xiaoyiwork` 供应商和本机工作台，不注册智能体工具。账号凭据由 Magpie 保存。

## 安装

```bash
magpie plugin add github:nircikt/magpie-xiaoyiwork
magpie plugin login xiaoyiwork
magpie provider test xiaoyiwork
```

登录时可选择浏览器授权、扫码登录、导入本机登录态或导入账号 JSON。安装后可在 Magpie 插件页启用插件。

## 功能

- 多账号管理、登录续期与本机账号导入
- 接入小艺Work 模型，支持流式对话与工具调用
- 查看模型、积分、活动权益和积分流水
- 每日状态检查；上游暂不支持可核验的签到领奖
- 本机工作台：`http://127.0.0.1:17356`

工作台仅监听本机地址。插件不注册 MCP 工具，凭据保存在 Magpie 账号库中。

## 配置

| 选项 | 默认值 | 说明 |
|---|---:|---|
| `panelPort` | `17356` | 本机工作台端口 |
| `maxConcurrency` | `4` | 单账号并发上限 |

## 开发

```bash
npm test
npm run check
npm run smoke
```

MIT 许可，详见 [LICENSE](./LICENSE)。商标与归属说明见 [NOTICE.md](./NOTICE.md)。
