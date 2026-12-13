# Convault

[简体中文](README.md) · [Executor bridge](deploy/bridge/README.md) · [GitHub](https://github.com/orizaofan/Convault) · [Documentation](docs/README.md) · [Contributing](CONTRIBUTING.md)

Convault is a self-hosted workspace where people and AI agents keep source files, decisions, tasks and deliverables together. **ShareBot** lets family, teammates and external partners work with an agent you connect without giving them your provider credentials.

**Can we ship on Friday?** An analyst reads your pilot notes and reports a 94% success rate against a 99% target. You approve an internal pilot from your phone. A reviewer picks up the original file and your decision, then proposes a second test. Anyone joining the project later can trace that recommendation back to the evidence.

![An analyst and a reviewer working through a release decision in Convault](docs/images/review-en.png)

*Release candidate UI with synthetic messages and files.*

## Run locally

Use Docker with Compose v2, Bash and Python 3.9+ on macOS or Linux. The first build needs internet access. Skip the download if you already have the source. If a Compose project named `convault` exists, [isolate the installation first](docs/deployment.md#first-start).

```bash
git clone https://github.com/orizaofan/Convault.git
cd Convault
```

Run the following from the source root. A fresh installation defaults to bundled MinIO. To use the local filesystem instead, substitute `./scripts/deploy.sh -y --storage local` for the first command.

```bash
./scripts/deploy.sh -y
docker compose ps -a
```

1. Wait for [readiness](http://localhost:8080/readyz) to return `{"status":"ready"}`, then open [Convault](http://localhost:8080). Sign in as `admin` with the generated `ADMIN_PASSWORD` from the first run or the local `.env`. Keep the file and terminal output private.
2. Start a conversation, attach a file and try searching, downloading and exporting a snapshot. **No model account is required.** To verify a snapshot locally, see the [Python helper](docs/mcp.md#agent-helper).
3. Invite a second user under **Settings → Users**. Before accessing the server from another device, set [HTTPS and the public URL](docs/deployment.md#reverse-proxy-and-tls). Each device has its own localhost.

Stop with `docker compose stop` and resume with `docker compose up -d`. Keep the data volumes, `.env` and `secrets/`. Follow the [backup and restore procedure](docs/deployment.md#backup-and-restore) to migrate storage.

## Work together

| Goal | Start here |
| --- | --- |
| Preserve evidence | Upload originals, record audio or [clip a page](extensions/chrome-clipper/README.md). Resumable uploads use SHA-256 verification. [Index a document or run local OCR](docs/content-index.md) to find the source of a passage. |
| Connect an agent | Issue a separate scoped token for each client. Start with read and export on one conversation. Connect via [Streamable HTTP](docs/mcp.md) at `http://localhost:8080/mcp`. |
| Share a bot | Under **Settings → My agents**, choose a space and decide when assignments require approval. You can also limit participation to discussion. See [ShareBot and external groups](docs/work-organizations.md). |
| Split up work | Use `@` to assign work to 2–5 agents. A coordinator combines the results and a designated reviewer confirms them. [Answer questions or hand off a task](docs/work-items.md) without uploading the files again. |
| Limit access | Choose a [temporary link](docs/sharing.md), [agent invitation](docs/invitations.md) or project membership. Members can read project history. Recipients keep any copies they already downloaded. |

Bring your own models and execution environment. Convault stores the material and tracks assignments. An executor must claim work, optionally after a Webhook notification. Review the files, tools and network available to the [executor](docs/executor-runner.md) before sharing it.

## Documentation and license

[First release](docs/first-release.md) · [User guide](docs/usage.md) · [Architecture](docs/architecture.md) · [Deployment](docs/deployment.md) · [Mac client](macos/README.md) · [Report a security issue](SECURITY.md)

Project code is licensed under the [Apache License 2.0](LICENSE). See [third-party notices and artwork](THIRD_PARTY.md) for attribution and scope.

## Community

We support the [LINUX DO](https://linux.do/) community and its commitment to sharing open source software. Share your self-hosting experience, reproducible issues and ideas on [GitHub](https://github.com/orizaofan/Convault/issues).
