"""Real Docker/Caddy release and rollback test, isolated from production traffic.

Requires two already available images; never pulls images or contacts upstream
account services. Run on a Linux Docker host:
  python3 tests/deployment-smoke.py --image APP_IMAGE --caddy-image CADDY_IMAGE
"""
import argparse
import json
from pathlib import Path
import shutil
import socket
import subprocess
import sys
import tempfile
import time
from urllib.request import urlopen
import uuid

SOURCE = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(SOURCE / "scripts"))
from container_process_check import check_container


def run(args, check=True):
    result = subprocess.run(args, capture_output=True, text=True, timeout=240)
    if check and result.returncode:
        raise RuntimeError(f"{args[:2]} failed:\n{result.stdout}\n{result.stderr}")
    return result


def inspect(name):
    return json.loads(run(["docker", "inspect", name]).stdout)[0]


def ready(port, release):
    with urlopen(f"http://127.0.0.1:{port}/api/ready", timeout=5) as response:
        data = json.load(response)
    assert data["ok"] and data["release"] == release, data


def wait_ready(port, release):
    for _ in range(60):
        try:
            ready(port, release)
            return
        except (OSError, AssertionError):
            time.sleep(1)
    raise RuntimeError("Test application did not become ready")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--image", required=True)
    parser.add_argument("--caddy-image", required=True)
    args = parser.parse_args()
    if sys.platform != "linux":
        raise SystemExit("This isolated Docker integration test requires Linux")
    run(["docker", "image", "inspect", args.image, args.caddy_image])
    project = "bridge-smoke-" + uuid.uuid4().hex[:10]
    edge = "edge-" + project
    root = Path(tempfile.mkdtemp(prefix=project + "-"))
    network = project + "-network"
    names = [project + "-" + name for name in ["image-init", "docker-init", "old", "new", "bad"]]
    names.append(edge)
    sockets = [socket.socket() for _ in range(6)]
    try:
        for sock in sockets:
            sock.bind(("127.0.0.1", 0))
        image_port, old_port, new_port, bad_port, public_port, admin_port = [
            sock.getsockname()[1] for sock in sockets]
    finally:
        for sock in sockets:
            sock.close()
    try:
        for mode in ["image-init", "docker-init"]:
            name = project + "-" + mode
            init = ["--init"] if mode == "docker-init" else []
            run(["docker", "run", "-d", "--name", name, *init,
                 "--read-only", "--tmpfs", "/tmp:rw,size=512m,mode=1777",
                 "--cap-drop", "ALL", "--security-opt", "no-new-privileges",
                 "--memory", "2g", "--cpus", "2", "--pids-limit", "2048",
                 "-e", "BROWSER_RESIDENT_COUNT=1", "-e", "TASK_CONCURRENCY=2",
                 "-e", "APP_RELEASE_ID=" + mode, "-p", f"127.0.0.1:{image_port}:4173", args.image])
            wait_ready(image_port, mode)
            for _ in range(3):
                run(["docker", "exec", name, "python3", "/app/login-service/scripts/check_runtime.py"])
            print(mode + ": " + check_container(name).strip(), flush=True)
            run(["docker", "stop", "--timeout", "30", name])
            run(["docker", "rm", name])

        run(["docker", "network", "create", network])
        env = root / "production.env"
        env.write_text("APP_MEMORY_LIMIT=2g\nAPP_CPU_LIMIT=2\nAPP_PIDS_LIMIT=2048\n"
                       "BROWSER_RESIDENT_COUNT=1\nTASK_CONCURRENCY=2\nOPENAI_PROXY_URL=\n")
        env.chmod(0o600)
        for version in ["old", "new", "bad"]:
            release = root / "releases" / version
            release.mkdir(parents=True)
            (release / "Dockerfile").write_text("FROM " + args.image + "\n")
            text = (SOURCE / "compose.prod.yaml").read_text()
            assert "name: sub2api_sub2api-network" in text
            (release / "compose.prod.yaml").write_text(text.replace("name: sub2api_sub2api-network", "name: " + network))
            shutil.copytree(SOURCE / "docs", release / "docs")
        (root / "current").symlink_to(root / "releases" / "old")
        run(["docker", "run", "-d", "--name", project + "-old", "--init", "--restart=unless-stopped",
             "--env-file", str(env), "-e", "APP_RELEASE_ID=old", "-p", f"127.0.0.1:{old_port}:4173", args.image])
        wait_ready(old_port, "old")
        caddyfile = root / "Caddyfile"
        def proxy_config(port, corrupt_asset=False):
            extra = '\n handle /app.css {\n  respond "fixture wrong asset"\n }\n' if corrupt_asset else ""
            return ("{\n admin 127.0.0.1:" + str(admin_port) + "\n auto_https off\n}\n"
                    f"http://127.0.0.1:{public_port} {{\n" + extra +
                    f" handle {{\n  reverse_proxy 127.0.0.1:{port}\n }}\n}}\n")
        caddyfile.write_text(proxy_config(old_port))
        run(["docker", "run", "-d", "--name", edge, "--network", "host",
             "--memory", "128m", "--cpus", "1", "--pids-limit", "256",
             "-v", str(caddyfile) + ":/etc/caddy/Caddyfile", args.caddy_image])
        wait_ready(public_port, "old")

        def deployment(version, previous, port, success=True, resume=False):
            command = [sys.executable, str(SOURCE / "scripts" / "deploy-release.py"),
                       "--release-dir", str(root / "releases" / version), "--env-file", str(env),
                       "--port", str(port), "--previous-port", str(previous), "--project", project,
                       "--public-url", f"http://127.0.0.1:{public_port}", "--caddy-container", edge,
                       "--caddyfile", str(caddyfile), "--caddy-admin", f"http://127.0.0.1:{admin_port}",
                       "--drain-timeout", "10"]
            if resume:
                command.append("--resume-cleanup")
            result = run(command, check=success)
            (root / (version + ("-resume" if resume else "") + ".log")).write_text(result.stdout + result.stderr)
            if not success:
                assert result.returncode != 0, "Corrupted public asset must fail verification"

        deployment("new", old_port, new_port)
        ready(public_port, "new")
        assert (root / "current").resolve().name == "new"
        old = inspect(project + "-old")
        assert not old["State"]["Running"] and old["HostConfig"]["RestartPolicy"]["Name"] == "no"
        current = inspect(project + "-new")
        assert current["HostConfig"]["Init"] is True and current["HostConfig"]["Memory"] == 2 * 1024 ** 3
        assert current["HostConfig"]["PidsLimit"] == 2048 and current["HostConfig"]["NanoCpus"] == 2_000_000_000
        deployment("new", old_port, new_port, resume=True)
        print("release: public identity/assets, real limits, old retirement, cleanup resume passed", flush=True)

        caddyfile.write_text(proxy_config(new_port, corrupt_asset=True))
        run(["docker", "exec", edge, "caddy", "reload", "--config", "/etc/caddy/Caddyfile", "--adapter", "caddyfile"])
        deployment("bad", new_port, bad_port, success=False)
        ready(public_port, "new")
        assert (root / "current").resolve().name == "new"
        failed = inspect(project + "-bad")
        assert not failed["State"]["Running"] and failed["HostConfig"]["RestartPolicy"]["Name"] == "no"
        assert inspect(project + "-new")["State"]["Running"]
        print("rollback: corrupted public asset rejected; previous route/current preserved; candidate stopped", flush=True)
        print(check_container(project + "-new").strip(), flush=True)
    except BaseException:
        print("Failure diagnostics retained at " + str(root), flush=True)
        raise
    finally:
        # Only explicitly named containers/images created by this invocation.
        for name in names:
            run(["docker", "rm", "-f", name], check=False)
        run(["docker", "network", "rm", network], check=False)
        for version in ["new", "bad"]:
            run(["docker", "image", "rm", project + ":" + version], check=False)
    shutil.rmtree(root)


if __name__ == "__main__":
    main()
