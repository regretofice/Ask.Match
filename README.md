# 有问必搭 · Ask.Match

![三位同学在校园羽毛球场迎来第四位队友](doc/assets/askmatch-cover.webp)

**面向同济大学在校学生的校园活动组队工具** · 软件工程课程设计项目

## 项目简介

周五晚上想打羽毛球，问了一圈熟人，双打还差一个人。有问必搭让你发出招募、查看申请，并确认最后谁会到场。自习、桌游和聚餐等需要凑人的校园活动也适用。

我们在访谈中发现，同学对「已经约好」的理解各不相同。有人把参与讨论当作答应，有人会再确认时间和地点。有问必搭用明确的报名状态帮助发起者和参与者看清进度，尤其是计划临时变动的时候。[学生访谈归纳](doc/调研报告/有问必搭_调研回答整理.md#跨回答归纳)

## 一次活动怎么约成

1. **发布与发现。** 发起者可指定时间，或在发布时一次给出所有候选时间供参与者投票。M1 先走指定时间发布。同学可以浏览招募并申请加入。
2. **审批与确认。** 申请显示为「已提交」。发起者接受后显示「已接受」，申请者亲自确认参加后显示「已确认」。
3. **变更与退出。** 锁定前调整时间或地点，平台通知受影响的同学重新确认或退出。开场前 5 分钟锁定名单，此后如需调整，只能在开场前取消原活动再发布。

需求还涵盖校园身份验证、满员候补、活动提醒、个人资料可见设置以及举报处理。身份验证计划接入同济统一身份认证，日常登录使用平台账号。

## 当前进度

**M1 已交付：** [v0.1.0 已发布](https://github.com/regretofice/Ask.Match/releases/tag/v0.1.0)，[PR #80](https://github.com/regretofice/Ask.Match/pull/80) 已合并到 `main`（合并提交 `80c41a9`），合并后的 `main` CI 通过，[Milestone 1](https://github.com/regretofice/Ask.Match/milestone/1) 已关闭（11 个 Issue 全部关闭）。

M1 核心报名闭环已实现并通过自动化验收：发布、浏览、申请、接受/拒绝、本人确认、状态回查、候补排队与补位答复，以及确认超时、锁定失效、通知去重和最后一席并发控制。**发起者发布后自动加入确认名单并占用 1 席（容量包含发起者）**，无需申请自己的活动。最小原生界面已用两个独立 Chrome 会话走通 M01–M05 与候补/补位流程（[走查结果](code/test/evidence/ui/walkthrough-result.json)）。校园统一身份认证仍以独立演示验证，**未接入真实校园认证或外部推送渠道**；活动变更、退出、重新确认等属于 M2。

本地运行方式见 [代码实现说明](code/readme.md)，M1 验收结果见 [执行记录](test/M1验收执行记录.md)，并发指标见 [N01 记录](code/test/evidence/n01-metrics.json)。

本次交付的技术 Issue [#76](https://github.com/regretofice/Ask.Match/issues/76)、[#77](https://github.com/regretofice/Ask.Match/issues/77)、[#78](https://github.com/regretofice/Ask.Match/issues/78)、[#79](https://github.com/regretofice/Ask.Match/issues/79) 已随 PR #80 关闭；`v0.1.0` Tag 指向合并提交 `80c41a9`，Release 已发布。

## 仓库导航

| 内容 | 入口 |
| --- | --- |
| 需求范围、用例和验收标准 | [软件需求规格说明书](doc/需求/SRS.md) |
| 第 6 课需求变更 | [讨论决议](doc/需求/第6课讨论决议.md) · [变更单 #68](https://github.com/regretofice/Ask.Match/issues/68) |
| 活动与报名状态 | [活动图](models/state-activity.mmd) · [报名图](models/state-application.mmd) · [状态转换表](doc/设计/活动与报名状态转换表%20.md) · [异常路径走查](doc/设计/活动与报名状态图异常路径走查.md) |
| 参与者、外部系统和用例关系 | [用例图](doc/需求/用例图.svg) |
| 功能需求及优先级 | [SRS 功能需求](doc/需求/SRS.md) · [历史用户故事清单](doc/需求/用户故事清单.md) |
| 需求、Issue 和用例的对应关系 | [追溯矩阵](doc/需求/SRS.md#traceability-matrix) |
| 分析类图与 ER 图 | [精简类图](models/class-diagram.mmd) · [详细类图](models/class-diagram-detailed.mmd) · [ER 图](models/er-diagram.mmd) |
| 概要设计 | [架构图](doc/设计/有问必搭_架构图.svg) · [架构决策 ADR-001](doc/adr/ADR-001-modular-monolith.md) · [数据库设计](doc/设计/数据库设计.md) · [接口文档](doc/设计/接口文档.md) |
| M1 课堂演示 | [部署图](doc/设计/有问必搭_部署图.svg) · [报名、名额与候补详细设计](doc/设计/报名名额与候补详细设计.md) · [M1 核心报名](https://github.com/regretofice/Ask.Match/milestone/1) · [M2 活动变更与通知](https://github.com/regretofice/Ask.Match/milestone/2) |
| 账户与校园认证 | [账户详细设计](doc/设计/账户模块详细设计.md) · [SSO 接入方案](doc/设计/SSO接入方案.md) · [本地演示](examples/tongji-demo/README.md) |
| 数据库与模型复核 | [物理设计](doc/设计/数据库设计.md) · [建表脚本](doc/设计/schema.sql) · [模型与追溯自检](doc/设计/模型与追溯自检.md) |
| 测试与验收 | [测试计划](test/测试计划.md) · [账户与数据约束验证](test/账户与数据约束验证.md) |
| 用户访谈和证据 | [调研报告](doc/调研报告/) · [证据索引](doc/需求/证据索引.md) |
| 项目范围与风险 | [非目标与边界](doc/需求/非目标与边界.md) |
| 团队分工与协作 | [仓库配置与分工](doc/需求/仓库配置与分工.md) |
| M1 交付 | [v0.1.0 Release](https://github.com/regretofice/Ask.Match/releases/tag/v0.1.0) · [PR #80](https://github.com/regretofice/Ask.Match/pull/80) · [Milestone 1](https://github.com/regretofice/Ask.Match/milestone/1) |
| M1 实现与运行 | [代码实现说明](code/readme.md) · [CI 工作流](.github/workflows/ci.yml) · [AI 使用报告](doc/M1/农国达-AI使用报告.md) |
| M1 角色差异 | [发起者 / 参与者 / 运营管理员权限说明](doc/M1/角色与权限差异.md) |
| 实现与测试目录 | [代码](code/) · [测试](test/) · [M1 验收执行记录](test/M1验收执行记录.md) |

需求变更走 Issue + PR：先开「需求变更申请」Issue，评审通过后提 PR，合并后回填 SRS 变更记录。规则见[需求变更流程](doc/需求/变更流程.md)；新建需求可参考[需求模板](doc/需求/Issue填写模板.md)。
