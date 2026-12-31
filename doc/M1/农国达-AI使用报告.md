# 有问必搭 M1 阶段 AI 使用报告（农国达）

- 日期：2026-12-29
- 对应分支：`feat/m1-core`
- 对应 PR：[#80](https://github.com/regretofice/Ask.Match/pull/80)（open；四位成员已 Approve；head `6ce5da2` CI success，新提交待评审人复核）
- 对应 Issue：#28（US-08）、#33（NFR-01）；M1 集成与 v0.1.0 收尾
- 编码依据：[SRS](../需求/SRS.md)、[第 6 课讨论决议](../需求/第6课讨论决议.md)、[#68](https://github.com/regretofice/Ask.Match/issues/68)、[接口文档](../设计/接口文档.md)、[OpenAPI](../设计/openapi-core.yaml)、[schema.sql](../设计/schema.sql)、[测试计划](../../test/测试计划.md)、[报名、名额与候补详细设计](../设计/报名名额与候补详细设计.md)

## 1. 使用的 AI 工具与范围

- 工具：DeepSeek Harness 编程助手（deepseek-flash 模型），在项目工作目录内读取仓库文档、执行命令、编辑文件、运行测试。
- 使用方式：AI 按既有设计文档实现 M1 代码与测试；**未修改 SRS、Issue 验收标准、状态机、事务规则、权限规则和物理表结构**。
- 本报告由 AI 根据本次会话记录起草；文中“人工核对”项由组长/非作者评审时补充，未把 AI 自测写成人工验收。

## 2. 主要提问与任务（摘要）

1. 阅读里程碑 1 分工图片，确认农国达的职责：建分支、补建技术 Issue、实现 #28/#33 的申请-接受/拒绝-确认状态机、确认期限、名额事务与并发锁，打通 M01–M05，补接受满员转候补、幂等审批、确认超时，与韩钰候补邀请状态对接，进行 M01–M12 总联调，推进 PR 合并、v0.1.0 Release、README 与 #68 收尾。
2. 依据现有接口文档、OpenAPI、schema.sql、详细设计与测试计划，用 Node.js 20+、CommonJS、Express + pg 实现核心报名闭环，不引入 React、TypeScript、构建链或 ORM。
3. 按测试计划编写 `node:test` 自动化验收：M01–M12、N01、N03 相关项，并记录并发耗时。
4. 补齐最小原生 HTML/JS 界面、测试身份、数据库脚本、GitHub Actions CI、运行说明。
5. 用已实现结果做 M1 总联调、PR 描述与验收证据归档。

## 3. AI 生成内容

| 内容 | 文件 | 说明 |
| --- | --- | --- |
| 工程与配置 | `code/package.json`、`code/.env.example`、`.gitignore` | Node 20+，Express 4、pg 8；无 ORM/构建链 |
| 数据库与测试身份 | `code/db/reset.js`、`code/db/seed.js`、`code/src/test-identities.js`、`code/src/auth.js` | 直接读取 `doc/设计/schema.sql`；O/A/B/X/R 虚构身份；HttpOnly 会话 Cookie，库内存摘要 |
| 报名核心 | `code/src/registration.js` | 活动行锁事务；申请/审批/确认/候补答复；锁定、确认超时、邀请超时、自动顺延；幂等与重放 |
| 活动接口 | `code/src/activities.js`、`code/src/activity-sql.js` | 发布、列表、详情、余量计算与可见字段 |
| 通知 | `code/src/notifications.js` | 业务事件唯一键、收件唯一键、收件箱分页、通知去重 |
| HTTP 层 | `code/src/app.js`、`code/src/server.js`、`code/src/errors.js`、`code/src/validators.js`、`code/src/db.js` | 统一错误格式、请求追踪、超时与可注入时钟 |
| 最小界面 | `code/public/index.html`、`code/public/app.js`、`code/public/styles.css` | 测试身份登录、发布、列表、详情、申请、审批、确认、候补答复、消息；原生实现 |
| 自动化测试 | `code/test/*.test.js`、`code/test/unit/*.test.js`、`code/test-support/helpers.js` | 36 个测试，覆盖 M01–M12、N01、N03、M07、M10、权限、输入校验、发起者自动参与、界面逻辑 |
| 浏览器走查工具 | `code/tools/browser-walkthrough.cjs`、`code/test/evidence/ui/` | 两个独立 Chrome 会话走查 M01–M05 与候补/补位，保存 15 张截图与结果 JSON |
| CI | `.github/workflows/ci.yml` | Node 20 + PostgreSQL 17 service，`npm ci`、`db:setup`、`npm test`，上传 N01 指标与测试日志 |
| 文档 | `code/readme.md`、根 `README.md`、本报告、`test/M1验收执行记录.md`、`doc/M1/角色与权限差异.md` | 运行方式、实现范围、角色差异、验收证据；未改写既有 SRS/接口/物理设计 |

## 4. AI 自测结果（非人工验收）

- 测试命令：`npm test`（`node --test --test-concurrency=1 test/`）
- 结果：**36 个测试全部通过**（M01–M12、N01、N03、M07、M10、会话/权限/字段可见性、输入校验、判定式单元测试、发起者自动参与、最小界面逻辑与页面静态资源冒烟）；Node 20.20.2 下复跑同为 36/36。
- N01（2026-12-31 本机一次运行）：200 个不同用户并发提交，容量 11（发起者自动占 1 席，公开余量 10）；成功 201 共 200 笔；**200/200 在 2 秒内返回**；P50/P95/P99/最大约 330/498/512/516 ms；随后 200 笔并发审批得到 10 笔 `ACCEPTED`、190 笔 `WAITLISTED`，10 笔并发确认后余量 0（含发起者共 11 人确认）。原始指标见 `code/test/evidence/n01-metrics.json`。
- 运行环境：Node.js v26.15.0、PostgreSQL 17.12（Windows x64，本地 PostgreSQL 使用 5432 端口）；CI 配置目标为 Node 20 + PostgreSQL 17。
- 真实浏览器走查（Chrome 159，两个独立会话）：M01–M05 与候补/补位流程通过；证据见 `code/test/evidence/ui/walkthrough-result.json` 及 15 张截图。走查中的确认超时通过把 B 的确认截止回拨到过去并触发服务端到期任务模拟，等价于测试计划的可控时钟推进。
- GitHub Actions：`6ce5da2` 的 push 与 pull_request 两次 `CI / Node 20 + PostgreSQL 17` 运行均 success（PR #80）。
- 详细证据与已知边界见 [M1 验收执行记录](../../test/M1验收执行记录.md)。

## 5. 人工修改、审核与待核对项

截至本报告起草时：

- **人工修改**：除 AI 直接生成的部分外，其他成员在 PR #80 上提交了修改：雍致鸣（CI artifact、通知跨连接重放、断网重试/跨会话一致性）、龚滢蓉（预备语句/Windows 连接池优化、UI 余量/分页/补位消息/换号隔离）、马锦浩（活动日期与分页游标校验、多会话/关闭账号测试）；韩钰已 Approve，但 PR 提交历史中暂无她作为作者的提交（需确认贡献记录）。2026-12-31 组长提出“发起者应默认参与，不应申请自己活动”，由 AI 实现为发布时自动写入 `CONFIRMED` 报名并占 1 席。
- **人工核对**：待组长/模块负责人复核本轮 `6ce5da2`（发起者自动参与、相关测试/证据/角色说明）；此前重点核对项仍为 `registration.js` 的锁顺序与重放分支、`notifications.js` 的事件业务键、`activities.js` 的余量读取与字段可见性。
- **非作者 Approve**：四位成员已在 `341b9e4` 上批准；`6ce5da2` 在批准后修改了发起者规则，虽仓库规则允许保留 Approve，仍应请评审人复核新提交后再合并；AI 未代替其他成员批准或绕过审批。
- **v0.1.0 Tag/Release**：需在 PR 获非作者批准并合并到 `main` 后，由有权限的成员在合并提交上创建。
- **测试报告口径**：M01–M12 的自动化证据为接口/数据库级执行，另有最小界面的真实浏览器走查；M10 在 M1 范围只验证站内通知与事务回滚（外部推送渠道未接入，`push_status=SKIPPED`），未把渠道受理写成设备实收。测试计划中依赖真实外部渠道/设备的 N02、N04–N08 及 M2 用例不在 M1 范围，未计为通过。

## 6. 规则遵循说明

- 未新增或改写验收标准；#68 关于锁定后未审批失效、满员候补、拒绝/超时不回队、仅报名时提示名单冲突等规则按现有设计实现。
- 申请、状态、事件、站内消息在同一本地事务提交；锁定/超时/递补到期在取得活动行锁后复核服务端时间并物化；业务拒绝时已物化的到期事实也随事务提交，避免锁点被定时器延迟。
- 未实现 M2 范围（活动变更/取消、重新确认、退出、投票、结算等）和外部推送/真实校园认证；详见 `code/readme.md` §4。
