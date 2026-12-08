"""
Black-box unit tests for SQLite-backed ReportStore persistence and statistics.
"""
from pathlib import Path
from api.schemas import PipelineRunRecord
from api.store import ReportStore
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


def _make_drift_report(
    *,
    fingerprint: str = "fp1234567890abcd",
    total_drifted: int = 1,
    risk: RiskLevel = RiskLevel.MEDIUM,
) -> DriftReport:
    return DriftReport(
        timestamp="2026-12-08T10:00:00+00:00",
        terraform_version="1.17.0",
        format_version="1.2",
        has_drift=total_drifted > 0,
        total_resources_drifted=total_drifted,
        overall_risk=risk,
        resources=[
            ResourceDrift(
                address="aws_s3_bucket.vault_storage",
                resource_type="aws_s3_bucket",
                name="vault_storage",
                actions=["update"],
                drift_type=DriftType.ATTRIBUTE_UPDATE,
                risk=risk,
                differences=[
                    AttributeDifference(
                        attribute="tags.Environment",
                        desired="production",
                        actual="staging",
                    )
                ],
            )
        ]
        if total_drifted > 0
        else [],
        fingerprint=fingerprint,
    )


def _make_proposal(risk: RiskLevel = RiskLevel.MEDIUM) -> LLMRemediationProposal:
    return LLMRemediationProposal(
        status=LLMProposalStatus.PROPOSED,
        summary="Restore Environment tag on S3 bucket.",
        root_cause_hypothesis="Manual tag edit in AWS console.",
        risk=risk,
        recommended_action="Align tags.Environment to production.",
        files_to_modify=["terraform/main.tf"],
        patch='--- a/terraform/main.tf\n+++ b/terraform/main.tf\n-  Environment = "staging"\n+  Environment = "production"\n',
        confidence=0.94,
        requires_human_review=True,
    )


def _make_validation(unexpected_destroy: bool = False) -> ValidationResult:
    return ValidationResult(
        format_pass=True,
        validate_pass=True,
        plan_pass=True,
        unexpected_destroy=unexpected_destroy,
        details="Validation completed",
        errors=["Unexpected destroy"] if unexpected_destroy else [],
    )


def test_store_starts_empty(tmp_path: Path):
    db_path = tmp_path / "nested" / "test.db"
    store = ReportStore(db_path=db_path)

    assert db_path.exists()
    assert store.list_runs() == []
    assert store.get_run("run-missing") is None

    stats = store.get_stats()
    assert stats["total_runs"] == 0
    assert stats["total_drift_detected"] == 0
    assert stats["critical_risks"] == 0
    assert stats["prs_generated"] == 0
    assert stats["uptime_seconds"] >= 0


def test_store_crud_and_ordering(tmp_path: Path):
    store = ReportStore(db_path=tmp_path / "test.db")

    older = PipelineRunRecord(
        id="run-older",
        status="QUEUED",
        created_at="2026-12-08T08:00:00+00:00",
        plan_name="older.json",
        llm_provider="mock",
        dry_run=True,
    )
    newer = PipelineRunRecord(
        id="run-newer",
        status="QUEUED",
        created_at="2026-12-08T12:00:00+00:00",
        plan_name="newer.json",
        llm_provider="mock",
        dry_run=False,
    )
    middle = PipelineRunRecord(
        id="run-middle",
        status="NO_DRIFT",
        created_at="2026-12-08T10:00:00+00:00",
        completed_at="2026-12-08T10:00:05+00:00",
        plan_name="middle.json",
        llm_provider="gemini",
        dry_run=True,
    )

    # Insert out of chronological order
    store.add_run(older)
    store.add_run(newer)
    store.add_run(middle)

    runs = store.list_runs()
    assert [r.id for r in runs] == ["run-newer", "run-middle", "run-older"]

    # Update existing record
    older.status = "SUCCESS"
    older.completed_at = "2026-12-08T08:02:00+00:00"
    older.drift_report = _make_drift_report(total_drifted=2, risk=RiskLevel.HIGH)
    older.logs.append("Completed remediation")
    store.update_run(older)

    fetched = store.get_run("run-older")
    assert fetched is not None
    assert fetched.status == "SUCCESS"
    assert fetched.completed_at == "2026-12-08T08:02:00+00:00"
    assert fetched.drift_report is not None
    assert fetched.drift_report.total_resources_drifted == 2
    assert fetched.logs == ["Completed remediation"]

    # Delete behavior: True once, then False
    assert store.delete_run("run-middle") is True
    assert store.delete_run("run-middle") is False
    assert store.delete_run("nonexistent") is False
    assert store.get_run("run-middle") is None
    assert [r.id for r in store.list_runs()] == ["run-newer", "run-older"]


def test_store_persistence_across_instances(tmp_path: Path):
    db_path = tmp_path / "persist.db"
    report = _make_drift_report(fingerprint="persistfp123456", total_drifted=3, risk=RiskLevel.HIGH)
    proposal = _make_proposal(risk=RiskLevel.HIGH)
    validation = _make_validation(unexpected_destroy=False)
    pr_result = {
        "action": "CREATED_PR",
        "pr_url": "https://github.com/DevRushi-engg/vaultdrop/pull/12",
        "pr_number": 12,
        "branch": "iac-sentinal/drift-persistfp123456",
        "title": "MERIDIAN: Reconcile detected infrastructure drift [persistfp123456]",
        "body": "## Drift detected",
    }

    record = PipelineRunRecord(
        id="run-persist",
        status="SUCCESS",
        created_at="2026-12-08T14:00:00+00:00",
        completed_at="2026-12-08T14:01:30+00:00",
        plan_name="live-scan:DevRushi-engg/vaultdrop",
        llm_provider="gemini",
        dry_run=False,
        drift_report=report,
        proposal=proposal,
        validation=validation,
        pr_result=pr_result,
        logs=["Stage 1 done", "Stage 6 done"],
        error=None,
    )

    store_writer = ReportStore(db_path=db_path)
    store_writer.add_run(record)

    # New instance reading the same SQLite file
    store_reader = ReportStore(db_path=db_path)
    loaded = store_reader.get_run("run-persist")
    assert loaded is not None
    assert loaded.id == "run-persist"
    assert loaded.status == "SUCCESS"
    assert loaded.plan_name == "live-scan:DevRushi-engg/vaultdrop"
    assert loaded.llm_provider == "gemini"
    assert loaded.dry_run is False
    assert loaded.completed_at == "2026-12-08T14:01:30+00:00"
    assert loaded.logs == ["Stage 1 done", "Stage 6 done"]

    assert loaded.drift_report is not None
    assert loaded.drift_report.fingerprint == "persistfp123456"
    assert loaded.drift_report.total_resources_drifted == 3
    assert loaded.drift_report.overall_risk == RiskLevel.HIGH
    assert loaded.drift_report.resources[0].differences[0].attribute == "tags.Environment"

    assert loaded.proposal is not None
    assert loaded.proposal.files_to_modify == ["terraform/main.tf"]
    assert loaded.proposal.confidence == 0.94

    assert loaded.validation is not None
    assert loaded.validation.is_valid is True

    assert loaded.pr_result is not None
    assert loaded.pr_result["action"] == "CREATED_PR"
    assert loaded.pr_result["pr_number"] == 12
    assert loaded.pr_result["pr_url"] == "https://github.com/DevRushi-engg/vaultdrop/pull/12"


def test_store_get_stats_aggregation(tmp_path: Path):
    store = ReportStore(db_path=tmp_path / "stats.db")

    runs = [
        PipelineRunRecord(
            id="run-1",
            status="SUCCESS",
            created_at="2026-12-08T01:00:00+00:00",
            plan_name="p1.json",
            llm_provider="mock",
            dry_run=False,
            drift_report=_make_drift_report(fingerprint="fp1", total_drifted=2, risk=RiskLevel.MEDIUM),
            pr_result={"action": "CREATED", "pr_url": "https://github.com/o/r/pull/1"},
        ),
        PipelineRunRecord(
            id="run-2",
            status="SUCCESS",
            created_at="2026-12-08T02:00:00+00:00",
            plan_name="p2.json",
            llm_provider="mock",
            dry_run=False,
            drift_report=_make_drift_report(fingerprint="fp2", total_drifted=3, risk=RiskLevel.HIGH),
            pr_result={"action": "CREATED_PR", "pr_url": "https://github.com/o/r/pull/2"},
        ),
        PipelineRunRecord(
            id="run-3",
            status="SUCCESS",
            created_at="2026-12-08T03:00:00+00:00",
            plan_name="p3.json",
            llm_provider="mock",
            dry_run=True,
            drift_report=_make_drift_report(fingerprint="fp3", total_drifted=1, risk=RiskLevel.LOW),
            pr_result={"action": "SIMULATED_PR", "pr_url": "https://github.com/o/r/pull/simulated-pr"},
        ),
        PipelineRunRecord(
            id="run-4",
            status="QUARANTINED",
            created_at="2026-12-08T04:00:00+00:00",
            plan_name="p4.json",
            llm_provider="mock",
            dry_run=False,
            drift_report=_make_drift_report(fingerprint="fp4", total_drifted=4, risk=RiskLevel.CRITICAL),
            pr_result={"action": "ABORTED_UNSAFE", "pr_url": ""},
        ),
        PipelineRunRecord(
            id="run-5",
            status="NO_DRIFT",
            created_at="2026-12-08T05:00:00+00:00",
            plan_name="p5.json",
            llm_provider="mock",
            dry_run=False,
            drift_report=_make_drift_report(fingerprint="fp5", total_drifted=0, risk=RiskLevel.LOW),
            pr_result=None,
        ),
    ]

    for r in runs:
        store.add_run(r)

    stats = store.get_stats()
    assert stats["total_runs"] == 5
    assert stats["total_drift_detected"] == 10  # 2 + 3 + 1 + 4 + 0
    assert stats["critical_risks"] == 1
    assert stats["prs_generated"] == 2  # CREATED + CREATED_PR only
