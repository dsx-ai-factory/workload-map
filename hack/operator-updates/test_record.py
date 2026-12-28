# SPDX-License-Identifier: Apache-2.0
# Copyright (c) 2026 NVIDIA Corporation

import json
import os
from pathlib import Path
import shlex
import shutil
import subprocess
import sys
import tempfile
import unittest

HERE = Path(__file__).resolve()
BRANCH = "renovate-operators/jobset/update"
REF = "refs/heads/" + BRANCH
PINS = Path("hack/e2e/global.env")
DIRECTORY = Path("test/e2e/recorded_data/jobset/v2/jobset")
RECORDING = DIRECTORY / "running.yaml"
RETIRED = DIRECTORY / "retired.yaml"
AUTHOR = "github-actions[bot] <123+github-actions[bot]@users.noreply.github.com>"
URL = "https://github.com/example/repo/actions/runs/42"


def git(root, *args, data=None):
    return subprocess.check_output(["git", "-C", root, *args], input=data, text=True)


def write(path, text):
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(text)


def github(args, root, case):
    if args[0] != "api":
        return
    endpoint = args[1]
    if endpoint == "users/github-actions[bot]":
        assert args[2:] == ["--jq", ".id"]
        print("123")
        return
    if endpoint == "graphql":
        if "pullRequests" not in " ".join(args):
            resource = {"state": "CLOSED" if case == "closed issue" else "OPEN",
                        "repository": {"visibility": "PRIVATE" if case == "private issue" else "PUBLIC"}}
            return {"data": {"resource": resource}}
        target = {"oid": os.environ["TIP"], "status": {"context": {"state": os.environ.get("PR_STATE")}}}
        node = {"url": "https://github.com/example/repo/pull/1", "isDraft": False,
                "isCrossRepository": case == "cross-fork", "headRef": {"target": target}}
        nodes = [] if case == "no PR" else [node] * (2 if case == "two PRs" else 1)
        return {"data": {"repository": {"pullRequests": {"nodes": nodes}}}}
    if "/statuses/" in endpoint:
        sha = endpoint.rsplit("/", 1)[-1]
        state = next(arg[6:] for arg in args if arg.startswith("state="))
        with open(os.environ["STATUSES"], "a") as f:
            print(state, sha, git(root, "ls-remote", "origin", REF).split()[0], file=f)
        if state == "success":
            marker = Path(os.environ["RUNNER_TEMP"]) / "retry"
            if case == "status unavailable" or (case == "status transient" and not marker.exists()):
                marker.touch()
                raise SystemExit(1)
        return {}
    request = json.load(sys.stdin)
    if endpoint.endswith("/trees"):
        assert request["base_tree"] == git(root, "rev-parse", "HEAD^{tree}").strip()
        entries = {item["path"]: item for item in request["tree"]}
        assert set(entries) == {str(RECORDING), str(RETIRED)}
        assert entries[str(RECORDING)]["content"] == git(root, "show", f":{RECORDING}")
        assert entries[str(RETIRED)]["sha"] is None
        assert all(e["mode"] == "100644" and e["type"] == "blob" for e in entries.values())
        return {"sha": git(root, "write-tree").strip()}
    assert endpoint.endswith("/commits") and set(request) == {"message", "parents", "tree"}
    with open(os.environ["TRACE"], "a") as f:
        print("sign", file=f)
    assert request["parents"] == [os.environ["TIP"]]
    assert "Signed-off-by: " + AUTHOR in request["message"] and URL in request["message"]
    oid = git(root, "commit-tree", request["tree"], "-p", request["parents"][0], data=request["message"]).strip()
    payload = git(root, "cat-file", "commit", oid)
    signature = "test signature\n"
    raw = payload.replace("\n\n", "\ngpgsig test signature\n \n\n", 1)
    sha = git(root, "hash-object", "-t", "commit", "--stdin", data=raw).strip()
    return {"sha": "f" * 40 if case == "wrong signed SHA" else sha,
            "verification": {"verified": case != "unsigned", "payload": payload, "signature": signature}}


def service(tool, args):
    env = os.environ
    root, case = Path(env["SOURCE"]), env["SCENARIO"]
    command = " ".join([tool, *args[:1]])
    with open(env["TRACE"], "a") as f:
        print(command, file=f)
    if command == case:
        raise SystemExit(1)
    if tool in {"kind", "make", "kubectl", "go", "operator-updates"}:
        assert not any(env.get(key) for key in ("GH_TOKEN", "GITHUB_TOKEN", "RENOVATE_TOKEN"))
    if tool == "operator-updates":
        assert args == ["plan", "jobset", "main"]
        return {"plan": {"group": "jobset", "pins": {"JOBSET_VERSION": "example/jobset"},
                         "versionPins": {"jobset": ["JOBSET_VERSION"]}, "workloads": ["jobset"],
                         "branch": BRANCH, "webhookMode": "auto"}, "config": {}}
    if tool == "gh":
        assert env.get("GH_TOKEN") and not env.get("GITHUB_TOKEN") and not env.get("RENOVATE_TOKEN")
        assert Path.cwd().resolve() != root.resolve()
        return github(args, root, case)
    if tool == "docker":
        assert args[0] == "run" and "dummy" in args
        if "renovate-config-validator" in args:
            assert not env.get("RENOVATE_TOKEN") and args[args.index("--network") + 1] == "none"
        else:
            assert args[-1] == "renovate" and env["RENOVATE_TOKEN"] and env["RENOVATE_GIT_AUTHOR"] == AUTHOR
    if command == "kind get" and case == "cluster exists":
        print(env["CLUSTER_NAME"])
    elif command == "make e2e-up":
        assert not any(env.get(key) for key in ("JOBSET_VERSION", "FLOW", "KIND_NODE_IMAGE", "E2E_LABELS", "E2E_FOCUS"))
        Path(env["KUBECONFIG"]).touch()
        write(root / "hack/e2e/operators" / (".installed-versions-" + env["CLUSTER_NAME"]), "jobset=v2\n")
    elif command == "kubectl version":
        return {"serverVersion": {"gitVersion": "v1.35.0"}}
    elif command == "kubectl get":
        return {"items": []}
    elif command == "go test" and "./flows" in args:
        assert not env.get("GOFLAGS")
        assert "-ginkgo.dry-run" in args and "-ginkgo.label-filter=jobset" in args
        if case != "missing proof":
            report = next(arg.split("=", 1)[1] for arg in args if arg.startswith("-ginkgo.json-report="))
            write(Path(report), "discovered")
    elif command == "make record-e2e":
        reports = Path(next(arg.split("=", 1)[1] for arg in args if arg.startswith("E2E_REPORT_DIR=")))
        write(root / RECORDING, "schemaVersion: 1\n")
        write(reports / "actual.json", "wrong" if case == "wrong proof" else "discovered")
    elif command == "go test":
        assert "../../hack/operator-updates/recording_audit_test.go" in args and args[-1] == "jobset"
        reports = Path(args[-2])
        assert (reports / "expected.json").read_text() == (reports / "actual.json").read_text()
    elif command == "kind delete" and case == "cleanup changes recording":
        write(root / RECORDING, "changed by cleanup\n")
    elif command == "kind delete" and case == "cleanup adds file":
        write(root / "unexpected.go", "unverified file\n")
    elif command == "make check":
        sha = git(root, "rev-parse", "HEAD").strip()
        write(root.parent / "tested", sha)
        if case == "lease":
            git(root.parent / "remote", "update-ref", REF, env["BASE"])
        if case == "dirty":
            write(root / "surprise", "presubmit left this file\n")
        if case == "sibling":
            git(root, "commit", "--amend", "-qm", "different commit, same parent")


class RecordingFilters(unittest.TestCase):
    def test_record_e2e_flags(self):
        with tempfile.TemporaryDirectory() as directory:
            go = Path(directory) / "go"
            write(go, "#!/bin/sh\nprintf '%s\\n' \"$@\"\n")
            go.chmod(0o755)
            env = {"PATH": directory + os.pathsep + os.environ["PATH"], "KUBECONFIG": os.devnull, "VERSION": "test"}
            for label, flow in (("", ""), ("does-not-exist", ""), ("pod", "does-not-exist"), ("pod", "running")):
                with self.subTest(label=label, flow=flow):
                    output = subprocess.check_output(
                        ["make", "-s", "record-e2e", f"WORKLOADS={label}", f"FLOW={flow}"],
                        cwd=HERE.parents[2], env=env, text=True,
                    )
                    args = output.splitlines()
                    flags = args[args.index("-args", args.index("./flows")) + 1:]
                    self.assertIn("-ginkgo.fail-on-empty", flags)
                    if label:
                        self.assertIn(f"-ginkgo.label-filter={label}", flags)
                    if flow:
                        self.assertIn(f"-ginkgo.focus={flow}", flags)


class Lifecycle(unittest.TestCase):
    def invoke(self, case="", state=None):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        work = Path(temp.name).resolve()
        root = work / "source"
        root.mkdir()
        bins = work / "bin"
        shim = bins / "operator-updates"
        write(shim, "#!/bin/sh\nexec " + shlex.join([sys.executable, str(HERE)]) + ' "$0" "$@"\n')
        shim.chmod(0o755)
        for command in ("gh", "make", "kind", "kubectl", "go", "docker"):
            (bins / command).symlink_to(shim)
        git(root, "init", "--object-format=sha1", "-qb", "main")
        git(root, "config", "user.name", AUTHOR.split(" <")[0])
        git(root, "config", "user.email", AUTHOR.split(" <")[1][:-1])
        git(root, "config", "commit.gpgsign", "false")
        git(root, "init", "--object-format=sha1", "-q", "--bare", str(work / "remote"))
        git(root, "remote", "add", "origin", str(work / "remote"))
        tools = ("KIND_VERSION", "KUBECTL_VERSION", "HELM_VERSION")
        def defaults(value):
            pins = dict.fromkeys(tools, "v1") | {"JOBSET_VERSION": value}
            return "".join(f'{k}="${{{k}:-{v}}}"\n' for k, v in pins.items())

        write(root / PINS, defaults("v1"))
        write(root / RETIRED, "old fixture\n")
        write(root / ".gitignore", ".installed-versions-*\n")
        (root / "test/e2e").mkdir(parents=True, exist_ok=True)
        git(root, "add", ".")
        git(root, "commit", "-qm", "workflow checkout")
        checkout = git(root, "rev-parse", "HEAD").strip()
        write(root / "README", "the base advanced before Renovate ran\n")
        if case == "policy changed":
            write(root / "hack/e2e/operators/jobset/check-updates.sh", "# revised release policy\n")
        git(root, "add", ".")
        git(root, "commit", "-qm", "advance base")
        base = git(root, "rev-parse", "HEAD").strip()
        git(root, "push", "-q", "origin", "main")
        write(root / PINS, defaults("v2"))
        git(root, "commit", "-qam", "pin update")
        if case == "legacy":
            (root / RETIRED).unlink()
            header = "# SPDX-License-Identifier: Apache-2.0\n# Copyright (c) 2026 NVIDIA Corporation\n\n"
            write(root / RECORDING, header + "schemaVersion: 1\n# initial recording\n")
            git(root, "add", ".")
            git(root, "commit", "-qsm", "existing recording with no status")
            write(root / RECORDING, header + "schemaVersion: 1\n")
            git(root, "commit", "-qam", "adjust another recording")
        tip = git(root, "rev-parse", "HEAD").strip()
        git(root, "push", "-q", "origin", "HEAD:" + REF)
        env = dict(PATH=str(bins) + os.pathsep + os.environ["PATH"],
                   TRACE=str(work / "trace"), STATUSES=str(work / "statuses"), SCENARIO=case,
                   BASE=base, TIP=tip, PR_STATE=state or "",
                   GITHUB_ACTIONS="true", GITHUB_REPOSITORY="example/repo", GITHUB_RUN_ID="42",
                   GITHUB_RUN_ATTEMPT="1", E2E_UPDATE_BASE_BRANCH="main", E2E_UPDATE_GROUP="jobset",
                   E2E_UPDATE_RUN_URL=URL, E2E_OPERATOR_TRACKING_ISSUE="https://github.com/example/repo/issues/1",
                   RENOVATE_IMAGE="dummy",
                   GOFLAGS="-run=none", JOBSET_VERSION="caller", FLOW="caller", KIND_NODE_IMAGE="caller", E2E_FOCUS="caller", E2E_LABELS="caller")
        env.update(dict.fromkeys(tools, "v1"))
        if case == "tool pin":
            env["HELM_VERSION"] = "wrong"
        if case == "invalid run ID":
            env["GITHUB_RUN_ID"] = "abc"
        if case == "invalid issue URL":
            env["E2E_OPERATOR_TRACKING_ISSUE"] = "https://example.org/issues/1"
        def run_stage(stage):
            repo, runner = work / stage, work / (stage + "-temp")
            runner.mkdir()
            if stage == "prepare" and case == "checkout artifacts":
                runner = repo
            git(work, "clone", "-qn", "--no-local", str(work / "remote"), str(repo))
            git(repo, "checkout", "-q", "--detach", checkout)
            git(repo, "config", "user.name", AUTHOR.split(" <")[0])
            git(repo, "config", "user.email", AUTHOR.split(" <")[1][:-1])
            git(repo, "config", "commit.gpgsign", "false")
            hook = repo / ".git/hooks/pre-push"
            write(hook, "#!/bin/sh\nexit 1\n")  # Authenticated publication must bypass checkout hooks.
            hook.chmod(0o755)
            inputs = {"sign": ("record", "recordings.patch"), "check": ("sign", "recordings.bundle"),
                      "publish": ("sign", "recordings.bundle")}
            if stage in inputs and env.get("E2E_CHECK_RESULT") != "failure":
                producer, filename = inputs[stage]
                (runner / "transfer").mkdir()
                shutil.copy(work / (producer + "-temp") / "transfer" / filename, runner / "transfer" / filename)
            output = work / (stage + "-output")
            job = dict(env, RUNNER_TEMP=str(runner), SOURCE=str(repo), HOME=str(runner), GITHUB_OUTPUT=str(output))
            if stage in ("prepare", "sign", "publish"):
                job["GH_TOKEN"] = "test"
            result = subprocess.run([sys.executable, "-I", HERE.with_name("record.py"), stage],
                                    cwd=repo, env=job, text=True, stdout=subprocess.PIPE, stderr=subprocess.STDOUT)
            if output.exists():
                for line in output.read_text().splitlines():
                    key, value = line.split("=", 1)
                    env["E2E_" + key.upper()] = value
            if stage == "record" and case == "unrelated patch" and not result.returncode:
                # A matching tree digest must still reject changes outside the recording paths.
                git(repo, "read-tree", env["E2E_TREE"])
                write(repo / "README", "unrelated edit\n")
                git(repo, "add", "README")
                env["E2E_TREE"] = git(repo, "write-tree").strip()
                write(runner / "transfer/recordings.patch", git(repo, "diff", "--cached", "--binary", tip))
            return result

        result = run_stage("prepare")
        if env.get("E2E_HEAD"):
            for stage in ("record", "sign", "check"):
                if result.returncode:
                    break
                result = run_stage(stage)
            env["E2E_CHECK_RESULT"] = "failure" if result.returncode else "success"
            publish = run_stage("publish")
            if not result.returncode:
                result = publish
        trace = Path(env["TRACE"])
        self.trace = trace.read_text().splitlines() if trace.exists() else []
        statuses = Path(env["STATUSES"])
        self.statuses = [line.split() for line in statuses.read_text().splitlines()] if statuses.exists() else []
        self.root, self.tip, self.base, self.work = work / "remote", tip, base, work
        self.actual = git(work / "remote", "rev-parse", REF).strip()
        self.assertFalse(any(work.glob("*-temp/*kubeconfig*")))
        return result

    def test_publication(self):
        for case in ("", "legacy", "status transient"):
            with self.subTest(case=case):
                run = self.invoke(case)
                self.assertEqual(run.returncode, 0, run.stdout)
                signed = self.actual
                self.assertNotEqual(signed, self.tip)
                self.assertEqual(git(self.root, "show", "-s", "--format=%P", signed).strip(), self.tip)
                self.assertEqual((self.work / "tested").read_text(), signed)
                self.assertEqual(git(self.root, "ls-tree", "-r", "--name-only", signed, "--", str(DIRECTORY)).strip(), str(RECORDING))
                self.assertIn("gpgsig test signature", git(self.root, "cat-file", "commit", signed))
                self.assertIn("gh pr", self.trace)
                self.assertEqual(self.statuses[0], ["pending", self.tip, self.tip])
                self.assertEqual(self.statuses[1:], [["success", signed, self.tip]] * (2 if case == "status transient" else 1))
                ordered = ["go test", "make record-e2e", "go test", "make verify-recordings", "kind delete", "sign", "make check"]
                self.assertEqual([e for e in self.trace if e in ordered], ordered)

    def test_failures_keep_the_pin_head(self):
        for case in ("gh pr", "policy changed", "tool pin", "cluster exists", "make e2e-up", "go test", "make record-e2e",
                     "missing proof", "wrong proof", "make verify-recordings", "kind delete",
                     "cleanup changes recording", "cleanup adds file", "unrelated patch", "unsigned", "wrong signed SHA", "make check",
                     "dirty", "sibling", "status unavailable", "lease"):
            with self.subTest(case=case):
                result = self.invoke(case)
                self.assertNotEqual(result.returncode, 0, result.stdout)
                self.assertEqual(self.actual, self.base if case == "lease" else self.tip)
                self.assertEqual(self.statuses[-1][:2], ["failure", self.tip], result.stdout)
                successes = [s for s in self.statuses if s[0] == "success"]
                self.assertEqual(len(successes), {"lease": 1, "status unavailable": 3}.get(case, 0), result.stdout)
                if case in ("go test", "make record-e2e", "wrong proof", "make verify-recordings"):
                    self.assertIn("kind export", self.trace)
                    self.assertIn("kind delete", self.trace)
                if case in ("unsigned", "wrong signed SHA"):
                    self.assertIn("sign", self.trace)
                    self.assertNotIn("make check", self.trace)
                if case in ("make check", "dirty", "sibling", "status unavailable", "lease"):
                    self.assertIn("make check", self.trace)
                if case in ("cleanup changes recording", "cleanup adds file"):
                    self.assertNotIn("make check", self.trace)
                if case == "unrelated patch":
                    self.assertIn("unexpected staged recording", result.stdout)
                    self.assertNotIn("sign", self.trace)
                if case == "cluster exists":
                    self.assertNotIn("kind delete", self.trace)
                if case == "policy changed":
                    self.assertIn("operator policy changed", result.stdout)
                    self.assertNotIn("kind get", self.trace)

    def test_failures_and_cancellation_leave_full_deletion_timeout(self):
        from unittest.mock import patch
        import record
        def command(*args, timeout=None, **kwargs):
            if args[:2] == ("make", "e2e-up"):
                raise failure
            if args[:2] in (("kind", "export"), ("kind", "delete")):
                calls.append((args[1], timeout))
                if args[1] == "export":
                    raise subprocess.TimeoutExpired(args, timeout)
            return ""

        with tempfile.TemporaryDirectory() as directory, patch.object(record, "command", command):
            run = record.Run.__new__(record.Run)
            run.root = run.evidence = Path(directory)
            run.cluster, run.kubeconfig = "test", run.root / "kubeconfig"
            run.env = dict.fromkeys(("KIND_VERSION", "HELM_VERSION", "KUBECTL_VERSION"), "v1")
            for failure, expected in ((RuntimeError("install failed"), [("export", 120), ("delete", 120)]),
                                      (record.Cancelled("deadline"), [("delete", 120)])):
                calls = []
                run.kubeconfig.touch()
                with self.subTest(failure=failure), self.assertRaisesRegex(type(failure), str(failure)):
                    run.record_cluster({"workloads": ["jobset"], "webhookMode": "auto"},
                                       {"base": "base", "defaults": run.env, "directories": []})
                self.assertEqual(calls, expected)
                self.assertFalse(run.kubeconfig.exists())

    def test_discovery(self):
        for case, state, expected in (("closed issue", "", 1), ("private issue", "", 1),
                                      ("invalid run ID", "", 1), ("invalid issue URL", "", 1),
                                      ("checkout artifacts", "", 1), ("cross-fork", "", 1), ("two PRs", "", 1),
                                      ("no PR", "", 0), ("", "SUCCESS", 0)):
            with self.subTest(case=case, state=state):
                run = self.invoke(case, state)
                self.assertEqual(run.returncode == 0, expected == 0, run.stdout)
                self.assertEqual(self.actual, self.tip)
                self.assertNotIn("kind get", self.trace)
                self.assertEqual(self.statuses, [])


class CandidateFiles(unittest.TestCase):
    def setUp(self):
        import record
        self.record = record
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name) / "repo"
        self.root.mkdir()
        git(self.root, "init", "--object-format=sha1", "-q")
        git(self.root, "config", "user.name", "Test")
        git(self.root, "config", "user.email", "test@example.org")
        self.pin = 'JOBSET_VERSION="${JOBSET_VERSION:-v1}"\n'
        self.before = "# " + self.pin + self.pin
        self.after = "# " + self.pin + self.pin.replace("v1", "v2")
        self.plan = dict(group="jobset", workloads=["jobset"], pins={"JOBSET_VERSION": "v1"},
                         versionPins={"jobset": ["JOBSET_VERSION"]})
        write(self.root / PINS, self.before)
        write(self.root / RETIRED, "old\n")
        git(self.root, "add", ".")
        git(self.root, "-c", "commit.gpgsign=false", "commit", "-qm", "base")
        self.base = git(self.root, "rev-parse", "HEAD").strip()
        write(self.root / PINS, self.after)

    def prepare(self):
        return self.record.prepare_candidate(self.root, self.plan, self.base, os.environ)

    def test_invalid_tool_json(self):
        with self.assertRaisesRegex(ValueError, "decode gh output") as caught:
            self.record.decode("gh", "invalid")
        self.assertIsInstance(caught.exception.__cause__, json.JSONDecodeError)

    def test_pins(self):
        candidate = self.prepare()
        self.assertEqual(candidate["pins"], {"JOBSET_VERSION": {"before": "v1", "after": "v2"}})
        for text in (self.before, self.after + "# extra\n", self.after.replace("# " + self.pin, "# altered\n"),
                     self.after.replace("v2", "../escape"), self.after + self.pin,
                     self.after + 'OTHER="${SOMETHING:-v1}"\n'):
            with self.subTest(text=text), self.assertRaises(ValueError):
                write(self.root / PINS, text)
                self.prepare()

    def test_safe_paths(self):
        c = self.prepare()
        for path in (".github/workflows/ci.yaml", "untracked.go", str(RECORDING / "sub.yaml"),
                     str(RECORDING).replace("/v2/", "/v1/")):
            with self.subTest(path=path), self.assertRaises(ValueError):
                write(self.root / path, "unexpected")
                try:
                    self.prepare()
                finally:
                    (self.root / path).unlink()
        (self.root / RETIRED).unlink()
        with self.assertRaises(ValueError):
            self.prepare()
        git(self.root, "restore", "--", str(RETIRED))
        file = self.root / RETIRED
        file.chmod(0o755)
        with self.assertRaises(ValueError):
            self.prepare()
        file.chmod(0o644)
        moved = self.root.parent / "elsewhere"
        file.parent.rename(moved)
        file.parent.symlink_to(moved, target_is_directory=True)
        with self.assertRaises(ValueError):
            self.record.stage_recordings(self.root, c, os.environ)

    def test_installed(self):
        c = self.prepare()
        c["installed"].update(kubeflow="v1+mpiv2", kourier="knative-v2")
        correct = "jobset=v2\nkubeflow=v1+mpiv2\nkourier=knative-v2"
        self.record.verify_installed(c, correct)
        for bad in ("", correct + "\njobset=v2", correct + "\nbroken", correct + "\nx=../bad", correct.replace("mpiv2", "mpiv1")):
            with self.subTest(installed=bad), self.assertRaises(ValueError):
                self.record.verify_installed(c, bad)


if __name__ == "__main__":
    if len(sys.argv) > 1 and Path(sys.argv[1]).parent.name == "bin":
        response = service(Path(sys.argv[1]).name, sys.argv[2:])
        if response is not None:
            print(json.dumps(response))
    else:
        unittest.main()
