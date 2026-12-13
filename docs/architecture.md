# How Convault works

[Documentation](README.md) · [Deployment](deployment.md) · [Contribution guide](../CONTRIBUTING.md)

The React client and external agents use the same FastAPI application. A browser signs in with a session cookie. An agent sends a bearer token to the MCP endpoint. The application resolves the user or project, checks the action and conversation, and calls the service that owns the data.

```mermaid
flowchart LR
    Browser[Browser or Mac client] -->|Web session| App[FastAPI]
    Agent[External agent] -->|MCP| App
    App --> Core[(PostgreSQL core)]
    App --> Tenant[(Personal and project schemas)]
    App --> Files[(Original files)]
    Core -->|Queued jobs| Worker[Worker]
    Worker --> Tenant
    Worker --> Files
    Worker -->|Optional wake| Agent
    Indexer[Indexer] -->|Read| Files
    Indexer -->|Extracted text| Tenant
    Provisioner[Provisioner] -->|Create schemas| Tenant
```

## Follow an attachment

1. **Store.** A browser uploads bytes and posts a message. The server records the attachment's size and digest in the workspace. Durable originals live in MinIO / S3 (`BLOB_BACKEND=minio`) or in the `files` volume under `/data/blobs` (`BLOB_BACKEND=local`). Search text, thumbnails and exports are separate.
2. **Search.** The indexer reads originals through a bucket/prefix-scoped read-only identity (MinIO) or read-only mount (local) and writes extracted text into PostgreSQL. A search returns matching excerpts within the caller's scope. Unsupported files can still be downloaded.
3. **Hand off.** An authorized agent reads a message or requests a snapshot. The worker builds a ZIP. The [workspace helper](../agent/convault_workspace.py) verifies the archive and attachments on the agent machine. A snapshot represents a point in time.
4. **Return a result.** An executor polls, claims a task with a time-limited run, and submits progress, a question or a result. A lost lease requires a new claim. Before repeating an interrupted action, check what already happened on the execution host.

## Where to change behavior

| Area | Start here |
| --- | --- |
| Web navigation and labels | [App.tsx](../frontend/src/App.tsx), [components](../frontend/src/components/), [translations](../frontend/src/en.ts) |
| HTTP and MCP | [Application factory](../backend/app/main.py), [routes](../backend/app/api/), [MCP tools](../backend/app/mcp_server.py) |
| Workspace and token boundaries | [Database contexts](../backend/app/db.py), [permissions](../backend/app/security/permissions.py), [project grants](../backend/app/services/agent_access.py) |
| Task history and file handling | [Services](../backend/app/services/), [storage](../backend/app/storage/) |
| Background processing | [Job queue](../backend/app/jobs.py), [worker](../backend/app/worker.py), [provisioner](../backend/app/provisioner.py) |
| Installation and recovery | [Compose](../docker-compose.yml), [migrations](../backend/app/migrations.py), [role grants](../backend/app/dbroles.py), [scripts](../scripts/) |

## Database boundaries

One PostgreSQL instance holds shared identity and routing records in `core`, personal data in `u_<id>` schemas and project data in `s_<id>` schemas. Application checks enforce membership and scope. The runtime role can access multiple schemas, so database and host operators remain trusted.

Schema changes run through the [core](../backend/alembic_core/versions/) and [tenant](../backend/alembic_tenant/versions/) migration chains. The [legacy chain](../backend/alembic/versions/) supports older installations. The provisioner initializes new workspaces after startup. Back up the database and files together, including the Webhook key when present. See [recovery](deployment.md#backup-and-restore).
