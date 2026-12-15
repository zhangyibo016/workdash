# IME × GBrain REST API

给输入法用的只读检索接口。输入法只连这个网关，不直接连 GBrain，也不接触 GBrain 的 token。

- 本机：`http://127.0.0.1:3006`
- 公网（临时隧道）：`https://your-tunnel.trycloudflare.com`
- 代码：`services/ime-gateway/server.mjs`
- 启动脚本：`services/ime-gateway/start.sh`

> 公网地址是 Cloudflare quick tunnel，**隧道进程重启后会变**。当前地址写在
> `services/ime-gateway/public-url.txt`。要长期稳定，换成命名 Cloudflare
> Tunnel、Caddy 子域或 Tailscale，见文末。

## 认证

除 `/api/ime/health` 外都要带 key。key 在服务器的 `.env` 里：

```bash
grep '^IME_API_KEY=' .env | cut -d= -f2-
```

请求头二选一：

```http
Authorization: Bearer <IME_API_KEY>
```

```http
X-IME-Key: <IME_API_KEY>
```

不要把 key 写进客户端源码或提交到仓库；输入法侧放 Keychain / Android
Keystore。

## 端点

### `GET /api/ime/health`

不需要认证，用于探活。

```bash
curl -s https://your-tunnel.trycloudflare.com/api/ime/health
```

```json
{"ok":true,"service":"ime-gateway","db":true,"uptimeSec":123}
```

### `GET|POST /api/ime/suggest`

按标题前缀/子串检索 brain 里的词条。适合候选栏的“查一下我的 brain”。

查询参数：

| 参数 | 默认 | 说明 |
|---|---|---|
| `q` / `prefix` | 必填 | 前缀，最长 64 字符 |
| `limit` | 8 | 1–20 |

```bash
curl -s \
  -H "Authorization: Bearer $IME_API_KEY" \
  'https://your-tunnel.trycloudflare.com/api/ime/suggest?q=张&limit=5'
```

POST 等价写法：

```bash
curl -s -X POST \
  -H "Authorization: Bearer $IME_API_KEY" \
  -H 'Content-Type: application/json' \
  -d '{"q":"张","limit":5}' \
  https://your-tunnel.trycloudflare.com/api/ime/suggest
```

响应：

```json
{
  "ok": true,
  "q": "张",
  "mode": "prefix",
  "cached": false,
  "candidates": [
    {
      "term": "张三",
      "text": "张三",
      "slug": "people/zhang-san",
      "type": "person",
      "updatedAt": "2026-12-11T08:05:47.730Z"
    }
  ],
  "tookMs": 18
}
```

- `term`：适合直接上屏的短词（长标题会去掉日期前缀并截断）。
- `text`：完整标题，用于详情/气泡。
- `type`：`person` / `project` / `concept` / `lesson` / `atom` / `source` 等。
- `slug`：brain 页面标识，需要详情时再查。

排序：标题前缀命中优先 → 人物/项目/概念等实体类型优先 → 最近更新。

### `GET /api/ime/lexicon`

拉一份“个人词库”，建议输入法启动时同步一次并缓存在本地，之后本地前缀匹配，
零延迟；只有本地没有时才回源。

| 参数 | 默认 | 说明 |
|---|---|---|
| `limit` | 500 | 1–2000 |
| `types` | `person,company,project,concept,task,note` | 逗号分隔；`all` 表示全部 |

```bash
curl -s \
  -H "Authorization: Bearer $IME_API_KEY" \
  'https://your-tunnel.trycloudflare.com/api/ime/lexicon?limit=1000'
```

```json
{
  "ok": true,
  "cached": false,
  "count": 2,
  "terms": [
    {"term":"张三","text":"张三","slug":"people/zhang-san","type":"person","updatedAt":"..."},
    {"term":"WorkDash","text":"WorkDash","slug":"projects/workdash","type":"project","updatedAt":"..."}
  ],
  "tookMs": 11
}
```

## 错误

统一格式：

```json
{"ok":false,"error":{"code":"unauthorized","message":"Missing or invalid IME API key"}}
```

| HTTP | code | 说明 |
|---|---|---|
| 400 | `invalid_json` / `body_too_large` | 请求体不合法或超过 4 KB |
| 401 | `unauthorized` | key 缺失/错误 |
| 404 | `not_found` | 路径错误 |
| 405 | `method_not_allowed` | 方法错误 |
| 429 | `rate_limited` | 触发限流 |
| 503 | `query_timeout` / `unavailable` | 数据库超时或不可用 |

限流：每 IP 约 20 req/s，突发 40。`suggest` 结果缓存 60 秒，`lexicon` 缓存 5 分钟。

## 输入法接入建议

1. **不要每个按键都请求。** 120–200ms 防抖，取消上一个在途请求；超过 500ms
   没回来就直接显示本地候选。
2. **优先用 lexicon。** 启动时/每几小时拉一次，写进本地 SQLite/LevelDB，本地做
   前缀匹配；`suggest` 只用于“长按查 brain”或本地没有的长词。
3. **拼音说明。** 这个接口是对页面标题做中文子串匹配，不索引拼音。拼音输入时
   先转成汉字前缀再查（例如 `zhang` → `张`），或者只用 lexicon 里已有的中文词。
4. **上屏用 `term`，展示用 `text`。** 长标题的 `term` 已经截短。
5. **失败静默降级。** 网关挂了不能影响打字，直接回退本地词库。

### Android（Kotlin/OkHttp）

```kotlin
val client = OkHttpClient.Builder()
    .connectTimeout(500, TimeUnit.MILLISECONDS)
    .readTimeout(800, TimeUnit.MILLISECONDS)
    .build()

fun suggest(prefix: String, key: String) {
    val url = "https://your-tunnel.trycloudflare.com/api/ime/suggest"
        .toHttpUrl().newBuilder()
        .addQueryParameter("q", prefix)
        .addQueryParameter("limit", "8")
        .build()
    val request = Request.Builder()
        .url(url)
        .header("Authorization", "Bearer $key")
        .build()
    client.newCall(request).enqueue(object : Callback {
        override fun onFailure(call: Call, e: IOException) { /* local fallback */ }
        override fun onResponse(call: Call, response: Response) {
            // parse JSON, use candidate.term
        }
    })
}
```

### iOS（Swift/URLSession）

```swift
var comps = URLComponents(string: "https://your-tunnel.trycloudflare.com/api/ime/suggest")!
comps.queryItems = [.init(name: "q", value: prefix), .init(name: "limit", value: "8")]
var request = URLRequest(url: comps.url!)
request.timeoutInterval = 0.8
request.setValue("Bearer \(key)", forHTTPHeaderField: "Authorization")

URLSession.shared.dataTask(with: request) { data, _, _ in
    // decode { candidates: [{ term, text, ... }] }
}.resume()
```

### JavaScript

```js
const res = await fetch(`${base}/api/ime/suggest?q=${encodeURIComponent(prefix)}&limit=8`, {
  headers: { Authorization: `Bearer ${key}` },
  signal: AbortSignal.timeout(600),
});
const { candidates } = await res.json();
```

## 部署与运维

```bash
cd ~/workdash

./services/ime-gateway/start.sh          # 启动/重启，打印公网地址
./services/ime-gateway/start.sh status   # 查看状态
./services/ime-gateway/start.sh stop     # 停止
```

日志：

```bash
tail -f services/ime-gateway/gateway.log
tail -f services/ime-gateway/tunnel.log
cat services/ime-gateway/public-url.txt
```

网关只监听 `127.0.0.1:3006`，通过独立隧道暴露；**不会把 WorkDash 主站暴露出去**。
数据层用 `workdash_ro` 只读角色，只查 `pages` 表，不写、不调 LLM。

目前用 `nohup` 启动，**机器重启后需要再跑一次** `start.sh`。要开机自启，可以加一条
crontab：

```cron
@reboot ~/workdash/services/ime-gateway/start.sh >> ~/workdash/services/ime-gateway/boot.log 2>&1
```

### 换 key

```bash
NEW=$(openssl rand -hex 32)
sed -i "s/^IME_API_KEY=.*/IME_API_KEY=$NEW/" .env
./services/ime-gateway/start.sh
```

然后更新输入法里的 key。旧 key 立即失效。

### 换成稳定地址

当前 quick tunnel 只适合验证。长期用任选一种：

- **命名 Cloudflare Tunnel + 自己的域名**（推荐）：`cloudflared tunnel create ime`，
  把 `ime.example.com` 指到 `http://127.0.0.1:3006`，在 Caddy/Cloudflare 上只放行
  `/api/ime/*`。
- **Caddy 子域**：新建 `ime.example.com` 站点，`reverse_proxy 127.0.0.1:3006`，
  只反代这个网关。
- **Tailscale**：手机和服务器进同一 tailnet，直接访问
  `http://<服务器 tailnet IP>:3006`，不暴露公网。

## 当前限制

- 只做标题子串/前缀匹配，不做语义检索、不做拼音索引。
- **只读**：没有写入、没有 `remember`、没有删除。
- 公网 quick tunnel 无 SLA，重启换域名；生产请换稳定入口。
- 所有能拿到 key 的人都能读这些标题，key 要按设备发放并定期轮换。
