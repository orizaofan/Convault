# 第三方组件与素材 · Third-party notices

Convault 自身代码采用 [Apache License 2.0](LICENSE)。此仓库提供可自行构建的源码，包括 Web、后端、执行端、Bridge、Mac 和 iOS 客户端和剪藏扩展。构建时下载的组件保留各自的许可证。仓库没有预制镜像、模型权重或打包后的客户端。

## 仓库内的文件

| 内容 | 来源和范围 |
| --- | --- |
| 身份标记 | [Character.tsx](frontend/src/characters/Character.tsx) 内联绘制几何标记，保留既有用户偏好 ID。无需下载额外的角色引擎或图稿。见[来源记录](frontend/src/characters/PROVENANCE.md)。 |
| 历史参考 | 曾使用 [Jérémy Perret 的 bloub](https://github.com/jeremy-prt/bloub/tree/b4bb3c1b5f93c7b87a2e8d620f667c4093d97749/src/bot)。保留[来源说明](frontend/src/bloub/README.md)和 [MIT 原文](frontend/src/bloub/LICENSE)。本版不包含该渲染器或对应角色设计。 |
| 图标和截图 | Web 图标见 [icon.svg](frontend/public/icon.svg) 和 [PNG 文件](frontend/public/)，Mac 构建脚本和[剪藏扩展](extensions/chrome-clipper/icons/)使用 Convault 应用标识。首页的[中文](docs/images/review-zh.png)和[英文](docs/images/review-en.png)截图使用虚构数据。 |
| Bridge | [Bridge](deploy/bridge/README.md) 使用 Node.js 内置模块，另需用户自己安装和配置所选执行端 CLI。未附带第三方 CLI、账号或服务授权。 |

## 构建时取得的依赖

- **会话白板**。构建时加载 [Excalidraw 0.18.1](https://github.com/excalidraw/excalidraw/tree/v0.18.1)，保留其 [MIT 许可声明](frontend/public/excalidraw-license.txt)。白板字体随依赖安装，构建时从该包的 `dist/prod/fonts` 目录复制到 `board/fonts`。
- **Web 与测试**。完整版本及许可标记见 [Web lockfile](frontend/package-lock.json) 和 [E2E lockfile](e2e/package-lock.json)。React、React DOM 和 Scheduler 采用 MIT。构建工具依赖包括 [caniuse-lite](https://github.com/browserslist/caniuse-lite) 的 CC BY 4.0 数据，浏览器测试使用 Apache-2.0 的 Playwright。
- **Python**。依赖见 [pyproject.toml](backend/pyproject.toml) 和[锁定版本](backend/requirements.txt)。其中包括 [Psycopg](https://github.com/psycopg/psycopg)（LGPL-3.0）、[certifi](https://github.com/certifi/python-certifi)（MPL-2.0）和 [resvg-py](https://github.com/baseplate-admin/resvg-py)（MIT）。分发运行环境时也要核对 PDFium、OpenCV、ONNX Runtime、RapidOCR 的原生库、模型及其随附声明。
- **对象存储**。[存储构建文件](scripts/minio.Dockerfile) 在构建时分别下载并编译 [MinIO 服务端](https://github.com/minio/minio/blob/RELEASE.2025-10-15T17-29-55Z/LICENSE) 和 [mc 客户端](https://github.com/minio/mc/blob/RELEASE.2025-08-13T08-35-41Z/LICENSE)，两者均采用 GNU AGPL v3。使用[本地磁盘模式](docs/deployment.md#first-start)无需构建这两个组件。
- **容器与二进制**。见 [Dockerfile](Dockerfile) 和 [Compose 配置](docker-compose.yml)。发布派生镜像、安装包、预编译前端或修改后的依赖时，请根据实际交付内容另行检查随附许可、署名和对应源码等要求。

## English summary

Convault code is licensed under [Apache-2.0](LICENSE). The repository includes the source for the self-hosted application and optional clients. It retains the [MIT notice for bloub](frontend/src/bloub/LICENSE) for historical attribution. The current renderer uses inline geometric badges. Screenshots use synthetic data.

Builds fetch third-party components under their own terms. The optional MinIO server and mc client are separate AGPLv3 programs built from the upstream versions linked above. Local filesystem storage requires neither program. Review the actual components, notices and corresponding source requirements before redistributing containers, bundles or executables.
