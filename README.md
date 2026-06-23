# 独立工单与支付充值系统

这是一个可独立运行的 iframe 菜单应用，提供三个分开的页面入口。

- `/tickets` 用于工单系统
- `/payments` 用于支付充值与充值管理
- `/revenue` 用于管理员收入统计仪表盘

当前版本使用 SQLite 存储工单、回复图片、充值方案二维码与充值凭证图片，并通过 sub2api token 校验普通用户与管理员身份。

## 启动

```bash
SUB2API_BASE_URL=https://你的-sub2api后端API域名 node server.js
```

默认地址：

```text
http://127.0.0.1:8787
```

可选环境变量：

```bash
HOST=127.0.0.1
PORT=8787
SUB2API_BASE_URL=https://你的-sub2api后端API域名
PUBLIC_BASE_PATH=
SUB2API_ADMIN_API_KEY=admin_xxx_change_me
MANUAL_RECHARGE_ENABLED=true
MANUAL_RECHARGE_QR_IMAGE_MAX_BYTES=5242880
MANUAL_RECHARGE_PROOF_IMAGE_MAX_BYTES=5242880
PUSHPLUS_ENABLED=false
PUSHPLUS_TOKEN=pushplus_xxx_change_me
PUSHPLUS_TOPIC=
PUSHPLUS_CHANNEL=wechat
PUSHPLUS_TEMPLATE=markdown
```

- `SUB2API_BASE_URL` 只填写 sub2api 后端 API 根地址，不要填写本工单系统域名
- `PUBLIC_BASE_PATH` 默认为空字符串，表示传统根路径部署，页面入口继续使用 `/tickets`、`/payments`、`/revenue`
- 如果你要把工单系统挂在 `https://api.zipimg.cn/ticket-system` 这类单前缀路径下，必须设置 `PUBLIC_BASE_PATH=/ticket-system`
- `SUB2API_ADMIN_API_KEY` 只供后端调用 sub2api 管理接口，必须使用占位值替换为你自己的真实值，不能暴露到浏览器
- `MANUAL_RECHARGE_ENABLED=true` 表示启用固定面额二维码充值能力
- `MANUAL_RECHARGE_QR_IMAGE_MAX_BYTES` 用于限制管理员上传的收款二维码图片大小
- `MANUAL_RECHARGE_PROOF_IMAGE_MAX_BYTES` 用于限制用户上传的支付凭证图片大小
- `PUSHPLUS_ENABLED=true` 后，用户在 `/payments` 页面提交支付凭证并把订单状态写成 `submitted` 时，会异步调用 PushPlus 的 `/send` 接口通知审核人
- `PUSHPLUS_TOKEN` 必须替换成你自己的 PushPlus token；如果留空，即使 `PUSHPLUS_ENABLED=true`，系统也会直接跳过通知，不会阻塞用户提交凭证
- `PUSHPLUS_TOPIC` 默认留空，表示一对一推送给 token 所属账号自己；只有你明确配置 topic 时，才会按 PushPlus 主题组投递
- `PUSHPLUS_CHANNEL` 当前默认 `wechat`，可选值以 PushPlus 支持的通道为准；填错时后端会回退到 `wechat`
- `PUSHPLUS_TEMPLATE` 当前默认 `markdown`，可选值以 PushPlus 支持的模板为准；填错时后端会回退到 `markdown`

## Lucky 单前缀部署

推荐把 sub2api 主站和工单系统都挂在 `https://api.zipimg.cn` 这一套域名下，然后给工单系统单独保留 `/ticket-system` 前缀。

推荐环境变量示例：

```bash
SUB2API_BASE_URL=https://api.zipimg.cn
PUBLIC_BASE_PATH=/ticket-system
SUB2API_ADMIN_API_KEY=admin_xxx_change_me
PUSHPLUS_ENABLED=false
PUSHPLUS_TOKEN=pushplus_xxx_change_me
PUSHPLUS_TOPIC=
PUSHPLUS_CHANNEL=wechat
PUSHPLUS_TEMPLATE=markdown
```

- `SUB2API_BASE_URL` 仍然是 `https://api.zipimg.cn`，它指向 Sub2API 自身，不能改成 Lucky 给工单系统做的反向代理地址
- `PUBLIC_BASE_PATH=/ticket-system` 后，Node 应用收到的上游请求路径也必须还是 `/ticket-system/...`，例如 `/ticket-system/tickets`、`/ticket-system/api/session`
- Lucky 的推荐规则是把 `https://api.zipimg.cn/ticket-system/*` 转发到工单系统服务，同时保留上游请求里的 `/ticket-system` 前缀，不要在 Lucky 上剥掉这一段
- 如果 Lucky 当前会剥离前缀，推荐做法是先关闭剥离，再使用上面的单前缀规则
- 只有在你确认公网浏览器实际请求仍然全部保持在 `/ticket-system` 下时，才可以考虑保留 Lucky 的剥离行为并把 `PUBLIC_BASE_PATH` 留空，作为传统根路径兼容模式

Sub2API 后台菜单 URL 需要按下面三个值填写：

```text
/ticket-system/tickets
/ticket-system/payments
/ticket-system/revenue
```

## Docker Compose 部署

前置条件：

- 已安装 Docker Engine
- 已安装 Docker Compose v2，可通过 `docker compose version` 验证

首次部署：

```bash
cp .env.example .env
```

编辑 `.env`，把占位值替换为真实配置：

```bash
SUB2API_BASE_URL=https://你的-sub2api后端API域名
PUBLIC_BASE_PATH=
SUB2API_ADMIN_API_KEY=admin_xxx_change_me
MANUAL_RECHARGE_ENABLED=true
MANUAL_RECHARGE_QR_IMAGE_MAX_BYTES=5242880
MANUAL_RECHARGE_PROOF_IMAGE_MAX_BYTES=5242880
PUSHPLUS_ENABLED=false
PUSHPLUS_TOKEN=pushplus_xxx_change_me
PUSHPLUS_TOPIC=
PUSHPLUS_CHANNEL=wechat
PUSHPLUS_TEMPLATE=markdown
PORT=8787
```

不要把 `SUB2API_BASE_URL` 填成工单系统自己的访问域名或反代入口。这个变量只用于后端校验 token，会请求 `${SUB2API_BASE_URL}/api/v1/auth/me`。如果把它填成工单系统入口，例如工单系统本身的 `https://工单域名/`，认证请求会反代回工单系统自身并形成 `/api/v1/auth/me` 回环，页面会一直无法加载或最终显示连接失败。

如果你通过 Lucky 把工单系统发布到 `https://api.zipimg.cn/ticket-system`，请把 `.env` 改成下面这样：

```bash
SUB2API_BASE_URL=https://api.zipimg.cn
PUBLIC_BASE_PATH=/ticket-system
SUB2API_ADMIN_API_KEY=admin_xxx_change_me
MANUAL_RECHARGE_ENABLED=true
MANUAL_RECHARGE_QR_IMAGE_MAX_BYTES=5242880
MANUAL_RECHARGE_PROOF_IMAGE_MAX_BYTES=5242880
PUSHPLUS_ENABLED=false
PUSHPLUS_TOKEN=pushplus_xxx_change_me
PUSHPLUS_TOPIC=
PUSHPLUS_CHANNEL=wechat
PUSHPLUS_TEMPLATE=markdown
PORT=8787
```

此时 Lucky 的推荐转发规则是接收 `https://api.zipimg.cn/ticket-system/*`，转发到工单系统服务时继续把 `/ticket-system/*` 原样带给 Node。不要一边设置 `PUBLIC_BASE_PATH=/ticket-system`，一边又让 Lucky 先把 `/ticket-system` 剥掉。

如果要启用充值审核流，还要确认 `SUB2API_ADMIN_API_KEY` 已配置，否则管理员在 `/payments` 页面只能看到失败提示，无法完成 `approve` 或 `retry`。管理员收入统计仪表盘位于 `/revenue`，只有管理员会请求收入统计接口。

创建宿主机数据目录后启动：

```bash
mkdir -p data
docker compose up -d --build
```

如果启动后日志提示无法写入 SQLite，请确认宿主机 `./data` 目录允许容器写入。单机部署通常可执行：

```bash
chmod 755 data
```

如仍然遇到权限问题，请按服务器的 Docker 运行用户调整 `data` 目录所有者或权限后再启动。

启动后访问：

```text
http://服务器IP:8787
```

`/` 页面可作为部署连通性冒烟检查，并保持与工单页兼容。正式接入 iframe 时，工单入口请使用 `/tickets`，支付充值入口请使用 `/payments`，管理员收入统计入口请使用 `/revenue`。工单 API、充值 API、收入统计 API 与管理员能力都需要由 sub2api iframe 传入真实 token；后端会使用该 token 请求 `${SUB2API_BASE_URL}/api/v1/auth/me` 校验身份。

如果采用 Lucky 单前缀部署，iframe 正式入口要改成 `/ticket-system/tickets`、`/ticket-system/payments`、`/ticket-system/revenue`。根路径 `/tickets`、`/payments`、`/revenue` 仍然保留给默认空 `PUBLIC_BASE_PATH` 的传统部署模式。

查看运行日志：

```bash
docker compose logs -f ticket-system
```

停止服务：

```bash
docker compose down
```

升级或重新构建镜像：

```bash
docker compose down
docker compose up -d --build
```

SQLite 数据挂载在宿主机 `./data` 目录。备份时至少保留以下文件：

```bash
cp -a data/tickets.sqlite* /你的备份目录/
```

如需从旧版 JSON 导入，请在第一次启动容器前把旧的 `data/tickets.json` 放到宿主机 `./data` 目录中，并确保 SQLite 为空。应用只会在首次建库且 SQLite 为空时导入该文件。

## 数据存储

数据保存在 SQLite 文件：

```text
data/tickets.sqlite
```

首次启动时会自动建表。如果旧版 `data/tickets.json` 存在且 SQLite 为空，会自动导入旧工单。

回复图片也保存在同一个 SQLite 数据库中，使用 BLOB 存储二进制内容。图片仅支持在回复时上传，不支持在创建新工单时上传。

支持格式：`JPEG`、`PNG`、`WebP`、`GIF`。每条回复最多 5 张图片，每张最大 10 MiB。

数据库备份会包含尚未过期的图片二进制内容，因此启用图片回复后，SQLite 文件增长会更快。

手动充值的二维码图片与用户支付凭证图片同样以 SQLite BLOB 保存。也就是说，启用固定面额二维码充值后，`data/tickets.sqlite*` 备份不只是工单数据，还会包含二维码与支付凭证二进制内容。做脱机备份、迁移或工单导出时，要把这部分体积和敏感性一起考虑进去。

图片内容会在 10 天后清理，只删除二进制内容，保留消息和图片元数据。图片过期后，界面会显示 `图片已过期`。

## 接入 sub2api

在 sub2api 后台进入：

```text
系统设置 -> 自定义菜单页面 -> 添加菜单项
```

这是三个分开的 iframe 页面，不要把支付充值或收入统计继续指向 `/`。

如果你的工单系统通过 Lucky 挂在 `https://api.zipimg.cn/ticket-system`，下面所有 `页面 URL` 都要带上 `/ticket-system` 前缀，并保持 `SUB2API_BASE_URL=https://api.zipimg.cn` 不变。

普通用户菜单建议：

```text
菜单名称：工单系统
页面 URL：https://你的工单系统域名/ticket-system/tickets
可见角色：普通用户
```

```text
菜单名称：支付充值
页面 URL：https://你的工单系统域名/ticket-system/payments
可见角色：普通用户
```

如果你的后台更偏运营文案，也可以把第二个普通用户菜单名称写成 `充值中心`，页面 URL 仍然必须是 `https://你的工单系统域名/ticket-system/payments`。

管理员菜单建议：

```text
菜单名称：工单管理
页面 URL：https://你的工单系统域名/ticket-system/tickets
可见角色：管理员
```

```text
菜单名称：充值管理
页面 URL：https://你的工单系统域名/ticket-system/payments
可见角色：管理员
```

```text
菜单名称：收入统计
页面 URL：https://你的工单系统域名/ticket-system/revenue
可见角色：管理员
```

如果你没有使用 Lucky 单前缀，而是传统根路径部署，上面的 `页面 URL` 可以继续写成 `https://你的工单系统域名/tickets`、`https://你的工单系统域名/payments`、`https://你的工单系统域名/revenue`，对应默认空 `PUBLIC_BASE_PATH`。

sub2api 会在 iframe URL 上附带 `token`，工单系统后端会用这个 token 请求：

```text
${SUB2API_BASE_URL}/api/v1/auth/me
```

只有 sub2api 返回 `role: "admin"` 的用户才能进入管理员工作台。

## 页面职责

### `/tickets`

- 普通用户看到 `工单系统`，可以新建工单、查看自己的工单、继续回复、上传回复图片
- 管理员看到 `工单管理`，可以筛选、搜索、分页、回复、变更状态、删除工单
- 这个页面不承载二维码充值、支付凭证提交、充值审核或二维码方案维护

### `/payments`

- 普通用户看到 `支付充值` 或 `充值中心`，只能选择固定面额方案、查看收款二维码、上传付款截图凭证
- 管理员看到 `充值管理`，负责维护固定面额二维码方案、审核用户提交的支付凭证、approve、reject、retry
- 这个页面不承载工单列表、工单详情、回复输入框或工单状态管理

### `/revenue`

- 管理员看到 `收入统计`，用于查看收入总览、货币维度、收入管道、收入趋势、Top 套餐与 Top 用户
- 收入统计口径是用户付款金额，只统计状态为 `credited` 的订单，并按 `credited_at` 到账时间进入筛选范围
- 用户付款金额/币种来自订单收款侧，例如 `payment_amount=1`、`payment_currency=CNY`；实际到账金额/币种来自发放侧，例如 `credit_amount=10`、`credit_currency=USD`
- 收入仪表盘展示用户付款收入：用户付 1 CNY，实际到账 10 USD 时，收入统计记为 1 CNY，而不是 10 USD
- 收入总额始终按 `currency` 分组展示，不把 CNY、USD、EUR 等不同币种合并为一个总数
- 普通用户或非管理员进入时只看到无权限提示，不会请求 `/api/admin/revenue/stats`

## 充值流程说明

### 固定面额二维码方案

- 管理员先在 `/payments` 页面创建固定面额方案，例如 20、50、100 这类固定档位
- 每个方案都要上传对应的二维码图片，用户下单后看到的是该方案快照，不是自由输入金额
- 固定面额方案的面额与币种代表用户付款金额/币种；审核发放到 sub2api 的实际到账金额/币种可以不同，不做跨币种换算
- 如需停用某个收款码，可以在管理员页面禁用该方案，历史订单仍保留原始快照

### 用户支付凭证要求

- 用户必须先选择一个固定面额方案，再创建充值订单
- 用户提交凭证时只上传一张付款截图；系统会自动生成交易流水（自动生成交易流水 / system-generated transaction reference）
- 运维文档、演示环境、截图示例都只放占位图，不要放生产收款码、生产支付账号或生产订单号
- 如果用户没有上传付款截图，前端会阻止提交

## PushPlus 通知说明

### 启用步骤

1. 先在 PushPlus 后台拿到自己的 token，确认账号已完成 PushPlus 要求的可用性校验。
2. 在 `.env` 或部署环境里设置 `PUSHPLUS_ENABLED=true`。
3. 把 `PUSHPLUS_TOKEN` 替换成真实 token，其他变量按需保留默认值或覆盖。
4. 重启服务。

最小可用示例：

```bash
PUSHPLUS_ENABLED=true
PUSHPLUS_TOKEN=pushplus_xxx_change_me
PUSHPLUS_CHANNEL=wechat
PUSHPLUS_TEMPLATE=markdown
```

如果你要把通知发到 PushPlus 主题组，而不是默认发给 token 所属账号自己，再额外配置：

```bash
PUSHPLUS_TOPIC=你的_topic_id
```

### 当前触发时机

- 只有用户在 `/payments` 页面成功提交支付凭证，订单状态真正进入 `submitted` 后，后端才会发送一次 PushPlus 通知
- 创建订单、重复提交凭证、无效图片、跨用户越权访问、管理员 approve、reject、retry，都不会触发新的 PushPlus 提交通知
- 通知内容会带上订单 ID、用户 ID、用户名、套餐、付款金额、支付流水号，以及管理员审核入口
- 审核入口使用站内 review link，例如根路径部署时通常是 `/payments`，单前缀部署时通常是 `/ticket-system/payments`
- 这个 review link 不会自动拼接 iframe token，也不会把管理员 token 放进 PushPlus 文本里

### 投递方式

- 默认行为是调用 PushPlus `/send`，不传 `topic`、也不传 `to`，所以是 token 归属账号的一对一自收通知
- 只有配置了 `PUSHPLUS_TOPIC` 时，请求体才会附带 `topic`，用于主题组投递
- 当前实现固定发送 `title`、`content`、`channel`、`template`，没有额外做用户维度路由

### 成功与失败语义

- 只有 PushPlus 返回业务码 `code = 200` 时，系统才把这次调用视为已被 PushPlus 接收
- 常见失败码包括 `900`、`903`、`905`
- `900` 可理解为账号或频率受限，常见于当天或分钟级额度打满
- `903` 表示 token 无效或填写错误
- `905` 表示账号未完成 PushPlus 要求的校验，当前账号不能正常发送
- PushPlus 常见限制是每天最多 200 条、每分钟最多 5 条，超限后通常会落到 `900` 一类失败
- 当前服务不会因为 PushPlus 失败而回滚用户的 `submitted` 状态，也不会把失败结果返回给用户页面
- 当前服务也不会因为 `900` 或限流自动暂停、退避、补发、排队，运维需要自己观察日志并处理额度或账号状态

### 空值与异常处理

- `PUSHPLUS_ENABLED=false` 时，系统直接跳过通知
- `PUSHPLUS_ENABLED=true` 但 `PUSHPLUS_TOKEN` 为空时，系统同样跳过通知，用户提交凭证仍然成功
- 如果 PushPlus 返回非 200 业务码、HTTP 错误、网络异常、JSON 异常，后端只记警告日志，不阻塞支付凭证提交流程
- 日志会尽量做 token 脱敏，不把 `PUSHPLUS_TOKEN` 原样写进返回体或警告信息

### 管理员审核动作

- `approve` 用于确认收款并触发 Sub2API 余额发放
- `reject` 必须填写非空原因，便于用户看到明确驳回说明
- `retry` 只用于处理已经进入 `credit_failed` 的订单，适合 Sub2API 短暂失败后重新补发

### 幂等与冲突说明

- 后端会为充值发放调用维护幂等语义，避免同一笔订单被重复充值
- 如果管理员重复 approve，系统会优先返回已有处理结果，而不是重复向 sub2api 发余额
- 如果 sub2api 返回冲突或已处理状态，管理员应先核对订单是否已经 credited，再决定是否继续 retry

## 故障排查

### 缺少 `SUB2API_ADMIN_API_KEY`

- 现象：管理员在 `/payments` 页面执行 approve 或 retry 时失败
- 处理：确认 `.env` 或部署环境已配置 `SUB2API_ADMIN_API_KEY`，然后重启服务

### 用户 ID 不是数字

- 现象：用户能打开页面，但创建充值订单时报错，或管理员审核时无法发放余额
- 处理：当前充值流程依赖可解析的数值型 `user_id`。请检查 sub2api 返回的用户标识，确认不是空值或非数字字符串

### Sub2API 发放失败

- 现象：订单进入 `credit_failed`，管理员能看到失败信息
- 处理：先确认 `SUB2API_BASE_URL`、`SUB2API_ADMIN_API_KEY`、sub2api 管理接口可用性，再在 `/payments` 页面执行 retry

### 幂等冲突或重复处理告警

- 现象：管理员 approve 后看到冲突提示，或怀疑重复发放
- 处理：先核对该订单当前状态、审核时间线和 sub2api 余额变化。确认已经 credited 时，不要再次手动创建新订单

## 功能

- 用户提交文本工单、查看自己的工单、继续回复
- 用户可在回复中上传图片，支持 `JPEG/PNG/WebP/GIF`，每条回复最多 5 张，每张最大 10 MiB
- 管理员查看全部工单、筛选、搜索、分页
- 管理员查看统计卡片、用户信息、消息记录、处理时间线
- 管理员回复工单、标记待处理、标记已回复、关闭工单
- 工单创建、回复、状态更新、删除后会通过已认证的 SSE 实时通知页面刷新；连接中断时浏览器会自动重连
- 用户在 `/payments` 页面选择固定面额二维码方案、上传单张付款截图凭证、查看充值历史状态；交易流水由系统自动生成
- 管理员在 `/payments` 页面维护二维码方案、审核支付凭证、approve、reject、retry `credit_failed` 订单
- 管理员在 `/revenue` 页面查看用户付款口径的 credited-only 收入统计，所有总额按付款货币分组展示
- 暗黑模式图标切换
- 工单详情 `+/-` 折叠，折叠后只保留标题栏

## 验证

语法检查：

```bash
node --check server.js
node --check test/server.test.js
node --check src/ticketServer.js
node --check src/ticketStore.js
node --check src/sub2apiAdminClient.js
node --check public/shared.js
node --check public/tickets.js
node --check public/payments.js
node --check public/revenue.js
node --check .omo/qa/two-page-ticket-flow.mjs
node --check .omo/qa/two-page-payment-flow.mjs
node --check .omo/qa/revenue-stats-page.mjs
```

回归测试：

```bash
npm test
```

两页浏览器 QA：

```bash
node .omo/qa/two-page-ticket-flow.mjs --role user --base-path /tickets --screenshot /home/breeze/sub2api-dev/.omo/evidence/todo6-two-page-ticket-payment-split-user-ticket-doc-qa.png
node .omo/qa/two-page-ticket-flow.mjs --role admin --base-path /tickets --screenshot /home/breeze/sub2api-dev/.omo/evidence/todo6-two-page-ticket-payment-split-operator-ticket-doc-qa.png
node .omo/qa/two-page-payment-flow.mjs --role user --base-path /payments --action submit-proof --screenshot /home/breeze/sub2api-dev/.omo/evidence/todo6-two-page-ticket-payment-split-user-payment-doc-qa.png
node .omo/qa/two-page-payment-flow.mjs --role admin --base-path /payments --action approve-reject-retry --screenshot /home/breeze/sub2api-dev/.omo/evidence/todo6-two-page-ticket-payment-split-operator-payment-doc-qa.png
node .omo/qa/revenue-stats-page.mjs --role admin --viewport 1280x900 --screenshot /home/breeze/sub2api-dev/.omo/evidence/task-9-revenue-admin.png
node .omo/qa/revenue-stats-page.mjs --role user --viewport 375x812 --screenshot /home/breeze/sub2api-dev/.omo/evidence/task-9-revenue-user-denied.png
```
