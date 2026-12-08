"""
Pipeline execution router for MERIDIAN.
Coordinates stages, publishes real-time WebSocket telemetry, and saves records.
"""
from __future__ import annotations
import asyncio
import datetime
import json
import os
import shutil
import subprocess
import tempfile
import uuid
from pathlib import Path
from typing import Optional

from fastapi import APIRouter, BackgroundTasks, HTTPException

from src.config import Config
from src.drift_detector import DriftDetector
from src.llm_analyzer import LLMAnalyzer
from src.patch_generator import PatchGenerator
from src.validator import TerraformValidator
from src.github_manager import GitHubManager
from api.schemas import PipelineRunRequest, PipelineRunRecord, ScanTargetRequest
from api.store import store
from api.websocket import ws_manager

router = APIRouter(prefix="/api/pipeline", tags=["pipeline"])


def _read_terraform_hcl(source_dir: Path) -> str:
    """Read all *.tf files in source_dir, prioritizing main.tf."""
    if not source_dir.exists() or not source_dir.is_dir():
        return ""
    tf_files = sorted(
        source_dir.glob("*.tf"),
        key=lambda p: (0 if p.name == "main.tf" else 1, p.name),
    )
    parts = []
    for tf_file in tf_files:
        parts.append(f"# --- {tf_file.name} ---\n{tf_file.read_text(encoding='utf-8')}")
    return "\n\n".join(parts)


def _run_terraform_plan(resolved_tf_dir: Path) -> dict:
    """Execute terraform init (if needed), plan, and show -json synchronously."""
    if not (resolved_tf_dir / ".terraform").exists():
        subprocess.run(
            ["terraform", "init", "-backend=false", "-input=false"],
            cwd=str(resolved_tf_dir),
            capture_output=True,
            text=True,
            timeout=120,
            check=True,
        )

    with tempfile.TemporaryDirectory(prefix="meridian_plan_") as tmp_plan_dir:
        plan_file = Path(tmp_plan_dir) / "tf.plan"
        subprocess.run(
            ["terraform", "plan", "-input=false", "-lock=false", f"-out={plan_file}"],
            cwd=str(resolved_tf_dir),
            capture_output=True,
            text=True,
            timeout=120,
            check=True,
        )
        show_proc = subprocess.run(
            ["terraform", "show", "-json", str(plan_file)],
            cwd=str(resolved_tf_dir),
            capture_output=True,
            text=True,
            timeout=30,
            check=True,
        )
        return json.loads(show_proc.stdout)


async def execute_pipeline_task(run_id: str, request: PipelineRunRequest):
    record = store.get_run(run_id)
    if not record:
        return

    record.status = "RUNNING"
    store.update_run(record)

    fetched_source_dir: Optional[Path] = None

    try:
        # Resolve plan source
        plan_source = None
        plan_name = request.plan_name or "custom_plan.json"

        if request.plan_content is not None:
            plan_source = request.plan_content
            plan_name = request.plan_name or "uploaded_plan.json"
        elif request.fixture_name:
            fixture_path = Config.BASE_DIR / "tests" / "fixtures" / request.fixture_name
            if not fixture_path.exists():
                raise FileNotFoundError(f"Fixture {request.fixture_name} not found")
            plan_source = fixture_path
            plan_name = request.plan_name or request.fixture_name
        elif request.plan_json_path:
            plan_path = Path(request.plan_json_path)
            if not plan_path.exists():
                raise FileNotFoundError(f"Plan file {request.plan_json_path} not found")
            plan_source = plan_path
            plan_name = request.plan_name or plan_path.name
        else:
            default_path = Config.BASE_DIR / "tests" / "fixtures" / "update_plan.json"
            plan_source = default_path
            plan_name = request.plan_name or default_path.name

        record.plan_name = plan_name

        # Helper to broadcast stage updates
        async def broadcast(stage: int, name: str, status: str, progress: float, msg: str, data=None):
            payload = {
                "run_id": run_id,
                "stage": stage,
                "stage_name": name,
                "status": status,
                "progress": progress,
                "message": msg,
                "timestamp": datetime.datetime.now(datetime.timezone.utc).isoformat(),
                "data": data or {},
            }
            record.logs.append(f"[{status.upper()}] Stage {stage}: {msg}")
            store.update_run(record)
            await ws_manager.broadcast_stage(run_id, payload)
            await asyncio.sleep(0.4)  # Small pacing for smooth real-time visual feedback

        # --- Stage 1 & 2: Plan Ingestion & Drift Detection ---
        await broadcast(1, "Plan Ingestion", "running", 0.1, f"Ingesting Terraform plan: {plan_name}")
        report = DriftDetector.detect_drift(plan_source)
        record.drift_report = report

        await broadcast(1, "Plan Ingestion", "completed", 0.2, "Plan parsed successfully")
        await broadcast(2, "Risk Scoring", "running", 0.3, "Evaluating deterministic risk matrix and computing fingerprint")

        if not report.has_drift:
            await broadcast(2, "Risk Scoring", "completed", 1.0, "Infrastructure in sync. No drift detected.", report.model_dump())
            record.status = "NO_DRIFT"
            record.completed_at = datetime.datetime.now(datetime.timezone.utc).isoformat()
            store.update_run(record)
            return

        await broadcast(2, "Risk Scoring", "completed", 0.4, f"Found {report.total_resources_drifted} drifted resources. Risk: {report.overall_risk.value}", report.model_dump())

        # Resolve target HCL directory
        resolved_source_dir: Path
        if request.terraform_dir and Path(request.terraform_dir).is_dir():
            resolved_source_dir = Path(request.terraform_dir)
        elif request.target_repo:
            gh_fetcher = GitHubManager(
                repository=request.target_repo,
                base_branch=request.target_branch or Config.GITHUB_BASE_BRANCH,
            )
            remote_tf_files = await asyncio.to_thread(
                gh_fetcher.fetch_repo_terraform_files,
                request.target_repo,
                request.target_branch or Config.GITHUB_BASE_BRANCH,
                "terraform",
            )
            fetched_source_dir = Path(tempfile.mkdtemp(prefix="meridian_src_"))
            for filename, content in remote_tf_files.items():
                target_path = (fetched_source_dir / filename).resolve()
                if str(target_path).startswith(str(fetched_source_dir.resolve())):
                    target_path.parent.mkdir(parents=True, exist_ok=True)
                    target_path.write_text(content, encoding="utf-8")
            resolved_source_dir = fetched_source_dir
        else:
            resolved_source_dir = Config.TERRAFORM_DIR

        # --- Stage 3: LLM Reasoning & Patch Synthesis ---
        await broadcast(3, "AI Reasoning", "running", 0.5, f"Synthesizing remediation proposal via {request.llm_provider}")

        hcl_content = _read_terraform_hcl(resolved_source_dir)

        analyzer = LLMAnalyzer(provider=request.llm_provider or "mock")
        # Run blocking LLM analyzer in thread pool
        proposal = await asyncio.to_thread(analyzer.analyze_drift, report, relevant_terraform_code=hcl_content)
        record.proposal = proposal

        await broadcast(3, "AI Reasoning", "completed", 0.65, f"Remediation proposal generated (Confidence: {int(proposal.confidence * 100)}%)", proposal.model_dump())

        # --- Stage 4: Sandbox Patch Staging ---
        await broadcast(4, "Sandbox Isolation", "running", 0.72, "Creating ephemeral isolated sandbox workspace")
        patch_gen = PatchGenerator(source_terraform_dir=resolved_source_dir)
        temp_workspace = patch_gen.create_isolated_workspace()

        try:
            modified_files = patch_gen.apply_proposal_to_workspace(temp_workspace, proposal)
            await broadcast(4, "Sandbox Isolation", "completed", 0.80, f"Candidate patch staged in sandbox ({len(modified_files)} files modified)")

            # --- Stage 5: Deterministic Validation & Guardrails ---
            await broadcast(5, "Deterministic Validation", "running", 0.85, "Executing terraform fmt, validate, and destroy guardrails")
            validator = TerraformValidator()
            val_result = await asyncio.to_thread(validator.validate_workspace, temp_workspace, proposal=proposal)
            record.validation = val_result

            if not val_result.is_valid:
                if val_result.unexpected_destroy:
                    guardrail_msg = "🛡️ GUARDRAIL TRIGGERED: Proposal contains destructive changes. Automated PR creation halted for manual human review."
                    await broadcast(5, "Deterministic Validation", "quarantined", 0.90, guardrail_msg, val_result.model_dump())
                    await broadcast(6, "GitHub PR Automation", "skipped", 1.0, "PR creation blocked by safety policy: Human approval required.")
                    record.status = "QUARANTINED"
                    record.error = guardrail_msg
                    record.completed_at = datetime.datetime.now(datetime.timezone.utc).isoformat()
                    store.update_run(record)
                    return

                err_msg = ", ".join(val_result.errors) if val_result.errors else "Guardrail violation"
                await broadcast(5, "Deterministic Validation", "failed", 0.90, f"Validation failed: {err_msg}", val_result.model_dump())
                record.status = "FAILED"
                record.error = err_msg
                record.completed_at = datetime.datetime.now(datetime.timezone.utc).isoformat()
                store.update_run(record)
                return

            await broadcast(5, "Deterministic Validation", "completed", 0.92, "Deterministic checks passed. Destructive guardrails verified.", val_result.model_dump())

            patched_files = patch_gen.get_patched_files_content(
                temp_workspace, modified_files, repo_prefix="terraform"
            )

            # --- Stage 6: GitHub PR Creation & Idempotency ---
            await broadcast(6, "GitHub PR Automation", "running", 0.95, "Checking for existing pull requests and preparing review")
            gh_manager = GitHubManager(
                repository=request.target_repo or Config.GITHUB_REPOSITORY,
                base_branch=request.target_branch or Config.GITHUB_BASE_BRANCH,
            )
            pr_result = await asyncio.to_thread(
                gh_manager.create_or_update_pr,
                report,
                proposal,
                val_result,
                dry_run=request.dry_run,
                patched_files=patched_files,
            )
            record.pr_result = pr_result

            status_msg = "Duplicate PR suppressed (idempotent)" if pr_result.get("action") == "SUPPRESSED_DUPLICATE" else f"Pull request ready: {pr_result.get('pr_url')}"
            await broadcast(6, "GitHub PR Automation", "completed", 1.0, status_msg, pr_result)

            record.status = "SUCCESS"
            record.completed_at = datetime.datetime.now(datetime.timezone.utc).isoformat()
            store.update_run(record)

        finally:
            patch_gen.cleanup_workspace(temp_workspace)

    except Exception as e:
        record.status = "FAILED"
        record.error = str(e)
        record.completed_at = datetime.datetime.now(datetime.timezone.utc).isoformat()
        store.update_run(record)
        await ws_manager.broadcast_stage(run_id, {
            "run_id": run_id,
            "stage": 0,
            "stage_name": "Pipeline Error",
            "status": "failed",
            "progress": 1.0,
            "message": f"Execution error: {str(e)}",
            "timestamp": datetime.datetime.now(datetime.timezone.utc).isoformat(),
        })
    finally:
        if fetched_source_dir and fetched_source_dir.exists():
            shutil.rmtree(fetched_source_dir, ignore_errors=True)


async def execute_scan_target_task(run_id: str, request: ScanTargetRequest):
    record = store.get_run(run_id)
    if not record:
        return

    target_repo = request.target_repo or Config.GITHUB_REPOSITORY or None
    target_branch = request.target_branch or Config.GITHUB_BASE_BRANCH
    tf_dir_str = request.terraform_dir or Config.MERIDIAN_TERRAFORM_DIR or None
    if not tf_dir_str:
        err_msg = "Target Terraform directory is not configured."
        record.status = "FAILED"
        record.error = err_msg
        record.completed_at = datetime.datetime.now(datetime.timezone.utc).isoformat()
        record.logs.append(f"[FAILED] Stage 0: {err_msg}")
        store.update_run(record)
        await ws_manager.broadcast_stage(run_id, {
            "run_id": run_id,
            "stage": 0,
            "stage_name": "Live Terraform Scan",
            "status": "failed",
            "progress": 1.0,
            "message": err_msg,
            "timestamp": datetime.datetime.now(datetime.timezone.utc).isoformat(),
        })
        return

    resolved_tf_dir = Path(tf_dir_str)
    plan_label = record.plan_name or f"live-scan:{target_repo or resolved_tf_dir.name}"

    record.status = "RUNNING"
    record.logs.append(f"[RUNNING] Stage 1: Executing live terraform plan in {resolved_tf_dir}")
    store.update_run(record)
    await ws_manager.broadcast_stage(run_id, {
        "run_id": run_id,
        "stage": 1,
        "stage_name": "Plan Ingestion",
        "status": "running",
        "progress": 0.05,
        "message": f"Running live terraform plan in {resolved_tf_dir}",
        "timestamp": datetime.datetime.now(datetime.timezone.utc).isoformat(),
        "data": {},
    })

    try:
        plan_content = await asyncio.to_thread(_run_terraform_plan, resolved_tf_dir)
    except subprocess.CalledProcessError as e:
        err_detail = (e.stderr or e.stdout or str(e)).strip()
        err_msg = f"Terraform command failed (exit {e.returncode}): {err_detail}"
        record.status = "FAILED"
        record.error = err_msg
        record.completed_at = datetime.datetime.now(datetime.timezone.utc).isoformat()
        record.logs.append(f"[FAILED] Stage 0: {err_msg}")
        store.update_run(record)
        await ws_manager.broadcast_stage(run_id, {
            "run_id": run_id,
            "stage": 0,
            "stage_name": "Live Terraform Scan",
            "status": "failed",
            "progress": 1.0,
            "message": err_msg,
            "timestamp": datetime.datetime.now(datetime.timezone.utc).isoformat(),
        })
        return
    except subprocess.TimeoutExpired as e:
        err_msg = f"Terraform command timed out after {e.timeout}s: {' '.join(e.cmd)}"
        record.status = "FAILED"
        record.error = err_msg
        record.completed_at = datetime.datetime.now(datetime.timezone.utc).isoformat()
        record.logs.append(f"[FAILED] Stage 0: {err_msg}")
        store.update_run(record)
        await ws_manager.broadcast_stage(run_id, {
            "run_id": run_id,
            "stage": 0,
            "stage_name": "Live Terraform Scan",
            "status": "failed",
            "progress": 1.0,
            "message": err_msg,
            "timestamp": datetime.datetime.now(datetime.timezone.utc).isoformat(),
        })
        return
    except Exception as e:
        err_msg = f"Live Terraform scan failed: {str(e)}"
        record.status = "FAILED"
        record.error = err_msg
        record.completed_at = datetime.datetime.now(datetime.timezone.utc).isoformat()
        record.logs.append(f"[FAILED] Stage 0: {err_msg}")
        store.update_run(record)
        await ws_manager.broadcast_stage(run_id, {
            "run_id": run_id,
            "stage": 0,
            "stage_name": "Live Terraform Scan",
            "status": "failed",
            "progress": 1.0,
            "message": err_msg,
            "timestamp": datetime.datetime.now(datetime.timezone.utc).isoformat(),
        })
        return

    pipeline_req = PipelineRunRequest(
        plan_content=plan_content,
        plan_name=plan_label,
        llm_provider=request.llm_provider,
        dry_run=request.dry_run,
        target_repo=target_repo,
        target_branch=target_branch,
        terraform_dir=str(resolved_tf_dir),
    )
    await execute_pipeline_task(run_id, pipeline_req)


@router.post("/run", response_model=PipelineRunRecord)
async def run_pipeline_endpoint(request: PipelineRunRequest, background_tasks: BackgroundTasks):
    run_id = f"run-{uuid.uuid4().hex[:8]}"
    plan_label = (
        request.plan_name
        or request.fixture_name
        or ("uploaded_plan.json" if request.plan_content is not None else "custom_plan.json")
    )
    record = PipelineRunRecord(
        id=run_id,
        status="QUEUED",
        created_at=datetime.datetime.now(datetime.timezone.utc).isoformat(),
        plan_name=plan_label,
        llm_provider=request.llm_provider or "mock",
        dry_run=request.dry_run,
        logs=[f"Run queued at {datetime.datetime.now(datetime.timezone.utc).isoformat()}"]
    )
    store.add_run(record)
    if os.getenv("VERCEL") == "1":
        await execute_pipeline_task(run_id, request)
        return store.get_run(run_id) or record
    background_tasks.add_task(execute_pipeline_task, run_id, request)
    return record


@router.post("/scan-target", response_model=PipelineRunRecord)
async def scan_target_endpoint(request: ScanTargetRequest, background_tasks: BackgroundTasks):
    target_repo = request.target_repo or Config.GITHUB_REPOSITORY or None
    tf_dir_str = request.terraform_dir or Config.MERIDIAN_TERRAFORM_DIR or None

    if not tf_dir_str or not tf_dir_str.strip():
        raise HTTPException(
            status_code=400,
            detail="Target Terraform directory is required (provide terraform_dir or configure MERIDIAN_TERRAFORM_DIR).",
        )

    tf_dir = Path(tf_dir_str)
    if not tf_dir.is_dir():
        raise HTTPException(
            status_code=400,
            detail=f"Target Terraform directory does not exist: {tf_dir_str}",
        )

    if not list(tf_dir.glob("*.tf")):
        raise HTTPException(
            status_code=400,
            detail=f"No .tf files found in target Terraform directory: {tf_dir_str}",
        )

    run_id = f"run-{uuid.uuid4().hex[:8]}"
    plan_label = f"live-scan:{target_repo or tf_dir.name}"
    now_iso = datetime.datetime.now(datetime.timezone.utc).isoformat()
    record = PipelineRunRecord(
        id=run_id,
        status="QUEUED",
        created_at=now_iso,
        plan_name=plan_label,
        llm_provider=request.llm_provider or "mock",
        dry_run=request.dry_run,
        logs=[f"Live target scan queued at {now_iso}"],
    )
    store.add_run(record)
    background_tasks.add_task(execute_scan_target_task, run_id, request)
    return record


@router.get("/runs", response_model=list[PipelineRunRecord])
async def list_runs():
    return store.list_runs()


@router.get("/runs/{run_id}", response_model=PipelineRunRecord)
async def get_run(run_id: str):
    record = store.get_run(run_id)
    if not record:
        raise HTTPException(status_code=404, detail="Run not found")
    return record


@router.delete("/runs/{run_id}")
async def delete_run(run_id: str):
    success = store.delete_run(run_id)
    if not success:
        raise HTTPException(status_code=404, detail="Run not found")
    return {"status": "deleted", "id": run_id}
