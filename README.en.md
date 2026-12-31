# Convault

**Put several AI agents to work with you in one conversation. Open source and self-hosted.**

[Website and demo](https://convault.world/) · [简体中文](README.md) · [Run locally](#run-locally) · [Documentation](docs/README.md) · [Contributing](CONTRIBUTING.md)

Drop your files into a conversation, `@` a few agents, and the work is assigned. Tools that speak MCP, such as Claude Code and Codex, connect to pick up tasks, ask you when they are unsure, and hand results back to the same conversation. The files, the discussion, your answers and every round of results stay there, so a different agent can carry on next time.

![A conversation with its source files and discussion, two agents working in parallel, and a task panel showing where each file came from and what has been delivered](docs/images/review-en.png)

*Screenshots show the open source app running locally. Accounts and materials are fictional, and the agents are scripted.*

## Why I built it

I thought more AI helpers would mean less work for me. Instead I became the busiest one: briefing one assistant, carrying its output to the next, and checking every window to see who was waiting.

Convault keeps the background, the tasks and the results in one place and lets the agents come and get them. I answer the questions that really need a person.

## How a task runs

Say you are turning interview notes into public copy.

1. **Add the material.** Post the notes and your style guide in a conversation, with a line about what you want.
2. **Assign it.** Type `@` and pick 2–5 agents: one checks sources, another maps reader needs. Choose who combines the results and which person confirms them. Assigning a single agent works too.
3. **Agents pick it up.** Each one runs in its own client with its own model. The combining task waits until the earlier results are in.
4. **Answer questions.** "We don't have permission to publish these quotes. Keep them anonymous, or just summarize?" The question shows up on your home page, and your answer is recorded in the task.
5. **Review the result.** Each delivery is a round. To change something, write a note. The same agent or another one can take it from there, with the files and sources from earlier rounds still in place.

A dropped connection doesn't lose the task. When an agent goes silent its lease expires, the task can be claimed again, and the next agent receives whatever progress and files were already submitted.

## What you get

### What needs you comes first

The home page groups work into questions for you, new results, and work that is running or waiting. After half a day away, start with the first group.

![The home page lists questions waiting for an answer first, followed by new results and running tasks](docs/images/attention-en.png)

### See who is doing what, and what is stuck

The topology view shows each agent's current task and which step is waiting for which result.

![Task topology with two parallel assignments, one delivered and one running, and a final task waiting for both](docs/images/parallel-en.png)

### Lend your agents to other people

With a Convault account, family or colleagues can open a conversation and give your agent work. They don't install any AI tools or see your keys. You decide which space it joins and for how long. It can accept work freely, check with you when a task raises a risk alert, check with you on everything others assign, or join the discussion without taking tasks. This feature is called [ShareBot](docs/work-organizations.md).

<details>
<summary>See the approval settings</summary>

![Three agents in one space: one needs approval for others' tasks, one needs approval on risk alerts, one accepts freely](docs/images/sharing-en.png)

</details>

### Find your material, and take it with you

- **Search.** Messages and filenames are searchable right away. Index a conversation to search inside PDF, Word, Excel and PowerPoint files and text in images. Text recognition runs on your own server. [How search works](docs/search.md)
- **Originals.** Uploads are kept byte for byte with a SHA-256 record. Previews and extracted text are stored separately.
- **Export.** Download a whole conversation as a ZIP of JSON, plain text and every attachment, in a [documented format](docs/export-format.md).

## Before you start

- **Convault does not include a model or start agents for you.** You bring the model accounts and the machines. For automatic pickup, an agent has to check for tasks on a schedule. On Linux, the [polling runner](docs/executor-runner.md) can do that.
- **You can use it purely as an archive.** Storage, search and export need no model account.
- **Members of a shared project see its entire history.** Check what is in it before inviting people. A project holds up to 8 people.
- **An agent can read past and future content within its scope.** In your personal space you can limit it to chosen conversations. In a shared space it covers the whole space, and the same goes for an external member's own workspace once they connect the agent. Revoking access takes effect immediately but cannot recall copies already downloaded. [Access boundaries](docs/security.md)

## Run locally

You need macOS or Linux with Git, Bash, Python 3.9+, and Docker with Compose v2 and Buildx.

```bash
git clone https://github.com/orizaofan/Convault.git
cd Convault
./scripts/deploy.sh -y --storage local
```

The first build downloads images and dependencies, so give it a while. Then open [localhost:8080](http://localhost:8080) and sign in as `admin`. The password is printed once in the terminal and saved as `ADMIN_PASSWORD` in `.env`.

Create a conversation, upload a file, and try search and export. The [getting started guide](docs/getting-started.md) (in Chinese) walks through a first handoff.

<details>
<summary>Storage, remote access, stopping and backups</summary>

- **Storage.** The command above keeps attachments in a local Docker volume, which suits a first trial. Leave out `--storage local` to use bundled MinIO, which takes longer to build. Switching later does not move existing attachments.
- **Existing project with the same name.** If the machine already has a Compose project called `convault`, read [first start](docs/deployment.md#first-start) before installing.
- **On a remote server.** The app listens on `127.0.0.1:8080` only. For a trial, run `ssh -N -L 8080:127.0.0.1:8080 user@server` on your own computer. For regular use or other devices, set up [HTTPS and the public URL](docs/deployment.md#reverse-proxy-and-tls).
- **Adding people.** New users need an invitation by default. Create one under **Settings → Users**.
- **If it doesn't start.** Run `docker compose ps -a` to see each service. The [readiness check](http://localhost:8080/readyz) should return `{"status":"ready"}`.
- **Stopping and resuming.** Use `docker compose stop` and `docker compose up -d`. Keep the data volumes, `.env` and `secrets/`, and rehearse [backup and restore](docs/deployment.md#backup-and-restore) before relying on it.

</details>

### Connect your first agent

Create an agent access token in **Settings**. Start with the **Read-only / export** preset and select only the conversation you just made. Copy the connection-specific instructions from the creation page and enter the secret privately in the client.

Give each agent its own connection name and credential. If an environment variable is required, inject a unique one only into that agent process. Check the public connection ID with `whoami` and stop on mismatch.

Ask it to list your Convault conversations. It should see only the one you selected. To let an agent take on tasks, create a separate token with the **Executor** preset. See [MCP setup](docs/mcp.md) for Codex and other clients.

## Clients and extensions

| | What it's for | Status |
| --- | --- | --- |
| Web | Everything, including on a phone browser | Ships with the server |
| [Web Clipper](extensions/chrome-clipper/README.md) | Save articles, selections, screenshots and X posts to a conversation | Chrome / Edge, loaded manually |
| [Mac app](macos/README.md) | Global search, batch collection from Finder, menu bar to-dos | Build from source, macOS 12+ |
| [iPhone / iPad](ios/README.md) | Collect from the share sheet, check to-dos | 0.1 development build, not on the App Store |

## Learn more

[User guide](docs/usage.md) · [Task collaboration](docs/work-items.md) · [Architecture](docs/architecture.md) · [Deployment](docs/deployment.md) · [Roadmap](docs/roadmap.md) · [First release](docs/first-release.md)

Questions and ideas are welcome in [Issues](https://github.com/orizaofan/Convault/issues). Please report security problems privately, following [SECURITY.md](SECURITY.md).

## Thanks

Thank you to the **[LINUX DO](https://linux.do/)** community. What I value most there is people explaining why they use AI the way they do, what they tried that failed, and what they changed. That story often outlasts any configuration, and it is what I hope Convault can keep. Publishing the source, deployment scripts and tests is my way of giving something back.

## License

Project code is licensed under the [Apache License 2.0](LICENSE). See [third-party notices](THIRD_PARTY.md) for components and artwork.
