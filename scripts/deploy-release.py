#!/usr/bin/env python3
"""Versioned Compose/Caddy deployment. Run on the Linux Docker host."""
import argparse
import copy
import hashlib
import json
import math
import os
from pathlib import Path
import re
import socket
import subprocess
import sys
import time
from urllib.request import Request, urlopen
from urllib.parse import urlparse

# Keep importlib-based tests and direct script invocation equivalent.
sys.path.insert(0, str(Path(__file__).resolve().parent))
from container_process_check import check_container

LABEL = "io.gpt-auth-bridge.managed"


class DeploymentError(RuntimeError):
    pass


def require(condition, message):
    if not condition:
        raise DeploymentError(message)


def deploy(host):
    host.preflight()
    switched = committed = False
    try:
        host.stage()
        host.verify_candidate()
        # Reload can fail after changing the file or accepting the new config.
        switched = True
        host.switch_route()
        host.verify_public()
        host.drain_previous()
        host.commit()
        committed = True
        host.retire_previous()
        host.verify_retired()
    except BaseException as error:
        if committed:
            raise DeploymentError(
                "New release is active, but retirement failed; rerun with --resume-cleanup") from error
        if switched:
            try:
                host.restore_route()
                host.verify_previous()
            except BaseException as rollback_error:
                raise DeploymentError(
                    "Traffic rollback failed; both containers retained for manual recovery") from rollback_error
        host.discard_candidate()
        raise


def resume_cleanup(host):
    host.preflight_resume()
    host.verify_candidate()
    host.verify_public()
    host.drain_previous()
    host.retire_previous()
    host.verify_retired()


def release_compose(config, release, port, project="gpt-auth-bridge"):
    require(re.fullmatch(r"[a-z0-9][a-z0-9_.-]{0,79}", release), "Invalid release directory name")
    require(re.fullmatch(r"[a-z0-9][a-z0-9_-]{0,49}", project), "Invalid project name")
    require(1024 <= port <= 65535, "Release port must be between 1024 and 65535")
    result = copy.deepcopy(config)
    require(set(result.get("services", {})) == {"app"}, "Expected only the app Compose service")
    app = result["services"]["app"]
    memory = str(app.get("mem_limit", "0"))
    require(re.fullmatch(r"[1-9][0-9]*(?:[bkmgBKMG](?:[bB])?)?", memory),
            "Compose must enforce a positive mem_limit")
    require(math.isfinite(float(app.get("cpus", 0))) and float(app.get("cpus", 0)) > 0
            and int(app.get("pids_limit", 0)) > 0, "Compose must enforce CPU and PID limits")
    name = project + "-" + release
    result["name"] = name
    app.update(image=project + ":" + release,
               container_name=name, init=True, restart="unless-stopped")
    app["ports"] = [{"target": 4173, "published": str(port), "host_ip": "127.0.0.1", "protocol": "tcp"}]
    app.setdefault("environment", {})["APP_RELEASE_ID"] = release
    app.setdefault("labels", {})[LABEL] = "true"
    return result


def assert_runtime(container):
    host = container["HostConfig"]
    state = container["State"]
    require(state["Running"] and state.get("Health", {}).get("Status") == "healthy",
            "Candidate container is not healthy")
    require(host.get("Init") is True, "Candidate is missing Docker init")
    cpu_limited = host.get("NanoCpus", 0) > 0 or host.get("CpuQuota", 0) > 0
    require(host.get("Memory", 0) > 0 and cpu_limited and (host.get("PidsLimit") or 0) > 0,
            "Candidate lacks actual Docker resource limits; APP_* environment values are insufficient")


def is_idle(metrics):
    if metrics.get("ok") is not True:
        return False
    for section, keys in [("requests", ["active"]), ("tasks", ["active", "pending"]),
                          ("browsers", ["active", "pending"])]:
        for key in keys:
            value = metrics.get(section, {}).get(key)
            if type(value) not in (int, float) or value != 0:
                return False
    return True


def replace_upstream(source, old_port, new_port):
    pattern = rb"(?m)^(\s*reverse_proxy\s+)127\.0\.0\.1:" + str(old_port).encode() + rb"(?=[\s{]|$)"
    require(len(re.findall(pattern, source)) == 1, "Expected exactly one previous Caddy upstream")
    return re.sub(pattern, lambda match: match[1] + f"127.0.0.1:{new_port}".encode(), source)


def private_json(path, data):
    # Resolved Compose may contain secrets. Restrict access before writing.
    with os.fdopen(os.open(path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600), "w") as stream:
        os.fchmod(stream.fileno(), 0o600)
        json.dump(data, stream, indent=2)


class DockerHost:
    def __init__(self, args):
        self.args = args
        self.release_dir = args.release_dir.resolve()
        self.release = self.release_dir.name
        self.root = self.release_dir.parent.parent
        self.link = self.root / "current"
        self.name = args.project + "-" + self.release
        self.compose = self.release_dir / "compose.release.json"
        self.record = self.release_dir / "deployment.json"
        self.local = f"http://127.0.0.1:{args.port}"
        self.public = args.public_url.rstrip("/")
        self.previous = []

    def run(self, args):
        result = subprocess.run(args, capture_output=True, text=True, timeout=1800)
        require(result.returncode == 0,
                f"{' '.join(args[:2])} failed (exit {result.returncode}); inspect the host locally")
        return result.stdout

    def inspect(self, name):
        return json.loads(self.run(["docker", "inspect", name]))[0]

    def fetch(self, url):
        request = Request(url, headers={"Cache-Control": "no-cache", "Accept-Encoding": "identity"})
        with urlopen(request, timeout=10) as response:
            return response.read()

    def ready(self, base, release=None):
        data = json.loads(self.fetch(base + "/api/ready"))
        require(data.get("ok") is True, "Readiness failed")
        if release:
            require(data.get("release") == release, "Health response belongs to a different release")

    def wait(self, check, timeout=120):
        deadline = time.monotonic() + timeout
        while True:
            try:
                check()
                return
            except (DeploymentError, OSError, ValueError) as error:
                if time.monotonic() >= deadline:
                    raise DeploymentError("Verification timed out") from error
                time.sleep(2)

    def live_upstreams(self):
        config = json.loads(self.fetch(self.args.caddy_admin.rstrip("/") + "/config/"))
        targets = set()
        def visit(value):
            if isinstance(value, dict):
                if isinstance(value.get("dial"), str):
                    targets.add(value["dial"])
                for item in value.values():
                    visit(item)
            elif isinstance(value, list):
                for item in value:
                    visit(item)
        visit(config)
        return targets

    def validate_paths(self):
        require(self.release_dir.is_dir() and self.release_dir.parent.name == "releases",
                "Release directory must be ROOT/releases/RELEASE")
        require(re.fullmatch(r"[a-z0-9][a-z0-9_.-]{0,79}", self.release), "Invalid release name")
        require(re.fullmatch(r"[a-z0-9][a-z0-9_-]{0,49}", self.args.project), "Invalid project name")
        require(self.link.is_symlink(), "Expected an existing current release symlink")
        require(self.link.resolve().parent == self.release_dir.parent, "Current release is outside releases/")
        parsed = urlparse(self.public)
        require(parsed.scheme in ("http", "https") and parsed.hostname and not parsed.username
                and not parsed.password and parsed.path in ("", "/") and not parsed.query and not parsed.fragment,
                "--public-url must be an origin without credentials")
        require(1024 <= self.args.port <= 65535 and self.args.port != self.args.previous_port,
                "New release needs a distinct unprivileged port")
        caddy = self.inspect(self.args.caddy_container)
        require(any(Path(m["Source"]).resolve() == self.args.caddyfile.resolve()
                    and m["Destination"] == "/etc/caddy/Caddyfile" for m in caddy["Mounts"]),
                "Caddyfile does not match the running proxy mount")

    def preflight(self):
        self.validate_paths()
        require(self.link.resolve() != self.release_dir, "Release already active; use --resume-cleanup")
        require(not self.compose.exists() and not self.record.exists(), "Use a new release directory")
        self.original = self.args.caddyfile.read_bytes()
        self.candidate = replace_upstream(self.original, self.args.previous_port, self.args.port)
        require(f"127.0.0.1:{self.args.previous_port}" in self.live_upstreams(),
                "Previous port is not the live Caddy upstream")
        self.previous_link = os.readlink(self.link)
        ids = self.run(["docker", "ps", "-aq", "--filter", "name=" + self.args.project]).split()
        containers = json.loads(self.run(["docker", "inspect", *ids])) if ids else []
        containers = [c for c in containers if c["Name"][1:] == self.args.project
                      or c["Name"][1:].startswith(self.args.project + "-")]
        require(not any(c["Name"] == "/" + self.name for c in containers), "Candidate name already exists")
        owners = []
        for container in containers:
            if not container["State"]["Running"]:
                continue
            bindings = container["HostConfig"].get("PortBindings", {}).get("4173/tcp") or []
            owns_previous = any(b["HostIp"] == "127.0.0.1"
                                and b["HostPort"] == str(self.args.previous_port) for b in bindings)
            if owns_previous:
                owners.append(container)
            managed = (container["Config"].get("Labels") or {}).get(LABEL) == "true"
            if not (owns_previous or managed):
                # Do not silently leave another historical bridge running, or stop
                # an unknown workload based only on its name.
                raise DeploymentError("Unmanaged running bridge found; resolve ownership before deployment")
            require(len(bindings) == 1 and bindings[0]["HostIp"] == "127.0.0.1",
                    "Previous container has ambiguous port bindings")
            self.previous.append({"id": container["Id"], "name": container["Name"][1:],
                                  "port": int(bindings[0]["HostPort"])})
        require(len(owners) == 1, "Expected exactly one running previous container")
        self.ready(f"http://127.0.0.1:{self.args.previous_port}")
        with socket.socket() as probe:
            probe.bind(("127.0.0.1", self.args.port))
        print("Preflight passed; staging " + self.release, flush=True)

    def stage(self):
        command = ["docker", "compose", "--env-file", str(self.args.env_file.resolve()),
                   "-f", str(self.release_dir / "compose.prod.yaml"), "config", "--format", "json"]
        config = release_compose(json.loads(self.run(command)), self.release, self.args.port, self.args.project)
        private_json(self.compose, config)
        self.run(["docker", "compose", "-p", self.name, "-f", str(self.compose),
                  "up", "-d", "--build", "--remove-orphans"])

    def verify_assets(self, base):
        for filename in ["index.html", "app.js", "app.css"]:
            expected = hashlib.sha256((self.release_dir / "docs" / filename).read_bytes()).digest()
            actual = hashlib.sha256(self.fetch(base + "/" + filename + "?release=" + self.release)).digest()
            require(actual == expected, "Served asset differs from release: " + filename)

    def verify_candidate(self):
        self.wait(lambda: self.ready(self.local, self.release))
        self.wait(lambda: assert_runtime(self.inspect(self.name)))
        self.verify_assets(self.local)
        check_container(self.name, self.run)

    def reload(self):
        self.run(["docker", "exec", self.args.caddy_container, "caddy", "reload",
                  "--config", "/etc/caddy/Caddyfile", "--adapter", "caddyfile"])

    def switch_route(self):
        candidate_file = self.release_dir / "Caddyfile.candidate"
        candidate_file.write_bytes(self.candidate)
        (self.release_dir / "Caddyfile.previous").write_bytes(self.original)
        remote = "/tmp/gpt-auth-bridge-" + self.release + ".Caddyfile"
        self.run(["docker", "cp", str(candidate_file), self.args.caddy_container + ":" + remote])
        self.run(["docker", "exec", self.args.caddy_container, "caddy", "validate",
                  "--config", remote, "--adapter", "caddyfile"])
        require(self.args.caddyfile.read_bytes() == self.original, "Caddyfile changed concurrently")
        require(os.readlink(self.link) == self.previous_link, "Current release changed concurrently")
        # Keep the inode: Caddy uses a single-file bind mount.
        self.args.caddyfile.write_bytes(self.candidate)
        self.reload()

    def verify_public(self):
        self.wait(lambda: self.ready(self.public, self.release))
        self.verify_assets(self.public)
        targets = self.live_upstreams()
        require(f"127.0.0.1:{self.args.port}" in targets, "New upstream is not live")
        require(all(f"127.0.0.1:{old['port']}" not in targets for old in self.previous),
                "A previous container is still routed by Caddy")

    def drain_previous(self):
        for old in self.previous:
            current = self.inspect(old["id"])
            if not current["State"]["Running"]:
                continue
            def drained():
                metrics = json.loads(self.fetch(f"http://127.0.0.1:{old['port']}/api/system/metrics"))
                require(is_idle(metrics), "Previous release still has in-flight work")
            self.wait(drained, self.args.drain_timeout)

    def commit(self):
        require(os.readlink(self.link) == self.previous_link, "Current release changed concurrently")
        private_json(self.record, {
            "release": self.release, "port": self.args.port, "container": self.name,
            "publicUrl": self.public, "previous": self.previous, "previousLink": self.previous_link,
            "switchedAt": time.time(),
        })
        temporary = self.root / ("current-next-" + self.release)
        temporary.symlink_to(self.release_dir, target_is_directory=True)
        temporary.replace(self.link)

    def retire_previous(self):
        # A post-commit failure is resumable. Never send traffic back to a
        # container that has already been retired.
        self.verify_public()
        for old in self.previous:
            require(old["id"] != self.inspect(self.name)["Id"], "Refusing to stop the active container")
            self.run(["docker", "update", "--restart=no", old["id"]])
            self.run(["docker", "stop", "--timeout", "30", old["id"]])

    def verify_retired(self):
        for old in self.previous:
            state = self.inspect(old["id"])
            require(not state["State"]["Running"]
                    and state["HostConfig"]["RestartPolicy"]["Name"] == "no",
                    "Previous container was not fully retired")
        assert_runtime(self.inspect(self.name))
        check_container(self.name, self.run)
        self.verify_public()
        print("Published " + self.release + "; previous instances stopped, init/reaping verified", flush=True)

    def restore_route(self):
        content = self.args.caddyfile.read_bytes()
        require(content in (self.original, self.candidate),
                "Caddyfile changed concurrently; refusing to overwrite it during rollback")
        if content != self.original:
            self.args.caddyfile.write_bytes(self.original)
        self.reload()

    def verify_previous(self):
        self.ready(f"http://127.0.0.1:{self.args.previous_port}")
        self.ready(self.public)
        require(f"127.0.0.1:{self.args.previous_port}" in self.live_upstreams(), "Rollback upstream is not live")

    def discard_candidate(self):
        # Preflight established that this name did not previously exist.
        ids = self.run(["docker", "ps", "-aq", "--filter", "name=^/" + re.escape(self.name) + "$"]).split()
        if ids:
            self.run(["docker", "update", "--restart=no", *ids])
            self.run(["docker", "stop", "--timeout", "30", *ids])

    def preflight_resume(self):
        self.validate_paths()
        require(self.link.resolve() == self.release_dir, "Cleanup can only resume for the current release")
        record = json.loads(self.record.read_text())
        require(record["release"] == self.release and record["port"] == self.args.port
                and record["publicUrl"] == self.public, "Cleanup arguments do not match deployment record")
        self.previous = record["previous"]


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--release-dir", required=True, type=Path)
    parser.add_argument("--env-file", required=True, type=Path)
    parser.add_argument("--port", required=True, type=int)
    parser.add_argument("--previous-port", required=True, type=int)
    parser.add_argument("--public-url", required=True)
    parser.add_argument("--project", default="gpt-auth-bridge",
                        help="Container/image namespace; use a distinct value for an isolated staging environment")
    parser.add_argument("--caddyfile", type=Path, default=Path("/opt/api-edge/Caddyfile"))
    parser.add_argument("--caddy-container", default="api-caddy")
    parser.add_argument("--caddy-admin", default="http://127.0.0.1:2019")
    parser.add_argument("--drain-timeout", type=int, default=300)
    parser.add_argument("--resume-cleanup", action="store_true")
    args = parser.parse_args()
    require(sys.platform == "linux", "Run this script on the Linux Docker host")
    require(args.drain_timeout > 0, "Drain timeout must be positive")
    require(args.release_dir.is_dir() and args.release_dir.resolve().parent.name == "releases",
            "Release directory must exist at ROOT/releases/RELEASE")
    import fcntl
    host = DockerHost(args)
    with (host.root / ".deploy.lock").open("a") as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError as error:
            raise DeploymentError("Another release deployment is running") from error
        (resume_cleanup if args.resume_cleanup else deploy)(host)


if __name__ == "__main__":
    try:
        main()
    except (DeploymentError, OSError, ValueError) as error:
        print("Deployment failed: " + str(error), file=sys.stderr)
        sys.exit(1)
