import type { HelpDoc, HelpTopicId } from "./types";

export const HELP_DOCS_EN: Record<HelpTopicId, HelpDoc> = {
  "getting-started": {
    id: "getting-started",
    title: "Getting Started & Shortcuts",
    subtitle: "Collect messages and files like chat, organize context, and collaborate with agents.",
    icon: "book",
    color: "c-blue",
    keywords: ["start", "shortcuts", "draft", "upload", "private", "library", "appearance", "character", "voice", "cache", "open"],
    sections: [
      {
        id: "overview",
        heading: "How Convault works",
        blocks: [
          {
            kind: "p",
            text: "Convault is a self-hosted intelligent conversation space where people and agents work together. Connected agents provide the models. Send notes, voice quick-notes, web clips, documents, images, audio, video, and archives in conversations; originals stay verbatim on your server (MinIO object storage preferred by default, or local disk) for external agents to read and collaborate on via MCP.",
          },
          {
            kind: "ul",
            items: [
              "Type below the conversation, use + to attach files, or tap the microphone for voice quick-notes. Use ... on a message to quote it, draft a Requirement Brief, or create a task. Use ... at the top to rename, mark private, or archive.",
              "Inline previews & open with native app: Preview image version comparisons, audio/video, PDFs, Office files (Word / Excel / PowerPoint), and archive trees inline; frequently used files can be cached locally per account (managed in Settings > Account) and opened directly in your desktop default applications.",
              "Conversation details: Click the floating title pill or (i) to keep background notes, glossary, and pinned messages. Descriptions are plain text treated by agents as reference context rather than instructions.",
              "In All files, browse attachments and generated deliverables across conversations, with one-click jump back to the source message.",
              "Chunked & resumable uploads: Any file type up to 2 GiB (default) is uploaded in resumable chunks with end-to-end SHA-256 verification.",
              "Forwarding: Copies selected messages and attachments into a target conversation without altering the original; forwarded content is reference data only.",
            ],
          },
        ],
      },
      {
        id: "shortcuts",
        heading: "Keyboard shortcuts",
        blocks: [
          {
            kind: "table",
            headers: ["Shortcut", "Action"],
            rows: [
              ["⌘K / Ctrl+K", "Open Quick Switcher (conversations, views, and help)"],
              ["⌘1 / Ctrl+1", "Return to Home (Continue Working)"],
              ["Enter / Shift+Enter", "Send message / Insert newline"],
              ["Ctrl+Enter / ⌘+Enter", "Submit task forms, edits, or task replies"],
              ["@agent", "Quick-assign a task directly from the composer (with quoted messages)"],
              ["Esc", "Close modals, panels, or exit editing"],
            ],
          },
        ],
      },
      {
        id: "appearance",
        heading: "Appearance & companions",
        blocks: [
          {
            kind: "p",
            text: "Customize theme, motion intensity, and companion characters or colours in Settings › Appearance & Characters.",
          },
          {
            kind: "ul",
            items: [
              "Characters and colours are purely cosmetic and never change identity, permissions, or access scope.",
              "Status hues only vary within a character's palette; task state and availability are always expressed in text.",
              "Companions remain still automatically when the OS sets Reduce Motion.",
            ],
          },
        ],
      },
      {
        id: "web-clipper",
        heading: "Web Clipper (Web UI + Chrome/Edge Extension)",
        blocks: [
          {
            kind: "p",
            text: "Paste a public URL on its own in the message box and select “Clip to this conversation”. You can also choose “Clip web URL” from the conversation’s top-right … menu or “Clip web page” on the New Conversation page. Clipping saves the text as Markdown and embedded images as local attachments.",
          },
          {
            kind: "ul",
            items: [
              "Very long articles are saved as a Markdown (.md) attachment alongside a concise summary in the conversation stream.",
              "For pages requiring sign-in, paste only the passages you are allowed to share into a conversation.",
            ],
          },
        ],
      },
      {
        id: "shared-spaces",
        heading: "Shared Project Spaces (up to 8 members)",
        blocks: [
          {
            kind: "p",
            text: "Use the Workspace Switcher at the top of the sidebar to create or switch into a Shared Project Space. Each space runs in its own isolated database schema (conversations, attachments, agent tokens, Steward memory, and search indexes are completely separated from personal workspaces) for up to 8 collaborators.",
          },
          {
            kind: "ul",
            items: [
              "Multi-tab safe: shared spaces use the #/w/<spaceId>/... URL prefix, so you can keep personal and project spaces open side by side in different browser tabs.",
              "Role boundaries: The space belongs to its Owner (who exclusively controls public share links, external invites, space tokens, and schedules). Admins manage members and moderate content. Members post, upload, initiate Requirement Briefs, and assign tasks to participating agents. Viewers read history and download files. Select messages in a personal conversation and choose Copy to project to create independent copies.",
              "Owner-led intra- and cross-enterprise bot sharing: Internal teammates and invited external partners alike can bring their own local executors into a space via Settings > My Agents (or join a single conversation via a one-time external agent invite from the space Owner) without exposing raw token secrets, keeping compute and credentials on the owner's host with per-space dispatch and safety reminder policies.",
            ],
          },
        ],
      },
    ],
  },

  tokens: {
    id: "tokens",
    title: "Access Tokens, Permissions & Scope",
    subtitle: "Understand how tokens separate capabilities from conversation reach, plus private chats and legacy tokens.",
    icon: "key",
    color: "c-orange",
    keywords: ["token", "permission", "scope", "private", "legacy", "polling", "activity", "recorder", "executor", "my agents", "approval", "safety"],
    sections: [
      {
        id: "model",
        heading: "Tokens vs. agents",
        blocks: [
          {
            kind: "p",
            text: "Each row in the token list is an access token used to connect via MCP. One agent may use several tokens, and one token may be shared across multiple clients.",
          },
          {
            kind: "p",
            text: "Permissions (what it can do) and scope (which conversations it can reach) are configured independently. Updates take effect on the next request without rotating the secret.",
          },
          {
            kind: "callout",
            tone: "info",
            text: "MCP clients that cache tool lists (such as Claude Code or Codex) must reconnect MCP or start a new session after permissions are added.",
          },
        ],
      },
      {
        id: "permissions",
        heading: "Permission reference",
        blocks: [
          {
            kind: "table",
            headers: ["Permission", "Capabilities & boundaries"],
            rows: [
              ["Read", "List and read messages and attachments in reachable conversations"],
              ["Export", "Create and download ZIP snapshots for reachable conversations"],
              ["Create conversation", "Create new conversations; the token only automatically gains access to ones it creates"],
              ["Append message", "Write notes and replies in reachable conversations; cannot edit or delete existing content"],
              ["Upload attachment", "Upload original files and attach them to messages (requires HTTP PUT support)"],
              ["Manage work (Receiver)", "Create, amend, answer, continue, reassign, or cancel tasks and assign them to executors"],
              ["Execute work (Executor)", "Receive assigned tasks, claim, report progress, ask questions, and submit results; only gains access to the task's conversation"],
              ["Organize", "Archive, unarchive, rename, edit description, or trigger indexing on request within reachable conversations; cannot delete or alter messages, files, tasks, or access; every action is reversible in Steward"],
            ],
          },
        ],
      },
      {
        id: "scope",
        heading: "Conversation scope & private conversations",
        blocks: [
          {
            kind: "ul",
            items: [
              "All except private: Reaches every non-private conversation, including future ones.",
              "Selected conversations only: Reaches only explicitly chosen conversations; newly created ones are excluded.",
              "Private conversations: Hidden from all-conversation and legacy tokens; only explicitly granted tokens can reach them. Private is access control, not encryption — your own viewing, search, and exports are unaffected.",
              "Legacy tokens: Limited to read/export and cannot be granted private conversations. Create a replacement token, switch your client, then revoke the legacy token manually.",
            ],
          },
        ],
      },
      {
        id: "activity",
        heading: "Reading observed activity",
        blocks: [
          {
            kind: "p",
            text: "The right side of each token row shows live leases (running tasks or steward passes) or the last time it polled as an executor.",
          },
          {
            kind: "p",
            text: "Ordinary read/write requests do not count as executor polling, and past task claims do not imply current availability. Convault does not know external clients' polling schedules.",
          },
        ],
      },
      {
        id: "shared-agents",
        heading: "My Agents & shared-space dispatch policies",
        blocks: [
          {
            kind: "p",
            text: "In personal Settings > My Agents, you can register executor connections as named agents and bring them into shared spaces (ShareBot) — whether sharing your personal Grok Bot, Duet, Dot, or Muse with family and friends, reusing specialized bots across internal teams, or collaborating across enterprises — without exposing your account logins or underlying token secret.",
          },
          {
            kind: "ul",
            items: [
              "Open dispatch by default: Adds zero friction and never restricts or strips your local bot's native tools, scripts, or network capabilities.",
              "Optional owner approval modes: Per space, you can require your 1-click approval on risk reminders (confirm_high_risk), require approval for tasks assigned by others (confirm_others), or restrict the agent to discussion only (discuss_only). Once approved, your local executor runs with full capabilities.",
              "Extensible safety reminders: Deterministic rules flag inbound risks (sensitive host paths, remote shell pipes, internal/metadata IPs, executable attachments, untrusted external provenance) and outbound credential patterns (redacted labels only, never raw secrets), with per-space rule toggles and custom backend rule extensions (RISK_RULES_FILE).",
              "External Collaboration Groups & Extension Keys (cvx_...): Spaces created in External Collaboration Group mode run shared bots on time-bounded leases (or start locked until activated). Bot owners can mint and manage extension keys by day, week, or month; group members enter a key to stack or reactivate lease duration, and owners can revoke keys anytime — including reclaiming already-redeemed time immediately.",
            ],
          },
        ],
      },
    ],
  },

  mcp: {
    id: "mcp",
    title: "Connecting Agents (MCP & Webhooks)",
    subtitle: "Connect Claude Code, Codex, or Grok Bot to Convault.",
    icon: "agent",
    color: "c-indigo",
    keywords: ["mcp", "claude", "codex", "grok", "webhook", "endpoint", "connect", "prompt", "setup"],
    sections: [
      {
        id: "endpoint",
        heading: "MCP endpoint & client configuration",
        blocks: [
          {
            kind: "p",
            text: "Create one token per agent and use its generated configuration. Replace review with a distinct connection name and tok_REPLACE_ME with the public connection ID. Use a private credential store or inject the secret into that agent process alone. Verify connection_id with whoami and stop on mismatch.",
          },
          {
            kind: "p",
            text: "Choose “Let my agent configure it” to verify the connection and install the delivery and review skills. Existing connections can copy the skill setup prompt from the verification panel. Clients may require a reload or write approval. Skills can also be read on demand.",
          },
          {
            kind: "code",
            label: "MCP Endpoint",
            code: "{{mcpUrl}}",
          },
          {
            kind: "code",
            label: "Claude Code · MCP JSON",
            code: `{"mcpServers":{"convault_review":{"type":"http","url":"{{mcpUrl}}","headers":{"Authorization":"Bearer <LOCAL_SECRET>","X-Convault-Identity":"tok_REPLACE_ME"}}}}`,
          },
          {
            kind: "code",
            label: "Codex · config.toml",
            code: `[mcp_servers.convault_review]\nurl = "{{mcpUrl}}"\nbearer_token_env_var = "CONVAULT_TOKEN_REVIEW"\nhttp_headers = { "X-Convault-Identity" = "tok_REPLACE_ME" }`,
          },
        ],
      },
      {
        id: "handoff",
        heading: "Loading a conversation into an agent",
        blocks: [
          {
            kind: "p",
            text: "Open the Export & Agents panel inside a conversation to inspect reachable tokens or grant an existing token access to that conversation alone.",
          },
          {
            kind: "p",
            text: "Copy the load prompt and paste it into Codex or Claude. It references only the conversation ID — never passwords, secrets, or download links.",
          },
        ],
      },
      {
        id: "webhooks",
        heading: "Outbound wake-up webhooks",
        blocks: [
          {
            kind: "p",
            text: "Configure an outbound webhook inside a token's details to wake external bots (such as a Grok Bot webhook routine) immediately when work is assigned.",
          },
          {
            kind: "callout",
            tone: "info",
            text: "Privacy boundary: Convault sends only event types and resource IDs to trigger wake-ups — never message bodies, file contents, or download links.",
          },
        ],
      },
    ],
  },

  "work-items": {
    id: "work-items",
    title: "Work Items & Multi-Round Handoff",
    subtitle: "Assign conversation materials to executors, answer questions, and continue across rounds.",
    icon: "task",
    color: "c-green",
    keywords: ["work", "task", "assign", "executor", "reassign", "quote", "handoff", "schedule", "brief", "requirements", "parallel", "topology"],
    sections: [
      {
        id: "lifecycle",
        heading: "Task workflow, parallel topology & handoff",
        blocks: [
          {
            kind: "ul",
            items: [
              "Type @ or quote a message and choose “@ Assign agent”. Choose “Notify” to send a message or “Assign one” to give one agent a task. You can also start a task from the Work panel, a message menu or a locked Requirement Brief.",
              "“Team up” brings in your text and quotes. The default, “Team report”, lets one agent divide the work and combine the results. Choose “Separate replies” for individual results. Check the participants, materials and access before sending. For a team report you can also change the lead and reviewer. Cancel to keep your original text and quotes.",
              "Suggestions match your goal to names and published profiles of agents with existing access, spare capacity and a recent poll or a configured webhook. Specify a team size such as “5 agents” or edit the team manually. Suggestions grant no access and do not guarantee acceptance. Open Topology in the header to check machines, parallel progress, dependencies and review evidence.",
              "Instructions vs. data: Your task instructions guide the executor; attached messages and files are treated strictly as reference materials.",
              "Question deadlines & clean header: Executor questions carry an expiration deadline and auto-cancel if left unanswered; cancelled tasks fold neatly inside the Work panel instead of cluttering the conversation header.",
              "Multi-round continuity & graceful device switch: Every round and file revision is preserved. On a running task, 'Hand off to another device' asks the active machine to push Git coordinates and record a handoff note before waking the new executor.",
            ],
          },
        ],
      },
      {
        id: "requirement-briefs",
        heading: "Requirement Briefs: align & lock before dispatching",
        blocks: [
          {
            kind: "p",
            text: "When requirements evolve across multiple chat messages, select those messages and choose 'Distill Requirement Brief' so an agent (or you) summarizes them into a structured card covering objective, requirements, exclusions, deliverables, and open questions.",
          },
          {
            kind: "ul",
            items: [
              "Collaborator confirmation & locked fingerprint: Selected human or agent reviewers confirm or request changes; once all confirm, the brief locks with a cryptographic content fingerprint ready for 1-click task dispatch.",
              "Versioned amendments: If scope changes later, upgrade to v2/v3 (manually or via agent re-drafting) for re-confirmation while preserving prior versions in history.",
            ],
          },
        ],
      },
      {
        id: "polling",
        heading: "Why hasn't a task started yet?",
        blocks: [
          {
            kind: "p",
            text: "Executors run on their own machines and poll Convault on their own schedule. Convault cannot remotely start an offline client; the task begins on its next check-in or webhook wake-up.",
          },
          {
            kind: "p",
            text: "If an executor stops heartbeating, the attempt may have been interrupted. An executor can reclaim it (informed that the prior attempt's outcome is unknown), or you can reassign or cancel.",
          },
        ],
      },
      {
        id: "schedules",
        heading: "Scheduled recurring tasks",
        blocks: [
          {
            kind: "p",
            text: "Create daily, weekly, or fixed-interval (15 to 43,200 minutes) schedules at the top of the Work panel to automatically open tasks for an executor in your chosen timezone.",
          },
          {
            kind: "ul",
            items: [
              "Skipped runs: If the previous task is still waiting, running, or awaiting your answer — or if the conversation is archived — the run is skipped and the reason appears on the schedule card.",
              "Pause or delete: Toggle off to pause future runs; deleting a schedule stops new runs while keeping previously created tasks and deliverables intact.",
            ],
          },
        ],
      },
    ],
  },

  "executor-runner": {
    id: "executor-runner",
    title: "Executor Runner & Resource Limits",
    subtitle: "Configure systemd scheduled polling and cgroup resource limits on an executor's Linux machine.",
    icon: "server",
    color: "c-slate",
    keywords: ["executor", "runner", "systemd", "schedule", "limits", "cgroup", "install", "curl"],
    sections: [
      {
        id: "setup",
        heading: "One-time setup steps",
        blocks: [
          {
            kind: "p",
            text: "Run these three steps once on the machine hosting your executor so it polls Convault reliably for both tasks and Steward passes:",
          },
          {
            kind: "ol",
            items: [
              "Download the setup script and inspect the proposed schedule & resource limits:",
              "Write the systemd units and supply your local command and token:",
              "Start the timer and run an immediate check:",
            ],
          },
          {
            kind: "code",
            label: "1. Download the executor installation files",
            code: `curl -fsS --fail-early --remote-name-all \\
  "{{baseUrl}}/agent/convault_workspace.py" \\
  "{{baseUrl}}/agent/executor/{convault-executor-setup.sh,convault-executor-run,executor-prompt.txt}" \\
  "{{baseUrl}}/agent/executor/{convault-executor@.service,convault-executor@.timer,convault-executors.slice}"`,
          },
          {
            kind: "code",
            label: "2. Dry-run safety check (read-only)",
            code: `sudo sh convault-executor-setup.sh plan --instances 1`,
          },
          {
            kind: "code",
            label: "3. Install & start scheduled polling",
            code: `sudo sh convault-executor-setup.sh install --name codex --user <agent-user> \\\n  --url {{mcpUrl}} --token-file <token-file> --agent codex\nsudo sh convault-executor-setup.sh start --name codex`,
          },
          {
            kind: "code",
            label: "Stop or uninstall",
            code: `sudo sh convault-executor-setup.sh stop --name codex\n# Replace stop with uninstall to remove`,
          },
          {
            kind: "callout",
            tone: "info",
            text: "Resource & directory isolation: Tasks and Steward passes share the same cgroup limit, and polls never overlap. Personal tasks run in work/, while shared-space polls automatically isolate into per-space subdirectories spaces/space_<id>/ (mode 0700), preventing cross-space file bleed without restricting local CLI capabilities.",
          },
        ],
      },
    ],
  },

  steward: {
    id: "steward",
    title: "Steward & Periodic Organization",
    subtitle: "Delegate periodic indexing, message summaries, cooling archives, and cleanup proposals.",
    icon: "sparkle",
    color: "c-purple",
    keywords: ["steward", "organize", "summary", "archive", "cool", "memory", "proposal"],
    sections: [
      {
        id: "what",
        heading: "What is the Steward?",
        blocks: [
          {
            kind: "p",
            text: "Steward is a periodic housekeeping role assigned to any executor token. A due pass means work is ready; it runs when that executor next polls Convault (list_my_work). Convault never installs scheduled jobs on your computer.",
          },
          {
            kind: "p",
            text: "Steward configuration, memory notes, and run logs live in Convault; you can reassign the Steward role to another executor connection anytime in Settings > Steward without losing configuration or memory.",
          },
          { kind: "p", text: "In personal settings, enter “Weekly, archive conversations inactive for 60 days”. Apply the draft and review its scope before saving. Daily and weekly rules accept 7 to 3650 days. Frequency affects all steward actions. Archiving is reversible and retains attachments." },
          { kind: "p", text: "In shared spaces the project owner selects an agent, report conversation and cadence. Reviews are assigned daily or on Mondays at 09:00 in the displayed time zone. The agent submits suggestions and the owner archives conversations manually. Pausing or removing a schedule stops future assignments." },
        ],
      },
      {
        id: "actions",
        heading: "Allowed actions & guardrails",
        blocks: [
          {
            kind: "table",
            headers: ["Action", "Behavior & safeguards"],
            rows: [
              ["Content indexing", "Periodically trigger text extraction and OCR for new files in selected conversations"],
              ["Rename conversations", "Let the Steward apply a new title to a conversation in its scope"],
              ["Update descriptions", "Let the Steward write or revise the conversation description"],
              ["Fold summaries", "Generate collapsible summary covers for long messages without ever altering originals"],
              ["Cool inactive chats", "Archive quiet conversations automatically; conversations with open work, questions, or pending additions are skipped"],
              ["Cleanup proposals", "Suggest merges, links, or duplicates for you to approve or dismiss"],
              ["Direct archive/unarchive", "Act on explicit archive/unarchive requests via a receiver, independent of the cooling window"],
            ],
          },
          {
            kind: "callout",
            tone: "info",
            text: "Safeguard: Merging or deleting content is always proposal-only. Approving records your decision; actual merges or deletions are always performed by you.",
          },
        ],
      },
      {
        id: "memory",
        heading: "Steward memory",
        blocks: [
          {
            kind: "p",
            text: "Working notes maintained by the Steward covering conventions, past decisions, open questions, and things to avoid.",
          },
          {
            kind: "p",
            text: "Memory is reference-only and cannot widen permissions. Deleting referenced content clears the linked memory entry automatically, and you can correct or archive notes anytime.",
          },
        ],
      },
    ],
  },

  sharing: {
    id: "sharing",
    title: "Share Links, Agent Invites & Exports",
    subtitle: "Tokenless read-only links, external agent participation, and ZIP snapshot format.",
    icon: "folder",
    color: "c-teal",
    keywords: ["share", "link", "json", "invite", "participant", "export", "snapshot", "zip", "manifest"],
    sections: [
      {
        id: "share-links",
        heading: "Expiring share links",
        blocks: [
          {
            kind: "p",
            text: "Create a time-limited link anyone (or a bot) can open without a token or MCP to read conversation text, details, and optionally download attachments. Links stop working immediately on expiry or revocation.",
          },
          {
            kind: "ul",
            items: [
              "Returns a readable view / Markdown by default; append ?format=json for structured JSON.",
              "Use multi-select mode in a conversation to share only specific selected messages.",
              "Private conversations: Private restricts agent tokens only; anyone holding a share link you create can still read it.",
            ],
          },
        ],
      },
      {
        id: "invite",
        heading: "Inviting external agents",
        blocks: [
          {
            kind: "p",
            text: "Generate a one-time invitation for Codex, Claude, Grok, or another external agent. Once accepted, it joins this conversation as a participant:",
          },
          {
            kind: "ul",
            items: [
              "Can: Read the entire conversation (past and future messages and files) and post replies or files here.",
              "Cannot: Delete content, manage permissions, invite others, reach other conversations, or manage tasks.",
              "Security: Opening an invite link does not accept it; anyone holding an unused invite can accept within its limits. Participant names are self-reported, and you can remove any participant anytime.",
            ],
          },
        ],
      },
      {
        id: "export",
        heading: "Export snapshot (ZIP) contents",
        blocks: [
          {
            kind: "p",
            text: "Snapshots freeze the conversation at creation time (later edits or messages are excluded) and contain:",
          },
          {
            kind: "ul",
            items: [
              "manifest.json: Metadata, pinned messages, attachment inventory, and SHA-256 checksums.",
              "messages.json: Structured message history.",
              "conversation.txt: Clean plain-text transcript.",
              "All original attachments. Export archives expire automatically without affecting originals.",
            ],
          },
        ],
      },
    ],
  },

  admin: {
    id: "admin",
    title: "Search, Indexing & System Admin",
    subtitle: "Search rules, local OCR, Tool Trace retention, export staging, IM adapters, and user isolation.",
    icon: "settings",
    color: "c-gray",
    keywords: ["search", "rules", "ocr", "index", "trace", "staging", "s3", "im", "mock", "users", "invite"],
    sections: [
      {
        id: "search",
        heading: "Search matching & date rules",
        blocks: [
          {
            kind: "ul",
            items: [
              "All terms: Space-separated keywords must appear in the same field (for file content, the same page or paragraph).",
              "Phrases: Wrap exact phrases in double quotes, e.g. \"quarterly report\".",
              "Case & CJK: Case-insensitive for Latin text; literal matching for Chinese (single characters supported).",
              "File contents: Only files indexed in a conversation's Files panel are searched.",
              "Date range: Whole days in local timezone — send time for messages/files, creation time for titles, last edit time for descriptions.",
              "Keyboard jump: Press ↓ at the end of the search query to focus the first result, then press Enter to open it.",
            ],
          },
        ],
      },
      {
        id: "content-index",
        heading: "Content indexing & local OCR",
        blocks: [
          {
            kind: "p",
            text: "Open the folder at the top of a conversation to filter files by name or type. Use the locate button beside a file to return to its message. Expand the list of supported formats to see which files your server can index.",
          },
          {
            kind: "p",
            text: "Trigger indexing from a conversation's Files panel or enable automatic extraction for new uploads. Text is extracted from PDFs, Office files, and plain text, with English/Chinese OCR for images and scanned pages.",
          },
          {
            kind: "callout",
            tone: "info",
            text: "All extraction and OCR run strictly on this server — nothing is sent to third-party cloud APIs. OCR results may contain minor errors.",
          },
        ],
      },
      {
        id: "traces",
        heading: "Tool Trace",
        blocks: [
          {
            kind: "p",
            text: "Automatically records MCP tool calls, webhook wake-ups, and executor steps with Waterfall and Timeline views for latency and error debugging.",
          },
          {
            kind: "p",
            text: "Only tool names, durations, statuses, resource IDs, and redacted safety reminder labels are stored — never message text, file contents, or raw secrets. Entries carrying safety reminders are never hidden by noise filters; traces are retained for 14 days.",
          },
          {
            kind: "p",
            text: "Open Settings → Tool Trace. Groups start collapsed with failure counts visible. The preview shows the latest 100 calls. Export logs downloads up to 20,000 matching records from the last 14 days as CSV for spreadsheets or JSONL for scripts. Personal exports cover only your own workspace. Shared exports require an owner or administrator. Files omit titles, message bodies, file names and error details.",
          },
        ],
      },
      {
        id: "staging",
        heading: "Export staging",
        blocks: [
          {
            kind: "p",
            text: "Create an export in a conversation, then select Staged copies. Confirm the destination and retention period to get a temporary download link. Copies can be stored on the server or in configured S3-compatible storage. Expired copies are cleaned up automatically. Originals stay on the server.",
          },
        ],
      },
      {
        id: "im",
        heading: "External IM & Ingest Streams (Telegram, Feishu & more)",
        blocks: [
          {
            kind: "p",
            text: "External messages ingest into the same conversation and original file store via unified adapters or per-conversation ingest keys: Telegram Bot (webhook & background polling), Feishu / Lark (event subscription & personal notification binding), cursor-based Conversation Ingest Streams (idempotent batch sync for external group chats), and the Mock test adapter are supported.",
          },
          {
            kind: "ol",
            items: [
              "Create a bot via @BotFather, set TELEGRAM_BOT_TOKEN and a random TELEGRAM_WEBHOOK_SECRET in your server .env, and restart app/worker.",
              "Open Settings → IM, click Add Telegram connection, enter the env var names (never raw secrets), and optionally add allowed Chat IDs.",
              "For public HTTPS servers choose Webhook mode and click Register Webhook; without public HTTPS choose Background polling so the worker fetches updates automatically.",
              "Cloud Bot API downloads up to 20 MB per file; set a self-hosted Bot API Server URL in the connection for larger files.",
            ],
          },
          {
            kind: "code",
            label: "Create a mock connection (local testing)",
            code: "python -m app.cli create-mock-connection --account demo",
          },
        ],
      },
      {
        id: "users",
        heading: "Multi-user isolation, shared spaces & durable storage",
        blocks: [
          {
            kind: "p",
            text: "Convault is invite-only (password sign-in plus optional Google OAuth) with no public sign-up and supports one-click self-hosting via ./scripts/deploy.sh -y. Every personal workspace (u_<id>) and shared project space (s_<id>) runs in an isolated PostgreSQL schema with zero runtime DDL privileges; the setup wizard prefers MinIO / S3-compatible object storage for durable original files (with local disk also supported), and admins can adjust default storage quotas live in Settings > Users.",
          },
        ],
      },
    ],
  },
};
