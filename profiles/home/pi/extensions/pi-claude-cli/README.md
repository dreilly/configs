# Claude subscription provider for Pi

This directory is a small installation manifest for
[dmmulroy/pi-claude-cli](https://github.com/dmmulroy/pi-claude-cli), not a fork or
copy of its source. It belongs to the **home profile only**; work machines never
link it or install its dependencies. On home, setup links it as a unit:

```text
~/.pi/agent/extensions/pi-claude-cli -> <configs>/profiles/home/pi/extensions/pi-claude-cli
```

Switching a machine to `--profile work` removes the link, as for other profile
resources.

The manifest loads upstream's entry point directly from `node_modules`, plus a
small local `update-notifier.ts` (see Updates). The
GitHub archive URL in `package.json` pins one upstream commit (the single source
of truth for the installed version), and `package-lock.json` locks its runtime
dependencies. `node_modules` is ignored.
Do not also run `pi install git:github.com/dmmulroy/pi-claude-cli`: that would
load a second copy of the provider.

## Install and sign in

Requirements: macOS/Linux, Node 22.18+, Pi, npm, and Claude Code 2.1.265+ on PATH.
A Claude Pro/Max subscription is used through Claude Code's own login.

From the configs repo root:

```sh
./setup.sh --profile home          # links it and installs dependencies
claude auth login                 # interactive; choose your subscription account
claude auth status
```

Setup uses `npm ci --omit=dev --ignore-scripts --legacy-peer-deps` here. Pi
supplies its own host packages, so installing their peer copies is unnecessary.
If using `./setup.sh --skip-deps`, install this extension's dependencies separately:

```sh
npm ci --omit=dev --ignore-scripts --legacy-peer-deps --no-audit --no-fund \
  --prefix profiles/home/pi/extensions/pi-claude-cli
```

Restart Pi (or `/reload`), then run:

```text
/pi-claude-cli-status
/pi-claude-cli-models
/model
```

The home profile starts on `pi-claude-cli/claude-opus-5-5` at medium thinking
(`profiles/home/pi/settings.json`); Ctrl+P also cycles to the Codex models. Other
Claude models are under **pi-claude-cli** in `/model` (not `anthropic` or
`github-copilot`, which bill differently). Model IDs come from your installed CLI
and account:

```sh
pi --list-models pi-claude-cli
pi --provider pi-claude-cli --model <model-id-from-the-list>
```

Pi still owns prompts, tools, history, and compaction. Claude Code owns login;
Pi's `/login` is not the login mechanism for this provider. Credentials stay in
Claude Code's local storage, never in this repository. The provider removes
API-key/alternate-provider environment overrides from its Claude subprocesses.
Usage-credit continuation remains disabled by default; its guard stops further
calls after the CLI reports credit billing, but cannot undo an already charged
call. No extra environment configuration is needed.

## Updates

Claude Code and this extension are updated separately:

- Claude Code: `claude update` or `/pi-claude-cli-update` inside Pi.
- Extension: you are told, but nothing updates without your confirmation.

  **In Pi:** on startup, the notifier checks GitHub in the background at most
  once a day (skipped with `--offline`/`PI_OFFLINE=1`; failures are silent).
  When upstream has newer commits, the footer shows `claude-cli ↑N` in every
  session until you update, and you get one notification per new upstream
  commit listing the commit subjects. `/pi-claude-cli-upstream` checks now,
  shows the changes, asks, updates the pin to exactly the reviewed commit, and
  offers to reload. The check cache is
  `~/.local/state/dotfiles/pi-claude-cli-upstream.json`.

  **In a terminal**, the same check and update, from the configs repo root:

  ```sh
  scripts/update-pi-claude-cli.py --check   # what changed upstream; changes nothing
  scripts/update-pi-claude-cli.py           # same report, asks, then updates
  ```

  The report shows the pinned and latest commits with versions, every upstream
  commit in between, the files changed, any version/dependency/engine changes in
  upstream's `package.json`, and a GitHub compare link. It warns on downgrades or
  rewritten upstream history. On confirmation it updates only this directory's
  `package.json` and `package-lock.json` (npm with `--ignore-scripts`, no Pi host
  duplicates) and verifies the result. Then `/reload` Pi.

  `--yes` skips the prompt; `--ref <sha|tag|branch>` pins something other than
  upstream's default branch, including rolling back to a previous commit.

  To spread an update, commit those two files; other home machines pull and run
  `./setup.sh`, which installs exactly the locked version. The repo's Git
  history of `package.json` is the record of which upstream commit you ran when.

`pi update --extensions` does not update this repo-managed, pinned dependency.
See upstream's README for optional settings, tracing, and runtime details.
