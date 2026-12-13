# Optional executor runner (systemd)

Convault never starts executors. Something has to run the executor prompt on a machine, again and
again. Without a schedule, assigned tasks and due Steward passes wait, and the web app says so: 执行端未连接
on a task, and 执行端连接：从未连接 / 最近没有连接 under 设置 → 管家.

This runner is one supported way to set that up. It is for a Linux machine with systemd (verified with
systemd 249 on Ubuntu 22.04 and cgroup v2). It installs nothing until you run the commands below on that
machine yourself.

## What it is

The files are in `agent/executor/`, and the server also offers them at `/agent/executor/<file>`:

| File | Role |
| --- | --- |
| `convault-executors.slice` | One budget for every executor on the machine. Tasks and Steward passes share it. |
| `convault-executor@.service` | One poll. Its first step reports the measured status. Then the agent runs the executor prompt: a due Steward pass first, then at most one task. Everything it starts runs in this unit's cgroup. |
| `convault-executor@.timer` | Starts the next poll a few minutes after the previous one **ended**. Two polls of one executor never overlap, however long one takes. |
| `convault-executor-run` | The poll itself. It holds a lock, so a manual start during a timer run does nothing. It reads the token, reports status (`convault_workspace.py report`), and runs the agent with the prompt on stdin. On stop it passes SIGTERM to the agent. |
| `convault-executor-setup.sh` | `plan`, `install`, `start`, `stop`, `status`, `uninstall`. |
| `executor-prompt.txt` | The executor prompt from docs/work-items.md. |

## Limits: enforced or advisory

`install` writes these drop-ins. The values come from `convault_workspace.py plan` on that machine:

- **Per executor** (`convault-executor@<name>.service.d/limits.conf`): `MemoryMax`, `CPUQuota` and
  `TasksMax`. They hold for the agent CLI and every process it starts, together.
- **For all executors on the machine** (`convault-executors.slice.d/limits.conf`): the same three limits.
- **Also set in the unit:** `MemorySwapMax=0`, so a process cannot swap instead of being limited, and
  `OOMPolicy=continue`.
  - If one tool goes over the limit, the kernel stops that process.
  - The poll continues, so the agent can report the failure.

`MemoryHigh` is deliberately not set. In testing, on a machine without swap, it throttled the processes
into an indefinite stall (state D) instead of stopping them.

Every status the executor reports includes `measurements.enforcement`:

- **`process_tree`**: a memory or CPU limit applies to the executor's cgroup or one of its ancestors
  (this runner, a container, or a slice you configured). The web app shows 已强制：整组进程 内存 ≤ … under
  the token and on the Steward page.
- **`none`**: advisory only, 仅为建议. The helper's `run --mem-mb` limits one process at a time and
  nothing more.

A process-count limit alone does not count, because systemd sets one almost everywhere.

## Concurrency and the Steward

- One service instance runs one poll at a time.
- The prompt does a due Steward pass first, then one task.
- Convault enforces the rest when claiming: each executor's `max_concurrent` (default 1) and the
  host's slots. Steward passes count against both. With `--instances N`, the slice budget is divided by
  N and `CONVAULT_HOST_SLOTS=N` is reported.
- There is no separate scheduler for the Steward.
- Expired Steward renewals use the same cross-workspace agent lock as new task claims.
- Preflight selects one workspace for the whole poll. The runner exports `CONVAULT_WORKSPACE_KEY`
  and sets the MCP `X-Convault-Workspace` header to `personal` or `space_<id>`. Listings and task
  calls stay in that workspace, matching the selected directory. If another executor takes the work,
  this poll finishes without falling back to a different workspace. Failed or invalid preflight
  stops the poll before starting the agent.

## Background job heartbeats

Pass the claim's `lease_token` via `CONVAULT_LEASE_TOKEN` and use
`convault_workspace.py run --heartbeat-run-id <run_id> --server <server> -- <command>`.
The helper removes credentials from the child environment. A permanent renewal refusal or a
cancelled/reassigned attempt stops the process group, escalating from SIGTERM to SIGKILL after
at most 10 seconds. Temporary network/server failures remain retryable.

Retrying `claim_work_item` with the same idempotency key returns the same lease credential;
it does not interrupt an already-running heartbeat. The server stores the replayable secret
encrypted. Pre-upgrade attempts with only a credential hash retain their original credential;
if replay cannot recover it, stop/release that attempt before claiming another.

## Checkpoints when a poll is interrupted

- **The work directory** `/var/lib/convault-executor/<name>/work` persists between polls for personal-space tasks, while shared-space polls run in per-space subdirectories `/var/lib/convault-executor/<name>/spaces/space_<id>` (mode `0700`, opt-out via `CONVAULT_WORKSPACE_ISOLATION=shared`) so files downloaded or generated in one shared space do not mix with personal or other shared workspaces. Files an interrupted attempt produced are still there.
- **Convault's lease** lapses for an attempt that stopped. The next claim gets `previous_attempt` and
  is told its effects are unknown. Progress notes, a handoff note and uploaded results are already
  stored in Convault.
- **On stop or timeout** (`TimeoutStartSec=4h`), the agent receives SIGTERM first and has
  `TimeoutStopSec=60` to report. Then systemd ends what is left.

## Credentials

- **Token:** `install` copies the token to `/etc/convault-executor/<name>.token`, mode `0640`, readable
  by root and the agent's account only.
- **Use:** the runner puts the token in the environment of the agent's MCP client (`CONVAULT_TOKEN`,
  via Codex's `bearer_token_env_var`). File uploads use the short-lived per-upload capability returned in
  `begin_attachment_upload`'s `upload.headers` (piped on stdin to `convault_workspace.py upload`), so the
  agent's shell never needs the MCP token.
- **Never:** in the prompt, a command line, the environment file or the journal.
- **Agent CLI login:** the CLI uses its own login for the account it runs as. The runner passes the
  MCP server with `-c` overrides and does not edit the agent's configuration.
- **Logs:** the journal gets the agent's last three lines. The full agent output stays in
  `logs/` of the state directory (mode 0700), which keeps the last 30 runs.

## Procedure

Use an isolated Linux executor host with systemd, Bash and `flock`. Inspect the setup files before installation. Replace `convault.example.com`, the service account `alice` and the token file path with your own values. The file should contain only a dedicated executor token. Keep it private. Run the planning step first and review its memory estimate.

```sh
base=https://convault.example.com
curl -fsSO "$base/agent/convault_workspace.py"
curl -fsSO "$base/agent/executor/convault-executor-setup.sh"
sh convault-executor-setup.sh plan --instances 1 --memory-mb 3072
```

After reviewing the plan and scripts, install as root. Installation reloads systemd. Start polling explicitly when the service account and client are ready.

```sh
sh convault-executor-setup.sh install --name codex --user alice \
  --url https://convault.example.com/mcp --token-file /root/codex.token \
  --agent codex --interval 5 --memory-mb 3072
sh convault-executor-setup.sh start --name codex
sh convault-executor-setup.sh status --name codex
```

Stop polling with `sh convault-executor-setup.sh stop --name codex`. To remove the service, run `sh convault-executor-setup.sh uninstall --name codex`. The optional `--purge` deletes its work directory. Revoke unused tokens in Convault.

**`plan`** reads the machine's memory, available memory, CPUs and free disk. Inside a container or
slice, its limits count as the machine.

- **Kept back for the host:** the larger of 1 GB and 20 % of RAM (`--reserve-mb`), and 1 CPU (0.25
  on a single-CPU machine).
- **Never planned away:** memory that running services use now (`MemAvailable`).
- **Refuses when:**
  - an executor would get less than `--min-mb` (default 1536 MB: an agent CLI and light tools);
  - an executor would get less than half a CPU;
  - less than 2 GB of disk is free.

  The output says which limit failed and why, for example a 2 GB machine with the default
  reservation. There is no universal size: choose `--memory-mb` for the work this machine should take.

**`--agent codex`** runs `codex exec` in the work directory:

- workspace-write sandbox with network access;
- Convault added as an MCP server with `bearer_token_env_var`;
- tool calls approved; the token's permissions are the bound.

**`--agent custom --agent-cmd '<command>'`** runs any command with the prompt on stdin, for example
another agent CLI. Only Codex and a scripted stand-in have been run through it.
Custom MCP clients must send `X-Convault-Workspace` from `CONVAULT_WORKSPACE_KEY` on every request;
the bundled Python helper does this automatically. Without that header, legacy clients keep their
existing cross-workspace routing. This binding prevents accidental routing across directories; it
does not remove the token's existing permissions or sandbox the agent's local tools.

## Verified

The runner was verified in a disposable container with systemd 249 (`--memory 2g --cpus 2`), against
the isolated copy of Convault. The agent was a scripted stand-in:

1. **Plan:** on a 2 GB machine with the default reservation, it was refused with the memory reason.
2. **Containment:** with `--memory-mb 300`, three child processes allocating 150 MB each:
   - the kernel stopped two of them (`oom_kill 2`, exit 137);
   - the poll continued and finished;
   - the host and other services were unaffected;
   - the reported status said `process_tree`, 300 MB, 1 CPU,
     `systemd convault-executor@t1.service`.
3. **No overlap:**
   - a second `systemctl start` during a poll did not start another;
   - a manual run of the wrapper was turned away by the lock;
   - with the timer at 1 minute and polls taking about 100 s, polls ran strictly one after another
     (journal start and end times).
4. **Interruption:** `systemctl stop` during a poll forwarded SIGTERM; the stand-in wrote its
   checkpoint, and the work directory stayed.
5. **Token:** in neither the journal, the environment file nor the state directory.
6. **Real agent (model-backed)** on the Convault server, in a temporary bounded systemd unit removed
   afterwards (2 GB, 1 CPU, 256 tasks), against the isolated copy:
   - Codex CLI with an isolated `CODEX_HOME` ran one poll through `convault-executor-run`;
   - it reported status with `enforcement: process_tree, systemd cv-runner-real.service, 2 GB, 1 CPU`;
   - it claimed a synthetic task and submitted the correct result in one attempt;
   - the token appeared in no log, and the user's own Codex configuration was unchanged.

**Not verified:** other distributions, cgroup v1 hosts, `--agent codex` installed through `install` on a
user's machine (the setup's own codex check and `User=` with a real login), and agents other than
Codex.

**Why not LoadCredential:** systemd credentials were the first choice. In the test container the
credential directory was not readable by the service's `User=`. The runner uses a 0640 root:<group>
file instead, which behaves the same everywhere and exposes nothing the agent's own environment does not
already hold.
