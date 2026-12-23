# 同济统一身份认证本地演示

本目录保留 [authority-demo 的 f80acaf 版本](https://github.com/regretofice/Ask.Match/tree/f80acaf/tongji-demo) 的演示与离线测试。仅供设计验证，不能为平台签发会话。正式流程见 [SSO 接入方案](../../doc/设计/SSO接入方案.md)。

在仓库根目录的 PowerShell 里运行以下命令。请保留终端窗口查看结果。

```powershell
.\examples\tongji-demo\run.cmd
```

程序打开独立的 Edge 窗口（也会尝试 Chrome），自动点击[同济官方授权码演示页](https://dev.tongji.edu.cn/authorization-demo/)的登录按钮。在 `https://iam.tongji.edu.cn` 完成认证。若学校显示授权提示，请自行确认。结束后窗口自动关闭，终端只输出一行。

| 输出 | 含义 |
| --- | --- |
| `true` | 本次回调的 `state` 匹配且含授权码，官方页面请求用户信息成功并显示登录结果。 |
| `false` | 拒绝授权、回调校验失败、关窗、网络异常、浏览器启动失败或等待超过 3 分钟。 |

密码输错时，学校可能留在登录页允许重试。此时可继续登录，或关窗结束。若进不了登录页，请先确认当前网络能打开官方演示页。

### 运行环境与测试

本机启动脚本会使用现有的 Codex Node.js 运行环境。其他电脑可安装 Node.js 20 或更新版以及 Edge 或 Chrome，然后在本目录执行以下命令。

```powershell
npm.cmd install
node tongji.cjs
```

在本目录运行 `.\run.cmd --test` 可用无界面 Edge 执行离线测试。测试在浏览器内模拟跳转和接口响应，无需同济账号。

### 验证范围

回调和令牌交换由同济官方示例处理，脚本只检查跳转参数、接口状态和页面元素，不读取密码、令牌或用户资料内容。官方页面可能短暂显示个人信息。脚本依赖该示例的页面结构，页面改版可能导致验证失败。

这个结果仅供本机演示，不能作为 Ask.Match 后端的身份凭证，也无法区分在读、在职和其他仍可登录的账号。正式接入需按[同济大学统一身份认证管理办法](https://nic.tongji.edu.cn/__local/5/06/24/7715E1F09895A11B4038F056240_1E16E64E_218B7.pdf)为项目单独申请授权，登记回调地址，并按[开放平台授权码文档](https://api.tongji.edu.cn/docs/intro/develop/authentication_code)在后端验证身份。如需限制在校人员，还需校方授权的身份状态数据。
