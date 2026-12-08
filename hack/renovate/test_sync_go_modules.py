# SPDX-License-Identifier: Apache-2.0
# Copyright (c) 2026 NVIDIA Corporation

import json
import os
from pathlib import Path
import subprocess
import tempfile
import unittest
import zipfile


HELPER = Path(__file__).with_name("sync-go-modules.sh").resolve()


class SyncGoModulesTest(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory(dir="/tmp")
        self.addCleanup(self.temporary.cleanup)
        self.directory = Path(self.temporary.name)
        self.root = self.directory / "repository with spaces"
        self.root.mkdir()
        self.proxy = self.directory / "proxy"
        self.workspaces = self.directory / "workspaces"
        self.workspaces.mkdir()
        self.env = {
            **os.environ,
            "GOPROXY": self.proxy.as_uri(),
            "GOSUMDB": "off",
            "GONOPROXY": "none",
            "GOTOOLCHAIN": "local",
            "GOMODCACHE": str(self.directory / "module-cache"),
            "GOCACHE": str(self.directory / "build-cache"),
            "GOWORK": "off",
            "TMPDIR": str(self.workspaces),
            "GOFLAGS": "",
        }
        for version in ("v1.0.0", "v1.1.0", "v1.2.0"):
            self.publish("shared", version, "package shared\nconst Value = 1\n")
        for name, shared in (("older", "v1.0.0"), ("newer", "v1.1.0")):
            self.publish(
                name,
                "v1.0.0",
                f'package {name}\nimport "example.test/shared"\n'
                "const Value = shared.Value\n",
                f"require example.test/shared {shared}\n",
            )
        self.write("go.mod", "module example.test/deprecated\n\ngo 1.23.0\n")
        self.write(
            "sdk/go.mod",
            "module example.test/sdk\n\ngo 1.23.0\n\n"
            "require example.test/older v1.0.0\n",
        )
        self.write(
            "sdk/sdk.go",
            'package sdk\nimport "example.test/older"\nconst Value = older.Value\n',
        )
        self.write(
            "cli/go.mod",
            "module example.test/cli\n\ngo 1.23.0\n\n"
            "require example.test/sdk v0.0.0\n\n"
            "replace example.test/sdk => ../sdk\n",
        )
        self.write(
            "cli/cli.go",
            'package cli\nimport "example.test/sdk"\nconst Value = sdk.Value\n',
        )
        self.write(
            "exporter/go.mod",
            "module example.test/exporter\n\ngo 1.23.0\n\n"
            "require example.test/newer v1.0.0\n",
        )
        self.write(
            "exporter/exporter.go",
            'package exporter\nimport "example.test/newer"\nconst Value = newer.Value\n',
        )
        for module in ("sdk", "cli", "exporter"):
            self.run_command("go", "mod", "tidy", cwd=self.root / module)
        self.run_command("git", "init", "-q")
        self.run_command("git", "add", ".")

    def write(self, relative, contents):
        destination = self.root / relative
        destination.parent.mkdir(parents=True, exist_ok=True)
        destination.write_text(contents)

    def publish(self, name, version, source, requirements=""):
        module = f"example.test/{name}"
        directory = self.proxy / module / "@v"
        directory.mkdir(parents=True, exist_ok=True)
        manifest = f"module {module}\n\ngo 1.23.0\n\n{requirements}"
        (directory / f"{version}.mod").write_text(manifest)
        (directory / f"{version}.info").write_text(json.dumps({
            "Version": version, "Time": "2026-01-01T00:00:00Z",
        }))
        with zipfile.ZipFile(directory / f"{version}.zip", "w") as archive:
            archive.writestr(f"{module}@{version}/go.mod", manifest)
            archive.writestr(f"{module}@{version}/{name}.go", source)
        versions = sorted(path.stem for path in directory.glob("*.mod"))
        (directory / "list").write_text("\n".join(versions) + "\n")

    def run_command(self, *command, cwd=None, check=True):
        result = subprocess.run(
            command, cwd=cwd or self.root, env=self.env,
            capture_output=True, text=True, timeout=30,
        )
        if check:
            self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        return result

    def manifests(self):
        return {
            str(path.relative_to(self.root)): path.read_bytes()
            for pattern in ("go.mod", "go.sum")
            for path in self.root.rglob(pattern)
        }

    def test_aligns_selected_versions_and_preserves_local_modules(self):
        root_manifest = (self.root / "go.mod").read_bytes()
        self.assertIn("example.test/shared v1.0.0 // indirect",
                      (self.root / "sdk/go.mod").read_text())
        self.run_command("bash", str(HELPER))
        for module in ("sdk", "cli", "exporter"):
            with self.subTest(module=module):
                manifest = (self.root / module / "go.mod").read_text()
                self.assertIn("example.test/shared v1.1.0 // indirect", manifest)
                self.assertNotIn("v1.2.0", manifest)
                self.assertIn("go 1.23.0", manifest)
        cli = (self.root / "cli/go.mod").read_text()
        self.assertIn("example.test/sdk v0.0.0", cli)
        self.assertIn("replace example.test/sdk => ../sdk", cli)
        sdk = (self.root / "sdk/go.mod").read_text()
        self.assertNotIn("replace", sdk)
        self.assertNotIn("exclude", sdk)
        self.assertEqual((self.root / "go.mod").read_bytes(), root_manifest)
        self.assertFalse(list(self.root.rglob("go.work*")))
        self.assertEqual(list(self.workspaces.iterdir()), [])
        self.assertEqual(self.env["GOWORK"], "off")

    def test_repeat_sync_and_tidy_preserve_manifests(self):
        self.run_command("bash", str(HELPER))
        expected = self.manifests()
        for module in ("sdk", "cli", "exporter"):
            self.run_command("go", "mod", "tidy", cwd=self.root / module)
        self.assertEqual(self.manifests(), expected)
        self.run_command("bash", str(HELPER))
        self.assertEqual(self.manifests(), expected)
        self.assertEqual(list(self.workspaces.iterdir()), [])

    def test_failure_removes_temporary_workspace(self):
        self.write(
            "exporter/go.mod",
            "module example.test/exporter\n\ngo 1.23.0\n\n"
            "require example.test/missing v1.0.0\n",
        )
        self.write("exporter/exporter.go", 'package exporter\nimport _ "example.test/missing"\n')
        result = self.run_command("bash", str(HELPER), check=False)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("example.test/missing", result.stderr)
        self.assertEqual(list(self.workspaces.iterdir()), [])
        self.assertFalse(list(self.root.rglob("go.work*")))


if __name__ == "__main__":
    unittest.main()
