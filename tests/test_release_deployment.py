import copy
import importlib.util
from pathlib import Path
import unittest

spec = importlib.util.spec_from_file_location(
    "release_deployment", Path(__file__).resolve().parents[1] / "scripts" / "deploy-release.py")
deployment = importlib.util.module_from_spec(spec)
spec.loader.exec_module(deployment)


class FakeHost:
    def __init__(self, failures=()):
        self.failures = set(failures)
        self.events = []

    def __getattr__(self, name):
        def operation():
            self.events.append(name)
            if name in self.failures:
                raise RuntimeError(name)
        return operation


class DeploymentTests(unittest.TestCase):
    def test_switch_verify_drain_commit_then_retire(self):
        host = FakeHost()
        deployment.deploy(host)
        self.assertEqual(host.events, [
            "preflight", "stage", "verify_candidate", "switch_route",
            "verify_public", "drain_previous", "commit", "retire_previous", "verify_retired",
        ])

    def test_failed_candidate_never_changes_traffic(self):
        for step in ["stage", "verify_candidate"]:
            with self.subTest(step=step):
                host = FakeHost([step])
                with self.assertRaises(RuntimeError):
                    deployment.deploy(host)
                self.assertNotIn("switch_route", host.events)
                self.assertEqual(host.events[-1], "discard_candidate")
                self.assertNotIn("retire_previous", host.events)

    def test_preflight_failure_does_not_touch_existing_containers(self):
        host = FakeHost(["preflight"])
        with self.assertRaises(RuntimeError):
            deployment.deploy(host)
        self.assertEqual(host.events, ["preflight"])

    def test_failed_switch_or_public_probe_or_drain_rolls_back_before_discard(self):
        for step in ["switch_route", "verify_public", "drain_previous", "commit"]:
            with self.subTest(step=step):
                host = FakeHost([step])
                with self.assertRaises(RuntimeError):
                    deployment.deploy(host)
                self.assertEqual(host.events[-3:], ["restore_route", "verify_previous", "discard_candidate"])
                self.assertNotIn("retire_previous", host.events)

    def test_failed_rollback_leaves_candidate_available(self):
        for step in ["restore_route", "verify_previous"]:
            host = FakeHost(["verify_public", step])
            with self.assertRaisesRegex(deployment.DeploymentError, "rollback"):
                deployment.deploy(host)
            self.assertNotIn("discard_candidate", host.events)
            self.assertNotIn("retire_previous", host.events)

    def test_failed_retirement_keeps_verified_new_release_and_reports_failure(self):
        host = FakeHost(["retire_previous"])
        with self.assertRaisesRegex(deployment.DeploymentError, "resume-cleanup"):
            deployment.deploy(host)
        self.assertNotIn("restore_route", host.events)
        self.assertNotIn("discard_candidate", host.events)

    def test_resume_only_verifies_and_retires(self):
        host = FakeHost()
        deployment.resume_cleanup(host)
        self.assertEqual(host.events, [
            "preflight_resume", "verify_candidate", "verify_public",
            "drain_previous", "retire_previous", "verify_retired",
        ])

    def test_generated_compose_enforces_real_runtime_settings(self):
        config = {"services": {"app": {
            "environment": {"OPENAI_PROXY_URL": "fixture-value"},
            "init": False, "ports": [{"target": 4173, "published": "14173"}],
            "mem_limit": "6g", "cpus": 4, "pids_limit": 2048,
            "build": {"context": "/opt/release"},
        }}}
        original = copy.deepcopy(config)
        result = deployment.release_compose(config, "fixture-v2", 9206)
        app = result["services"]["app"]
        self.assertTrue(app["init"])
        self.assertEqual(app["container_name"], "gpt-auth-bridge-fixture-v2")
        self.assertEqual(app["environment"]["APP_RELEASE_ID"], "fixture-v2")
        self.assertEqual(app["environment"]["OPENAI_PROXY_URL"], "fixture-value")
        self.assertEqual(app["ports"], [{
            "target": 4173, "published": "9206", "host_ip": "127.0.0.1", "protocol": "tcp",
        }])
        self.assertEqual(config, original, "do not mutate the source configuration")

    def test_env_variables_are_not_a_substitute_for_docker_limits(self):
        config = {"services": {"app": {"environment": {"APP_PIDS_LIMIT": "2048"}}}}
        with self.assertRaises(deployment.DeploymentError):
            deployment.release_compose(config, "fixture-v2", 9206)

    def test_staging_namespace_does_not_reuse_production_names(self):
        config = {"services": {"app": {"mem_limit": "2g", "cpus": 2, "pids_limit": 2048}}}
        app = deployment.release_compose(config, "new", 9206, "bridge-smoke-fixture")["services"]["app"]
        self.assertEqual(app["container_name"], "bridge-smoke-fixture-new")
        self.assertEqual(app["image"], "bridge-smoke-fixture:new")
        for project in ["", "../production", "bad name"]:
            with self.assertRaises(deployment.DeploymentError):
                deployment.release_compose(config, "new", 9206, project)

    def test_runtime_verification_rejects_unlimited_or_non_init_container(self):
        state = {"State": {"Running": True, "Health": {"Status": "healthy"}},
                 "HostConfig": {"Init": True, "Memory": 1024, "NanoCpus": 1, "PidsLimit": 2048}}
        deployment.assert_runtime(state)
        for key, value in [("Init", False), ("Memory", 0), ("NanoCpus", 0), ("PidsLimit", -1)]:
            invalid = copy.deepcopy(state)
            invalid["HostConfig"][key] = value
            with self.subTest(key=key), self.assertRaises(deployment.DeploymentError):
                deployment.assert_runtime(invalid)

    def test_drain_fails_closed_on_missing_metrics_or_live_work(self):
        metrics = {"ok": True, "requests": {"active": 0},
                   "tasks": {"active": 0, "pending": 0}, "browsers": {"active": 0, "pending": 0}}
        self.assertTrue(deployment.is_idle(metrics))
        self.assertFalse(deployment.is_idle({}))
        for section, key in [("requests", "active"), ("tasks", "pending"), ("browsers", "active")]:
            busy = copy.deepcopy(metrics)
            busy[section][key] = 1
            self.assertFalse(deployment.is_idle(busy))

    def test_only_one_exact_upstream_may_be_replaced(self):
        source = b"example.test {\n reverse_proxy 127.0.0.1:9205 {\n }\n}\n"
        self.assertIn(b":9206", deployment.replace_upstream(source, 9205, 9206))
        for invalid in [source + source, source.replace(b"9205", b"92050"), b""]:
            with self.assertRaises(deployment.DeploymentError):
                deployment.replace_upstream(invalid, 9205, 9206)


if __name__ == "__main__":
    unittest.main()
