"""
SQLite-backed store for IaC Sentinal historical runs, drift reports, and live pipeline status.
"""
from __future__ import annotations
from contextlib import closing
import sqlite3
import threading
import time
from pathlib import Path
from typing import Any, Dict, List, Optional

from src.config import Config
from src.drift_model import RiskLevel
from api.schemas import PipelineRunRecord


class ReportStore:
    def __init__(self, db_path: Optional[Path] = None):
        self.db_path: Path = Path(db_path) if db_path is not None else Config.DB_PATH
        self._start_time: float = time.time()
        self._lock = threading.RLock()
        self._init_db()

    def _connect(self) -> sqlite3.Connection:
        return sqlite3.connect(
            str(self.db_path),
            timeout=30.0,
            check_same_thread=False,
        )

    def _init_db(self) -> None:
        try:
            self.db_path.parent.mkdir(parents=True, exist_ok=True)
            with self._lock:
                with closing(self._connect()) as conn:
                    with conn:
                        conn.execute("PRAGMA journal_mode=WAL;")
                        conn.execute(
                            """
                            CREATE TABLE IF NOT EXISTS pipeline_runs (
                                id TEXT PRIMARY KEY,
                                status TEXT NOT NULL,
                                created_at TEXT NOT NULL,
                                completed_at TEXT,
                                plan_name TEXT NOT NULL,
                                llm_provider TEXT NOT NULL,
                                dry_run INTEGER NOT NULL,
                                fingerprint TEXT,
                                drifted_resources_count INTEGER NOT NULL DEFAULT 0,
                                overall_risk TEXT,
                                pr_action TEXT,
                                record_json TEXT NOT NULL
                            )
                            """
                        )
                        conn.execute(
                            "CREATE INDEX IF NOT EXISTS idx_pipeline_runs_created_at "
                            "ON pipeline_runs(created_at DESC)"
                        )
        except (OSError, sqlite3.OperationalError):
            # Fallback to writable /tmp directory on read-only serverless filesystems
            self.db_path = Path("/tmp/iac_sentinal_logs/iac_sentinal.db")
            self.db_path.parent.mkdir(parents=True, exist_ok=True)
            with self._lock:
                with closing(self._connect()) as conn:
                    with conn:
                        conn.execute("PRAGMA journal_mode=WAL;")
                        conn.execute(
                            """
                            CREATE TABLE IF NOT EXISTS pipeline_runs (
                                id TEXT PRIMARY KEY,
                                status TEXT NOT NULL,
                                created_at TEXT NOT NULL,
                                completed_at TEXT,
                                plan_name TEXT NOT NULL,
                                llm_provider TEXT NOT NULL,
                                dry_run INTEGER NOT NULL,
                                fingerprint TEXT,
                                drifted_resources_count INTEGER NOT NULL DEFAULT 0,
                                overall_risk TEXT,
                                pr_action TEXT,
                                record_json TEXT NOT NULL
                            )
                            """
                        )
                        conn.execute(
                            "CREATE INDEX IF NOT EXISTS idx_pipeline_runs_created_at "
                            "ON pipeline_runs(created_at DESC)"
                        )

    @staticmethod
    def _extract_columns(record: PipelineRunRecord) -> tuple:
        fingerprint = record.drift_report.fingerprint if record.drift_report else None
        drifted_count = (
            record.drift_report.total_resources_drifted if record.drift_report else 0
        )
        overall_risk = (
            record.drift_report.overall_risk.value if record.drift_report else None
        )
        pr_action = record.pr_result.get("action") if record.pr_result else None
        record_json = record.model_dump_json()
        return (
            record.id,
            record.status,
            record.created_at,
            record.completed_at,
            record.plan_name,
            record.llm_provider,
            1 if record.dry_run else 0,
            fingerprint,
            drifted_count,
            overall_risk,
            pr_action,
            record_json,
        )

    def add_run(self, record: PipelineRunRecord) -> None:
        self.update_run(record)

    def update_run(self, record: PipelineRunRecord) -> None:
        cols = self._extract_columns(record)
        with self._lock:
            with closing(self._connect()) as conn:
                with conn:
                    conn.execute(
                        """
                        INSERT INTO pipeline_runs (
                            id, status, created_at, completed_at, plan_name,
                            llm_provider, dry_run, fingerprint,
                            drifted_resources_count, overall_risk, pr_action,
                            record_json
                        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                        ON CONFLICT(id) DO UPDATE SET
                            status = excluded.status,
                            created_at = excluded.created_at,
                            completed_at = excluded.completed_at,
                            plan_name = excluded.plan_name,
                            llm_provider = excluded.llm_provider,
                            dry_run = excluded.dry_run,
                            fingerprint = excluded.fingerprint,
                            drifted_resources_count = excluded.drifted_resources_count,
                            overall_risk = excluded.overall_risk,
                            pr_action = excluded.pr_action,
                            record_json = excluded.record_json
                        """,
                        cols,
                    )

    def get_run(self, run_id: str) -> Optional[PipelineRunRecord]:
        with self._lock:
            with closing(self._connect()) as conn:
                cur = conn.execute(
                    "SELECT record_json FROM pipeline_runs WHERE id = ?",
                    (run_id,),
                )
                row = cur.fetchone()
                if not row:
                    return None
                return PipelineRunRecord.model_validate_json(row[0])

    def list_runs(self) -> List[PipelineRunRecord]:
        with self._lock:
            with closing(self._connect()) as conn:
                cur = conn.execute(
                    "SELECT record_json FROM pipeline_runs ORDER BY created_at DESC"
                )
                rows = cur.fetchall()
                return [PipelineRunRecord.model_validate_json(row[0]) for row in rows]

    def delete_run(self, run_id: str) -> bool:
        with self._lock:
            with closing(self._connect()) as conn:
                with conn:
                    cur = conn.execute(
                        "DELETE FROM pipeline_runs WHERE id = ?",
                        (run_id,),
                    )
                    return cur.rowcount > 0

    def get_stats(self) -> Dict[str, Any]:
        runs = self.list_runs()
        total_runs = len(runs)
        drift_count = sum(
            r.drift_report.total_resources_drifted for r in runs if r.drift_report
        )
        critical_count = sum(
            1
            for r in runs
            if r.drift_report and r.drift_report.overall_risk == RiskLevel.CRITICAL
        )
        pr_count = sum(
            1
            for r in runs
            if r.pr_result and r.pr_result.get("action") in ("CREATED", "CREATED_PR")
        )
        uptime = time.time() - self._start_time

        return {
            "total_runs": total_runs,
            "total_drift_detected": drift_count,
            "critical_risks": critical_count,
            "prs_generated": pr_count,
            "uptime_seconds": round(uptime, 1),
        }


# Singleton instance
store = ReportStore()
