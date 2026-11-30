# 第三方组件

企微办公命令由 WeCom 官方 `@wecom/cli` 1.3.4 提供，使用 npm 平台包安装。
15 项官方 Skills 和参考文件来自
https://github.com/WecomTeam/wecom-cli/tree/078e7e10c2c815734892d60b915f155d39e6687b/skills 。
版权所有 © 2026 WeCom，MIT 许可证全文见 `wecom-cli-LICENSE`。

本插件调整了 shared 技能中的安装与自动接入指引，并去除了依赖全局 wecom-cli 可执行文件的技能元数据，以使用内置入口。
shared、message 和 media 技能补充了当前聊天使用长连接交付的路由边界，其他业务步骤和参考文件沿用上游。本插件的凭据与个人配置不包含在这些第三方源码中。
