"""
GitHub REST API and Git Automation Manager for MERIDIAN.
Handles branch creation, commit staging, PR generation, and duplicate PR prevention.
"""
from __future__ import annotations
import base64
import requests
from datetime import datetime, timezone
from typing import Any, Dict, List, Optional
from src.config import Config
from src.drift_model import DriftReport, LLMRemediationProposal, ValidationResult
from src.exceptions import GitHubAutomationError
from src.audit_logger import audit_logger


class GitHubManager:
    """Manages GitHub PR operations and prevents duplicate PR creation for identical drift."""

    def __init__(
        self,
        token: Optional[str] = None,
        repository: Optional[str] = None,
        base_branch: Optional[str] = None,
    ):
        self.token = token or Config.TARGET_GITHUB_TOKEN or Config.GITHUB_TOKEN
        self.repository = repository or Config.GITHUB_REPOSITORY
        self.base_branch = base_branch or Config.GITHUB_BASE_BRANCH
        self.api_url = "https://api.github.com"
        self.headers = {
            "Accept": "application/vnd.github.v3+json",
            "User-Agent": "MERIDIAN-Drift-Remediation",
        }
        if self.token:
            self.headers["Authorization"] = f"Bearer {self.token}"

    @staticmethod
    def _decode_github_content(encoded: str) -> str:
        """Decode base64 content returned by GitHub Contents API."""
        return base64.b64decode(encoded.encode("ascii")).decode("utf-8")

    def fetch_repo_terraform_files(
        self,
        repo: Optional[str] = None,
        branch: Optional[str] = None,
        path: str = "terraform",
    ) -> Dict[str, str]:
        """Fetch all *.tf files from a GitHub repository directory."""
        target_repo = repo or self.repository
        target_branch = branch or self.base_branch
        if not target_repo:
            raise GitHubAutomationError("Target GitHub repository is not configured.")

        clean_path = path.strip("/")
        contents_path = f"contents/{clean_path}" if clean_path else "contents"
        url = f"{self.api_url}/repos/{target_repo}/{contents_path}"
        params = {"ref": target_branch} if target_branch else {}

        try:
            resp = requests.get(url, headers=self.headers, params=params, timeout=20)
        except Exception as e:
            raise GitHubAutomationError(f"Failed to fetch Terraform files from GitHub: {e}")

        if resp.status_code != 200:
            raise GitHubAutomationError(
                f"GitHub contents fetch failed ({resp.status_code}) for {target_repo}/{clean_path}: {resp.text}"
            )

        entries = resp.json()
        if isinstance(entries, dict):
            entries = [entries]
        if not isinstance(entries, list):
            raise GitHubAutomationError(
                f"Unexpected response format from GitHub contents API for {target_repo}/{clean_path}."
            )

        tf_files: Dict[str, str] = {}
        for entry in entries:
            if not isinstance(entry, dict):
                continue
            if entry.get("type") != "file":
                continue
            name = entry.get("name", "")
            if not name.endswith(".tf"):
                continue

            encoded_content = entry.get("content")
            if not encoded_content:
                file_path = entry.get("path", name).lstrip("/")
                file_url = f"{self.api_url}/repos/{target_repo}/contents/{file_path}"
                try:
                    file_resp = requests.get(
                        file_url, headers=self.headers, params=params, timeout=20
                    )
                except Exception as e:
                    raise GitHubAutomationError(
                        f"Failed to fetch Terraform file '{file_path}' from GitHub: {e}"
                    )
                if file_resp.status_code != 200:
                    raise GitHubAutomationError(
                        f"GitHub file fetch failed ({file_resp.status_code}) for {file_path}: {file_resp.text}"
                    )
                encoded_content = file_resp.json().get("content", "")

            try:
                tf_files[name] = self._decode_github_content(encoded_content)
            except Exception as e:
                raise GitHubAutomationError(
                    f"Failed to decode Terraform file '{name}' from GitHub: {e}"
                )

        return tf_files

    def build_pr_body(
        self,
        report: DriftReport,
        proposal: LLMRemediationProposal,
        validation: ValidationResult,
    ) -> str:
        """
        Formats the Pull Request body conforming to the MERIDIAN specification.
        """
        lines = [
            "## Drift detected",
            "",
        ]

        for r in report.resources:
            lines.append(f"**Resource:** `{r.address}`")
            lines.append("")
            lines.append("### Difference")
            lines.append("")
            lines.append("| Attribute | Desired (Terraform) | Actual (Live AWS) |")
            lines.append("|---|---|---|")
            for diff in r.differences:
                lines.append(f"| `{diff.attribute}` | `{diff.desired}` | `{diff.actual}` |")
            lines.append("")

        lines.extend([
            "### Explanation",
            proposal.summary,
            "",
            f"**Root Cause Hypothesis:** {proposal.root_cause_hypothesis}",
            "",
            "### Proposed remediation",
            proposal.recommended_action,
            "",
            "```diff",
            proposal.patch or "# See modified files in PR",
            "```",
            "",
            "### Validation",
            f"- **terraform fmt:** {'PASS' if validation.format_pass else 'FAIL'}",
            f"- **terraform validate:** {'PASS' if validation.validate_pass else 'FAIL'}",
            f"- **terraform plan:** {'PASS' if validation.plan_pass else 'FAIL'}",
            f"- **unexpected destroy:** {'YES (BLOCKED)' if validation.unexpected_destroy else 'NO'}",
            "",
            "### Risk",
            f"`{report.overall_risk.value}`",
            "",
            "### AI assistance",
            f"This remediation was generated with LLM assistance (Confidence: {proposal.confidence:.0%}) and deterministically validated by Terraform.",
            "",
            "### Approval",
            "Human review is **mandatory** before merge.",
            "",
            "---",
            f"*MERIDIAN Fingerprint:* `[{report.fingerprint}]`",
            f"*Generated at:* `{datetime.now(timezone.utc).isoformat()}`",
        ])

        return "\n".join(lines)

    def check_for_existing_pr(self, fingerprint: str) -> Optional[Dict[str, Any]]:
        """
        Checks if an open MERIDIAN PR already exists for the same drift fingerprint.
        Prevents duplicate PR spamming from recurring scheduled runs.
        """
        if not self.token or not self.repository:
            # Mock mode / Local run
            return None

        url = f"{self.api_url}/repos/{self.repository}/pulls"
        params = {"state": "open", "per_page": 50}

        try:
            resp = requests.get(url, headers=self.headers, params=params, timeout=15)
            if resp.status_code != 200:
                audit_logger.log_event(
                    "GITHUB_API_ERROR",
                    {"status": resp.status_code, "text": resp.text},
                    level="WARNING",
                )
                return None

            prs = resp.json()
            for pr in prs:
                body = pr.get("body") or ""
                if f"[{fingerprint}]" in body:
                    return {
                        "number": pr["number"],
                        "html_url": pr["html_url"],
                        "title": pr["title"],
                        "head_ref": pr["head"]["ref"],
                    }
            return None
        except Exception as e:
            audit_logger.log_event("GITHUB_API_EXCEPTION", {"error": str(e)}, level="WARNING")
            return None

    def create_or_update_pr(
        self,
        report: DriftReport,
        proposal: LLMRemediationProposal,
        validation: ValidationResult,
        dry_run: bool = False,
        patched_files: Optional[Dict[str, str]] = None,
    ) -> Dict[str, Any]:
        """
        Creates or updates a GitHub PR. In dry-run mode, generates complete payload without sending network requests.
        """
        pr_title = f"MERIDIAN: Reconcile detected infrastructure drift [{report.fingerprint}]"
        pr_body = self.build_pr_body(report, proposal, validation)
        prefix = Config.PR_BRANCH_PREFIX.rstrip("/")
        branch_name = f"{prefix}-{report.fingerprint}"

        # 1. Guardrail / Quarantine check
        if validation.unexpected_destroy or not validation.is_valid:
            audit_logger.log_event(
                "PR_BLOCKED_BY_GUARDRAIL",
                {
                    "fingerprint": report.fingerprint,
                    "unexpected_destroy": validation.unexpected_destroy,
                    "is_valid": validation.is_valid,
                    "errors": validation.errors,
                },
                level="WARNING",
            )
            if not dry_run:
                raise GitHubAutomationError(
                    "Refusing to create PR: validation failed or unexpected destroy detected."
                )
            return {
                "action": "ABORTED_UNSAFE",
                "pr_url": "",
                "branch": branch_name,
                "fingerprint": report.fingerprint,
                "body": pr_body,
            }

        # 2. Check for duplicate open PR
        existing_pr = self.check_for_existing_pr(report.fingerprint)
        if existing_pr:
            audit_logger.log_event(
                "DUPLICATE_PR_SUPPRESSED",
                {
                    "fingerprint": report.fingerprint,
                    "existing_pr_number": existing_pr["number"],
                    "existing_pr_url": existing_pr["html_url"],
                },
            )
            return {
                "action": "SUPPRESSED_DUPLICATE",
                "pr_url": existing_pr["html_url"],
                "pr_number": existing_pr["number"],
                "branch": existing_pr["head_ref"],
                "body": pr_body,
            }

        # 3. Dry-run / unconfigured fallback
        if dry_run or not self.token or not self.repository:
            audit_logger.log_event(
                "PR_DRY_RUN_GENERATED",
                {
                    "title": pr_title,
                    "branch": branch_name,
                    "fingerprint": report.fingerprint,
                },
            )
            return {
                "action": "SIMULATED_PR",
                "pr_url": f"https://github.com/{self.repository or 'owner/meridian'}/pull/simulated-pr",
                "pr_number": 999,
                "branch": branch_name,
                "title": pr_title,
                "body": pr_body,
            }

        # 4. Live GitHub REST API Sequence (dry_run=False)
        if not patched_files:
            raise GitHubAutomationError(
                "No patched Terraform files provided for live PR creation."
            )

        try:
            # Step A: Resolve base branch HEAD SHA
            ref_url = f"{self.api_url}/repos/{self.repository}/git/ref/heads/{self.base_branch}"
            ref_resp = requests.get(ref_url, headers=self.headers, timeout=20)
            if ref_resp.status_code != 200:
                raise GitHubAutomationError(
                    f"Failed to resolve base branch '{self.base_branch}' ({ref_resp.status_code}): {ref_resp.text}"
                )
            base_sha = ref_resp.json()["object"]["sha"]

            # Step B: Create or force-update remediation branch
            create_ref_url = f"{self.api_url}/repos/{self.repository}/git/refs"
            create_ref_resp = requests.post(
                create_ref_url,
                headers=self.headers,
                json={"ref": f"refs/heads/{branch_name}", "sha": base_sha},
                timeout=20,
            )
            if create_ref_resp.status_code == 422:
                update_ref_url = (
                    f"{self.api_url}/repos/{self.repository}/git/refs/heads/{branch_name}"
                )
                update_ref_resp = requests.patch(
                    update_ref_url,
                    headers=self.headers,
                    json={"sha": base_sha, "force": True},
                    timeout=20,
                )
                if update_ref_resp.status_code not in (200, 201):
                    raise GitHubAutomationError(
                        f"Failed to update existing branch '{branch_name}' ({update_ref_resp.status_code}): {update_ref_resp.text}"
                    )
            elif create_ref_resp.status_code not in (200, 201):
                raise GitHubAutomationError(
                    f"Failed to create branch '{branch_name}' ({create_ref_resp.status_code}): {create_ref_resp.text}"
                )

            # Step C: Commit modified files to remediation branch
            committed_count = 0
            for rel_path, file_content in patched_files.items():
                repo_path = rel_path.lstrip("/")
                file_url = f"{self.api_url}/repos/{self.repository}/contents/{repo_path}"
                get_file_resp = requests.get(
                    file_url,
                    headers=self.headers,
                    params={"ref": branch_name},
                    timeout=20,
                )
                sha: Optional[str] = None
                existing_content: Optional[str] = None
                if get_file_resp.status_code == 200:
                    file_data = get_file_resp.json()
                    sha = file_data["sha"]
                    if file_data.get("content"):
                        existing_content = self._decode_github_content(file_data["content"])
                elif get_file_resp.status_code != 404:
                    raise GitHubAutomationError(
                        f"Failed to inspect '{repo_path}' on branch '{branch_name}' ({get_file_resp.status_code}): {get_file_resp.text}"
                    )

                if sha is not None and existing_content == file_content:
                    continue

                put_payload: Dict[str, Any] = {
                    "message": f"chore(iac-sentinal): remediate drift [{report.fingerprint}]",
                    "content": base64.b64encode(file_content.encode("utf-8")).decode("ascii"),
                    "branch": branch_name,
                }
                if sha:
                    put_payload["sha"] = sha

                put_resp = requests.put(
                    file_url,
                    headers=self.headers,
                    json=put_payload,
                    timeout=20,
                )
                if put_resp.status_code not in (200, 201):
                    raise GitHubAutomationError(
                        f"Failed to commit '{repo_path}' to branch '{branch_name}' ({put_resp.status_code}): {put_resp.text}"
                    )
                committed_count += 1

            # Zero-commit guard before opening PR
            if committed_count == 0:
                raise GitHubAutomationError(
                    "Patched files match target branch; no commits to open a PR."
                )

            # Step D: Open Pull Request
            pulls_url = f"{self.api_url}/repos/{self.repository}/pulls"
            pr_payload = {
                "title": pr_title,
                "head": branch_name,
                "base": self.base_branch,
                "body": pr_body,
                "draft": False,
            }
            pr_resp = requests.post(
                pulls_url, headers=self.headers, json=pr_payload, timeout=20
            )
            if pr_resp.status_code in (200, 201):
                data = pr_resp.json()
                audit_logger.log_event(
                    "PR_CREATED_SUCCESSFULLY",
                    {
                        "pr_number": data["number"],
                        "pr_url": data["html_url"],
                        "branch": branch_name,
                    },
                )
                return {
                    "action": "CREATED_PR",
                    "pr_url": data["html_url"],
                    "pr_number": data["number"],
                    "branch": branch_name,
                    "title": pr_title,
                    "body": pr_body,
                }
            raise GitHubAutomationError(
                f"GitHub PR creation failed ({pr_resp.status_code}): {pr_resp.text}"
            )
        except GitHubAutomationError as e:
            audit_logger.log_event("PR_CREATION_FAILED", {"error": str(e)}, level="ERROR")
            raise
        except Exception as e:
            audit_logger.log_event("PR_CREATION_FAILED", {"error": str(e)}, level="ERROR")
            raise GitHubAutomationError(f"Failed to communicate with GitHub API: {e}")
