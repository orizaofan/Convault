# Contributing to Convault

使用 [orizaofan/Convault](https://github.com/orizaofan/Convault) 提交公开问题和改动。请附版本、复现步骤、预期结果和使用虚构数据的证据。安全问题请按 [SECURITY.md](SECURITY.md) 私下报告。

Start with the [architecture map](docs/architecture.md). Run commands from the repository root in a fresh shell for each section. State the tested commit, environment, passed and skipped tests in your pull request. Redact credentials and private details from all screenshots and logs.

## Backend and MCP

Use Python 3.12 and an isolated PostgreSQL 17 installation with `pg_trgm`. The test role must be able to create databases, roles and extensions. Use Linux with Bash and `flock` for the executor runner tests. **The suite drops schemas and replaces data.** Keep it separate from all development and production databases.

On a free loopback port, run this database in a separate terminal. Wait for PostgreSQL to accept connections. Stop it with Ctrl+C when finished.

```bash
docker run --rm --name convault-test-db \
  -e POSTGRES_USER=convault -e POSTGRES_PASSWORD=devpass \
  -e POSTGRES_DB=convault_test -p 127.0.0.1:55432:5432 postgres:17-alpine
```

```bash
cd backend
python3.12 -m venv .venv
. .venv/bin/activate
python -m pip install -r requirements.txt pytest httpx fpdf2
export TEST_DATABASE_URL=postgresql+psycopg://convault:devpass@127.0.0.1:55432/convault_test
export PGOPTIONS='-c timezone=UTC' ORT_DISABLE_TELEMETRY=1
python -m pytest -q tests/test_login_admission.py tests/test_five_agent_delivery.py tests/test_owner_approval_claims.py
python -m pytest -q
```

Some timestamp assertions compare UTC strings. Set the database connection timezone as shown. For OCR coverage set `CONVAULT_TEST_CJK_FONT` before pytest to an absolute font path. The [fixture generator](backend/tests/content_samples.py) selects face index 2 in a `.ttc` collection, such as Noto Sans CJK. A collection with fewer than three faces will fail. On macOS, `/System/Library/Fonts/Supplemental/Songti.ttc` worked in the release rehearsal. Check the skip summary. Live storage tests need separate disposable services and explicit configuration. See [MinIO](backend/tests/test_minio_readonly_live.py) and [external staging](backend/tests/test_staging_live.py).

## Frontend

Use Node.js 22 and npm. In one terminal, build and serve a preview.

```bash
cd frontend
npm ci
npm run typecheck
npm run i18n:check
npm run build
./node_modules/.bin/vite preview --host 127.0.0.1 --port 5173 --strictPort
```

In another terminal run the fixture tests. They supply synthetic API responses and do not require a running backend. Stop the preview afterward. Pass suite names, such as `node run-fixtures.mjs organizations`, to run only those. A few suites import source modules: start `./node_modules/.bin/vite --host localhost --port 5174` in `frontend` and run `DEV_URL=http://localhost:5174 node run-fixtures.mjs --source`. CI runs both groups.

```bash
cd e2e
npm ci
npx playwright install chromium webkit
export BASE_URL=http://127.0.0.1:5173
node run-fixtures.mjs
```

[Live UI](e2e/ui-e2e.mjs) and [task delivery](e2e/work-journey-check.py) tests need a disposable installation with its own synthetic administrator. Set `BASE_URL` to the exact `PUBLIC_BASE_URL` and supply `ADMIN_PASSWORD` privately. They change data. Run one at a time and keep all screenshots outside the source tree. Use the backend virtual environment for Python clients. Scripted MCP clients do not test the output quality of a model.

## Recovery

Run `python3 -m unittest discover -v -s scripts/tests` to check setup, storage policy, restore preflight and proxy configuration. The proxy test needs Nginx. To exercise Docker recovery, prepare a disposable installation with [the manual build](docs/deployment.md#first-start), then run `bash e2e/backup-restore-check.sh` with Bash, Docker Compose and `sha256sum` on the host. Set `CONVAULT_IMAGE` if you use a custom image tag. This test uses local storage in its own projects. It deliberately supplies damaged archives. Check its exit status and final success message. CI installs with `scripts/deploy.sh`, backs up and runs this test on every pull request. A separate weekly workflow checks the locked dependencies for published vulnerabilities.

## Key Engineering Rules

1. **Dual Alembic Chains (`alembic_core` & `alembic_tenant`)**
   - Global control-plane tables (`users`, `web_sessions`, `spaces`, `organizations`, `jobs`, etc.) migrate in `backend/alembic_core/versions/`.
   - Per-workspace tables (`conversations`, `messages`, `attachments`, `work_items`, `api_tokens`, etc.) migrate identically across every `u_<id>` and `s_<id>` schema in `backend/alembic_tenant/versions/`.
   - Keep `backend/alembic/versions/` frozen at `0029` (used only for upgrading legacy V1 single-user databases into `c0001`).
   - Runtime `app` has **no DDL permissions**; never execute `CREATE/ALTER/DROP` from request handlers.

2. **Bilingual UI (`zh-CN` & `en`)**
   - Source strings in `tr("...")` / `tk("...")` are written in Chinese and mapped 1-to-1 in `frontend/src/en.ts`.
   - Ensure zero duplicate keys and zero missing keys in `frontend/src/en.ts` for every UI change.

3. **Original File Fidelity & Security**
   - Never mutate or re-encode uploaded original attachments on disk; derived previews/thumbnails live separately.
   - Never commit `.env`, real hostnames/IPs, certificates, or credentials. Use `convault.example.com` or `localhost:8080` in documentation and templates.

## Optional executor bridge

From the repository root, run the [Bridge tests](deploy/bridge/README.md) with Node.js 24. They use disposable SQLite files, loopback listeners and synthetic queue events.

```sh
(cd deploy/bridge && node --test *.test.mjs)
```

## License

By contributing to Convault, you agree that your contributions will be licensed under the [Apache License 2.0](LICENSE).
