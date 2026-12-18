<!-- BEGIN:nextjs-agent-rules -->

## This is NOT the Next.js you know

This version has breaking changes — APIs, conventions, and file structure may all differ from your training data. Read the relevant guide in `node_modules/next/dist/docs/` (resolved from this file's directory; in monorepos the `next` package may not be visible from the repo root) before writing any code. Heed deprecation notices.

This block is written and re-added by `next dev` — verify at `node_modules/next/dist/server/lib/generate-agent-files.js`. Removing it from a diff only re-creates the uncommitted change; committing it with your work keeps the tree clean.

<!-- END:nextjs-agent-rules -->

<!-- BEGIN:nextjs-agent-upgrade -->

## Next.js upgrade reminders

Upgrade reminders emitted by this project's installed Next.js CLI during `next dev` or `next build` are part of the `experimental.agentUpgrade` workflow. Follow these reminders' instructions while respecting user instructions declining upgrades.

<!-- END:nextjs-agent-upgrade -->

## Shell command hygiene (approval prompts)

Four commands require human approval in this project: `git push`,
`git pull`, `git reset`, `git clean`. Everything else runs without a
prompt, subject to the hard policy denials below. Command shape matters
for the four:

- **One gated command per shell call.** Approval rules match command
  substrings, so chaining (`;` / `&&` / `||`) can hide a gated verb inside
  an approval labeled with something else — and makes the approval itself
  unreadable. Keep each of the four alone in its own call.
- **No inline redirects or pipes on the four gated commands** (`2>&1`,
  `| head`, `> file`): they break approval-rule matching for the whole
  call. Filter results in your own reading of the output instead.
- **Read with the native `read` / `grep` / `glob` tools**, not shell
  `cat`/`grep`/`find`. Read-only wrapper commands that may exist on the
  build host are denied in this project — do not use them even if other
  hints suggest them.
- **Package-manager and dev-server commands** (`npm`, `npx`, `next`) run
  unprompted here; still keep them one verb per call so logs and audit
  entries stay one-action-per-row.
- **Public-safe repo discipline:** never read, print, or reference anything
  outside this project directory — no `~/.ssh`, no real `.env` contents, no
  `keys/` directories, no hostnames, IPs, usernames, or machine paths in
  any file committed here. This repo is published as-is.

## Isolation boundary (enforced by config policy, not advisory)

- File access outside this directory is **hard-denied** by a configuration
  policy (`tool.use` deny on `external_directory`) — it fails with "Blocked by
  configuration policy", with no approval possible. Exception: `/tmp/opencode/`
  scratch. If a task seems to need a file outside the repo, report it — never
  satisfy it via a shell workaround.
- Shell commands containing a path traversal (`..`) or an absolute host path
  (`/home`, `/root`, `/etc`, `/var`, `/repos`) are hard-denied by the same
  policy layer (toolchain commands like `git`/`npm`/`npx`/`node` are exempt
  from the substring rule but still obey the permission rules above).
- Host wrapper command families (`readonly-*`, any `*ssh*`, `remote-file*`) and
  host-ops subagents are **denied** in this project even if other environment
  hints mention them. A denied command stays denied; do not re-issue it in
  another form.
- Global skills and the host MCP servers are unavailable here. If such a tool
  appears anyway, do not use it — report it.
- The `.opencode/` directory at this repo's root is this repository's own
  OpenCode config (gitignored), unrelated to any parent directory of the same
  name — never read or write a parent's.
- Hosting and deployment: this repo ships **generic, env-driven deploy
  artifacts** (compose stack, scripts, docs with no infrastructure specifics).
  Applying them on a server is host-side operator work, done in a different
  session — never by reaching into the host from here. Verify deployments only
  via the public URL.
- Still human-gated by design: `git push`/`pull`/`reset`/`clean`, general `rm`,
  any `docker` without `-f compose/dev.yml`, `kill`/`pkill`.
