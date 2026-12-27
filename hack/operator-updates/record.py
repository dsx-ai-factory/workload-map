#!/usr/bin/env python3
# SPDX-License-Identifier: Apache-2.0
# Copyright (c) 2026 NVIDIA Corporation

import contextlib
import json
import os
from pathlib import Path
import re
import shutil
import signal
import stat
import subprocess
import sys
import tempfile
import time

SHA = re.compile(r"[0-9a-f]{40}")
STOP = {signal.SIGTERM, signal.SIGINT}
CONTEXT = "e2e/operator-recording"
ISSUE_QUERY = "query($url:URI!) { resource(url:$url) { ... on Issue { state repository { visibility } } } }"
PR_QUERY = """query($owner:String!, $name:String!, $base:String!, $branch:String!) {
  repository(owner:$owner,name:$name) {
    pullRequests(first:2, states:OPEN, baseRefName:$base, headRefName:$branch) { nodes {
      url isDraft isCrossRepository
      headRef { target { ... on Commit { oid status { context(name:"e2e/operator-recording") { state } } } } }
    } }
  }
}"""


class Cancelled(RuntimeError):
    pass


def command(*args, cwd=None, env=None, data=None, log=None, timeout=None):
    """Kill the whole subprocess group on cancellation, including children of make."""
    with contextlib.ExitStack() as stack:
        out = stack.enter_context(log.open("wb")) if log else subprocess.PIPE
        if log:
            print(f"==> {log.stem}", flush=True)
        proc = stack.enter_context(subprocess.Popen(
            args, cwd=cwd, env=env, stdin=subprocess.PIPE if data is not None else subprocess.DEVNULL,
            stdout=out, stderr=subprocess.STDOUT if log else None, start_new_session=True,
        ))
        try:
            output, _ = proc.communicate(data, timeout=timeout)
        except BaseException:
            with contextlib.suppress(ProcessLookupError):
                os.killpg(proc.pid, signal.SIGKILL)
            proc.wait()
            raise
        if proc.returncode:
            if log:
                with log.open("rb") as reader:
                    reader.seek(max(0, log.stat().st_size - 16000))
                    print(reader.read().decode(errors="replace"), file=sys.stderr)
            raise RuntimeError(f"{args[0]} exited {proc.returncode}" + (f" (see {log})" if log else ""))
        return (output or b"").decode(errors="surrogateescape")


def git_text(root, env, *args):
    return command("git", *args, cwd=root, env=env)


def decode(tool, output):
    try:
        return json.loads(output)
    except json.JSONDecodeError as error:
        raise ValueError(f"decode {tool} output: {error}") from error


def save_json(path, value):
    path.write_text(json.dumps(value, indent=2) + "\n", encoding="utf-8")


def summary(message):
    print(message, flush=True)
    if path := os.environ.get("GITHUB_STEP_SUMMARY"):
        with open(path, "a", encoding="utf-8") as out:
            print(message, file=out)


@contextlib.contextmanager
def finish_cleanup():
    # Finish cluster deletion even if another termination signal arrives.
    previous = signal.pthread_sigmask(signal.SIG_BLOCK, STOP)
    try:
        yield
    finally:
        signal.pthread_sigmask(signal.SIG_SETMASK, previous)



PINS_FILE = "hack/e2e/global.env"
RECORDINGS = Path("test/e2e/recorded_data")
PIN = re.compile(r'^([A-Z_]+)="\$\{([A-Z_]+):-([^$"}\r\n]+)\}"$', re.MULTILINE)
GROUP = re.compile(r"[a-z0-9]+(?:-[a-z0-9]+)*")
VERSION = re.compile(r"[A-Za-z0-9][A-Za-z0-9.+_-]*")
LICENSE = b"# SPDX-License-Identifier: Apache-2.0\n# Copyright (c) 2026 NVIDIA Corporation\n\n"


def checked_path(root, name, directory=False):
    relative = Path(name)
    if relative.is_absolute() or ".." in relative.parts or not relative.parts:
        raise ValueError(f"unsafe recording path: {name}")
    path = root
    for part in relative.parts:
        path = path / part
        if path.is_symlink():
            raise ValueError(f"recording path contains a symlink: {path}")
    if directory:
        if path.exists() and not path.is_dir():
            raise ValueError(f"expected a recording directory: {path}")
    else:
        mode = path.stat().st_mode
        if not stat.S_ISREG(mode) or stat.S_IMODE(mode) & ~0o644:
            raise ValueError(f"expected a regular, non-executable recording file: {path}")
    return path


def allows_recording(name, candidate):
    path = Path(name)
    return (path.suffix == ".yaml" and GROUP.fullmatch(path.stem) is not None
            and GROUP.fullmatch(path.parent.name) is not None
            and path.parent.parent.as_posix() in candidate["directories"])


def git_names(root, env, *args):
    return git_text(root, env, *args).split("\0")[:-1]


def retired_since_pin_update(root, env, candidate):
    # A legacy draft may have several recording commits and no success status.
    pin = git_text(root, env, "rev-list", "-1", candidate["base"] + "..HEAD", "--", PINS_FILE).strip()
    if not pin:
        return set()
    return set(git_names(root, env, "diff", "--no-renames", "--diff-filter=D", "--name-only", "-z", pin, "HEAD"))


def changed_recordings(root, env, candidate, after_recording):
    base = "HEAD" if after_recording else candidate["base"]
    tracked = set(git_names(root, env, "diff", "--no-renames", "--name-only", "-z", base))
    untracked = git_names(root, env, "ls-files", "--others", "--exclude-standard", "-z")
    deleted = set()
    for name in tracked.union(untracked):
        if not (name == PINS_FILE and not after_recording) and not allows_recording(name, candidate):
            raise ValueError(f"unexpected changed file: {name}")
        try:
            checked_path(root, name)
        except FileNotFoundError:
            if name not in tracked or name == PINS_FILE:
                raise
            deleted.add(name)
    if deleted and not after_recording and not deleted <= retired_since_pin_update(root, env, candidate):
        raise ValueError(f"recording deletion was not committed after the pin update: {sorted(deleted)}")
    return sorted(deleted)


def prepare_candidate(root, plan, base, env):
    before = git_text(root, env, "show", f"{base}:{PINS_FILE}")
    after = checked_path(root, PINS_FILE).read_bytes().decode()
    defaults, changes = {}, {}
    for name, variable, version in PIN.findall(after):
        if name != variable or name in defaults:
            raise ValueError(f"invalid or duplicate pin assignment: {name}")
        defaults[name] = version

    def replace_pin(match):
        key, variable, old = match.groups()
        if key != variable or key not in plan["pins"] or defaults.get(key) == old:
            return match[0]
        new = defaults.get(key, "")
        if not VERSION.fullmatch(new):
            raise ValueError(f"invalid candidate version for {key}: {new!r}")
        changes[key] = {"before": old, "after": new}
        return f'{key}="${{{key}:-{new}}}"'

    if PIN.sub(replace_pin, before) != after or not changes:
        raise ValueError(f"expected only selected pin updates for {plan['group']} in {PINS_FILE}")
    installed = {}
    for name, pins in plan["versionPins"].items():
        values = [defaults.get(pin, "") for pin in pins]
        if not values or not all(VERSION.fullmatch(v) for v in values):
            raise ValueError(f"missing or unsafe version pins for {name}: {pins}")
        installed[name] = "+mpi".join(values)
    versions = {}
    for name in plan["workloads"]:
        if not GROUP.fullmatch(name) or name in versions or name not in installed:
            raise ValueError(f"invalid or duplicate recording workload: {name}")
        versions[name] = installed[name]
    if not versions:
        raise ValueError("operator group has no recording coverage")
    directories = [(RECORDINGS / name / version).as_posix() for name, version in versions.items()]
    for directory in directories:
        checked_path(root, directory, directory=True)
    candidate = dict(base=base, group=plan["group"], versions=versions, directories=directories,
                     pins=changes, defaults=defaults, installed=installed)
    changed_recordings(root, env, candidate, after_recording=False)
    return candidate


def verify_installed(candidate, installed):
    found = {}
    for line in installed.strip().splitlines():
        name, _, version = line.partition("=")
        if not GROUP.fullmatch(name) or not VERSION.fullmatch(version) or name in found:
            raise ValueError(f"invalid or duplicate installed version: {line!r}")
        found[name] = version
    for name, want in candidate["installed"].items():
        if found.get(name) != want:
            raise ValueError(f"installed version for {name} is {found.get(name)!r}, expected {want}")


def stage_recordings(root, candidate, env):
    files = changed_recordings(root, env, candidate, after_recording=True)
    for directory in candidate["directories"]:
        entries = sorted(checked_path(root, directory, directory=True).glob("*/*.yaml"))
        if not entries:
            raise ValueError(f"no generated recordings in {directory}")
        for path in entries:
            name = path.relative_to(root).as_posix()
            if not allows_recording(name, candidate):
                raise ValueError(f"unexpected recording path: {name}")
            data = checked_path(root, name).read_bytes()
            if not data.startswith(b"# SPDX-License-Identifier:"):
                path.write_bytes(LICENSE + data)
            files.append(name)
    git_text(root, env, "add", "--", *files)
    return git_text(root, env, "write-tree").strip()


def output(key, value):
    with open(os.environ["GITHUB_OUTPUT"], "a", encoding="utf-8") as out:
        print(f"{key}={value}", file=out)


class Run:
    def __init__(self):
        if os.environ.get("GITHUB_ACTIONS") != "true":
            raise ValueError("operator updates run in GitHub Actions")
        self.group, self.base = os.environ["E2E_UPDATE_GROUP"], os.environ["E2E_UPDATE_BASE_BRANCH"]
        self.run_url, self.issue = os.environ["E2E_UPDATE_RUN_URL"], os.environ["E2E_OPERATOR_TRACKING_ISSUE"]
        run_id, attempt = os.environ["GITHUB_RUN_ID"], os.environ["GITHUB_RUN_ATTEMPT"]
        if not all(re.fullmatch(r"[0-9]+", value) for value in (run_id, attempt)):
            raise ValueError("GitHub run ID and attempt must be numeric")
        if not GROUP.fullmatch(self.group):
            raise ValueError("invalid operator group")
        self.repo = os.environ["GITHUB_REPOSITORY"]
        self.env = {k: v for k, v in os.environ.items() if k not in ("GH_TOKEN", "GITHUB_TOKEN", "RENOVATE_TOKEN", "GOFLAGS")}
        self.github = {**self.env, "GH_TOKEN": os.environ.get("GH_TOKEN", "")}
        self.root = Path(git_text(Path.cwd(), self.env, "rev-parse", "--show-toplevel").strip()).resolve()
        self.temp = Path(os.environ["RUNNER_TEMP"])
        self.evidence = (self.temp / "operator-evidence").resolve()
        if not self.temp.is_absolute() or self.temp.resolve().is_relative_to(self.root) or self.evidence.is_relative_to(self.root):
            raise ValueError("artifact directory must be absolute and outside the repository")
        self.evidence.mkdir(parents=True, exist_ok=True)
        transfer = self.temp / "transfer"
        transfer.mkdir(exist_ok=True)
        self.patch, self.bundle = transfer / "recordings.patch", transfer / "recordings.bundle"
        self.cluster = f"renovate-{self.group}-{run_id}-{attempt}"
        self.kubeconfig = self.temp / f"renovate-{self.group}-kubeconfig"

    def git(self, *args):
        return git_text(self.root, self.env, *args)

    def gh(self, *args, **kwargs):
        return command("gh", *args, cwd=self.temp, env=self.github, **kwargs)

    def author(self):
        login = (os.environ.get("APP_SLUG") or "github-actions") + "[bot]"
        uid = self.gh("api", "users/" + login, "--jq", ".id").strip()
        if not uid.isdecimal() or not re.fullmatch(r"[a-zA-Z0-9_-]+\[bot\]", login):
            raise ValueError("invalid GitHub App identity")
        return f"{login} <{uid}+{login}@users.noreply.github.com>"

    def graphql(self, query, **fields):
        args = ["api", "graphql", "-f", f"query={query}"]
        for key, value in fields.items():
            args.extend(("-f", f"{key}={value}"))
        return decode("gh", self.gh(*args))["data"]

    def status(self, sha, state):
        self.gh("api", f"repos/{self.repo}/statuses/{sha}", "-f", f"state={state}", "-f", f"context={CONTEXT}",
                "-f", f"target_url={self.run_url}", "-f", f"description=CI operator recordings: {state}", timeout=60)

    def renovate(self, config_path):
        image = self.env["RENOVATE_IMAGE"]
        config = "/tmp/operator-renovate.json"
        docker = ["docker", "run", "--rm", "--name", self.cluster, "--volume", f"{config_path}:{config}:ro"]
        try:
            command(*docker, "--network", "none", image, "renovate-config-validator", config, env=self.env)
            command(*docker, "-e", "RENOVATE_TOKEN", "-e", "RENOVATE_GIT_AUTHOR",
                    "-e", f"RENOVATE_CONFIG_FILE={config}", "-e", "RENOVATE_EXIT_CODE_FOR_ERRORS=true",
                    image, "renovate", env={**self.env, "RENOVATE_TOKEN": self.github["GH_TOKEN"], "RENOVATE_GIT_AUTHOR": self.author()},
                    log=self.evidence / "renovate.log")
        except Cancelled:
            # Killing the Docker client leaves the container running in the daemon.
            with finish_cleanup():
                subprocess.run(["docker", "rm", "--force", self.cluster], env=self.env, timeout=30)
            raise

    def prepare(self):
        if not re.fullmatch(r"https://github\.com/[\w.-]+/[\w.-]+/issues/[1-9][0-9]*", self.issue, re.ASCII):
            raise ValueError("tracking issue must be a public GitHub issue URL")
        issue = self.graphql(ISSUE_QUERY, url=self.issue)["resource"] or {}
        if issue.get("state") != "OPEN" or issue.get("repository", {}).get("visibility") != "PUBLIC":
            raise ValueError("tracking issue must be public and open")
        generated = decode("operator-updates", command("operator-updates", "plan", self.group, self.base, cwd=self.root, env=self.env))
        plan, config_path = generated["plan"], self.evidence / "renovate.json"
        save_json(self.evidence / "plan.json", plan)
        save_json(config_path, generated["config"])
        self.renovate(config_path)
        owner, name = self.repo.split("/")
        prs = self.graphql(PR_QUERY, owner=owner, name=name, base=self.base, branch=plan["branch"])
        nodes = prs["repository"]["pullRequests"]["nodes"]
        if not nodes:
            summary(f"No open {self.group} update needs recording.")
            return
        if len(nodes) != 1 or nodes[0]["isCrossRepository"]:
            raise ValueError("expected one Renovate PR in this repository")
        pr = nodes[0]
        target = pr["headRef"]["target"]
        head = target["oid"]
        if not SHA.fullmatch(head):
            raise ValueError("expected a full PR head SHA")
        summary(f"Operator PR: {pr['url']}\n\nRecording run: {self.run_url}")
        if ((target.get("status") or {}).get("context") or {}).get("state") == "SUCCESS":
            summary("This PR head already has successful CI recordings.")
            return
        try:
            if not pr["isDraft"]:
                self.gh("pr", "ready", "--undo", pr["url"])
            self.status(head, "pending")
            output("plan", json.dumps(plan))
            output("head", head)
        except Exception:
            self.status(head, "failure")
            raise

    def candidate(self, plan, head):
        self.git("fetch", "origin", f"refs/heads/{self.base}", head)
        base = self.git("merge-base", "FETCH_HEAD", head).strip()
        if not SHA.fullmatch(base):
            raise ValueError("git merge-base must return a full commit SHA")
        if self.git("diff", "--name-only", "HEAD", base, "--", "hack/e2e", "hack/operator-updates"):
            raise ValueError("operator policy changed since planning; rerun against the current base")
        self.git("checkout", "--detach", head)
        return prepare_candidate(self.root, plan, base, self.env)

    def run(self, stage):
        if stage == "prepare":
            return self.prepare()
        head = os.environ["E2E_HEAD"]
        if not SHA.fullmatch(head):
            raise ValueError("expected a full PR head SHA")
        if stage == "publish" and os.environ.get("E2E_CHECK_RESULT") != "success":
            self.status(head, "failure")
            raise RuntimeError("recording, presubmit or artifact transfer failed; draft retained")
        plan = decode("operator plan", os.environ["E2E_PLAN"])
        if stage in ("record", "sign"):
            candidate = self.candidate(plan, head)
            if stage == "record":
                save_json(self.evidence / "candidate.json", candidate)
                tree = self.record_cluster(plan, candidate)
                if self.git("write-tree").strip() != tree or self.git("ls-files", "--modified", "--others", "--exclude-standard", "-z"):
                    raise ValueError("recordings changed after verification")
                self.git("diff", "--binary", "--no-renames", "--output=" + str(self.patch), head, tree)
                output("tree", tree)
            else:
                ref = "refs/heads/" + plan["branch"]
                if self.git("ls-remote", "origin", ref).strip() != f"{head}\t{ref}":
                    raise ValueError("draft head changed before signing")
                # Apply only to the index. Nothing from the read-only runner is executed here.
                self.git("apply", "--cached", "--allow-empty", str(self.patch))
                signed = self.sign(head, os.environ["E2E_TREE"], candidate)
                self.git("bundle", "create", self.bundle, "HEAD", "^" + head)
                output("signed", signed)
            return
        signed = os.environ["E2E_SIGNED"]
        try:
            self.git("fetch", "origin", f"refs/heads/{self.base}", head)
            base = self.git("merge-base", "FETCH_HEAD", head).strip()
            self.git("fetch", self.bundle, "HEAD")
            expected = f"{signed} {head} {os.environ['E2E_TREE']}"
            if not SHA.fullmatch(signed) or self.git("show", "-s", "--format=%H %P %T", "FETCH_HEAD").strip() != expected:
                raise ValueError("bundle differs from the signed commit, draft parent or recorded tree")
            if stage == "check":
                self.git("checkout", "--detach", signed)
                command("make", "check", f"VERSION=0.0.0-main-{base[:7]}", cwd=self.root, env=self.env,
                        log=self.evidence / "make-check.log")
                if self.git("status", "--porcelain") or self.git("rev-parse", "HEAD").strip() != signed:
                    raise ValueError("presubmit modified the signed commit or workspace")
                return
            self.publish(plan["branch"], head, signed)
        except Exception:
            if stage == "publish":
                self.status(head, "failure")
            raise
        summary(f"Recordings, replay, presubmit and cluster cleanup passed for signed commit {signed}.")

    def record_cluster(self, plan, candidate):
        for pin in ("KIND_VERSION", "KUBECTL_VERSION", "HELM_VERSION"):
            if not self.env.get(pin) or self.env[pin] != candidate["defaults"].get(pin):
                raise ValueError(f"installed {pin} differs from candidate; rerun against the current base")
        for directory in candidate["directories"]:
            path = self.root / directory
            if path.exists():
                shutil.rmtree(path)
        remove = {"FLOW", "E2E_FOCUS", "E2E_LABELS", "KIND_NODE_IMAGE", "E2E_REPORT_DIR"}
        env = {k: v for k, v in self.env.items() if not k.endswith("_VERSION") and k not in remove}
        env.update(CLUSTER_NAME=self.cluster, KUBECONFIG=str(self.kubeconfig))
        if self.cluster in command("kind", "get", "clusters", cwd=self.root, env=env).split():
            raise ValueError(f"cluster {self.cluster} already exists; recording requires a fresh cluster")

        def logged(name, *args, cwd=None, timeout=None):
            return command(*args, cwd=cwd or self.root, env=env, log=self.evidence / (name + ".log"), timeout=timeout)

        workload = "WORKLOADS=" + " ".join(plan["workloads"])
        cluster = "CLUSTER_NAME=" + self.cluster
        try:
            patch = git_text(self.root, env, "diff", candidate["base"], "--", "hack/e2e/global.env")
            (self.evidence / "pins.patch").write_bytes(patch.encode(errors="surrogateescape"))
            logged("install", "make", "e2e-up", workload, cluster, "KARTA_WEBHOOK_MODE=" + plan["webhookMode"])
            installed = (self.root / f"hack/e2e/operators/.installed-versions-{self.cluster}").read_bytes()
            verify_installed(candidate, installed.decode())
            (self.evidence / "installed-versions").write_bytes(installed)
            version = decode("kubectl", command("kubectl", "version", "-o", "json", cwd=self.root, env=env))
            save_json(self.evidence / "kubernetes.json", {"serverVersion": version["serverVersion"]})
            pods = decode("kubectl", command("kubectl", "get", "pods", "-A", "-o", "json", cwd=self.root, env=env))
            images = []
            for pod in pods["items"]:
                states = (pod.get("status") or {}).get("containerStatuses")
                containers = None if states is None else [
                    {"image": c.get("image", ""), "imageID": c.get("imageID", ""), "ready": c.get("ready", False)} for c in states
                ]
                images.append({"namespace": pod["metadata"]["namespace"], "pod": pod["metadata"]["name"], "containers": containers})
            save_json(self.evidence / "images.json", images)
            if plan["webhookMode"] == "cert-manager":
                logged("operator", "make", "test-operator-e2e", cluster, "KARTA_WEBHOOK_MODE=cert-manager")
            reports = Path(tempfile.mkdtemp(prefix="flows-", dir=self.evidence))
            labels = ",".join(plan["workloads"])
            e2e = self.root / "test/e2e"
            logged("discovery", "go", "test", "-count=1", "-run", "^TestFlows$", "./flows", "-args",
                   "-ginkgo.dry-run", "-ginkgo.label-filter=" + labels, f"-ginkgo.junit-report={reports}/expected.xml",
                   f"-ginkgo.json-report={reports}/expected.json", cwd=e2e)
            logged("recording", "make", "record-e2e", workload, cluster, f"E2E_REPORT_DIR={reports}")
            logged("verification", "go", "test", "-count=1", "../../hack/operator-updates/recording_audit_test.go",
                   "-args", reports, labels, cwd=e2e)
            tree = stage_recordings(self.root, candidate, self.env)
            logged("replay", "make", "verify-recordings", "test-replay")
            return tree
        finally:
            signal.alarm(0)
            failure = sys.exc_info()[1]
            try:
                if failure and not isinstance(failure, Cancelled):
                    logged("kind-export", "kind", "export", "logs", self.evidence / "kind", "--name", self.cluster,
                           timeout=120)
            except (OSError, RuntimeError, subprocess.SubprocessError) as error:
                print(f"collect diagnostics: {error}", file=sys.stderr)
            finally:
                with finish_cleanup():
                    try:
                        logged("cleanup", "kind", "delete", "cluster", "--name", self.cluster, timeout=120)
                    finally:
                        self.kubeconfig.unlink(missing_ok=True)

    def sign(self, head, tree, candidate):
        git = self.git
        def create(kind, **body):
            return decode("gh", self.gh("api", f"repos/{self.repo}/git/{kind}", "--input", "-",
                                      data=json.dumps(body).encode()))
        if not SHA.fullmatch(tree) or git("write-tree").strip() != tree:
            raise ValueError("recording index changed after verification")
        base_tree = git("rev-parse", head + "^{tree}").strip()
        if tree != base_tree:
            changes = git("diff", "--no-renames", "--name-status", "-z", head, tree, "--").removesuffix("\0").split("\0")
            entries = []
            for status, name in zip(changes[::2], changes[1::2], strict=True):
                if status not in {"A", "M", "D"} or not allows_recording(name, candidate):
                    raise ValueError(f"unexpected staged recording: {status} {name}")
                blob = {"sha": None} if status == "D" else {"content": git("show", f"{tree}:{name}")}
                entries.append(dict(path=name, mode="100644", type="blob", **blob))
            if create("trees", base_tree=base_tree, tree=entries)["sha"] != tree:
                raise ValueError("GitHub tree differs from the staged recording tree")
        author = self.author()
        message = (f"test(e2e): record {self.group} operator update\n\nRecording and validation: {self.run_url}"
                   f"\n\nSigned-off-by: {author}")
        # Omitting author, committer and signature lets GitHub sign for the authenticated bot.
        commit = create("commits", tree=tree, parents=[head], message=message)
        signed, proof = commit["sha"], commit["verification"]
        headers, _, body = (proof.get("payload") or "").partition("\n\n")
        if (not SHA.fullmatch(signed) or proof.get("verified") is not True or not proof.get("signature") or
                not headers.startswith(f"tree {tree}\nparent {head}\nauthor {author} ") or body.removesuffix("\n") != message):
            raise ValueError("GitHub did not verify the requested bot recording commit")
        # An unattached SHA may be unavailable via fetch; import the exact verified Git object.
        signature = proof["signature"].replace("\n", "\n ")
        raw = f"{headers}\ngpgsig {signature}\n\n{body}".encode()
        local = command("git", "hash-object", "-t", "commit", "-w", "--stdin", cwd=self.root, env=self.env, data=raw)
        if local.strip() != signed:
            raise ValueError("local signed commit differs from GitHub's verified SHA")
        git("update-ref", "--no-deref", "HEAD", signed, head)
        return signed

    def publish(self, branch, head, signed):
        self.gh("auth", "setup-git", "--hostname", "github.com")
        for attempt in range(3):
            try:
                self.status(signed, "success")
                break
            except Cancelled:
                raise
            except (OSError, RuntimeError, subprocess.SubprocessError):
                if attempt == 2:
                    raise
                time.sleep(2 ** attempt)
        ref = "refs/heads/" + branch
        git_text(self.root, self.github, "-c", "core.hooksPath=/dev/null", "push",
                 f"--force-with-lease={ref}:{head}", "origin", f"{signed}:{ref}")


def cancel(signum, _frame):
    raise Cancelled(f"operator recording interrupted by {signal.Signals(signum).name}")


if __name__ == "__main__":
    for stop in STOP:
        signal.signal(stop, cancel)
    try:
        stage, = sys.argv[1:]
        if stage not in ("prepare", "record", "sign", "check", "publish"):
            raise ValueError(f"unknown operator update stage: {stage}")
        if stage == "record":
            # Reserve five minutes of the runner step for cluster cleanup.
            signal.signal(signal.SIGALRM, cancel)
            signal.alarm(45 * 60)
        Run().run(stage)
    except (OSError, RuntimeError, ValueError, KeyError, subprocess.SubprocessError) as error:
        print(error, file=sys.stderr)
        sys.exit(1)
