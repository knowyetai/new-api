# known-engine 接入 new-api MCP 网关

用户在 known-engine 内嵌的 MCP 市场中连接服务。每个服务首次要求 OAuth 时，用户完成一次授权，new-api 保存凭据并在调用时按需刷新。known-engine 后端使用该用户调用模型的 API Key 访问已连接的服务。关闭市场页面后，后台任务仍可继续调用。

```text
known-engine 前端 ── iframe ──→ new-api MCP 市场
known-engine 后端 ── 模型 API Key ──→ new-api MCP 网关 ──→ MCP Server
```

## 1. 配置 new-api 和 Casdoor

known-engine 和 new-api 使用同站点的不同 HTTPS 源，各自管理登录 Cookie。以下示例中，new-api 的公开源是 `https://api.example.com`，允许两个宿主站点嵌入市场。

```dotenv
MCP_ENABLED=true
MCP_PUBLIC_BASE_URL=https://api.example.com
MCP_EMBED_ALLOWED_ORIGINS=https://www.example.com,https://example.com
SESSION_COOKIE_SECURE=true
SESSION_COOKIE_TRUSTED_URL=https://api.example.com
```

- 各实例须共用稳定的 `SESSION_SECRET` 和 `MCP_ENCRYPTION_KEY`。后者是 32 字节随机密钥的 Base64 编码。详见[环境变量示例](../../.env.example)和[登录会话配置](../../docs/authentication.md)。
- `MCP_PUBLIC_BASE_URL` 留空时取 `ServerAddress`。它应与浏览器访问 new-api 的源一致。`MCP_EMBED_ALLOWED_ORIGINS` 用英文逗号分隔允许嵌入的父页面源，留空则禁止嵌入。反向代理须保留 new-api 的 `frame-ancestors`，避免额外的 CSP 或 `X-Frame-Options` 阻止嵌入。
- 在 new-api 启用自定义 OAuth 提供方 `casdoor`，设置 `user_id_field=sub`、`well_known={issuer}/.well-known/openid-configuration`，将 `access_policy` 留空。两端使用相同的 Casdoor `issuer` 和用户 `sub`。
- 在 Casdoor 为 new-api 应用登记回调地址 `https://api.example.com/oauth/casdoor`，启用授权码流程、PKCE S256 和 `enableAutoSignin`。自动登录依赖浏览器中该组织的有效 Casdoor 会话。

调用 `GET /api/status`，确认 `data.mcp_enabled` 为 `true`，且 `data.mcp_embed_origins` 包含当前父页面的精确源。

## 2. 后端取得用户的模型 API Key

known-engine 后端先验证登录会话、身份令牌的签名、签发方、受众及用户权限，再调用[模型取钥接口](../../docs/billing-units-api.md#可信平台身份接口) `POST /api/integrations/model-credentials`。使用仅含 `model_credentials:write` 权限的 Root 个人访问令牌（PAT），请求头为 `Authorization: Bearer <Root PAT>` 和 `Content-Type: application/json`。

```json
{
  "provider_id": 1,
  "issuer": "https://sso.example.com",
  "subject": "verified-casdoor-sub"
}
```

`provider_id` 是 new-api 中的 Casdoor 提供方 ID，`issuer` 来自可信配置，`subject` 取自已验证的 `sub`。取钥和签票使用同一组身份字段，禁止直接采信浏览器提交的身份。

取钥成功后，后端用返回的 `data.key` 发送 `Authorization: Bearer <data.key>`，保留密钥自带的 `sk-` 前缀。

| 用途 | 请求 | 访问条件 |
| --- | --- | --- |
| 为 iframe 签票 | `POST /api/integrations/mcp/embed-ticket` | 模型密钥通过 `model_token_id` 唯一绑定到用户的 OAuth 身份，签票身份与绑定一致 |
| 查询连接 | `GET /api/integrations/mcp/connections` 和 `GET /api/integrations/mcp/connections/{id}` | 使用同一绑定密钥 |
| 调用工具 | 对 `/mcp/{id}` 发送 `GET`、`POST` 或 `DELETE` | 属于该用户的有效模型密钥，通过用户、来源 IP、服务和连接检查 |

表中接口仅供后端调用。带有 `Origin`、`Sec-Fetch-Site` 或 `Sec-Fetch-Mode` 的请求及跨域预检会被拒绝。Root PAT 和模型密钥只保存在后端，MCP 服务的上游令牌由 new-api 保管。

## 3. 前端嵌入市场

known-engine 顶层页面先注册 `message` 监听器，再直接加载 iframe，并允许市场打开授权窗口。

```html
<iframe src="https://api.example.com/mcp-marketplace?embed=true" title="MCP 市场"></iframe>
```

### 签发一次性票据

1. iframe 向父页面发送 `{type: "mcp.ready", nonce}`，表示已准备好接收票据。父页面确认 `event.origin` 等于 new-api 的公开源且 `event.source === iframe.contentWindow`，再校验消息类型和随机数。
2. 父页面将本轮 `nonce` 原样交给 known-engine 后端。后端核验当前登录会话，从允许列表确定实际父页面的 `origin`，用用户模型密钥向 `POST /api/integrations/mcp/embed-ticket` 提交 JSON。只有 `nonce` 来自 iframe。

   ```json
   {
     "origin": "https://www.example.com",
     "nonce": "b372ae35-493a-4f59-a215-f45afa6e73b4",
     "provider_id": 1,
     "issuer": "https://sso.example.com",
     "subject": "verified-casdoor-sub"
   }
   ```

3. 后端将 `data.ticket` 返回给发起握手的父页面。父页面确认用户、iframe 和本轮 `nonce` 仍匹配，再通过 `postMessage` 将 `{type: "mcp.ticket", nonce, ticket}` 发回该窗口，目标源精确指定为 new-api 的公开源。

iframe 从发出 `mcp.ready` 起等待 **20 秒**，签票、自动登录和验票都须在此期间完成。票据自签发起有效 90 秒，仅可验证一次。禁止将票据写入 URL、浏览器存储或跨用户缓存。

### 自动登录、续期与退出

- 市场优先复用 new-api 面板会话。缺少会话时，市场通过隐藏的子 iframe 尝试一次 Casdoor 登录，仅接受与票据匹配的已绑定账号。验证失败时，可在独立窗口登录正确账号后重新加载市场。
- iframe 使用面板会话向 `POST /api/mcp/embed/verify` 提交 `{origin, nonce, ticket}`，成功后才展示市场。iframe 在内存中保存 `data.proof`，后续市场请求通过 `X-MCP-Embed` 携带该凭证。
- 嵌入凭证有效 **10 分钟**。到期前 1 分钟，iframe 用新的 `nonce` 再次发送 `mcp.ready`。宿主每次都须重新核验登录并签票。身份、来源和面板会话一致时，市场原地续期。失败或超时会隐藏市场并清除缓存。
- 宿主退出、切换账号或会话过期时，向该窗口发送 `{type: "mcp.logout", nonce}`，然后销毁 iframe。iframe 尝试通过 `DELETE /api/mcp/embed` 撤销凭证。关闭页面时请求可能无法送达。结束嵌入后，已保存的上游授权和模型密钥仍然有效。

## 4. 用户连接服务并授权

Casdoor 登录用于确认访问市场的用户。上游 OAuth 授权按用户和 MCP 服务分别保存。用户在市场选择服务并开启连接，new-api 按服务的认证模式处理。

| 模式 | 连接行为 |
| --- | --- |
| `auto`（默认） | 先协商协议。匿名协商成功时可直接连接。如果某个工具首次返回明确的 Bearer 授权挑战，网关记录挑战并返回 `MCP_AUTHORIZATION_REQUIRED`，用户回到市场完成首次授权 |
| `oauth` | 连接时要求 OAuth 授权 |
| `headers`、`none` | 按服务配置连接，无需用户完成 OAuth 授权 |

需要 OAuth 时，new-api 优先请求 Bearer 挑战中的 `scope`。若挑战未指定范围，则一次请求受保护资源元数据中 `scopes_supported` 列出的全部权限。两者均未提供时省略 `scope`，由授权服务器决定授予范围。

市场在独立窗口打开授权页。new-api 使用授权码和 PKCE S256，在 `/api/mcp/oauth/callback/{id}` 处理回调。窗口关闭后，市场重新查询连接状态。用户完成授权后，网关复用已保存的凭据。具体工具能否访问由上游判定。

用户在市场的「我的」中管理连接。

- **暂停**保留凭据，重新开启后复用有效授权。
- 在详情中选择 **删除授权** 后，new-api 清除该用户在此服务的访问令牌和刷新令牌，保留连接记录及服务配置。使用该连接的所有应用都会失去访问权限。
- **移除服务**会删除本人的连接和凭据。移除个人服务还会删除该服务的配置。

修改服务名称、描述或超时不影响授权。更改上游 URL、认证模式、请求头或手动配置的 OAuth 客户端后，需要用户重新确认连接。

## 5. 后端查询连接并调用工具

`GET /api/integrations/mcp/connections?page=1&search=` 按名称搜索用户已添加的服务，每页 50 条。`data.items` 是当前页，`data.total` 是匹配总数，`data.mine_total` 是搜索前的总数。用 `GET /api/integrations/mcp/connections/{id}` 查询单个服务，示例响应如下。

```json
{
  "success": true,
  "message": "",
  "data": {
    "id": "a18b64f801d44c31a65db24954c1cc52",
    "source": "marketplace",
    "name": "项目搜索",
    "description": "查询项目文档",
    "type": "streamable-http",
    "enabled": true,
    "has_connection": true,
    "status": "connected",
    "authorization_status": "authorized",
    "gateway_url": "https://api.example.com/mcp/a18b64f801d44c31a65db24954c1cc52"
  }
}
```

查询只读取本地状态，详情也可能返回可见但尚未添加的服务。交给任务的服务须同时满足以下条件。

- `has_connection=true`，用户已添加该服务。
- `status=connected`，用户已开启连接且服务可用。
- `authorization_status` 为 `authorized` 或 `not_required`，已有授权或无需授权。

### 调用 MCP 网关

1. 校验 `gateway_url` 的源与配置的 new-api 公开源一致，路径恰好为 `/mcp/{id}`，且不含查询串或片段。`id` 直接取自该条记录。
2. 用后端 MCP 客户端通过 Streamable HTTP 连接 `gateway_url`，携带用户模型密钥，协商协议后调用 `tools/list`、`tools/call`。网关按服务配置设置上游请求头，有用户授权时附上上游访问令牌。网关不会把模型密钥或面板 Cookie 转发给上游。
3. 后续请求沿用协商的协议版本和网关返回的 `Mcp-Session-Id`（如有）。会话绑定密钥和连接，换钥或暂停后恢复时需重新初始化。向 `gateway_url` 发送 `DELETE` 只结束上游协议会话，用户授权继续有效。

若客户端使用 `Mcp-Protocol-Version: 2026-07-28`，POST 请求的 `Mcp-Method` 必须与 JSON-RPC 的 `method` 一致，`params._meta["io.modelcontextprotocol/protocolVersion"]` 必须与协议版本一致。

## 6. 令牌刷新与错误处理

网关在调用时按需刷新，查询连接和恢复暂停的连接都不会触发刷新。有刷新令牌时，网关会在访问令牌临近到期、已过期或上游明确返回 `401 Bearer invalid_token` 时尝试刷新。并发请求共享刷新结果。授权服务器返回新刷新令牌时，new-api 保存新值，否则继续使用已有的刷新令牌。

遇到普通 401、403、`insufficient_scope`、限流或临时故障时，网关保留已有授权。刷新返回 `invalid_grant`，或访问令牌失效且没有刷新令牌时，网关会停用该授权并保留凭据，等待用户在市场中处理。

先检查 HTTP 状态。`/api/integrations/mcp` 下的接口在 `success=true` 时返回 `data`，业务错误码在顶层 `code`。网关生成的 JSON-RPC 错误中，业务错误码在 `error.data.code`。中间件直接拒绝的请求可能没有 JSON 正文。

| HTTP 状态和错误码 | known-engine 如何处理 |
| --- | --- |
| `401 MCP_UNAUTHORIZED` | 检查用户模型 API Key 是否有效 |
| `403 MCP_FORBIDDEN` | 检查账号、IP 限制和请求来源。集成接口还需检查密钥绑定，签票时核对父页面源和用户身份 |
| `403 MCP_CONNECTION_PAUSED` | 等待用户重新开启连接 |
| `403 MCP_AUTHORIZATION_REQUIRED` | 查询连接详情。`authorization_status=unauthorized` 时引导用户在市场连接。`reauthorize` 时请用户在详情中确认删除已保存的授权，再重新连接 |
| `403 MCP_UPSTREAM_FORBIDDEN` | 上游拒绝本次访问，其他工具可能仍可用，保留授权 |
| `502 MCP_UPSTREAM_FORBIDDEN` | 授权服务器拒绝刷新请求，检查上游 OAuth 客户端配置 |
| `404 MCP_SESSION_EXPIRED` | 丢弃失效的 `Mcp-Session-Id`，重新初始化协议会话 |
| `409 MCP_TOKEN_REFRESHED` | 上游拒绝请求后刷新成功，网关未重放请求。仅在确认操作可安全重试时再次调用 |
| `503 MCP_REFRESH_PENDING` | 其他实例正在刷新，按 `Retry-After` 稍后重试 |

排障时记录响应头 `X-Oneapi-Request-Id`。禁止记录密钥、令牌、票据、Cookie、回调查询串或工具参数。
