---
name: rt-tickets
description: Work several RealTime GitHub issues in parallel, each in its own rtw worktree, SIS instance, browser, and pi session in its own Herdr tab, Rex tab, or Griz workspace. Use when the user pastes one or more GitHub issues and asks to start, fan out, or work them in worktrees/tabs/workspaces/sessions.
---

# RealTime tickets → parallel worktrees

For each pasted GitHub issue: create an `rtw` worktree + SIS container, then open a pi session for it
inside that worktree, in a new Herdr tab, Rex tab, or Griz workspace (whichever terminal we're in), kicked
off with the issue. Each session gets its own
`https://<name>.sis.localhost` and its own Chrome (rt-browser picks both from the cwd), so the
sessions can verify their work in the browser without interfering.

The user's request to use this skill is the explicit request for Herdr/Rex tabs / Griz workspaces and for
running `rtw new`.

## 0. Preconditions

Pick the multiplexer (Herdr wins if both apply, since it has native agent-state tracking; Rex next since it starts pi directly):

```bash
if [ "${HERDR_ENV:-}" = 1 ]; then MUX=herdr
elif [ -n "${REX_BLOCK:-}" ] && command -v rex >/dev/null && rex whoami --json >/dev/null 2>&1; then MUX=rex
elif [ "${TERM_PROGRAM:-}" = griz ] && command -v griz >/dev/null && griz state --json >/dev/null; then MUX=griz
else echo "neither Herdr, Rex, nor Griz"; fi       # stop and tell the user if none
RTW="${RTW_BIN:-$HOME/code/containerization/containers/rtw}"
"$RTW" ls                                          # base stack must be up (Caddy + network)
```

If `rtw ls`/`rtw new` reports the base stack or image is missing, stop and tell the user what it said
(`rtc lucee up -d sis`, `rtc lucee build`); don't try to fix the container stack yourself.

## 1. Plan the tickets

From each pasted issue take the number `N` and the title.

- Branch: `g<N>.dr` (team convention), e.g. issue #9999 → `g9999.dr`.
- Instance name: `"$RTW" name g<N>.dr` → `g9999-dr`. This is also the Herdr/Rex tab label / Griz workspace
  name and the Herdr agent name.
- Base ref for new branches: `origin/azure` (production; per `realtime-pr-pipeline`), after a fetch.
  Don't use `origin/HEAD`: it still points at the retired `master`.

  ```bash
  REPO="$("$RTW" repo)"
  git -C "$REPO" fetch origin --quiet
  BASE=origin/azure
  ```

  If the user named a base, use theirs. Existing branches are reused by `rtw new` (no base needed).
- Check `git -C "$REPO" branch -a --list '*g<N>*'` first. A branch for the same issue with someone
  else's suffix (e.g. `g<N>.bs`) means a teammate may already be on it: ask before starting.

Show the plan (issue → branch → URL) in a short table before creating anything if there are more
than 4 tickets or anything is ambiguous (missing issue number, branch already has a worktree).
Each instance is a Lucee container (~1.5 GB); warn above 4 at once.

## 2. Create worktrees (sequentially)

```bash
"$RTW" new g9999.dr "$BASE"     # creates worktree + container, waits until the site answers (~30-60s)
```

Run them one at a time (parallel `git worktree add` can collide on repo locks). If one fails, report
it and continue with the others. Get the path and URL from `"$RTW" url <name> --json`
(`worktree`, `url`). If the worktree already exists, use `"$RTW" up <name>` instead.

## 3. Write each kickoff prompt

Write to `~/.cache/rt-tickets/<name>.md` (outside the repo so it's never committed):

```markdown
# GitHub issue #<N>: <title>

<the issue text exactly as the user pasted it>

---

You are working on this issue in the rtw worktree `<name>` (branch `g<N>.dr`) at `<worktree path>`.
This worktree's RealTime site is <url>; it has its own browser, already selected for this session.

1. Investigate and implement the change in this worktree only.
2. Verify it in the browser: call `rt_login` (it targets this worktree automatically), then use the
   chrome-devtools tools on <url> only. Exercise the scenario from the issue and check for errors.
3. Do not commit, push, or modify other worktrees or the main checkout. Leave changes uncommitted
   for the user to review.
4. Never execute SQL (no DB clients, driver scripts, or throwaway pages that run SQL). If the issue
   needs any schema or data change, write it to `db-changes/g<N>-<short-description>.sql` in this
   worktree following the Databases rules in AGENTS.md, and note which code can't be verified until
   the user runs it.
5. Finish with: root cause / approach, files changed, any SQL files the user must run (and against
   which databases), how you verified it (pages, steps, results), and anything left open or
   needing a decision.
```

## 4. Start a pi session per ticket

Never pass the issue text on the command line; always use the prompt file.

### Herdr: one tab per ticket, pi started for you

```bash
TAB_JSON="$(herdr tab create --cwd "<worktree path>" --label "<name>" --no-focus)"
PANE="$(printf '%s' "$TAB_JSON" | python3 -c 'import json,sys;print(json.load(sys.stdin)["result"]["root_pane"]["pane_id"])')"
herdr agent start "<name>" --kind pi --pane "$PANE" -- "@$HOME/.cache/rt-tickets/<name>.md" "Work on the GitHub issue in the attached file, following its instructions."
```

Use `--no-focus` so the user's current tab stays put.

### Rex: one tab per ticket, pi started for you

```bash
TAB_JSON="$(rex window new "<name>" -c "<worktree path>" --focus=false --env PATH --json -- \
  pi "@$HOME/.cache/rt-tickets/<name>.md" "Work on the GitHub issue in the attached file, following its instructions.")"
# -> {"window_id":"window:...","block_ids":["block:..."], ...}
```

- Use `--focus=false` so the user's current tab stays put.
- Pass `--env PATH` so `pi` is found even if the login shell doesn't add `~/.pi/agent/bin`.
- Save both `window_id` and `block_ids[0]` for monitoring (`rex capture`) and cleanup (`rex window close`).
- Before creating, check `rex window ls --json` for an existing tab labeled `<name>` in the current session so you don't create duplicates.
- If the user asks for separate Rex sessions instead of tabs, use `rex new "<name>" -c "<worktree path>" --env PATH --json -- pi ...` and clean up with `rex kill <session_id>`.

### Griz: one workspace per ticket, user starts pi

The `griz` CLI (`griz --help`) can create workspaces/terminals/splits but cannot type into or run a
command in a terminal. So write a launcher next to the prompt file and have the user run it in the
new workspace:

```bash
cat > ~/.cache/rt-tickets/<name>.sh <<'EOF'
#!/bin/sh
cd "<worktree path>" || exit 1
exec pi "@$HOME/.cache/rt-tickets/<name>.md" "Work on the GitHub issue in the attached file, following its instructions."
EOF
chmod +x ~/.cache/rt-tickets/<name>.sh

WS_JSON="$(griz workspace create "<name>" --cwd "<worktree path>" --accent <color> --json)"
# -> {"result":{"type":"workspace_created","workspace_id":N,"terminal_id":M}, ...}; non-zero exit on error
```

- Rotate accents per ticket: `blue`, `green`, `orange`, `pink`, `purple`, `graphite`.
- Always pass a NAME. Griz has no `--help` per subcommand, and `griz workspace create --help`
  creates a workspace named `--help`. Don't probe subcommands with `--help`.
- Before creating, check `griz state --json` for an existing workspace with that `name`; reuse it
  instead of making a duplicate.
- If `griz --help` someday lists a way to run a command or send input to a terminal, use it to start
  the launcher directly and drop the manual step.

## 5. Report and monitor

Reply with a table: issue, branch, URL, Herdr tab/agent name, Rex tab (name + window/block id), or Griz workspace (name + id), status.
For Griz, add the command to type in each workspace (`~/.cache/rt-tickets/<name>.sh`). Then:

- Herdr: `herdr agent list` / `herdr agent get <name>` for status (`working`, `blocked`, `done`, `idle`).
- Rex: check whether pi is still running with `rex block call -b <block_id> process` (`last_exit: null` means running) and inspect progress/output with `rex capture -b <block_id> --trim --unwrap | tail -n 80`. Note: Rex tracks process state, not Pi's internal turn state, so check the captured screen to see whether a session is idle, working, or waiting on a prompt.
- Griz: `griz state --json` → `state.workspaces[].terminals[].agents[]` shows pi sessions per
  terminal (`app`, `status`, e.g. `working`). An empty `agents` list means pi hasn't been started
  there yet. Griz has no wait/read-output command; ask the user to paste a session's summary if they
  want a combined report.
- `blocked` usually means the session is waiting on a browser-permission prompt or a question. Tell
  the user which tab/workspace needs them; don't answer prompts in other panes on their behalf.
- Herdr only: wait (`herdr agent wait <name> --until done --until idle --timeout <ms>`) only if the
  user asks you to collect results; then read each summary with
  `herdr agent read <name> --source recent --lines 80` and give a combined report. Put any
  `db-changes/*.sql` files first, as action items for the user (you never run them).

## Cleanup (only when the user asks)

Closing a ticket is the user's call: `/rtw rm <name>` (removes container, worktree, and that
worktree's browser profile; keeps the branch). Close the Herdr tab with `herdr tab close <tab_id>`,
the Rex tab with `rex window close <window_id>` (or `rex kill <session_id>` if sessions were used),
or the Griz workspace with `griz workspace close <workspace_id>` (this kills its shells, so make sure
the pi session there is finished). Remove `~/.cache/rt-tickets/<name>.{md,sh}`.
