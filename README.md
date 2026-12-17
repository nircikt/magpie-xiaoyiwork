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
- 接入小艺Work 模型，支持流式对话与上游原生工具调用透传
- 查看模型、积分、活动权益和积分流水
- 每日状态检查；上游暂不支持可核验的签到领奖
- 本机工作台：`http://127.0.0.1:17356`

工作台仅监听本机地址。插件不注册任何本机工具或 MCP 工具；上游原生 `tool_calls` 只做协议转换与透传，不执行工具。凭据保存在 Magpie 账号库中。

## 能力边界

- 只实现 `/chat/completions` 与 `/models`；其他上游端点会明确返回 `501`，不会伪装成功。
- 流式与非流式共用同一套协议解析和错误映射；上游未提供 usage 字段时不补零。
- 首帧、正文空闲和调用方取消分别处理；纯 keepalive 不会无限占用请求。
- 本机工具桥已全部移除。智能体是否出现工具列表，取决于宿主和模型自身的原生工具协议，不由本插件执行。
- 每日检查只反映上游当前可核验状态；没有可核验签领接口时返回 `inactive`，不会虚报领取成功。
- 工作台地址默认是 `http://127.0.0.1:17356`；端口冲突时会尝试相邻端口，模型服务不受影响。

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
