"use client";

import React, { useEffect, useRef, useState } from "react";
import Link from "next/link";
import {
  Activity,
  AlertTriangle,
  ArrowRight,
  CheckCircle2,
  Clock,
  Cloud,
  ExternalLink,
  Flame,
  GitPullRequest,
  Layers,
  Play,
  RefreshCw,
  ShieldAlert,
  Terminal,
} from "lucide-react";
import { Badge } from "@/components/ui/Badge";
import { StatusDot } from "@/components/ui/StatusDot";
import {
  fetchReports,
  fetchStats,
  fetchFixtures,
  fetchReport,
  triggerPipelineRun,
  triggerTargetScan,
} from "@/lib/api";
import {
  PipelineRunRecord,
  SystemStats,
  FixtureInfo,
  ResourceDrift,
} from "@/lib/types";

interface DriftedResourceWithRun extends ResourceDrift {
  runId: string;
}

const DEFAULT_FIXTURES = [
  { name: "update_plan.json", label: "S3 Bucket Attribute Drift", risk: "LOW" as const },
  { name: "replace_plan.json", label: "RDS Security Group Replacement", risk: "CRITICAL" as const },
  { name: "multiple_changes_plan.json", label: "Multi-Service Production Drift", risk: "HIGH" as const },
  { name: "delete_plan.json", label: "IAM Role Unauthorized Deletion", risk: "CRITICAL" as const },
  { name: "no_drift_plan.json", label: "Clean Synchronized State", risk: "LOW" as const },
];

function inferFixtureRisk(filename: string, description: string): "LOW" | "MEDIUM" | "HIGH" | "CRITICAL" {
  const text = `${filename} ${description}`.toLowerCase();
  if (text.includes("critical") || text.includes("delete") || text.includes("replace")) return "CRITICAL";
  if (text.includes("high") || text.includes("multiple")) return "HIGH";
  if (text.includes("medium")) return "MEDIUM";
  return "LOW";
}

export default function DashboardPage() {
  const [stats, setStats] = useState<SystemStats | null>(null);
  const [reports, setReports] = useState<PipelineRunRecord[]>([]);
  const [fixtures, setFixtures] = useState<FixtureInfo[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [selectedFixture, setSelectedFixture] = useState<string>("update_plan.json");
  const [quickRunning, setQuickRunning] = useState(false);
  const [liveScanRunning, setLiveScanRunning] = useState(false);
  const [quickMessage, setQuickMessage] = useState<string | null>(null);
  const [quickRunId, setQuickRunId] = useState<string | null>(null);
  const [quickResultRun, setQuickResultRun] = useState<PipelineRunRecord | null>(null);
  const quickPollRef = useRef<ReturnType<typeof setInterval> | null>(null);

  const loadData = async () => {
    try {
      const [statsData, reportsData, fixturesData] = await Promise.all([
        fetchStats(),
        fetchReports(),
        fetchFixtures(),
      ]);
      setStats(statsData);
      setReports(reportsData);
      setFixtures(fixturesData);
      setLoadError(null);
    } catch (err: any) {
      setLoadError(err?.message || "Unable to reach telemetry backend.");
    } finally {
      setLoading(false);
      setRefreshing(false);
    }
  };

  useEffect(() => {
    loadData();
    const interval = setInterval(loadData, 12000);
    return () => {
      clearInterval(interval);
      if (quickPollRef.current) {
        clearInterval(quickPollRef.current);
        quickPollRef.current = null;
      }
    };
  }, []);

  const pollQuickRun = (runId: string, maxAttempts: number) => {
    if (quickPollRef.current) {
      clearInterval(quickPollRef.current);
      quickPollRef.current = null;
    }
    let attempts = 0;
    quickPollRef.current = setInterval(async () => {
      attempts += 1;
      try {
        const updated = await fetchReport(runId);
        if (
          ["SUCCESS", "FAILED", "NO_DRIFT", "QUARANTINED", "BLOCKED"].includes(updated.status) ||
          attempts >= maxAttempts
        ) {
          if (quickPollRef.current) {
            clearInterval(quickPollRef.current);
            quickPollRef.current = null;
          }
          setQuickRunning(false);
          setLiveScanRunning(false);
          setQuickResultRun(updated);
          setQuickMessage(
            updated.status === "FAILED" && updated.error
              ? `Run [${runId}] FAILED: ${updated.error}`
              : `Run [${runId}] finished with status: ${updated.status}`
          );
          loadData();
        }
      } catch {
        if (attempts >= maxAttempts) {
          if (quickPollRef.current) {
            clearInterval(quickPollRef.current);
            quickPollRef.current = null;
          }
          setQuickRunning(false);
          setLiveScanRunning(false);
          loadData();
        }
      }
    }, 1500);
  };

  const handleQuickRun = async (fixtureName: string) => {
    setQuickRunning(true);
    setLiveScanRunning(false);
    setQuickRunId(null);
    setQuickResultRun(null);
    setQuickMessage(`Deploying IaC Sentinal 6-stage telemetry for ${fixtureName}...`);
    try {
      const run = await triggerPipelineRun({
        fixture_name: fixtureName,
        llm_provider: "mock",
        dry_run: true,
      });
      setQuickRunId(run.id);
      setQuickMessage(`Pipeline run initiated: [${run.id}]. Executing stages...`);
      pollQuickRun(run.id, 15);
    } catch (err: any) {
      setQuickMessage(`Error: ${err.message}`);
      setQuickRunning(false);
    }
  };

  const handleQuickLiveScan = async () => {
    setQuickRunning(true);
    setLiveScanRunning(true);
    setQuickRunId(null);
    setQuickResultRun(null);
    setQuickMessage("Scanning live AWS VaultDrop infrastructure (DevRushi-engg/vaultdrop)...");
    try {
      const run = await triggerTargetScan({
        target_repo: "DevRushi-engg/vaultdrop",
        target_branch: "main",
        terraform_dir: "/home/rushi/Desktop/vaultdrop-saas/terraform",
        llm_provider: "mock",
        dry_run: false,
      });
      setQuickRunId(run.id);
      setQuickMessage(`Live AWS scan initiated: [${run.id}]. Running terraform plan & remediation...`);
      pollQuickRun(run.id, 40);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : "Live scan failed";
      setQuickMessage(`Live Scan Error: ${msg}`);
      setQuickRunning(false);
      setLiveScanRunning(false);
    }
  };

  // Extract latest drifted resources
  const latestRun = reports[0];
  const hasDrift = !loading && Boolean(latestRun?.drift_report?.has_drift);
  const driftedResources: DriftedResourceWithRun[] = reports
    .flatMap((r) =>
      r.drift_report?.resources
        ? r.drift_report.resources.map((res) => ({ ...res, runId: r.id }))
        : []
    )
    .slice(0, 8);

  const criticalViolations = reports.filter(
    (r) => r.drift_report?.overall_risk === "CRITICAL"
  ).length;
  const totalDriftedFallback = reports.reduce(
    (acc, r) => acc + (r.drift_report?.total_resources_drifted || 0),
    0
  );
  const launchFixtures =
    fixtures.length > 0
      ? fixtures.map((f) => ({
          name: f.filename,
          label: f.description,
          risk: inferFixtureRisk(f.filename, f.description),
        }))
      : DEFAULT_FIXTURES;

  return (
    <div className="flex-1 space-y-6 p-4 lg:p-8 max-w-[1600px] w-full mx-auto">
      {/* Top Banner / System Status Beacon */}
      <div
        className={`tactical-panel p-4 border-l-4 ${
          loading
            ? "border-l-[#3b82f6] bg-[#0c121e]"
            : hasDrift
            ? "border-l-[#e61919] bg-[#140a0a]"
            : "border-l-[#22c55e] bg-[#0a140a]"
        } flex flex-col md:flex-row items-start md:items-center justify-between gap-4`}
      >
        <div className="flex items-center gap-3.5">
          <div className="relative">
            <StatusDot
              color={loading ? "blue" : hasDrift ? "red" : "green"}
              size="lg"
              pulse={true}
            />
          </div>
          <div>
            <div className="flex flex-wrap items-center gap-2">
              <span className="font-mono text-xs tracking-[0.2em] uppercase font-bold text-white">
                {loading
                  ? "TELEMETRY STATUS: SYNCING LIVE AUDIT STREAM..."
                  : hasDrift
                  ? "TELEMETRY STATUS: OUT-OF-BAND DRIFT DETECTED"
                  : "TELEMETRY STATUS: ALL LIVE ASSETS SYNCHRONIZED"}
              </span>
              <span className="text-[10px] font-mono px-1.5 py-0.5 bg-white/10 text-white/70">
                ACTIVE RECONCILIATION
              </span>
            </div>
            <p className="text-xs text-[#888891] mt-0.5 font-mono">
              {loading
                ? "Querying IaC Sentinal API for latest infrastructure drift telemetry..."
                : hasDrift
                ? "Live cloud configurations differ from version-controlled desired state. Reconcile with human-in-the-loop validation."
                : "Zero discrepancies identified between current Git Terraform manifests and live infrastructure."}
            </p>
          </div>
        </div>

        <div className="flex items-center gap-3">
          <button
            onClick={() => {
              setRefreshing(true);
              loadData();
            }}
            disabled={refreshing}
            className="flex items-center gap-1.5 px-3 py-1.5 bg-[#1a1a1a] hover:bg-[#222222] border border-white/10 text-xs font-mono text-[#a1a1aa] hover:text-white transition-colors"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${refreshing ? "animate-spin" : ""}`} />
            <span>SYNC TELEMETRY</span>
          </button>
          <Link
            href="/pipeline"
            className="flex items-center gap-1.5 px-3.5 py-1.5 bg-[#e61919] hover:bg-[#c91414] text-white text-xs font-mono font-semibold tracking-wider transition-colors shadow-[0_0_15px_rgba(230,25,25,0.3)]"
          >
            <Play className="w-3.5 h-3.5" />
            <span>TRIGGER RECONCILIATION</span>
          </Link>
        </div>
      </div>

      {loadError && (
        <div className="tactical-panel p-3 border-l-4 border-l-[#f59e0b] bg-[#1a1409] font-mono text-xs text-[#fcd34d] flex items-center justify-between gap-3">
          <span>
            <strong>TELEMETRY WARNING:</strong> {loadError} Showing cached or empty state.
          </span>
          <button
            type="button"
            onClick={() => {
              setRefreshing(true);
              loadData();
            }}
            className="px-2.5 py-1 bg-[#f59e0b]/20 border border-[#f59e0b]/40 text-white text-[10px] uppercase hover:bg-[#f59e0b]/30"
          >
            RETRY
          </button>
        </div>
      )}

      {/* Bento Grid: Telemetry Metrics */}
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
        {/* Metric 1 */}
        <div className="tactical-panel p-5">
          <div className="flex items-center justify-between text-xs font-mono text-[#71717a] tracking-wider uppercase">
            <span>AUDITS EXECUTED</span>
            <Activity className="w-4 h-4 text-[#71717a]" />
          </div>
          <div className="mt-3 font-mono text-3xl font-bold tracking-tight text-white">
            {loading ? "—" : stats ? stats.total_runs : reports.length}
          </div>
          <div className="mt-2 flex items-center gap-1.5 text-[11px] font-mono text-[#888891]">
            <Clock className="w-3 h-3 text-[#22c55e]" />
            <span>Continuous drift detection active</span>
          </div>
        </div>

        {/* Metric 2 */}
        <div className="tactical-panel p-5">
          <div className="flex items-center justify-between text-xs font-mono text-[#71717a] tracking-wider uppercase">
            <span>DRIFTED ASSETS</span>
            <Flame className="w-4 h-4 text-[#f59e0b]" />
          </div>
          <div className="mt-3 font-mono text-3xl font-bold tracking-tight text-[#f59e0b]">
            {loading ? "—" : stats ? stats.total_drift_detected : totalDriftedFallback}
          </div>
          <div className="mt-2 flex items-center gap-1.5 text-[11px] font-mono text-[#888891]">
            <span className="w-1.5 h-1.5 bg-[#f59e0b]" />
            <span>Live cloud state divergent from Git</span>
          </div>
        </div>

        {/* Metric 3 */}
        <div className="tactical-panel p-5 border-t-2 border-t-[#e61919]">
          <div className="flex items-center justify-between text-xs font-mono text-[#71717a] tracking-wider uppercase">
            <span>CRITICAL BLOCKS</span>
            <AlertTriangle className="w-4 h-4 text-[#e61919]" />
          </div>
          <div className="mt-3 font-mono text-3xl font-bold tracking-tight text-[#e61919]">
            {loading ? "—" : stats ? stats.critical_risks : criticalViolations}
          </div>
          <div className="mt-2 flex items-center gap-1.5 text-[11px] font-mono text-[#ff6666]">
            <span className="w-1.5 h-1.5 bg-[#e61919] animate-pulse" />
            <span>Destructive drops quarantined</span>
          </div>
        </div>

        {/* Metric 4 */}
        <div className="tactical-panel p-5">
          <div className="flex items-center justify-between text-xs font-mono text-[#71717a] tracking-wider uppercase">
            <span>SYNTHESIZED PRS</span>
            <GitPullRequest className="w-4 h-4 text-[#22c55e]" />
          </div>
          <div className="mt-3 font-mono text-3xl font-bold tracking-tight text-[#22c55e]">
            {loading ? "—" : stats ? stats.prs_generated : reports.filter((r) => r.pr_result).length}
          </div>
          <div className="mt-2 flex items-center gap-1.5 text-[11px] font-mono text-[#888891]">
            <CheckCircle2 className="w-3 h-3 text-[#22c55e]" />
            <span>Human-approved pull requests</span>
          </div>
        </div>
      </div>

      {/* Main Grid: Telemetry Stream + Quick Runner */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
        {/* Left Column: Live Drift Telemetry Stream (8 cols) */}
        <div className="lg:col-span-8 space-y-6">
          <div className="tactical-panel">
            {/* Header */}
            <div className="p-4 border-b border-white/[0.08] flex items-center justify-between">
              <div className="flex items-center gap-2">
                <ShieldAlert className="w-4 h-4 text-[#e61919]" />
                <h2 className="text-xs font-mono font-bold tracking-[0.15em] uppercase text-white">
                  DETECTED INFRASTRUCTURE DISCREPANCIES
                </h2>
              </div>
              <span className="text-[10px] font-mono text-[#71717a]">
                REAL-TIME AUDIT STREAM
              </span>
            </div>

            {/* Table */}
            <div className="overflow-x-auto">
              <table className="w-full text-left border-collapse text-xs font-mono">
                <thead>
                  <tr className="border-b border-white/[0.08] bg-[#0c0c0e] text-[#71717a] text-[10px] tracking-wider uppercase">
                    <th className="py-2.5 px-4">RESOURCE ADDRESS</th>
                    <th className="py-2.5 px-3">ACTION</th>
                    <th className="py-2.5 px-3">ATTRIBUTE</th>
                    <th className="py-2.5 px-3">GIT DESIRED</th>
                    <th className="py-2.5 px-3">LIVE CLOUD</th>
                    <th className="py-2.5 px-4 text-right">RISK LEVEL</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-white/[0.04]">
                  {loading ? (
                    <tr>
                      <td colSpan={6} className="py-8 text-center text-[#71717a]">
                        Querying real-time infrastructure drift telemetry...
                      </td>
                    </tr>
                  ) : driftedResources.length > 0 ? (
                    driftedResources.map((res, idx) => {
                      const diff = res.differences[0];
                      const extraAttrs = res.differences.length > 1 ? res.differences.length - 1 : 0;
                      return (
                        <tr
                          key={`${res.runId}-${res.address}-${idx}`}
                          className="hover:bg-white/[0.02] transition-colors"
                        >
                          <td className="py-3 px-4 font-semibold text-[#eaeaea]">
                            <Link
                              href={`/reports/${res.runId}`}
                              className="flex items-center gap-2 hover:text-white group"
                              title={`Inspect debrief for ${res.runId}`}
                            >
                              <span className="w-1 h-3 bg-[#e61919] shrink-0" />
                              <span className="truncate max-w-[220px] group-hover:underline">
                                {res.address}
                              </span>
                            </Link>
                          </td>
                          <td className="py-3 px-3">
                            <span className="px-1.5 py-0.5 bg-white/5 border border-white/10 text-[10px] text-[#a1a1aa] uppercase">
                              {res.actions.join(", ")}
                            </span>
                          </td>
                          <td className="py-3 px-3 text-[#f59e0b] font-medium">
                            <span>{diff ? diff.attribute : "resource_definition"}</span>
                            {extraAttrs > 0 && (
                              <span className="ml-1.5 text-[10px] text-[#71717a]">
                                (+{extraAttrs})
                              </span>
                            )}
                          </td>
                          <td className="py-3 px-3 text-[#22c55e] truncate max-w-[120px]">
                            {diff ? String(diff.desired) : "exist"}
                          </td>
                          <td className="py-3 px-3 text-[#ff4d4d] truncate max-w-[120px]">
                            {diff ? String(diff.actual) : "drifted"}
                          </td>
                          <td className="py-3 px-4 text-right">
                            <Badge variant="risk" risk={res.risk}>
                              {res.risk}
                            </Badge>
                          </td>
                        </tr>
                      );
                    })
                  ) : (
                    <tr>
                      <td colSpan={6} className="py-8 text-center text-[#71717a]">
                        {reports.length === 0 ? (
                          <div className="space-y-2">
                            <div>
                              No reconciliation runs recorded yet. Launch a Live AWS Scan or Fixture Run to begin drift detection.
                            </div>
                            <Link
                              href="/pipeline"
                              className="inline-flex items-center gap-1.5 text-[#3b82f6] hover:underline"
                            >
                              <span>OPEN PIPELINE RUNNER</span>
                              <ArrowRight className="w-3.5 h-3.5" />
                            </Link>
                          </div>
                        ) : (
                          "No active drift detected. Infrastructure matches desired state."
                        )}
                      </td>
                    </tr>
                  )}
                </tbody>
              </table>
            </div>

            {/* Footer action */}
            <div className="p-3 border-t border-white/[0.08] bg-[#0c0c0e] flex items-center justify-between text-xs font-mono">
              <span className="text-[#71717a]">
                Showing {driftedResources.length} out-of-band drift signals
              </span>
              <Link
                href="/reports"
                className="text-[#eaeaea] hover:text-[#e61919] flex items-center gap-1 transition-colors"
              >
                <span>VIEW COMPLETE DEBRIEF HISTORY</span>
                <ArrowRight className="w-3.5 h-3.5" />
              </Link>
            </div>
          </div>

          {/* Historical Pipeline Runs Feed */}
          <div className="tactical-panel">
            <div className="p-4 border-b border-white/[0.08] flex items-center justify-between">
              <div className="flex items-center gap-2">
                <Layers className="w-4 h-4 text-[#3b82f6]" />
                <h2 className="text-xs font-mono font-bold tracking-[0.15em] uppercase text-white">
                  RECENT RECONCILIATION RUNS
                </h2>
              </div>
              <Link
                href="/reports"
                className="text-[10px] font-mono text-[#888891] hover:text-white flex items-center gap-1"
              >
                <span>ALL RUNS</span>
                <ExternalLink className="w-3 h-3" />
              </Link>
            </div>

            <div className="divide-y divide-white/[0.04]">
              {loading ? (
                <div className="p-6 text-center text-xs font-mono text-[#71717a]">
                  Loading recent reconciliation telemetry...
                </div>
              ) : reports.length === 0 ? (
                <div className="p-6 text-center font-mono text-xs space-y-3">
                  <div className="text-[#a1a1aa] font-semibold">
                    NO RECONCILIATION RUNS RECORDED
                  </div>
                  <p className="text-[#71717a] max-w-md mx-auto leading-relaxed">
                    The persistent SQLite audit store is ready. Trigger a Live AWS Scan against VaultDrop or run a bundled offline fixture to inspect drift telemetry and PR automation.
                  </p>
                  <div className="pt-1">
                    <Link
                      href="/pipeline"
                      className="inline-flex items-center gap-1.5 px-3 py-1.5 bg-[#e61919] hover:bg-[#c91414] text-white text-[11px] font-bold tracking-wider uppercase transition-colors"
                    >
                      <Play className="w-3 h-3" />
                      <span>LAUNCH FIRST PIPELINE RUN</span>
                    </Link>
                  </div>
                </div>
              ) : (
                reports.slice(0, 4).map((run) => (
                  <div
                    key={run.id}
                    className="p-4 hover:bg-white/[0.02] transition-colors flex flex-col sm:flex-row sm:items-center justify-between gap-3 text-xs font-mono"
                  >
                    <div className="space-y-1">
                      <div className="flex flex-wrap items-center gap-2.5">
                        <span className="text-white font-bold">{run.id}</span>
                        <span className="text-[#71717a]">/</span>
                        <span className="text-[#a1a1aa]">{run.plan_name}</span>
                        <Badge status={run.status}>{run.status}</Badge>
                        {run.drift_report && (
                          <Badge variant="risk" risk={run.drift_report.overall_risk}>
                            {run.drift_report.overall_risk}
                          </Badge>
                        )}
                      </div>
                      <p className="text-[11px] text-[#71717a]">
                        {run.proposal?.summary ||
                          `Audit completed for ${run.plan_name}. ${
                            run.drift_report?.total_resources_drifted || 0
                          } resource drift detected.`}
                      </p>
                    </div>

                    <div className="flex flex-wrap items-center gap-2.5">
                      <span className="text-[10px] text-[#52525b]">
                        {new Date(run.created_at).toLocaleTimeString()}
                      </span>
                      {run.pr_result?.pr_url && run.status !== "QUARANTINED" && (
                        <a
                          href={run.pr_result.pr_url}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="px-2.5 py-1 bg-[#0c1626] hover:bg-[#132238] border border-[#3b82f6]/40 text-[#60a5fa] text-[11px] inline-flex items-center gap-1 transition-colors"
                        >
                          <GitPullRequest className="w-3 h-3" />
                          <span>
                            {run.pr_result.pr_number
                              ? `PR #${run.pr_result.pr_number}`
                              : run.pr_result.action}
                          </span>
                          <ExternalLink className="w-3 h-3" />
                        </a>
                      )}
                      <Link
                        href={`/reports/${run.id}`}
                        className="px-2.5 py-1 bg-[#1a1a1a] hover:bg-[#262626] border border-white/10 text-white text-[11px] transition-colors"
                      >
                        INSPECT DEBRIEF
                      </Link>
                    </div>
                  </div>
                ))
              )}
            </div>
          </div>
        </div>

        {/* Right Column: Tactical Mission Launch Pad (4 cols) */}
        <div className="lg:col-span-4 space-y-6">
          {/* Quick Launch Pad */}
          <div className="tactical-panel p-5 space-y-5 border-t-2 border-t-[#e61919]">
            <div className="flex items-center justify-between border-b border-white/[0.08] pb-3">
              <div className="flex items-center gap-2">
                <Terminal className="w-4 h-4 text-[#e61919]" />
                <h3 className="text-xs font-mono font-bold tracking-[0.15em] uppercase text-white">
                  TACTICAL LAUNCH PAD
                </h3>
              </div>
              <span className="text-[10px] font-mono px-1.5 py-0.5 bg-[#e61919]/20 text-[#ff4d4d]">
                6-STAGE RUNNER
              </span>
            </div>

            <p className="text-xs font-mono text-[#888891] leading-relaxed">
              Trigger a live AWS Terraform scan on VaultDrop or select a simulation fixture to run the 6-stage remediation pipeline.
            </p>

            {/* Quick Live AWS Scan */}
            <div className="p-3 bg-[#0a140d] border border-[#22c55e]/30 space-y-2">
              <div className="flex items-center justify-between text-[10px] font-mono">
                <span className="text-[#4ade80] font-bold uppercase tracking-wider">
                  LIVE AWS TARGET: VAULTDROP
                </span>
                <span className="text-[#71717a]">us-east-1</span>
              </div>
              <button
                type="button"
                onClick={handleQuickLiveScan}
                disabled={quickRunning}
                className="w-full py-2 bg-[#16a34a] hover:bg-[#15803d] disabled:opacity-50 text-white font-mono text-xs font-bold tracking-[0.12em] uppercase transition-all flex items-center justify-center gap-2"
              >
                <Cloud className={`w-3.5 h-3.5 ${liveScanRunning ? "animate-pulse" : ""}`} />
                <span>{liveScanRunning ? "SCANNING LIVE AWS..." : "SCAN LIVE AWS (VAULTDROP)"}</span>
              </button>
            </div>

            {/* Fixture Selector */}
            <div className="space-y-2">
              <label className="text-[10px] font-mono uppercase tracking-wider text-[#71717a]">
                SELECT SIMULATION FIXTURE
              </label>
              <div className="space-y-2">
                {launchFixtures.map((item) => (
                  <button
                    key={item.name}
                    type="button"
                    onClick={() => setSelectedFixture(item.name)}
                    className={`w-full p-2.5 text-left border font-mono text-xs transition-all flex items-center justify-between gap-2 ${
                      selectedFixture === item.name
                        ? "bg-[#1f1f23] border-white/30 text-white"
                        : "bg-[#141414] border-white/5 text-[#888891] hover:border-white/20 hover:text-white"
                    }`}
                  >
                    <div className="min-w-0">
                      <div className="font-semibold text-white truncate">{item.label}</div>
                      <div className="text-[10px] text-[#71717a]">{item.name}</div>
                    </div>
                    <Badge variant="risk" risk={item.risk}>
                      {item.risk}
                    </Badge>
                  </button>
                ))}
              </div>
            </div>

            {/* Execute Button */}
            <div className="pt-2">
              <button
                type="button"
                onClick={() => handleQuickRun(selectedFixture)}
                disabled={quickRunning}
                className="w-full py-2.5 bg-[#e61919] hover:bg-[#c91414] disabled:opacity-50 text-white font-mono text-xs font-bold tracking-[0.15em] uppercase transition-all flex items-center justify-center gap-2 shadow-[0_0_20px_rgba(230,25,25,0.3)]"
              >
                <Play className={`w-3.5 h-3.5 ${quickRunning ? "animate-spin" : ""}`} />
                <span>{quickRunning ? "EXECUTING RECONCILIATION..." : "LAUNCH PIPELINE RECONCILIATION"}</span>
              </button>

              {quickMessage && (
                <div className="mt-3 p-2.5 bg-black/60 border border-white/10 text-[11px] font-mono text-[#a1a1aa] space-y-2">
                  <div>{quickMessage}</div>
                  {quickRunId && !quickRunning && (
                    <div className="flex flex-wrap items-center gap-3 pt-1">
                      <Link
                        href={`/reports/${quickRunId}`}
                        className="inline-flex items-center gap-1.5 text-[#4ade80] hover:underline font-bold"
                      >
                        <span>INSPECT RUN DEBRIEF</span>
                        <ArrowRight className="w-3 h-3" />
                      </Link>
                      {quickResultRun?.pr_result?.pr_url && quickResultRun.status !== "QUARANTINED" && (
                        <a
                          href={quickResultRun.pr_result.pr_url}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="inline-flex items-center gap-1.5 text-[#60a5fa] hover:underline font-bold"
                        >
                          <GitPullRequest className="w-3 h-3" />
                          <span>
                            {quickResultRun.pr_result.pr_number
                              ? `PR #${quickResultRun.pr_result.pr_number}`
                              : quickResultRun.pr_result.action}
                          </span>
                          <ExternalLink className="w-3 h-3" />
                        </a>
                      )}
                    </div>
                  )}
                </div>
              )}
            </div>

            <div className="pt-2 border-t border-white/[0.08]">
              <Link
                href="/pipeline"
                className="text-xs font-mono text-[#3b82f6] hover:underline flex items-center justify-between"
              >
                <span>OPEN FULL INTERACTIVE PIPELINE RUNNER</span>
                <ArrowRight className="w-3.5 h-3.5" />
              </Link>
            </div>
          </div>

          {/* System Guardrails Status Card */}
          <div className="tactical-panel p-5 space-y-4">
            <div className="flex items-center gap-2 border-b border-white/[0.08] pb-3">
              <CheckCircle2 className="w-4 h-4 text-[#22c55e]" />
              <h3 className="text-xs font-mono font-bold tracking-[0.15em] uppercase text-white">
                DETERMINISTIC GUARDRAILS
              </h3>
            </div>

            <div className="space-y-3 font-mono text-xs">
              <div className="flex items-center justify-between p-2 bg-[#0c0c0e] border border-white/5">
                <span className="text-[#a1a1aa]">1. TERRAFORM FORMAT</span>
                <span className="text-[#22c55e] font-bold">ENFORCED</span>
              </div>
              <div className="flex items-center justify-between p-2 bg-[#0c0c0e] border border-white/5">
                <span className="text-[#a1a1aa]">2. SYNTAX VALIDATION</span>
                <span className="text-[#22c55e] font-bold">ENFORCED</span>
              </div>
              <div className="flex items-center justify-between p-2 bg-[#0c0c0e] border border-white/5">
                <span className="text-[#a1a1aa]">3. ISOLATED WORKSPACE</span>
                <span className="text-[#22c55e] font-bold">EPHEMERAL</span>
              </div>
              <div className="flex items-center justify-between p-2 bg-[#0c0c0e] border border-white/5">
                <span className="text-[#a1a1aa]">4. DESTRUCTION BLOCK</span>
                <span className="text-[#e61919] font-bold">STRICT (NO-DELETE)</span>
              </div>
              <div className="flex items-center justify-between p-2 bg-[#0c0c0e] border border-white/5">
                <span className="text-[#a1a1aa]">5. HUMAN APPROVAL</span>
                <span className="text-[#f59e0b] font-bold">REQUIRED</span>
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
