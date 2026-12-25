# dsh-model-console

给 DSH 的「设置」加一个 **本机模型** 分区：每个本机模型服务一个开关；服务默认**冷启动**（第一次被调用时自动拉起），空闲一段时间后自动停止释放显存/内存。

所有服务与模型都来自配置（见下），插件本身不带任何写死的服务清单或路径。

## 两种模型

| `kind` | 适用 | 开关做什么 |
|---|---|---|
| `process` | 一个模型独占一个本地服务（例如 WSL 里的 llama.cpp） | 启停该服务进程；参与冷启动与空闲卸载 |
| `logical` | 多个模型共用一个常驻服务（例如 ComfyUI 里的扩散模型） | 只标记启用/停用，不另起进程；启用中的模型出现在 `catalog` 里 |

## 冷启动 / 空闲卸载

**LLM 服务**（`process` 类且被模型引用）：

- 请求打到该模型对应的 provider 时（`llm/stream` 瀑布前），插件先探测服务；没起就执行配置的 `start` 命令，等它就绪再放请求过去。
- 从最后一次请求结束（含流式输出）开始计时，**空闲超过 `idleUnloadMs`（默认 900 秒）** 就执行 `stop` 命令释放资源。
- **工具调用也算活动**：从 `tools/execute` 瀑布读 `exec.agent.model.current().provider`，映射到该 agent 正在用的本地服务；工具执行期间不计空闲，结束时重新起算。
- 除了插件自己起的服务，**每 `adoptPollMs`（默认 60 秒）还会重探一次**：任何在插件加载后才起来的服务——手敲脚本起的、外部进程拉起的——只要探测到在跑且没有别的计时器盯着，就同样进入空闲计时。
- 设置页的开关照旧可用；手动关掉的服务会在下一次调用时被自动拉起。

**队列看门狗**（服务配置里带 `queue` 的，例如 ComfyUI）：

- 冷启动：`GET|POST /model-console/ensure?service=<id>` 会启动并等到 `probe` 应答。
- 卸载：看门狗定期采样 `queue.url`（ComfyUI 的 `/queue`）；有 running/pending 就刷新使用时间，队列空满 `idleUnloadMs` 就 `stop`。探测失败一律当作「忙」，绝不在探不通时误关。
- `GET /model-console/catalog?ensure=1` 会确保所有队列服务就绪后再返回模型清单。

冷启动等待上限按服务配置 `readyBudgetMs`（默认 180 秒）；就绪轮询间隔 `readyPollMs`（默认 1500 毫秒）。日志追加到 `$DSH_HOME/logs/model-console.log`（默认 `~/.dsh/logs/model-console.log`）。

## 配置

配置来源（优先级从高到低，前两者按顶层 key 合并，`config` 里的 key 覆盖文件里的同名 key）：

1. profile 的 `cordis.patch.yml` 里覆盖插件的 `config`
2. `$DSH_HOME/model-console/config.json`（默认 `~/.dsh/model-console/config.json`）
3. 空配置（分区为空，不会启动/停止任何东西）

完整样例见 [`examples/config.example.json`](examples/config.example.json)。

### `services.<id>`

| 字段 | 说明 |
|---|---|
| `label` | 显示名（默认用 id） |
| `probe` | **必填**，http(s) URL；任意 2xx–4xx 应答都算服务在线（例如 llama.cpp 的 `/health`、ComfyUI 的 `/system_stats`） |
| `endpoint` | 面板上显示的地址（默认取 `probe` 的 host） |
| `start` / `stop` | **必填**，启动/停止命令：字符串，或 `{ command, args?, cwd?, shell?, hidden? }`。Windows 上 `hidden` 默认 `true`，用隐藏窗口的 `Start-Process` 拉起 |
| `auto` | 是否参与自动管理（冷启动/空闲卸载）。省略时：被 `process` 模型引用的服务为 `true`；带 `queue` 的服务强制 `true` |
| `queue` | `{ url, pollMs? }` 或 URL 字符串：启用队列看门狗 |
| `readyBudgetMs` | 冷启动最长等待（默认 180000） |

### `models[]`

| 字段 | 说明 |
|---|---|
| `id` | 必填且唯一 |
| `label` | 显示名 |
| `service` | 必填，必须是已定义的 service id |
| `kind` | `process` 或 `logical`（默认 `logical`） |
| `providers` | `process` 模型对应的 DSH provider id 列表（一个或多个）；provider 带路由前缀（如 `llm-pi-ai/<provider>`）时也按最后一段匹配 |
| `note` | 面板上的小字说明 |
| `args` | `logical` 模型的任意参数对象，会原样出现在 `catalog` 对应条目里 |

也可以写顶层 `providerServices: { "<provider>": "<service>" }` 来补充或覆盖从模型派生的 provider 映射。

### 其他顶层字段

| 字段 | 默认 | 说明 |
|---|---|---|
| `idleUnloadMs` | `900000` | 空闲多久后停止服务（毫秒） |
| `adoptPollMs` | `60000` | 重探外部启动的服务的间隔 |
| `readyPollMs` | `1500` | 冷启动就绪轮询间隔 |
| `configPath` | `$DSH_HOME/model-console/config.json` | 改用别的 JSON 配置文件 |

## 安装

```sh
dsh plugin add github:hddlt/dsh-model-console
```

本地开发时在 profile 的 `package.json` 里加 `"dsh-model-console": "link:<仓库路径>"`，并把它加进 `dsh.profile.bundles`。改完配置或代码要**完全退出 DSH 再启动**才生效。

## HTTP API（挂在 dsh webserver 上）

| 路由 | 说明 |
|---|---|
| `GET /model-console/status` | 服务状态、模型开关、`catalog`、`idleUnloadMs` |
| `GET /model-console/catalog[?ensure=1]` | 逻辑模型清单（`?ensure=1` 先确保队列服务就绪）；返回 `{ catalog, queueRunning }` |
| `GET\|POST /model-console/ensure?service=<id>` | `service` 或 `model` 均可；冷启动并等就绪（JSON body 同样可用） |
| `POST /model-console/toggle` | `{ model, on }` |
| `POST /model-console/service` | `{ service, on }` |

`/model-console/status` 的每个服务带 `auto`（是否参与自动管理）、`queue`（是否队列看门狗管理）和 `idle`（`{ inflight, toolsRunning, lastUsedAt, unloadAt }`）。宿主 origin 写在 `$DSH_HOME/model-console/endpoint.json`，供本机脚本找到端口（DSH 每次启动端口是随机的）。

## 状态存在哪

- 逻辑模型开关：`$DSH_HOME/model-console/state.json`（`{"disabled": ["<model id>"]}`）
- 进程开关：不持久化，以 HTTP 探测为准
- 宿主 endpoint：`$DSH_HOME/model-console/endpoint.json`

## 注意

- 多个大模型服务同时跑可能抢显存；开关只是让它们可控，不会替你腾显存。
- 冷启动与空闲卸载的计时器活在 DSH 进程里：DSH 退出时不会替你停服务；重启后若服务还在跑，会重新给一个空闲窗口。
- ComfyUI 的卸载信号是 `/queue`：队列空才算空闲。**不在 ComfyUI 里排队的操作**（例如网页上手动加载模型、预览节点）不算使用，可能被看门狗停掉。
- `stop` 命令用 `pkill -f ...` 时请写窄一点（带模型路径或 `[x]` 自避写法），避免误杀同机其它进程。
- 插件卸载不杀已在跑的服务；要停服务回到设置页点关，或手动执行配置的停止命令。

## 测试

```sh
npm test
```

离线测试覆盖配置归一化、provider → 服务映射、模型开关与 `catalog` 生成；服务探测地址在测试里指向保留端口，不会启动真实服务。
