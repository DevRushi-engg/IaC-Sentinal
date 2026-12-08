"""
Black-box unit tests for GitHubManager token resolution, PR automation, guardrails, and repo HCL fetching.
"""
import base64
from typing import Any, Dict, List, Optional
import pytest
import requests

from src.config import Config
from src.drift_model import (
    AttributeDifference,
    DriftReport,
    DriftType,
    LLMProposalStatus,
    LLMRemediationProposal,
    ResourceDrift,
    RiskLevel,
    ValidationResult,
)
from src.exceptions import GitHubAutomationError
from src.github_manager import GitHubManager


class _MockResponse:
    def __init__(self, status_code: int, json_data: Any = None, text: str = ""):
        self.status_code = status_code
        self._json_data = json_data
        self.text = text

    def json(self) -> Any:
        return self._json_data


def _sample_report(fingerprint: str = "a1b2c3d4e5f60708") -> DriftReport:
    return DriftReport(
        timestamp="2026-12-08T12:00:00+00:00",
        has_drift=True,
        total_resources_drifted=1,
        overall_risk=RiskLevel.MEDIUM,
        resources=[
            ResourceDrift(
                address="aws_s3_bucket.vault_storage",
                resource_type="aws_s3_bucket",
                name="vault_storage",
                actions=["update"],
                drift_type=DriftType.ATTRIBUTE_UPDATE,
                risk=RiskLevel.MEDIUM,
                differences=[
                    AttributeDifference(
                        attribute="tags.Environment",
                        desired="production",
                        actual="dev",
                    )
                ],
            )
        ],
        fingerprint=fingerprint,
    )


def _sample_proposal() -> LLMRemediationProposal:
    return LLMRemediationProposal(
        status=LLMProposalStatus.PROPOSED,
        summary="Reconcile S3 bucket Environment tag.",
        root_cause_hypothesis="Console tag override.",
        risk=RiskLevel.MEDIUM,
        recommended_action="Update main.tf tags.",
        files_to_modify=["terraform/main.tf"],
        patch='--- a/terraform/main.tf\n+++ b/terraform/main.tf\n- Environment = "dev"\n+ Environment = "production"\n',
        confidence=0.95,
        requires_human_review=True,
    )


def _sample_validation(*, valid: bool = True, unexpected_destroy: bool = False) -> ValidationResult:
    return ValidationResult(
        format_pass=valid,
        validate_pass=valid,
        plan_pass=valid,
        unexpected_destroy=unexpected_destroy,
        details="ok" if valid and not unexpected_destroy else "failed",
        errors=[] if valid and not unexpected_destroy else ["Validation/guardrail failure"],
    )


def test_token_resolution_precedence(monkeypatch):
    monkeypatch.setattr(Config, "GITHUB_TOKEN", "ghp_fallback_token")
    monkeypatch.setattr(Config, "TARGET_GITHUB_TOKEN", "ghp_target_token")

    mgr_target = GitHubManager(repository="DevRushi-engg/vaultdrop")
    assert mgr_target.token == "ghp_target_token"
    assert mgr_target.headers["Authorization"] == "Bearer ghp_target_token"

    mgr_explicit = GitHubManager(token="ghp_explicit_override", repository="DevRushi-engg/vaultdrop")
    assert mgr_explicit.token == "ghp_explicit_override"
    assert mgr_explicit.headers["Authorization"] == "Bearer ghp_explicit_override"

    monkeypatch.setattr(Config, "TARGET_GITHUB_TOKEN", "")
    mgr_fallback = GitHubManager(repository="DevRushi-engg/vaultdrop")
    assert mgr_fallback.token == "ghp_fallback_token"


def test_dry_run_simulated_pr_and_unsafe_aborts(monkeypatch):
    monkeypatch.setattr(Config, "TARGET_GITHUB_TOKEN", "")
    monkeypatch.setattr(Config, "GITHUB_TOKEN", "")
    monkeypatch.setattr(Config, "GITHUB_REPOSITORY", "DevRushi-engg/vaultdrop")
    monkeypatch.setattr(Config, "PR_BRANCH_PREFIX", "iac-sentinal/drift")

    mgr = GitHubManager()
    report = _sample_report(fingerprint="deadbeef12345678")
    proposal = _sample_proposal()

    sim = mgr.create_or_update_pr(report, proposal, _sample_validation(valid=True), dry_run=True)
    assert sim["action"] == "SIMULATED_PR"
    assert sim["branch"] == "iac-sentinal/drift-deadbeef12345678"
    assert sim["pr_number"] == 999
    assert "DevRushi-engg/vaultdrop" in sim["pr_url"]

    aborted_destroy = mgr.create_or_update_pr(
        report,
        proposal,
        _sample_validation(valid=True, unexpected_destroy=True),
        dry_run=True,
    )
    assert aborted_destroy["action"] == "ABORTED_UNSAFE"
    assert aborted_destroy["pr_url"] == ""
    assert aborted_destroy["branch"] == "iac-sentinal/drift-deadbeef12345678"

    aborted_invalid = mgr.create_or_update_pr(
        report,
        proposal,
        _sample_validation(valid=False, unexpected_destroy=False),
        dry_run=True,
    )
    assert aborted_invalid["action"] == "ABORTED_UNSAFE"


def test_live_pr_creation_full_sequence_and_422_branch_update(monkeypatch):
    monkeypatch.setattr(Config, "PR_BRANCH_PREFIX", "iac-sentinal/drift")
    repo = "DevRushi-engg/vaultdrop"
    fp = "cafebabe00112233"
    expected_branch = f"iac-sentinal/drift-{fp}"
    old_main_tf = 'resource "aws_s3_bucket" "vault" {\n  bucket = "old"\n}\n'
    new_main_tf = 'resource "aws_s3_bucket" "vault" {\n  bucket = "new"\n}\n'
    new_vars_tf = 'variable "env" {\n  default = "production"\n}\n'

    # Case 1: Fresh branch creation (POST git/refs -> 201), update existing main.tf (GET -> 200)
    calls: List[Dict[str, Any]] = []

    def fake_get(url: str, headers=None, params=None, timeout=None):
        calls.append({"method": "GET", "url": url, "params": params})
        if url.endswith(f"/repos/{repo}/pulls"):
            return _MockResponse(200, [])
        if url.endswith(f"/repos/{repo}/git/ref/heads/main"):
            return _MockResponse(200, {"object": {"sha": "base-sha-111"}})
        if f"/repos/{repo}/contents/terraform/main.tf" in url:
            encoded = base64.b64encode(old_main_tf.encode("utf-8")).decode("ascii")
            return _MockResponse(200, {"sha": "blob-sha-main", "content": encoded})
        raise AssertionError(f"Unexpected GET {url}")

    def fake_post(url: str, headers=None, json=None, timeout=None):
        calls.append({"method": "POST", "url": url, "json": json})
        if url.endswith(f"/repos/{repo}/git/refs"):
            assert json == {"ref": f"refs/heads/{expected_branch}", "sha": "base-sha-111"}
            return _MockResponse(201, {"ref": f"refs/heads/{expected_branch}"})
        if url.endswith(f"/repos/{repo}/pulls"):
            assert json["head"] == expected_branch
            assert json["base"] == "main"
            assert json["draft"] is False
            assert f"[{fp}]" in json["title"]
            return _MockResponse(
                201,
                {
                    "number": 17,
                    "html_url": f"https://github.com/{repo}/pull/17",
                },
            )
        raise AssertionError(f"Unexpected POST {url}")

    def fake_put(url: str, headers=None, json=None, timeout=None):
        calls.append({"method": "PUT", "url": url, "json": json})
        assert url.endswith(f"/repos/{repo}/contents/terraform/main.tf")
        assert json["branch"] == expected_branch
        assert json["sha"] == "blob-sha-main"
        assert base64.b64decode(json["content"]).decode("utf-8") == new_main_tf
        assert fp in json["message"]
        return _MockResponse(200, {"commit": {"sha": "commit-sha-222"}})

    monkeypatch.setattr(requests, "get", fake_get)
    monkeypatch.setattr(requests, "post", fake_post)
    monkeypatch.setattr(requests, "put", fake_put)

    mgr = GitHubManager(token="ghp_test", repository=repo, base_branch="main")
    res = mgr.create_or_update_pr(
        _sample_report(fingerprint=fp),
        _sample_proposal(),
        _sample_validation(valid=True),
        dry_run=False,
        patched_files={"terraform/main.tf": new_main_tf},
    )

    assert res["action"] == "CREATED_PR"
    assert res["pr_number"] == 17
    assert res["pr_url"] == f"https://github.com/{repo}/pull/17"
    assert res["branch"] == expected_branch
    assert [c["method"] for c in calls] == ["GET", "GET", "POST", "GET", "PUT", "POST"]

    # Case 2: Branch already exists (POST git/refs -> 422 -> PATCH git/refs) and new file (GET contents -> 404)
    calls2: List[Dict[str, Any]] = []

    def fake_get_422(url: str, headers=None, params=None, timeout=None):
        calls2.append({"method": "GET", "url": url})
        if url.endswith(f"/repos/{repo}/pulls"):
            return _MockResponse(200, [])
        if url.endswith(f"/repos/{repo}/git/ref/heads/main"):
            return _MockResponse(200, {"object": {"sha": "base-sha-999"}})
        if f"/repos/{repo}/contents/terraform/variables.tf" in url:
            return _MockResponse(404, {"message": "Not Found"}, text="Not Found")
        raise AssertionError(f"Unexpected GET {url}")

    def fake_post_422(url: str, headers=None, json=None, timeout=None):
        calls2.append({"method": "POST", "url": url, "json": json})
        if url.endswith(f"/repos/{repo}/git/refs"):
            return _MockResponse(422, {"message": "Reference already exists"}, text="Reference already exists")
        if url.endswith(f"/repos/{repo}/pulls"):
            return _MockResponse(201, {"number": 18, "html_url": f"https://github.com/{repo}/pull/18"})
        raise AssertionError(f"Unexpected POST {url}")

    def fake_patch_422(url: str, headers=None, json=None, timeout=None):
        calls2.append({"method": "PATCH", "url": url, "json": json})
        assert url.endswith(f"/repos/{repo}/git/refs/heads/{expected_branch}")
        assert json == {"sha": "base-sha-999", "force": True}
        return _MockResponse(200, {"object": {"sha": "base-sha-999"}})

    def fake_put_422(url: str, headers=None, json=None, timeout=None):
        calls2.append({"method": "PUT", "url": url, "json": json})
        assert "sha" not in json
        assert base64.b64decode(json["content"]).decode("utf-8") == new_vars_tf
        return _MockResponse(201, {"commit": {"sha": "commit-sha-333"}})

    monkeypatch.setattr(requests, "get", fake_get_422)
    monkeypatch.setattr(requests, "post", fake_post_422)
    monkeypatch.setattr(requests, "patch", fake_patch_422)
    monkeypatch.setattr(requests, "put", fake_put_422)

    res2 = mgr.create_or_update_pr(
        _sample_report(fingerprint=fp),
        _sample_proposal(),
        _sample_validation(valid=True),
        dry_run=False,
        patched_files={"terraform/variables.tf": new_vars_tf},
    )
    assert res2["action"] == "CREATED_PR"
    assert res2["pr_number"] == 18
    assert [c["method"] for c in calls2] == ["GET", "GET", "POST", "PATCH", "GET", "PUT", "POST"]


def test_duplicate_pr_suppression(monkeypatch):
    repo = "DevRushi-engg/vaultdrop"
    fp = "dup1234567890abc"

    def fake_get(url: str, headers=None, params=None, timeout=None):
        return _MockResponse(
            200,
            [
                {
                    "number": 91,
                    "html_url": f"https://github.com/{repo}/pull/91",
                    "title": f"MERIDIAN: Reconcile [{fp}]",
                    "body": f"Existing PR body\n*MERIDIAN Fingerprint:* `[{fp}]`",
                    "head": {"ref": f"iac-sentinal/drift-{fp}"},
                }
            ],
        )

    def forbid(*args, **kwargs):
        raise AssertionError("Should not create branch, commit, or PR when duplicate exists")

    monkeypatch.setattr(requests, "get", fake_get)
    monkeypatch.setattr(requests, "post", forbid)
    monkeypatch.setattr(requests, "put", forbid)
    monkeypatch.setattr(requests, "patch", forbid)

    mgr = GitHubManager(token="ghp_test", repository=repo)
    res = mgr.create_or_update_pr(
        _sample_report(fingerprint=fp),
        _sample_proposal(),
        _sample_validation(valid=True),
        dry_run=False,
        patched_files={"terraform/main.tf": 'resource "aws_s3_bucket" "x" {}\n'},
    )
    assert res["action"] == "SUPPRESSED_DUPLICATE"
    assert res["pr_number"] == 91
    assert res["pr_url"] == f"https://github.com/{repo}/pull/91"
    assert res["branch"] == f"iac-sentinal/drift-{fp}"


def test_live_pr_guards_empty_and_unchanged_patched_files(monkeypatch):
    repo = "DevRushi-engg/vaultdrop"
    fp = "zerodiff12345678"
    unchanged_hcl = 'resource "aws_s3_bucket" "vault" {\n  bucket = "same"\n}\n'

    post_pull_called = False

    def fake_get(url: str, headers=None, params=None, timeout=None):
        if url.endswith(f"/repos/{repo}/pulls"):
            return _MockResponse(200, [])
        if url.endswith(f"/repos/{repo}/git/ref/heads/main"):
            return _MockResponse(200, {"object": {"sha": "base-sha-000"}})
        if f"/repos/{repo}/contents/terraform/main.tf" in url:
            return _MockResponse(
                200,
                {
                    "sha": "blob-sha-same",
                    "content": base64.b64encode(unchanged_hcl.encode("utf-8")).decode("ascii"),
                },
            )
        raise AssertionError(f"Unexpected GET {url}")

    def fake_post(url: str, headers=None, json=None, timeout=None):
        nonlocal post_pull_called
        if url.endswith(f"/repos/{repo}/git/refs"):
            return _MockResponse(201, {"ref": f"refs/heads/iac-sentinal/drift-{fp}"})
        if url.endswith(f"/repos/{repo}/pulls"):
            post_pull_called = True
            return _MockResponse(201, {"number": 99, "html_url": "https://github.com/o/r/pull/99"})
        raise AssertionError(f"Unexpected POST {url}")

    def forbid_put(*args, **kwargs):
        raise AssertionError("PUT /contents must not be called when file content is unchanged")

    monkeypatch.setattr(requests, "get", fake_get)
    monkeypatch.setattr(requests, "post", fake_post)
    monkeypatch.setattr(requests, "put", forbid_put)

    mgr = GitHubManager(token="ghp_test", repository=repo)
    report = _sample_report(fingerprint=fp)
    proposal = _sample_proposal()
    val = _sample_validation(valid=True)

    # Empty / None patched_files rejected before PR
    with pytest.raises(GitHubAutomationError):
        mgr.create_or_update_pr(report, proposal, val, dry_run=False, patched_files=None)
    assert post_pull_called is False

    with pytest.raises(GitHubAutomationError):
        mgr.create_or_update_pr(report, proposal, val, dry_run=False, patched_files={})
    assert post_pull_called is False

    # Zero-diff unchanged patched_files rejected before POST /pulls
    with pytest.raises(GitHubAutomationError):
        mgr.create_or_update_pr(
            report,
            proposal,
            val,
            dry_run=False,
            patched_files={"terraform/main.tf": unchanged_hcl},
        )
    assert post_pull_called is False


def test_live_pr_guardrail_blocks_invalid_or_destructive(monkeypatch):
    repo = "DevRushi-engg/vaultdrop"

    def forbid(*args, **kwargs):
        raise AssertionError("GitHub write APIs must not be called when guardrail blocks PR")

    monkeypatch.setattr(requests, "post", forbid)
    monkeypatch.setattr(requests, "put", forbid)
    monkeypatch.setattr(requests, "patch", forbid)

    mgr = GitHubManager(token="ghp_test", repository=repo)
    report = _sample_report()
    proposal = _sample_proposal()

    with pytest.raises(GitHubAutomationError):
        mgr.create_or_update_pr(
            report,
            proposal,
            _sample_validation(valid=True, unexpected_destroy=True),
            dry_run=False,
            patched_files={"terraform/main.tf": "x"},
        )

    with pytest.raises(GitHubAutomationError):
        mgr.create_or_update_pr(
            report,
            proposal,
            _sample_validation(valid=False, unexpected_destroy=False),
            dry_run=False,
            patched_files={"terraform/main.tf": "x"},
        )


def test_fetch_repo_terraform_files_inline_fallback_and_errors(monkeypatch):
    repo = "DevRushi-engg/vaultdrop"
    main_hcl = 'resource "aws_s3_bucket" "vault_storage" {}\n'
    vars_hcl = 'variable "aws_region" {\n  default = "us-east-1"\n}\n'

    def fake_get(url: str, headers=None, params=None, timeout=None):
        if url.endswith(f"/repos/{repo}/contents/terraform"):
            assert params == {"ref": "main"}
            return _MockResponse(
                200,
                [
                    {
                        "type": "file",
                        "name": "main.tf",
                        "path": "terraform/main.tf",
                        # Inline base64 content present
                        "content": base64.b64encode(main_hcl.encode("utf-8")).decode("ascii"),
                    },
                    {
                        "type": "file",
                        "name": "variables.tf",
                        "path": "terraform/variables.tf",
                        # Omitted content -> triggers fallback per-file fetch
                    },
                    {
                        "type": "file",
                        "name": "README.md",
                        "path": "terraform/README.md",
                    },
                    {
                        "type": "dir",
                        "name": "modules",
                        "path": "terraform/modules",
                    },
                ],
            )
        if url.endswith(f"/repos/{repo}/contents/terraform/variables.tf"):
            assert params == {"ref": "main"}
            return _MockResponse(
                200,
                {
                    "type": "file",
                    "name": "variables.tf",
                    "content": base64.b64encode(vars_hcl.encode("utf-8")).decode("ascii"),
                },
            )
        raise AssertionError(f"Unexpected GET {url}")

    monkeypatch.setattr(requests, "get", fake_get)

    mgr = GitHubManager(token="ghp_test", repository=repo, base_branch="main")
    files = mgr.fetch_repo_terraform_files(repo, "main")
    assert files == {
        "main.tf": main_hcl,
        "variables.tf": vars_hcl,
    }

    # Missing repo raises GitHubAutomationError
    mgr_no_repo = GitHubManager(token="ghp_test", repository="", base_branch="main")
    with pytest.raises(GitHubAutomationError):
        mgr_no_repo.fetch_repo_terraform_files()

    # Non-200 response raises GitHubAutomationError
    monkeypatch.setattr(requests, "get", lambda *a, **kw: _MockResponse(404, {"message": "Not Found"}, text="Not Found"))
    with pytest.raises(GitHubAutomationError):
        mgr.fetch_repo_terraform_files(repo, "main")

    # Network failure raises GitHubAutomationError
    def raise_network(*args, **kwargs):
        raise requests.ConnectionError("network down")

    monkeypatch.setattr(requests, "get", raise_network)
    with pytest.raises(GitHubAutomationError):
        mgr.fetch_repo_terraform_files(repo, "main")
