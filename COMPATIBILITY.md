# DeepSeek Harness 版本兼容性

当前已通过官方宿主组件集成测试的版本：

| Harness 版本 | 验证结果 |
| --- | --- |
| 0.2.2-rc.2 / rc.3 / rc.4 / rc.5 | 分别通过 |
| 0.2.3-alpha.2 / alpha.3 / alpha.4 | 分别通过 |
| 0.2.3-alpha.1 | 官方 npm 组件与其声明的 Cordis 框架不一致，组件测试失败；桌面包未验证 |
| 0.2.2-rc.1 及更早的已发布版本 | 缺少必需的 MCP 管理接口；当前插件不支持 |
| 尚未发布或尚未测试的版本 | 不能据此承诺兼容 |

npm 分发包名为 `@moonix/dsh-moonix`（原 GitHub 安装包名为 `dsh-moonix`），Node.js 最低要求仍为 `24.9.0`。保留原有稳定版上界
`<0.3.0`，并显式允许已验证的 `0.2.3-alpha.2`～`alpha.4`，避免预发布版本被
标准 SemVer 匹配规则排除。范围内的未来稳定版本仍需验证，不表示已完成实测。
默认继续使用浏览器 OAuth；`/oauth` 原生 OAuth 仍为显式选择，未自动切换。
`/token` 同样依赖 MCP 管理服务，不能用它绕过旧宿主的接口缺失。

## 实际验证了什么

测试从 npm 下载指定版本的官方组件，安装本插件真实打包得到的 tarball，在官方
Cordis、工具注册器、系统提示、MCP 管理器/客户端和文件凭据存储中加载插件。
测试覆盖一次性首次加载授权、取消后重载与对话重试、MCP 协议握手与工具发现、只读调用、重载后恢复授权、
并发刷新、退出后清除密钥、保留退出标记和撤下工具、插件停用时清理效果。

新版额外需要的会话投影和工具注册根按官方接口进行装配。MCP 服务使用本机测试
服务，OAuth Token 响应使用测试数据；没有访问或修改用户的真实 Moonix 账号。
这些结果属于真实宿主组件集成验证，不等同于所有桌面版安装器、系统浏览器、
远程宿主回调或真实账号登录均已验收。完整桌面安装与真实 OAuth 仍需分别验收。

CI 除 Windows、macOS、Linux 与两个 Node 版本的回归/打包检查外，还单独运行上述
七个 Harness 组件版本的 Linux 集成测试。

## 为什么不能保证所有历史版本

对仓库 46 个版本标签的源码树检查发现，`mcpManager` 服务从
`0.2.2-rc.2` 才存在。`0.2.1` 系列和更早版本，以及 `0.2.2-rc.1`，没有当前插件
使用的服务。最早版本也没有当前 OAuth 授权记录的读改写接口。

移除 `engines.dsh` 限制只能绕过安装检查，不能补齐服务，也不能让 OAuth、刷新和
退出可靠运行。支持这些旧版需要另行实现并逐版测试旧架构的连接与凭据适配，
目前没有把它们标为支持。建议升级到表中已验证的版本。

源码证据与每个标签的固定提交保存在仓库的 `compatibility/host-releases.json`。
参考：[最早版本的 MCP 客户端](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.1.0-rc.7/packages/mcp/mcp-client/src/index.ts)、
[rc.2 MCP 管理器](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.2.2-rc.2/packages/mcp/mcp-manager/src/index.ts)、
[alpha.4 MCP 管理器](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.2.3-alpha.4/packages/mcp/mcp-manager/src/index.ts)。

## alpha.1 的单独限制

`0.2.3-alpha.1` 的 npm `typert-protocol` 组件使用 `Context.root`，但其声明的
Cordis `4.1.0` npm 产物没有这个接口。安装原配组件后，在 MCP 管理器初始化阶段
即可复现失败，尚未进入 Moonix 插件逻辑。换用较新 Cordis 的通过结果不能当成
原配宿主已验证。该版本的桌面内置组件可能不同，目前没有桌面实测证据，因此
没有放入新增兼容范围。需先核实桌面包或修复上游发布组合。

## 首次安装事件核实（alpha.5）

逐一检查上述七个固定标签的 `packages/boot/plugin-manager/src/index.ts`、事件定义及其 Cordis loader：安装进度 `plugin-manager/install-state` 依赖调用者提供 requestId，属于临时进度消息；`plugin-manager/changed` 在操作结束时仅传 reason，失败和普通变更也会发送。新版本的 `plugin-manager/operation` 也是非持久化通知，不能保证新插件在加载前收到，也不是全范围通用的首次安装 hook。loader 的 entry-init 在普通加载/重启时同样发生，不能识别首次安装。因此没有订阅这些事件，也没有使用 npm 安装脚本打开浏览器。

实现使用 `credentials.modifyRecord('moonix/oauth', ...)`：在宿主文件锁内读取最新记录，仅当记录缺失时提交不含令牌的一次性标记，再在锁外发现元数据和打开浏览器。断网、取消、崩溃均不会重新领取。已有 grant 直接恢复；退出以无密钥标记原子替换 grant，避免删除记录与重新标记之间的并发空窗。自动引导在发现后、浏览器打开前、回调保存时检查领取标识，防止其它实例退出或替换记录后写回旧授权。令牌引用仍在锁外发布并与权威记录协调，避免旧宿主凭据队列死锁。

固定标签、源码 blob 和事件发送位置见 `compatibility/onboarding-hosts.json`。源码：[rc.2 安装管理](https://github.com/deepseek-ai/deepseek-harness/blob/ddac96760b6edf8fa0fe17cbdcf0b512f4c12b2c/packages/boot/plugin-manager/src/index.ts)、[alpha.4 安装管理](https://github.com/deepseek-ai/deepseek-harness/blob/da0d9842537f4ce472691d53ad9467eaa5a0b0a8/packages/boot/plugin-manager/src/index.ts)、[凭据原子修改](https://github.com/deepseek-ai/deepseek-harness/blob/ddac96760b6edf8fa0fe17cbdcf0b512f4c12b2c/packages/credentials/credentials-local/src/index.ts)。卸载重装、旧版迁移与进程崩溃语义见 README。
