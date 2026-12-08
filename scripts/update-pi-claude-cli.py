#!/usr/bin/env python3
"""Show and apply upstream updates to the pinned pi-claude-cli extension (stdlib only).

    scripts/update-pi-claude-cli.py --check     # show what changed upstream; change nothing
    scripts/update-pi-claude-cli.py             # show, ask, then update the pin and lockfile
    scripts/update-pi-claude-cli.py --yes       # same, without asking
    scripts/update-pi-claude-cli.py --ref SHA   # pin a specific commit, tag, or branch
    scripts/update-pi-claude-cli.py --check --json   # machine-readable summary (Pi notifier)
"""

import argparse
import json
from pathlib import Path
import re
import subprocess
import sys
import urllib.error
import urllib.request

ROOT = Path(__file__).resolve().parent.parent
# Home profile only: work machines do not link or install this extension.
EXTENSION = ROOT / "profiles/home/pi/extensions/pi-claude-cli"
REPO = "dmmulroy/pi-claude-cli"
PACKAGE = "@saccolabs/pi-claude-cli"
ENTRY = EXTENSION / "node_modules" / PACKAGE / "index.ts"
TARBALL = "https://codeload.github.com/" + REPO + "/tar.gz/{sha}"
NPM = ["npm", "install", "--save-exact", "--omit=dev", "--ignore-scripts", "--legacy-peer-deps",
       "--no-audit", "--no-fund", "--prefix", str(EXTENSION)]
WATCHED = ("dependencies", "peerDependencies", "engines")


class UpdateError(Exception):
    pass


def pinned_sha(manifest):
    spec = manifest.get("dependencies", {}).get(PACKAGE, "")
    match = re.fullmatch(r"https://codeload\.github\.com/" + re.escape(REPO) + r"/tar\.gz/([0-9a-f]{40})", spec)
    if not match:
        raise UpdateError(f"{PACKAGE} in package.json is not pinned to a full upstream commit: {spec!r}")
    return match.group(1)


def fetch_json(url):
    request = urllib.request.Request(url, headers={"Accept": "application/vnd.github+json",
                                                   "User-Agent": "configs-update-pi-claude-cli"})
    try:
        with urllib.request.urlopen(request, timeout=30) as response:
            return json.load(response)
    except urllib.error.HTTPError as error:
        hint = " (GitHub API rate limit; try again later)" if error.code in (403, 429) else ""
        raise UpdateError(f"GitHub request failed: {error.code} {url}{hint}") from error
    except urllib.error.URLError as error:
        raise UpdateError(f"GitHub request failed: {error.reason} ({url})") from error


class GitHub:
    api = "https://api.github.com/repos/" + REPO

    def resolve(self, ref):
        return fetch_json(f"{self.api}/commits/{ref}")["sha"]

    def compare(self, old, new):
        return fetch_json(f"{self.api}/compare/{old}...{new}")

    def manifest(self, sha):
        return fetch_json(f"https://raw.githubusercontent.com/{REPO}/{sha}/package.json")


def manifest_changes(old, new):
    lines = []
    if old.get("version") != new.get("version"):
        lines.append(f"  version: {old.get('version')} -> {new.get('version')}")
    for field in WATCHED:
        before, after = old.get(field, {}), new.get(field, {})
        for name in sorted(set(before) | set(after)):
            if before.get(name) != after.get(name):
                lines.append(f"  {field}.{name}: {before.get(name, '(none)')} -> {after.get(name, '(removed)')}")
    return lines


def subject(commit):
    message = commit["commit"].get("message") or ""
    return message.splitlines()[0] if message else ""


def commit_date(commit):
    return (commit["commit"].get("author") or {}).get("date", "")[:10]


def report(old, new, comparison, old_manifest, new_manifest):
    """Everything needed to judge an update, as plain text."""
    lines = [f"pi-claude-cli: {old[:7]} (v{old_manifest.get('version')}) -> "
             f"{new[:7]} (v{new_manifest.get('version')})", ""]
    status = comparison.get("status")
    if status == "behind":
        lines += [f"WARNING: this is a downgrade ({comparison.get('behind_by')} commits older than the pin).", ""]
    elif status != "ahead":
        lines += [f"WARNING: target is {status} relative to the current pin "
                  f"(behind by {comparison.get('behind_by')}). Upstream history may have been rewritten.", ""]
    commits = comparison.get("commits", [])
    lines.append(f"Commits ({comparison.get('ahead_by', len(commits))}):")
    for commit in commits:
        lines.append(f"  {commit['sha'][:7]} {commit_date(commit)} {subject(commit)}")
    files = comparison.get("files", [])
    additions = sum(f.get("additions", 0) for f in files)
    deletions = sum(f.get("deletions", 0) for f in files)
    lines += ["", f"Files changed: {len(files)} (+{additions} -{deletions})"]
    for item in files:
        lines.append(f"  {item.get('status', '?')[:1].upper()} {item['filename']}")
    changes = manifest_changes(old_manifest, new_manifest)
    lines += ["", "package.json:" if changes else "package.json: no version/dependency/engine changes"]
    lines += changes
    lines += ["", f"Review: {comparison.get('html_url', f'https://github.com/{REPO}/compare/{old}...{new}')}"]
    return "\n".join(lines)


def summary(old, new, comparison, old_manifest, new_manifest):
    """The same facts as report(), for the Pi update notifier."""
    files = comparison.get("files", [])
    return {
        "upToDate": False, "current": old, "latest": new,
        "currentVersion": old_manifest.get("version"), "latestVersion": new_manifest.get("version"),
        "status": comparison.get("status"), "aheadBy": comparison.get("ahead_by", 0),
        "behindBy": comparison.get("behind_by", 0),
        "commits": [{"sha": c["sha"], "subject": subject(c), "date": commit_date(c)}
                    for c in comparison.get("commits", [])],
        "filesChanged": len(files),
        "additions": sum(f.get("additions", 0) for f in files),
        "deletions": sum(f.get("deletions", 0) for f in files),
        "manifestChanges": [line.strip() for line in manifest_changes(old_manifest, new_manifest)],
        "compareUrl": comparison.get("html_url", f"https://github.com/{REPO}/compare/{old}...{new}"),
    }


def verify(new):
    manifest = json.loads((EXTENSION / "package.json").read_text())
    if pinned_sha(manifest) != new:
        raise UpdateError("package.json was not pinned to the requested commit")
    lock = json.loads((EXTENSION / "package-lock.json").read_text())
    if not lock["packages"][f"node_modules/{PACKAGE}"]["resolved"].endswith(new):
        raise UpdateError("package-lock.json does not resolve the requested commit")
    duplicates = [name for name in lock["packages"] if name.startswith("node_modules/@earendil-works/")]
    if duplicates:
        raise UpdateError(f"Pi host packages were installed as dependencies: {duplicates}")
    if not ENTRY.is_file():
        raise UpdateError(f"Missing extension entry point: {ENTRY}")


def main(argv=None, github=None, run=subprocess.run, ask=input, interactive=None):
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--check", action="store_true", help="show available changes without updating")
    parser.add_argument("--yes", "-y", action="store_true", help="update without asking")
    parser.add_argument("--ref", default="HEAD", help="upstream commit, tag, or branch (default: default branch)")
    parser.add_argument("--json", action="store_true", help="with --check: print a JSON summary")
    args = parser.parse_args(argv)
    if args.json and not args.check:
        parser.error("--json requires --check")
    github = github or GitHub()
    interactive = sys.stdin.isatty() if interactive is None else interactive
    try:
        old = pinned_sha(json.loads((EXTENSION / "package.json").read_text()))
        new = github.resolve(args.ref)
        if new == old:
            if args.json:
                print(json.dumps({"upToDate": True, "current": old, "latest": new}))
            else:
                print(f"pi-claude-cli is up to date at {old[:7]} ({args.ref}).")
            return 0
        facts = (old, new, github.compare(old, new), github.manifest(old), github.manifest(new))
        if args.json:
            print(json.dumps(summary(*facts)))
            return 0
        print(report(*facts))
        print()
        if args.check:
            print("Check only: nothing changed. Run without --check to update.")
            return 0
        if not args.yes:
            if not interactive:
                print("Not updating: rerun with --yes to update noninteractively.", file=sys.stderr)
                return 1
            if ask(f"Update pin to {new[:7]}? [y/N] ").strip().lower() not in ("y", "yes"):
                print("Not updated.")
                return 0
        run([*NPM, f"{PACKAGE}@{TARBALL.format(sha=new)}"], check=True)
        verify(new)
    except (UpdateError, OSError, KeyError, ValueError, subprocess.CalledProcessError) as error:
        print(f"Update failed: {error}", file=sys.stderr)
        return 1
    print(f"\nUpdated pi-claude-cli to {new[:7]}. Changed: "
          "profiles/home/pi/extensions/pi-claude-cli/package.json and package-lock.json.")
    print("Next: /reload (or restart Pi). After you commit, other machines: pull, then ./setup.sh.")
    return 0


if __name__ == "__main__":
    sys.exit(main())
