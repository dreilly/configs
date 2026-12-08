"""Unit tests for the pi-claude-cli updater. No network, npm, or real files are changed."""

import importlib.util
import io
import json
from contextlib import redirect_stderr, redirect_stdout
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parent.parent
spec = importlib.util.spec_from_file_location("update_pi_claude_cli", ROOT / "scripts/update-pi-claude-cli.py")
updater = importlib.util.module_from_spec(spec)
spec.loader.exec_module(updater)

OLD, NEW = "a" * 40, "b" * 40


def tarball(sha):
    return updater.TARBALL.format(sha=sha)


class FakeGitHub:
    def __init__(self, target=NEW, status="ahead"):
        self.target, self.status = target, status

    def resolve(self, ref):
        return self.target

    def compare(self, old, new):
        return {"status": self.status, "ahead_by": 1, "behind_by": 0, "html_url": "https://example/compare",
                "commits": [{"sha": NEW, "commit": {"message": "fix: thing\n\nbody",
                                                   "author": {"date": "2026-12-01T00:00:00Z"}}}],
                "files": [{"filename": "src/episode.ts", "status": "modified", "additions": 3, "deletions": 1}]}

    def manifest(self, sha):
        if sha == OLD:
            return {"version": "0.12.0", "dependencies": {"effect": "4.0.3"}}
        return {"version": "0.13.0", "dependencies": {"effect": "4.0.4"}}


class UpdaterTests(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.extension = Path(temporary.name)
        self.write_pin(OLD)
        for name, value in (("EXTENSION", self.extension),
                            ("ENTRY", self.extension / "node_modules" / updater.PACKAGE / "index.ts")):
            patcher = patch.object(updater, name, value)
            patcher.start()
            self.addCleanup(patcher.stop)
        self.npm_calls = []

    def write_pin(self, sha, host_duplicate=False):
        (self.extension / "package.json").write_text(json.dumps({"dependencies": {updater.PACKAGE: tarball(sha)}}))
        packages = {f"node_modules/{updater.PACKAGE}": {"resolved": tarball(sha)}}
        if host_duplicate:
            packages["node_modules/@earendil-works/pi-ai"] = {}
        (self.extension / "package-lock.json").write_text(json.dumps({"packages": packages}))

    def fake_npm(self, command, check):
        self.npm_calls.append(command)
        self.write_pin(command[-1].rsplit("/", 1)[1])
        entry = self.extension / "node_modules" / updater.PACKAGE / "index.ts"
        entry.parent.mkdir(parents=True, exist_ok=True)
        entry.write_text("// upstream\n")

    def run_main(self, *args, github=None, answer="n", interactive=True):
        out, err = io.StringIO(), io.StringIO()
        with redirect_stdout(out), redirect_stderr(err):
            code = updater.main(list(args), github=github or FakeGitHub(), run=self.fake_npm,
                                ask=lambda _: answer, interactive=interactive)
        return code, out.getvalue(), err.getvalue()

    def test_check_shows_changes_without_running_npm(self):
        code, out, _ = self.run_main("--check")
        self.assertEqual(code, 0)
        self.assertEqual(self.npm_calls, [])
        for text in ("aaaaaaa (v0.12.0) -> bbbbbbb (v0.13.0)", "fix: thing", "M src/episode.ts",
                     "dependencies.effect: 4.0.3 -> 4.0.4", "https://example/compare", "nothing changed"):
            self.assertIn(text, out)
        self.assertIn(OLD, (self.extension / "package.json").read_text())

    def test_check_json_is_machine_readable(self):
        code, out, _ = self.run_main("--check", "--json")
        self.assertEqual(code, 0)
        summary = json.loads(out)
        self.assertEqual((summary["current"], summary["latest"], summary["upToDate"]), (OLD, NEW, False))
        self.assertEqual((summary["currentVersion"], summary["latestVersion"]), ("0.12.0", "0.13.0"))
        self.assertEqual(summary["commits"], [{"sha": NEW, "subject": "fix: thing", "date": "2026-12-01"}])
        self.assertEqual(summary["manifestChanges"], ["version: 0.12.0 -> 0.13.0", "dependencies.effect: 4.0.3 -> 4.0.4"])
        code, out, _ = self.run_main("--check", "--json", github=FakeGitHub(target=OLD))
        self.assertEqual(json.loads(out), {"upToDate": True, "current": OLD, "latest": OLD})
        self.assertEqual(self.npm_calls, [])

    def test_json_requires_check(self):
        with redirect_stderr(io.StringIO()), self.assertRaises(SystemExit):
            updater.main(["--json"], github=FakeGitHub())

    def test_up_to_date(self):
        code, out, _ = self.run_main(github=FakeGitHub(target=OLD))
        self.assertEqual(code, 0)
        self.assertIn("up to date", out)
        self.assertEqual(self.npm_calls, [])

    def test_declining_or_noninteractive_does_not_update(self):
        self.assertEqual(self.run_main(answer="n")[0], 0)
        code, _, err = self.run_main(interactive=False)
        self.assertEqual(code, 1)
        self.assertIn("--yes", err)
        self.assertEqual(self.npm_calls, [])

    def test_yes_updates_pin_with_safe_npm_flags(self):
        code, out, _ = self.run_main("--yes")
        self.assertEqual(code, 0, out)
        self.assertEqual(len(self.npm_calls), 1)
        command = self.npm_calls[0]
        for flag in ("--save-exact", "--ignore-scripts", "--legacy-peer-deps", "--omit=dev"):
            self.assertIn(flag, command)
        self.assertEqual(command[-1], f"{updater.PACKAGE}@{tarball(NEW)}")
        self.assertIn(NEW, (self.extension / "package.json").read_text())

    def test_rewritten_history_is_flagged(self):
        _, out, _ = self.run_main("--check", github=FakeGitHub(status="diverged"))
        self.assertIn("WARNING: target is diverged", out)

    def test_unpinned_spec_is_rejected(self):
        with self.assertRaises(updater.UpdateError):
            updater.pinned_sha({"dependencies": {updater.PACKAGE: "github:dmmulroy/pi-claude-cli"}})

    def test_duplicate_host_package_fails_verification(self):
        self.write_pin(NEW, host_duplicate=True)
        with self.assertRaises(updater.UpdateError):
            updater.verify(NEW)

    def test_repository_pin_is_valid(self):
        manifest = json.loads((ROOT / "profiles/home/pi/extensions/pi-claude-cli/package.json").read_text())
        self.assertRegex(updater.pinned_sha(manifest), r"^[0-9a-f]{40}$")


if __name__ == "__main__":
    unittest.main()
