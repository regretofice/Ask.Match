# 有问必搭 M1 实现说明

M1 里程碑：**核心报名闭环（US-08）**，并覆盖 US-09 候补、US-10 补位，以及 NFR-01～03 在 M1 范围内的验收。

实现依据（编码期间未修改验收标准、状态机、事务与权限规则）：

- [SRS](../doc/需求/SRS.md)、[第 6 课讨论决议](../doc/需求/第6课讨论决议.md)、[#68 变更单](https://github.com/regretofice/Ask.Match/issues/68)
- [接口文档](../doc/设计/接口文档.md)、[核心 OpenAPI](../doc/设计/openapi-core.yaml)
- [报名名额与候补详细设计](../doc/设计/报名名额与候补详细设计.md)、[数据库设计](../doc/设计/数据库设计.md)、[schema.sql](../doc/设计/schema.sql)
- [测试计划](../test/测试计划.md)

## 1. 技术栈与目录

- Node.js 20+，CommonJS，后端 Express + `pg` 驱动，不引入 ORM、TypeScript、构建链或前端框架。
- PostgreSQL 17，唯一建表来源是 [doc/设计/schema.sql](../doc/设计/schema.sql)；`db/reset.js` 只负责在测试/开发库重建 `askmatch` schema，不维护第二份表结构。
- 前端是 `public/` 下的原生 HTML / CSS / JS，由 Express 直接托管。
- 测试使用 Node 内置 `node:test`，CI 使用 GitHub Actions（PostgreSQL 17 service）。

```text
code/
  src/
    server.js         常驻进程入口；加载可选 .env，启动到期任务定时器
    app.js            Express 组装、路由、统一错误处理
    config.js         环境配置
    db.js             pg Pool 与事务封装（READ COMMITTED，连接 search_path=askmatch）
    auth.js           会话签发/校验/撤销、测试身份登录、Cookie
    identity-seeds.js O/A/B/X/R 测试身份与资料种子
    activities.js     发布、列表、详情
    registration.js   报名、审批、确认、补位答复；活动行锁事务；锁定/超时/递补到期物化
    notifications.js  业务事件、站内消息写入去重与收件箱查询
    activity-sql.js   余量、可见昵称的 SQL 表达式
    clock.js          系统时钟与可推进的测试时钟
    errors.js         统一错误模型与 HTTP 响应
    validators.js     请求字段、时间、分页游标校验
  db/reset.js         重建 askmatch schema（禁止 production）
  db/seed.js          写入测试身份
  public/             最小界面：测试身份登录、发布、列表、详情、申请、审批、确认、候补答复、消息
  test/               node:test 验收与单元测试、执行证据
  test-support/       测试 helper（放在 test/ 之外，避免被测试运行器当作空测试文件）
  .env.example        环境变量样例
```

## 2. 本地运行

前置条件：Node.js 20+、PostgreSQL 17，已创建空数据库（示例库名 `askmatch`）。

```powershell
# 1. 安装依赖
cd code
npm install

# 2. 指向本地 PostgreSQL（示例端口按实际修改）
$env:DATABASE_URL = 'postgres://postgres:postgres@127.0.0.1:5432/askmatch'
$env:NODE_ENV = 'development'
$env:M1_TEST_IDENTITY = 'true'

# 3. 按 schema.sql 建 schema 并写入 O/A/B/X/R 测试身份（会重建 askmatch schema）
npm run db:setup

# 4. 启动（默认 http://127.0.0.1:3000）
npm start
```

也可以复制 `code/.env.example` 为 `code/.env`，`src/server.js` 会读取它（不覆盖已存在的进程环境变量）。`npm start` 默认每 15 秒执行一次到期检查，并按 7 天滑动过期校验会话 Cookie。

### 浏览器走查 M01–M05

1. 打开 `http://127.0.0.1:3000`，用测试身份 **O（发起者）** 登录。
2. 在“发布活动”表单发布一个指定时间活动，自动打开详情。
3. 退出并改用 **A（参与者）** 登录；在活动列表打开同一活动，点击“申请加入”。状态显示“已提交（尚未确认，请勿按已确认安排行程）”，余量不变。
4. 再切回 **O**，在详情下方“申请与候补队列”对该报名点击“接受”。A 的“我的消息”出现接受通知，含确认截止时间；余量减一。
5. 切回 **A**，在详情中点击“确认参加”，状态变为“已确认”，进入名单，余量保持减一后的值；A、O 重新登录后状态一致，报名编号不变。
6. 候补/补位：把容量占满后，下一用户申请会收到“名额已满”的提示，再点击“加入候补”。当已接受者确认超时、名额释放时，队首用户的“我的消息”收到补位邀请，详情出现“确认补位 / 放弃补位”。

测试身份固定为 O（发起者）、A、B、X（普通参与者）、R（运营）。`POST /auth/test-login`、`GET /auth/test-identities`、`POST /auth/logout`、`POST /internal/jobs/run` 是 M1 演示/测试辅助入口；`M1_TEST_IDENTITY=false` 时测试登录、身份列表和手动到期任务入口均返回 404。

### 自动化测试

```powershell
# 同一 DATABASE_URL 环境变量下（测试会反复重建 askmatch schema，仅用于测试库）
cd code
npm test
```

- `test/m1-main-flow.test.js`：M01–M05、M08、N03（重试、并发重复提交、首次回滚后重试）
- `test/m1-activities.test.js`：M01 发布/查询校验、闰日、5 分钟锁定边界、翻页、发起者自动加入确认名单并占席
- `test/m1-boundaries.test.js`：M06、M09、M11、M12（并发最后一席、确认超时、锁定、补位拒绝/超时/顺延）
- `test/m1-permissions.test.js`：M07、会话失效、安排版本、字段可见性、输入校验
- `test/m1-notifications.test.js`：M10（通知事件重放去重、事务回滚、收件箱分页）
- `test/m1-concurrency.test.js`：N01（200 人并发申请，记录逐笔耗时；并发审批与确认）
- `test/test-identity-disabled.test.js`：测试身份隔离
- `test/ui-smoke.test.js`：最小界面静态资源、分页/换号隔离/断网重试/余量显示的页面逻辑
- `test/unit/registration-rules.test.js`：锁定时刻与确认截止判定式

执行结果见 [M1 验收执行记录](../test/M1验收执行记录.md)，本机 N01 指标见 [test/evidence/n01-metrics.json](test/evidence/n01-metrics.json)。CI 在 [.github/workflows/ci.yml](../.github/workflows/ci.yml) 中启动 PostgreSQL 17、执行 `npm ci` → `npm run db:setup` → `npm test`。

### 浏览器走查工具

`npm test` 只跑接口/数据库/静态资源冒烟；真实浏览器走查另用：

```powershell
$env:DATABASE_URL = 'postgres://postgres:postgres@127.0.0.1:5432/askmatch'
node tools/browser-walkthrough.cjs
```

- 需要本机 Chrome 或 Edge；可用 `CHROME_PATH` 指定，`UI_PORT` 可改默认 3210。
- 脚本会**重建测试库的 `askmatch` schema**、写入 O/A/B/X/R，并启动自己的 M1 服务与两个独立 Chrome 会话。
- 走查内容：O 发布 → A 申请 → O 接受 → A 收到通知并确认 → 双方重新登录回查；再让 B 接受后确认超时、X 确认占满、R 加入候补并收到补位邀请后确认。截图与结果写入 `test/evidence/ui/`。
- 本机结果见 [walkthrough-result.json](test/evidence/ui/walkthrough-result.json)；该工具不在 CI 中自动执行。

## 3. M1 接口实现范围

| 能力 | 接口 / 位置 | 说明 |
| --- | --- | --- |
| 发布指定时间活动 | `POST /activities` | 必填 `type/startAt/location/capacity/feeMode`；开始时间必须晚于服务端当前时间；距开场不超过 5 分钟直接锁定 |
| 活动列表 | `GET /activities` | 可见范围：`SCHEDULED` 且未下架；支持 `type/startFrom/startTo/location/feeMode/cursor/limit` |
| 活动详情 | `GET /activities/:activityId` | 返回活动、发起者/已确认参与者可见资料、本人报名 `myApplication`；已取消活动仍可回查 |
| 发起者申请列表 | `GET /activities/:activityId/applications` | 仅本活动发起者；可按状态筛选；锁定时未审批报名已转 `EXPIRED`，不在 `SUBMITTED` 列表 |
| 提交报名/加入候补 | `POST /activities/:activityId/applications` | 先查原报名（200 返回最新状态）；首次创建返回 201；满员 `APPLY` 返回 `409 CONFLICT / NO_SLOTS`，本人选择 `JOIN_WAITLIST` 才入队 |
| 审批 | `POST /applications/:applicationId/decision` | 仅发起者；事务内先锁活动行；接受有余位 → `ACCEPTED` 并预留；已满未锁定 → `WAITLISTED`；重复同一决定返回原报名当前结果 |
| 本人确认 | `POST /applications/:applicationId/confirm` | 仅申请人；校验取消、安排版本、锁定、确认截止；沿用预留席；重复确认幂等 |
| 候补答复 | `POST /applications/:applicationId/waitlist-response` | 核对 `offerId`、安排版本、锁定、邀请期限、余量；首次拒绝 `WAITLIST_ENDED`；同答复重放返回已有结果；旧邀请失效返回 `409 CONFLICT / OFFER_EXPIRED` |
| 最小站内通知 | `GET /notifications` | 仅当前会话收件箱；业务事件与收件按唯一键去重；返回通知类型、摘要、关联对象、截止时间与渠道状态 |
| 到期处理 | 后台定时 + 写入口内物化 + `POST /internal/jobs/run`（仅测试/演示） | 锁定、确认超时释放、补位邀请超时顺延；业务请求即使因锁定/超时返回 409，已物化的到期事实也会提交并只通知一次 |

### 关键规则落点

- **名额事务**：所有影响名额的写入口先 `SELECT ... FROM activity ... FOR UPDATE`，再按主键锁报名/邀请；使用 READ COMMITTED，锁后按服务端当前时间重新判断。`ACCEPTED/CONFIRMED/PENDING_RECONFIRMATION` 各占一席；锁定后按 `was_confirmed_at_lock` 固化余量。
- **发起者自动参与**：发布活动时在同一事务内为发起者写入一条 `CONFIRMED` 报名；发起者无需申请自己发起的活动，重复申请复用原记录。**容量包含发起者**，发布后初始余量为 `capacity - 1`；发起者出现在 `confirmedParticipants`、`myApplication` 和发起者的申请/候补队列中。距离开场不足 5 分钟发布时直接写入锁定快照标记，余量仍为 `capacity - 1`。
- **确认期限**：`min(提交时刻 + 活动配置时限, 开场前 5 分钟)`；提交时刻严格晚于“开场前 1 小时”时再与 `提交时刻 + 30 分钟`取较早者。审批不重置期限。默认 1440 分钟，数据库列约束 30–10080 分钟。
- **锁定**：到达 `starts_at - 5 分钟` 即锁定，不依赖定时器是否先运行。`SUBMITTED/ACCEPTED/PENDING_RECONFIRMATION/WAITLISTED/WAITLIST_OFFERED` 统一转 `EXPIRED / ROSTER_LOCKED`，通知申请人及发起者，关闭 `OPEN` 邀请，不再顺延。`CONFIRMED` 记录 `was_confirmed_at_lock=true`。
- **候补**：未锁定且满员时开放候补，仅本人选择 `JOIN_WAITLIST` 才建档；候补顺序为 `waitlisted_at, application_id`；有空位时按队首发邀请，不占席；邀请默认答复窗口 30 分钟（`OFFER_WINDOW_MINUTES`），截止不晚于锁定时刻；拒绝/超时均转 `WAITLIST_ENDED`，邀请分别记 `DECLINED/EXPIRED`，不记失约，仍满足条件才顺延下一位。
- **幂等与回滚**：新申请通知业务键为报名编号；接受/拒绝通知分别按报名与该次决定；补位邀请按邀请编号；锁定失效按报名与锁定事件。报名、状态、事件、站内消息同事务提交，事务失败全部回滚。重试的 `requestId` 不参与去重。
- **权限与字段**：无会话 401；资源不存在/不可见 404；可见但非发起者/非本人 403；会话失效（注销、到期、账号关闭）401。返回字段仅包含 `VisibleUser {userId,nickname,noShowCount}`，不返回联系方式、学号、密码或推送凭据；`rosterConflict` 仅在首次报名 201 命中本人屏蔽时出现。
- **M1 角色边界**：发起者不是独立账号角色。任何已登录用户都可发布活动并成为该活动的发起者；同一用户可在不同活动中分别是发起者或参与者。发起者额外拥有本活动的申请/候补队列查看和接受/拒绝权限；参与者只能提交自己的报名、确认自己的报名、答复自己的补位邀请、读自己的收件箱；运营管理员 R 在 M1 只有 `isOperator` 标记/页面角色标签，尚无运营后台、举报处置、跨用户资料或消息查看接口。
- **测试身份**：账号、资料与种子固定为虚构数据；`M1_TEST_IDENTITY` 默认在非 production 环境开启，production 默认关闭；关闭后测试登录与身份列表返回 404，业务接口仍要求有效服务端会话 Cookie。

## 4. M1 边界与后续（M2 及以后）

- M1 **不实现**：活动改期/改地点、取消活动、重新确认、主动退出、活动时间投票、真实校园 SSO、平台密码注册/登录/找回、外部推送渠道、举报、运营后台、结算与失约投票。这些属于 M2 或后续里程碑，接口文档与测试计划中对应章节保留为设计依据。
- 因此 `ACTIVITY_CANCELLED`、`STALE_VERSION`、`PENDING_RECONFIRMATION` 等已在状态机/错误处理中按契约处理，但 M1 没有提供产生活动取消或安排变更的写入接口。
- 最小站内通知不接外部推送，`push_status` 初始为 `SKIPPED`（无推送授权），不产生 `push_attempt`；M10 在 M1 验证的是站内消息唯一、事件重放幂等与事务回滚一致性。
- `code/db/reset.js` 会删除并重建 `askmatch` schema，仅用于测试/开发库，production 下直接拒绝执行。
- 表单写操作未加入完整 CSRF 令牌流程（M1 以测试身份和同源最小界面验收）；正式账户与运营安全见 NFR-02 详细设计，接入真实认证前必须补齐。

AI 使用过程与证据见 [农国达 M1 阶段 AI 使用报告](../doc/M1/农国达-AI使用报告.md) 与 PR 描述。
