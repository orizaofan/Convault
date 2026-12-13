# Convault for Mac

Convault for Mac 使用系统 WebKit 连接已有的 Convault 服务。Mac 无需安装 Docker、Python 或 PostgreSQL。应用使用服务器提供的界面，会话、附件、导出和任务保存在所选服务器上。

## 安装与登录

1. 打开 `Convault.dmg`，将 **Convault** 拖入 **Applications**。在构建机器上也可以直接打开 `macos/dist/Convault.app`。
2. 客户端首次启动会加载[源码中预设的服务器](Sources/ServerLocation.swift)（`http://localhost:8080`）。自托管用户登录前请按 **⌘,**，在「服务器设置」中核对并改为自己的 HTTPS 地址。本机服务可用 `http://localhost:端口` 或回环 IP。
3. 使用该服务器的 Convault 账号登录。桌面应用有自己的登录会话和草稿，退出应用后再次打开会继续使用；在应用内退出账号会结束该会话。

**⌘N** 打开新窗口，**⌘[** 后退，**⌘]** 前进，**⌘R** 重新载入。会话中的附件可以通过系统文件选择框上传，下载时可选择保存位置。

从 0.3.1 起，预览中的本地 Office 打开按钮会将文件交给 macOS 默认办公应用（例如 WPS 或 Microsoft Word）。客户端只接收当前服务器生成的文档查看链接，显示下载进度并支持取消。每次打开均保存独立副本到 `~/Library/Application Support/Convault/Opened Documents/`，不会覆盖之前的本地修改；编辑不会自动回传到 Convault。单文件上限为 512 MB。

## 从其他 Mac 应用使用 Convault

- **随处搜索**。Convault 运行时，在其他应用按 **Control + Option + 空格** 即可调出搜索框。回车打开结果，Esc 收起并保留输入。也可以点系统菜单栏里的Convault 图标打开搜索、快速收集或智能会话空间。全局快捷键可在同一个菜单里关闭；遇到占用也可以在这里重试。
- **收集选中文字**。在支持 macOS「服务」的应用中选中文字，从应用菜单的「服务」或右键菜单选择「用 Convault 收集选中文字」。独立窗口会带入原文，可以编辑、附上文件并选择目标会话，点「存入会话」后保存。选「用 Convault 搜索选中文字」会把选段带入快速搜索框。
- **置顶参考资料**。打开需要对照的会话或文件预览，选「窗口」→「保持窗口置顶」，切换到其他普通窗口时仍可看见资料。再点一次即可取消，仅影响当前窗口。

## Finder 批量收集和菜单栏待办（0.3）

在 Finder 中选中一个或多个文件，打开右键菜单的「服务」→「收集文件到 Convault」，或将它们一起拖到 Dock 上的 Convault 图标。每次操作打开一张独立的收集单。选择已有会话、填写可选说明，点「存入会话」，这些文件和说明会组成同一条消息。需要收集文件夹时可先在 Finder 中压缩。

收集单逐个显示文件进度。上传中断后可重试失败的文件，已经上传的附件会保留在当前收集单中。若保存时断网，重试会用同一个消息编号核对结果。首次使用请先在客户端登录所选服务器；成功后会打开目标会话。

Convault 运行时，菜单栏归档盒旁的数字是「等你回答」和「新结果」两组的合计。打开菜单可以分别查看两组内容，点某项会直达对应会话里的任务。菜单打开时会刷新，也会在后台定期更新；登录失效或读取失败时会显示相应操作。

## 从源码构建

在 macOS 上安装 Apple Command Line Tools，然后在仓库根目录运行以下命令。

```bash
./scripts/build-macos.sh
open macos/dist/Convault.app
```

脚本为 Apple Silicon 和 Intel 编译同一个通用应用，最低部署目标是 macOS 12，并生成 `macos/dist/Convault.dmg`。构建只需要 Apple 自带的工具和仓库中的图标。

默认使用本机临时签名。向其他 Mac 公开分发时，可通过 `CONVAULT_MAC_SIGN_IDENTITY` 选择钥匙串里的 Developer ID Application 身份。公证和装订属于发布步骤，构建脚本不会向 Apple 上传安装包。
