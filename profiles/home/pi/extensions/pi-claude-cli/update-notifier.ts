/**
 * Tells you when dmmulroy/pi-claude-cli has commits newer than the pin in this
 * directory's package.json, and updates it on request.
 *
 * - Startup: checks GitHub in the background at most once a day (never with
 *   --offline / PI_OFFLINE). Failures are silent.
 * - Pending update: a footer marker every session, and one notification per new
 *   upstream commit.
 * - /pi-claude-cli-upstream: check now, review, update, reload.
 *
 * All GitHub and npm work is done by scripts/update-pi-claude-cli.py in the
 * configs repo, so the terminal and Pi show the same facts.
 */

import { existsSync } from "node:fs";
import { mkdir, readFile, realpath, rename, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

const CHECK_INTERVAL_MS = 24 * 60 * 60 * 1000;
const STATUS_KEY = "pi-claude-cli-upstream";
const COMMAND = "/pi-claude-cli-upstream";

interface Summary {
  readonly upToDate: boolean;
  readonly current: string;
  readonly latest: string;
  readonly currentVersion?: string;
  readonly latestVersion?: string;
  readonly status?: string;
  readonly aheadBy?: number;
  readonly behindBy?: number;
  readonly commits?: ReadonlyArray<{ sha: string; subject: string; date: string }>;
  readonly filesChanged?: number;
  readonly additions?: number;
  readonly deletions?: number;
  readonly manifestChanges?: ReadonlyArray<string>;
  readonly compareUrl?: string;
}

interface State {
  readonly checkedAt: number;
  readonly summary: Summary;
  /** The latest upstream commit already announced, so each is announced once. */
  readonly notifiedLatest?: string;
}

const short = (sha: string) => sha.slice(0, 7);
const versioned = (sha: string, version?: string) => (version ? `${short(sha)} (v${version})` : short(sha));

const stateFile = () =>
  join(process.env.XDG_STATE_HOME || join(homedir(), ".local/state"), "dotfiles/pi-claude-cli-upstream.json");

async function readState(): Promise<State | undefined> {
  try {
    return JSON.parse(await readFile(stateFile(), "utf8")) as State;
  } catch {
    return undefined;
  }
}

async function writeState(state: State): Promise<void> {
  const file = stateFile();
  await mkdir(dirname(file), { recursive: true });
  const temporary = `${file}.${process.pid}.tmp`;
  await writeFile(temporary, `${JSON.stringify(state, null, 2)}\n`);
  await rename(temporary, file);
}

function headline(summary: Summary): string {
  const range = `${versioned(summary.current, summary.currentVersion)} → ${versioned(summary.latest, summary.latestVersion)}`;
  if (summary.status === "ahead") {
    const count = summary.aheadBy ?? 0;
    return `pi-claude-cli: ${count} new upstream commit${count === 1 ? "" : "s"} (${range})`;
  }
  return `pi-claude-cli: upstream is ${summary.status} relative to your pin (${range}); history may have been rewritten`;
}

function details(summary: Summary, maxCommits: number): string {
  const lines = [headline(summary)];
  const files = summary.filesChanged ?? 0;
  lines.push(`${files} file${files === 1 ? "" : "s"} changed (+${summary.additions ?? 0} −${summary.deletions ?? 0})`, "");
  const commits = summary.commits ?? [];
  for (const commit of commits.slice(-maxCommits)) lines.push(`• ${short(commit.sha)} ${commit.subject}`);
  if (commits.length > maxCommits) lines.push(`  …and ${commits.length - maxCommits} earlier`);
  if (summary.manifestChanges?.length) lines.push("", "package.json:", ...summary.manifestChanges.map((c) => `  ${c}`));
  if (summary.compareUrl) lines.push("", `Review: ${summary.compareUrl}`);
  return lines.join("\n");
}

export default function (pi: ExtensionAPI) {
  const here = dirname(fileURLToPath(import.meta.url));

  /** The configs repo: the nearest ancestor of this directory's real path with the updater. */
  const repo = async () => {
    let directory = await realpath(here);
    while (true) {
      const script = join(directory, "scripts/update-pi-claude-cli.py");
      if (existsSync(script)) return { root: directory, script };
      const parent = dirname(directory);
      if (parent === directory) return undefined;
      directory = parent;
    }
  };

  const pinnedSha = async () => {
    const manifest = await readFile(join(here, "package.json"), "utf8");
    return /tar\.gz\/([0-9a-f]{40})"/.exec(manifest)?.[1];
  };

  const runScript = async (args: string[], timeout: number) => {
    const location = await repo();
    if (!location) throw new Error("scripts/update-pi-claude-cli.py not found next to this extension");
    return pi.exec("python3", [location.script, ...args], { cwd: location.root, timeout });
  };

  let inFlight: Promise<State> | undefined;
  /** The cached answer while it is fresh and about the current pin; otherwise ask GitHub. */
  const check = (force: boolean): Promise<State> =>
    (inFlight ??= (async () => {
      const previous = await readState();
      const pin = await pinnedSha();
      const fresh = previous && Date.now() - previous.checkedAt < CHECK_INTERVAL_MS;
      if (!force && fresh && previous.summary.current === pin) return previous;
      const result = await runScript(["--check", "--json"], 60_000);
      if (result.code !== 0) throw new Error((result.stderr || result.stdout).trim() || `exit ${result.code}`);
      const state: State = {
        checkedAt: Date.now(),
        summary: JSON.parse(result.stdout) as Summary,
        notifiedLatest: previous?.notifiedLatest,
      };
      await writeState(state);
      return state;
    })().finally(() => {
      inFlight = undefined;
    }));

  /** Footer marker while an update is pending; one notification per new upstream commit. */
  const show = async (ctx: ExtensionContext, state: State, announce: boolean) => {
    const { summary } = state;
    if (summary.upToDate) {
      ctx.ui.setStatus(STATUS_KEY, undefined);
      return;
    }
    ctx.ui.setStatus(STATUS_KEY, summary.status === "ahead" ? `claude-cli ↑${summary.aheadBy}` : "claude-cli ⚠");
    if (!announce || state.notifiedLatest === summary.latest) return;
    ctx.ui.notify(`${details(summary, 5)}\n\nRun ${COMMAND} to review and update.`,
      summary.status === "ahead" ? "info" : "warning");
    await writeState({ ...state, notifiedLatest: summary.latest });
  };

  pi.on("session_start", (_event, ctx) => {
    if (!ctx.hasUI || process.env.PI_OFFLINE === "1" || process.argv.includes("--offline")) return;
    // In the background: startup never waits on GitHub. A session replaced
    // meanwhile leaves a stale ctx; offline and errors stay quiet.
    void check(false).then((state) => show(ctx, state, true)).catch(() => undefined);
  });

  pi.registerCommand("pi-claude-cli-upstream", {
    description: "Check dmmulroy/pi-claude-cli for upstream changes, review, and update the pin",
    handler: async (_args, ctx) => {
      let state: State;
      try {
        state = await check(true);
      } catch (error) {
        ctx.ui.notify(`pi-claude-cli upstream check failed: ${(error as Error).message}`, "error");
        return;
      }
      await show(ctx, state, false);
      const { summary } = state;
      if (summary.upToDate) {
        ctx.ui.notify(`pi-claude-cli is up to date at ${short(summary.current)}.`, "info");
        return;
      }
      const accepted = await ctx.ui.confirm(`Update pi-claude-cli to ${short(summary.latest)}?`, details(summary, 15));
      if (!accepted) {
        await writeState({ ...state, notifiedLatest: summary.latest });
        ctx.ui.notify(`Not updated. The footer marker stays until you update; ${COMMAND} to revisit.`, "info");
        return;
      }
      // Pin exactly what was reviewed, even if upstream moved meanwhile.
      const result = await runScript(["--yes", "--ref", summary.latest], 5 * 60_000);
      if (result.code !== 0) {
        const output = (result.stderr || result.stdout).trim().split("\n").slice(-8).join("\n");
        ctx.ui.notify(`pi-claude-cli update failed:\n${output}`, "error");
        return;
      }
      await writeState({
        checkedAt: Date.now(),
        summary: { upToDate: true, current: summary.latest, latest: summary.latest },
        notifiedLatest: summary.latest,
      });
      ctx.ui.setStatus(STATUS_KEY, undefined);
      const reload = await ctx.ui.confirm(
        "Reload Pi now?",
        `pi-claude-cli is pinned to ${short(summary.latest)}. The new provider code loads after a reload.\n` +
          "To share it, commit profiles/home/pi/extensions/pi-claude-cli/package.json and package-lock.json.",
      );
      if (reload) {
        await ctx.reload();
        return;
      }
      ctx.ui.notify("Updated. Run /reload before the next Claude model call.", "warning");
    },
  });
}
