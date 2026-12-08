"""
Black-box FastAPI integration tests for config, target scanning, and isolated SQLite store.
"""
import json
import subprocess
from pathlib import Path
from typing import List
import pytest
from fastapi.testclient import TestClient

from api.main import app
import api.store as store_module
import api.routes.pipeline as pipeline_routes
import api.routes.reports as reports_routes
import api.routes.drift as drift_routes
from api.store import ReportStore
from src.config import Config

FIXTURES_DIR = Path(__file__).parent / "fixtures"


@pytest.fixture(autouse=True)
def isolated_store_and_config(tmp_path: Path, monkeypatch):
    """Isolate every API test to a tmp_path SQLite DB and restore Config mutations."""
    test_db = tmp_path / "api_test.db"
    isolated_store = ReportStore(db_path=test_db)

    monkeypatch.setattr(store_module, "store", isolated_store)
    monkeypatch.setattr(pipeline_routes, "store", isolated_store)
    monkeypatch.setattr(reports_routes, "store", isolated_store)
    if hasattr(drift_routes, "store"):
        monkeypatch.setattr(drift_routes, "store", isolated_store)

    # Snapshot mutable Config attributes so /api/config tests do not leak state
    monkeypatch.setattr(Config, "DB_PATH", test_db)
    monkeypatch.setattr(Config, "GITHUB_TOKEN", "")
    monkeypatch.setattr(Config, "TARGET_GITHUB_TOKEN", "")
    monkeypatch.setattr(Config, "GITHUB_REPOSITORY", "")
    monkeypatch.setattr(Config, "GITHUB_BASE_BRANCH", "main")
    monkeypatch.setattr(Config, "MERIDIAN_TERRAFORM_DIR", "")
    monkeypatch.setattr(Config, "LLM_PROVIDER", "mock")
    monkeypatch.setattr(Config, "LLM_MODEL", "gemini-2.5-flash")
    monkeypatch.setattr(Config, "GEMINI_API_KEY", "")
    monkeypatch.setattr(Config, "OPENAI_API_KEY", "")

    return isolated_store


def test_config_get_and_post_target_token(monkeypatch):
    client = TestClient(app)

    res_empty = client.get("/api/config")
    assert res_empty.status_code == 200
    assert res_empty.json()["has_github_token"] is False

    # TARGET_GITHUB_TOKEN alone sets has_github_token=True
    monkeypatch.setattr(Config, "TARGET_GITHUB_TOKEN", "ghp_target_secret")
    res_target = client.get("/api/config")
    assert res_target.status_code == 200
    assert res_target.json()["has_github_token"] is True

    # POST /api/config updates both tokens and repository
    monkeypatch.setattr(Config, "TARGET_GITHUB_TOKEN", "")
    res_post = client.post(
        "/api/config",
        json={
            "github_token": "ghp_updated_token",
            "github_repository": "DevRushi-engg/vaultdrop",
            "llm_provider": "mock",
        },
    )
    assert res_post.status_code == 200
    body = res_post.json()
    assert body["has_github_token"] is True
    assert body["github_repository"] == "DevRushi-engg/vaultdrop"
    assert body["llm_provider"] == "mock"
    assert Config.GITHUB_TOKEN == "ghp_updated_token"
    assert Config.TARGET_GITHUB_TOKEN == "ghp_updated_token"


def test_scan_target_rejects_missing_or_empty_terraform_dir(tmp_path: Path):
    client = TestClient(app)

    # Missing terraform_dir when MERIDIAN_TERRAFORM_DIR is unset -> 400 (no silent fallback)
    res_missing = client.post(
        "/api/pipeline/scan-target",
        json={"target_repo": "DevRushi-engg/vaultdrop", "dry_run": True},
    )
    assert res_missing.status_code == 400

    # Nonexistent path -> 400
    res_nonexistent = client.post(
        "/api/pipeline/scan-target",
        json={
            "terraform_dir": str(tmp_path / "does_not_exist"),
            "target_repo": "DevRushi-engg/vaultdrop",
            "dry_run": True,
        },
    )
    assert res_nonexistent.status_code == 400

    # Existing directory with no *.tf files -> 400
    empty_dir = tmp_path / "empty_tf"
    empty_dir.mkdir()
    (empty_dir / "README.md").write_text("no tf here", encoding="utf-8")
    res_no_tf = client.post(
        "/api/pipeline/scan-target",
        json={
            "terraform_dir": str(empty_dir),
            "target_repo": "DevRushi-engg/vaultdrop",
            "dry_run": True,
        },
    )
    assert res_no_tf.status_code == 400

    # Isolated store remains empty after rejected requests
    assert client.get("/api/reports").json() == []


def test_scan_target_executes_pipeline_and_preserves_plan_name(tmp_path: Path, monkeypatch):
    tf_dir = tmp_path / "vaultdrop_tf"
    tf_dir.mkdir()
    (tf_dir / "main.tf").write_text(
        'locals {\n  tags = {\n    Environment = "production"\n  }\n}\n',
        encoding="utf-8",
    )

    update_plan_json = (FIXTURES_DIR / "update_plan.json").read_text(encoding="utf-8")
    real_run = subprocess.run
    recorded_cmds: List[List[str]] = []

    def fake_subprocess_run(cmd, *args, **kwargs):
        if isinstance(cmd, (list, tuple)) and len(cmd) >= 2 and cmd[0] == "terraform":
            subcmd = cmd[1]
            if subcmd in ("init", "plan", "show"):
                recorded_cmds.append(list(cmd))
                if subcmd == "show":
                    return subprocess.CompletedProcess(cmd, 0, stdout=update_plan_json, stderr="")
                return subprocess.CompletedProcess(cmd, 0, stdout="ok", stderr="")
        return real_run(cmd, *args, **kwargs)

    monkeypatch.setattr(subprocess, "run", fake_subprocess_run)

    client = TestClient(app)
    res = client.post(
        "/api/pipeline/scan-target",
        json={
            "target_repo": "DevRushi-engg/vaultdrop",
            "target_branch": "main",
            "terraform_dir": str(tf_dir),
            "llm_provider": "mock",
            "dry_run": True,
        },
    )
    assert res.status_code == 200
    queued = res.json()
    run_id = queued["id"]
    assert queued["plan_name"] == "live-scan:DevRushi-engg/vaultdrop"

    # Verify terraform init, plan, and show -json were invoked
    subcommands = [cmd[1] for cmd in recorded_cmds]
    assert subcommands == ["init", "plan", "show"]
    assert "-json" in recorded_cmds[2]

    # Check completed run record in isolated store
    run_res = client.get(f"/api/pipeline/runs/{run_id}")
    assert run_res.status_code == 200
    completed = run_res.json()
    assert completed["status"] == "SUCCESS"
    assert completed["plan_name"] == "live-scan:DevRushi-engg/vaultdrop"
    assert completed["drift_report"]["has_drift"] is True
    assert completed["pr_result"]["action"] == "SIMULATED_PR"

    # Reports endpoint reflects the run
    reports = client.get("/api/reports").json()
    assert len(reports) == 1
    assert reports[0]["id"] == run_id


def test_scan_target_marks_failed_on_terraform_subprocess_error(tmp_path: Path, monkeypatch):
    tf_dir = tmp_path / "vaultdrop_fail_tf"
    tf_dir.mkdir()
    (tf_dir / "main.tf").write_text('locals {\n  env = "prod"\n}\n', encoding="utf-8")
    # Simulate already-initialized .terraform dir so init is skipped and plan runs
    (tf_dir / ".terraform").mkdir()

    real_run = subprocess.run

    def failing_subprocess_run(cmd, *args, **kwargs):
        if isinstance(cmd, (list, tuple)) and len(cmd) >= 2 and cmd[0] == "terraform" and cmd[1] == "plan":
            raise subprocess.CalledProcessError(
                returncode=1,
                cmd=cmd,
                output="",
                stderr="Error: No valid credential sources found for AWS Provider",
            )
        return real_run(cmd, *args, **kwargs)

    monkeypatch.setattr(subprocess, "run", failing_subprocess_run)

    client = TestClient(app)
    res = client.post(
        "/api/pipeline/scan-target",
        json={
            "target_repo": "DevRushi-engg/vaultdrop",
            "terraform_dir": str(tf_dir),
            "llm_provider": "mock",
            "dry_run": True,
        },
    )
    assert res.status_code == 200
    run_id = res.json()["id"]

    run_res = client.get(f"/api/pipeline/runs/{run_id}")
    assert run_res.status_code == 200
    failed = run_res.json()
    assert failed["status"] == "FAILED"
    assert failed["error"]
    assert "credential" in failed["error"].lower() or "plan" in failed["error"].lower()


def test_pipeline_run_preserves_caller_plan_name(tmp_path: Path):
    client = TestClient(app)
    no_drift_data = json.loads((FIXTURES_DIR / "no_drift_plan.json").read_text(encoding="utf-8"))

    res = client.post(
        "/api/pipeline/run",
        json={
            "plan_content": no_drift_data,
            "plan_name": "live-scan:ci-watch",
            "llm_provider": "mock",
            "dry_run": True,
        },
    )
    assert res.status_code == 200
    run_id = res.json()["id"]
    assert res.json()["plan_name"] == "live-scan:ci-watch"

    completed = client.get(f"/api/pipeline/runs/{run_id}").json()
    assert completed["status"] == "NO_DRIFT"
    assert completed["plan_name"] == "live-scan:ci-watch"
