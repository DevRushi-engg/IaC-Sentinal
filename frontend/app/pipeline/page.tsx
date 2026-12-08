"use client";

import React, { useState, useEffect, useRef } from "react";
import Link from "next/link";
import {
  AlertTriangle,
  ArrowRight,
  Check,
  CheckCircle2,
  Clock,
  Cloud,
  ExternalLink,
  FileCode,
  GitBranch,
  GitPullRequest,
  Loader2,
  Play,
  RotateCcw,
  Shield,
  ShieldAlert,
  Terminal,
  UploadCloud,
  XCircle,
} from "lucide-react";
import { Badge } from "@/components/ui/Badge";
import { StatusDot } from "@/components/ui/StatusDot";
import {
  triggerPipelineRun,
  triggerTargetScan,
  uploadPlanFile,
  fetchFixtures,
  getApiBaseUrl,
  fetchReport,
} from "@/lib/api";
import { FixtureInfo, PipelineRunRecord, StageUpdatePayload } from "@/lib/types";

const STAGES = [
  { id: 1, name: "Plan Ingestion", desc: "Parse terraform show -json payload and evaluate resource changes" },
  { id: 2, name: "Risk Scoring", desc: "Deterministic risk evaluation matrix and SHA256 idempotency fingerprint" },
  { id: 3, name: "AI Reasoning", desc: "LLM synthesis of root cause hypothesis and unified HCL patch" },
  { id: 4, name: "Sandbox Staging", desc: "Ephemeral sandbox provisioning and candidate patch staging" },
  { id: 5, name: "Deterministic Validation", desc: "terraform fmt, validate, plan, and destructive guardrails check" },
  { id: 6, name: "GitHub Automation", desc: "Idempotent branch checkout, commit, and Pull Request creation" },
];

export default function PipelineRunnerPage() {
  const [sourceMode, setSourceMode] = useState<"fixture" | "upload" | "live">("fixture");
  const [fixtures, setFixtures] = useState<FixtureInfo[]>([]);
  const [selectedFixture, setSelectedFixture] = useState<string>("update_plan.json");
  const [uploadedPlan, setUploadedPlan] = useState<any | null>(null);
  const [uploadedFileName, setUploadedFileName] = useState<string | null>(null);
  const [uploadedMeta, setUploadedMeta] = useState<{ size: number; terraformVersion: string } | null>(null);
  const [uploadError, setUploadError] = useState<string | null>(null);
  const [targetRepo, setTargetRepo] = useState<string>("DevRushi-engg/vaultdrop");
  const [targetBranch, setTargetBranch] = useState<string>("main");
  const [terraformDir, setTerraformDir] = useState<string>("/home/rushi/Desktop/vaultdrop-saas/terraform");
  const [launchError, setLaunchError] = useState<string | null>(null);
  const [llmProvider, setLlmProvider] = useState<string>("mock");
  const [dryRun, setDryRun] = useState<boolean>(true);

  // Execution state
  const [activeRunId, setActiveRunId] = useState<string | null>(null);
  const [isRunning, setIsRunning] = useState<boolean>(false);
  const [currentStage, setCurrentStage] = useState<number>(0);
  const [progress, setProgress] = useState<number>(0);
  const [stageStatuses, setStageStatuses] = useState<
    Record<number, "pending" | "running" | "completed" | "failed" | "quarantined" | "blocked" | "skipped">
  >({
    1: "pending",
    2: "pending",
    3: "pending",
    4: "pending",
    5: "pending",
    6: "pending",
  });
  const [stageMessages, setStageMessages] = useState<Record<number, string>>({});
  const [logs, setLogs] = useState<string[]>([]);
  const [finalRecord, setFinalRecord] = useState<PipelineRunRecord | null>(null);

  const wsRef = useRef<WebSocket | null>(null);
  const pollRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const terminalBottomRef = useRef<HTMLDivElement | null>(null);

  const stopConnections = () => {
    if (wsRef.current) {
      wsRef.current.close();
      wsRef.current = null;
    }
    if (pollRef.current) {
      clearInterval(pollRef.current);
      pollRef.current = null;
    }
  };

  useEffect(() => {
    fetchFixtures()
      .then((data) => setFixtures(data))
      .catch((err) => console.error("Failed to load fixtures", err));

    return () => stopConnections();
  }, []);

  useEffect(() => {
    if (terminalBottomRef.current) {
      terminalBottomRef.current.scrollIntoView({ behavior: "smooth" });
    }
  }, [logs]);

  const handleSourceModeChange = (mode: "fixture" | "upload" | "live") => {
    setSourceMode(mode);
    setLaunchError(null);
    if (mode === "live") {
      setDryRun(false);
    } else {
      setDryRun(true);
    }
  };

  const handleFileUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;

    setUploadError(null);
    setLaunchError(null);
    try {
      const data = await uploadPlanFile(file);
      setSourceMode("upload");
      setDryRun(true);
      setUploadedPlan(data.plan_content);
      setUploadedFileName(file.name);
      setUploadedMeta({
        size: data.size,
        terraformVersion: data.terraform_version || "unknown",
      });
      setSelectedFixture(""); // Clear preset fixture
      setLogs((prev) => [...prev, `[INFO] Uploaded custom plan: ${file.name} (${data.size} bytes)`]);
    } catch (err: any) {
      setUploadError(err.message || "Failed to upload Terraform plan JSON.");
    }
  };

  const syncFromRecord = (full: PipelineRunRecord) => {
    setFinalRecord(full);
    const terminalRunStatuses = ["SUCCESS", "FAILED", "NO_DRIFT", "QUARANTINED", "BLOCKED"];
    if (terminalRunStatuses.includes(full.status)) {
      setIsRunning(false);
      setProgress(100);
      if (pollRef.current) {
        clearInterval(pollRef.current);
        pollRef.current = null;
      }
      // Sync stage cards if WebSocket missed events (e.g. serverless fallback)
      setStageStatuses((prev) => {
        const next = { ...prev };
        if (full.status === "NO_DRIFT") {
          next[1] = "completed";
          next[2] = "completed";
          next[3] = "skipped";
          next[4] = "skipped";
          next[5] = "skipped";
          next[6] = "skipped";
        } else if (full.status === "QUARANTINED" || full.status === "BLOCKED") {
          next[1] = "completed";
          next[2] = "completed";
          next[3] = "completed";
          next[4] = "completed";
          next[5] = "quarantined";
          next[6] = "skipped";
        } else if (full.status === "FAILED") {
          // Attribute failure to the currently running stage (fallback to stage 6 or 1)
          const runningEntry = Object.entries(next).find(([, st]) => st === "running");
          const failStage = runningEntry ? Number(runningEntry[0]) : 6;
          next[failStage] = "failed";
          if (full.error) {
            setStageMessages((m) => ({ ...m, [failStage]: full.error || "Execution failed" }));
          }
        } else if (full.status === "SUCCESS") {
          next[1] = "completed";
          next[2] = "completed";
          next[3] = "completed";
          next[4] = "completed";
          next[5] = "completed";
          next[6] = "completed";
        }
        return next;
      });
      if (full.logs && full.logs.length > 0) {
        setLogs((prev) => (prev.length < full.logs.length ? full.logs : prev));
      }
    }
  };

  const startPollingFallback = (runId: string) => {
    if (pollRef.current) return;
    pollRef.current = setInterval(async () => {
      try {
        const full = await fetchReport(runId);
        if (full) {
          syncFromRecord(full);
        }
      } catch {
        // Keep polling until terminal or unmounted
      }
    }, 1500);
  };

  const startPipeline = async () => {
    stopConnections();
    setLaunchError(null);

    if (sourceMode === "live" && !terraformDir.trim()) {
      setLaunchError("Local Terraform workspace directory is required for Live AWS Scan.");
      return;
    }

    setIsRunning(true);
    setCurrentStage(1);
    setProgress(5);
    setFinalRecord(null);
    setStageStatuses({
      1: "running",
      2: "pending",
      3: "pending",
      4: "pending",
      5: "pending",
      6: "pending",
    });
    setStageMessages({});
    setLogs([
      `[INIT] Launching IaC Sentinal remediation loop at ${new Date().toISOString()}`,
      `[CONFIG] Source Mode: ${sourceMode.toUpperCase()} | AI Provider: ${llmProvider} | Dry Run: ${dryRun}`,
      sourceMode === "live"
        ? `[INPUT] Live AWS Target: ${targetRepo || "local"} (${targetBranch || "main"}) @ ${terraformDir}`
        : `[INPUT] Plan Target: ${sourceMode === "upload" ? uploadedFileName : selectedFixture}`,
    ]);

    try {
      const record =
        sourceMode === "live"
          ? await triggerTargetScan({
              target_repo: targetRepo.trim() || undefined,
              target_branch: targetBranch.trim() || undefined,
              terraform_dir: terraformDir.trim(),
              llm_provider: llmProvider,
              dry_run: dryRun,
            })
          : await triggerPipelineRun({
              fixture_name: sourceMode === "upload" ? undefined : selectedFixture,
              plan_content: sourceMode === "upload" ? uploadedPlan : undefined,
              llm_provider: llmProvider,
              dry_run: dryRun,
            });

      setActiveRunId(record.id);
      setFinalRecord(record);

      if (["SUCCESS", "FAILED", "NO_DRIFT", "QUARANTINED", "BLOCKED"].includes(record.status)) {
        syncFromRecord(record);
        return;
      }

      // Start background polling safety net (handles Vercel serverless where WS may drop)
      startPollingFallback(record.id);

      // Connect to WebSocket for live updates
      const apiBase = getApiBaseUrl();
      let wsUrl: string;
      if (apiBase) {
        const wsProtocol = apiBase.startsWith("https") ? "wss:" : "ws:";
        const host = apiBase.replace(/^https?:\/\//, "");
        wsUrl = `${wsProtocol}//${host}/ws/pipeline/${record.id}`;
      } else if (typeof window !== "undefined") {
        const wsProtocol = window.location.protocol === "https:" ? "wss:" : "ws:";
        wsUrl = `${wsProtocol}//${window.location.host}/ws/pipeline/${record.id}`;
      } else {
        wsUrl = `ws://localhost:8000/ws/pipeline/${record.id}`;
      }

      const ws = new WebSocket(wsUrl);
      wsRef.current = ws;

      ws.onmessage = (event) => {
        try {
          const payload = JSON.parse(event.data) as StageUpdatePayload;
          const stageNum = payload.stage;

          if (typeof payload.progress === "number") {
            setProgress(Math.round(payload.progress * 100));
          }

          if (stageNum > 0) {
            setCurrentStage(stageNum);
            setStageStatuses((prev) => {
              const updated = {
                ...prev,
                [stageNum]: payload.status as any,
              };
              // Auto-resolve predecessor stages so earlier stages (e.g. Stage 1) don't get stuck in running
              for (let i = 1; i < stageNum; i++) {
                if (updated[i] === "running" || updated[i] === "pending") {
                  updated[i] = "completed";
                }
              }
              return updated;
            });
            setStageMessages((prev) => ({
              ...prev,
              [stageNum]: payload.message,
            }));
          } else if (payload.status === "failed") {
            setStageStatuses((prev) => ({
              ...prev,
              1: "failed",
            }));
            setStageMessages((prev) => ({
              ...prev,
              1: payload.message,
            }));
          }

          setLogs((prev) => [
            ...prev,
            `[${payload.status.toUpperCase()}] Stage ${payload.stage} (${payload.stage_name}): ${payload.message}`,
          ]);

          // Terminal states: ensure execution stops and button returns to idle
          const isTerminalStatus =
            payload.status === "completed" ||
            payload.status === "quarantined" ||
            payload.status === "blocked" ||
            payload.status === "failed" ||
            payload.status === "skipped";

          if (
            (stageNum === 6 && isTerminalStatus) ||
            payload.status === "quarantined" ||
            payload.status === "blocked" ||
            payload.status === "failed" ||
            (stageNum === 2 && payload.message.toLowerCase().includes("no drift"))
          ) {
            setIsRunning(false);
            setProgress(100);
            if (pollRef.current) {
              clearInterval(pollRef.current);
              pollRef.current = null;
            }
            // Immediately sync final record for debrief inspection
            fetchReport(record.id)
              .then((full) => {
                if (full) syncFromRecord(full);
              })
              .catch(() => {});
          }
        } catch (e) {
          console.error("WS Parse error", e);
        }
      };

      ws.onerror = () => {
        // Polling fallback is already active; no noisy console error needed
        startPollingFallback(record.id);
      };

      ws.onclose = () => {
        startPollingFallback(record.id);
      };
    } catch (err: any) {
      const errMsg = err?.message || "Pipeline initialization failed.";
      setIsRunning(false);
      setProgress(0);
      setStageStatuses((prev) => ({ ...prev, 1: "failed" }));
      setLaunchError(errMsg);
      setLogs((prev) => [...prev, `[FATAL] Pipeline initialization failed: ${errMsg}`]);
    }
  };

  return (
    <div className="flex-1 p-4 lg:p-8 max-w-[1600px] w-full mx-auto space-y-6">
      {/* Top Breadcrumb & Title */}
      <div className="flex flex-col md:flex-row md:items-center justify-between gap-4 border-b border-white/[0.08] pb-4">
        <div>
          <div className="text-[10px] font-mono tracking-[0.2em] text-[#71717a] uppercase">
            OPERATIONS // EXECUTION TERMINAL
          </div>
          <h1 className="text-xl lg:text-2xl font-mono font-bold tracking-tight text-white flex items-center gap-2 mt-1">
            <span className="w-2 h-5 bg-[#e61919]" />
            PIPELINE ORCHESTRATOR
          </h1>
        </div>

        <div className="flex items-center gap-3">
          <button
            type="button"
            onClick={() => {
              stopConnections();
              setIsRunning(false);
              setCurrentStage(0);
              setProgress(0);
              setStageStatuses({
                1: "pending",
                2: "pending",
                3: "pending",
                4: "pending",
                5: "pending",
                6: "pending",
              });
              setStageMessages({});
              setFinalRecord(null);
              setLogs([]);
            }}
            className="px-3 py-1.5 bg-[#141414] hover:bg-[#1a1a1a] border border-white/10 text-xs font-mono text-[#a1a1aa] flex items-center gap-1.5"
          >
            <RotateCcw className="w-3.5 h-3.5" />
            RESET TERMINAL
          </button>

          <button
            onClick={startPipeline}
            disabled={
              isRunning ||
              (sourceMode === "live"
                ? !terraformDir.trim()
                : sourceMode === "upload"
                ? !uploadedPlan
                : !selectedFixture)
            }
            className="px-5 py-2 bg-[#e61919] hover:bg-[#c91414] disabled:opacity-50 text-white font-mono text-xs font-bold tracking-[0.15em] uppercase flex items-center gap-2 shadow-[0_0_20px_rgba(230,25,25,0.4)] transition-all"
          >
            {isRunning ? (
              <>
                <Loader2 className="w-4 h-4 animate-spin" />
                <span>EXECUTING STAGES...</span>
              </>
            ) : (
              <>
                <Play className="w-4 h-4" />
                <span>START RECONCILIATION</span>
              </>
            )}
          </button>
        </div>
      </div>

      {/* Configuration & Input Drawer */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
        {/* Left: Plan Input & Settings (4 cols) */}
        <div className="lg:col-span-4 space-y-4">
          {/* Plan Selector */}
          <div className="tactical-panel p-4 space-y-4">
            <div className="flex items-center justify-between border-b border-white/[0.08] pb-2 text-xs font-mono">
              <span className="font-bold text-white tracking-wider uppercase">1. TARGET PLAN SOURCE</span>
              <FileCode className="w-4 h-4 text-[#71717a]" />
            </div>

            {/* 3-Mode Source Switcher */}
            <div className="grid grid-cols-3 gap-1.5 font-mono text-[10px]">
              <button
                type="button"
                onClick={() => handleSourceModeChange("fixture")}
                className={`p-2 border text-center uppercase font-bold tracking-wider transition-colors ${
                  sourceMode === "fixture"
                    ? "bg-[#1f1f23] border-[#e61919] text-white"
                    : "bg-[#0d0d0f] border-white/10 text-[#888891] hover:border-white/25 hover:text-white"
                }`}
              >
                BUNDLED FIXTURES
              </button>
              <button
                type="button"
                onClick={() => handleSourceModeChange("upload")}
                className={`p-2 border text-center uppercase font-bold tracking-wider transition-colors ${
                  sourceMode === "upload"
                    ? "bg-[#1f1f23] border-[#e61919] text-white"
                    : "bg-[#0d0d0f] border-white/10 text-[#888891] hover:border-white/25 hover:text-white"
                }`}
              >
                UPLOAD RAW PLAN JSON
              </button>
              <button
                type="button"
                onClick={() => handleSourceModeChange("live")}
                className={`p-2 border text-center uppercase font-bold tracking-wider transition-colors flex items-center justify-center gap-1 ${
                  sourceMode === "live"
                    ? "bg-[#141f16] border-[#22c55e] text-[#4ade80]"
                    : "bg-[#0d0d0f] border-white/10 text-[#888891] hover:border-white/25 hover:text-white"
                }`}
              >
                <Cloud className="w-3 h-3 shrink-0" />
                <span>LIVE AWS / TARGET REPO SCAN</span>
              </button>
            </div>

            {sourceMode === "fixture" && (
              <div className="space-y-1.5">
                <label className="text-[10px] font-mono uppercase text-[#71717a]">BUNDLED FIXTURES</label>
                <div className="space-y-1.5">
                  {[
                    { name: "update_plan.json", desc: "S3 Bucket tags out-of-band drift", risk: "LOW" as const },
                    { name: "replace_plan.json", desc: "RDS DB Security group replacement", risk: "CRITICAL" as const },
                    { name: "multiple_changes_plan.json", desc: "Multi-resource enterprise drift", risk: "HIGH" as const },
                    { name: "delete_plan.json", desc: "Unauthorized IAM Role deletion", risk: "CRITICAL" as const },
                    { name: "no_drift_plan.json", desc: "Zero drift clean manifest", risk: "LOW" as const },
                  ].map((item) => (
                    <button
                      key={item.name}
                      type="button"
                      onClick={() => {
                        setSourceMode("fixture");
                        setSelectedFixture(item.name);
                        setUploadedPlan(null);
                        setUploadedFileName(null);
                        setLaunchError(null);
                      }}
                      className={`w-full p-2 text-left border font-mono text-xs transition-colors flex items-center justify-between ${
                        selectedFixture === item.name && !uploadedPlan
                          ? "bg-[#1f1f23] border-[#e61919] text-white"
                          : "bg-[#0d0d0f] border-white/5 text-[#888891] hover:border-white/20"
                      }`}
                    >
                      <div>
                        <div className="font-semibold text-white text-[11px]">{item.name}</div>
                        <div className="text-[10px] text-[#71717a]">{item.desc}</div>
                      </div>
                      <Badge variant="risk" risk={item.risk} size="sm">
                        {item.risk}
                      </Badge>
                    </button>
                  ))}
                </div>
              </div>
            )}

            {sourceMode === "upload" && (
              <div className="space-y-2">
                <label htmlFor="custom-plan-upload" className="text-[10px] font-mono uppercase text-[#71717a] block">
                  UPLOAD RAW PLAN JSON
                </label>
                <label
                  htmlFor="custom-plan-upload"
                  className={`border border-dashed p-4 text-center cursor-pointer block transition-colors bg-[#0a0a0a] ${
                    uploadedFileName
                      ? "border-[#22c55e]/60"
                      : "border-white/20 hover:border-[#e61919]"
                  }`}
                >
                  <UploadCloud className="w-5 h-5 mx-auto text-[#71717a]" />
                  <span className="text-[11px] font-mono text-[#a1a1aa] block mt-1">
                    {uploadedFileName ? `Attached: ${uploadedFileName}` : "Drop terraform plan .json here"}
                  </span>
                  {uploadedMeta && (
                    <span className="text-[10px] font-mono text-[#4ade80] block mt-1">
                      TF {uploadedMeta.terraformVersion} · {(uploadedMeta.size / 1024).toFixed(1)} KB · Ready
                    </span>
                  )}
                  <input
                    id="custom-plan-upload"
                    type="file"
                    accept=".json"
                    onChange={handleFileUpload}
                    className="hidden"
                  />
                </label>
                {uploadError && (
                  <div className="p-2 bg-[#1a0a0a] border border-[#e61919]/50 text-[11px] font-mono text-[#ff6666]">
                    {uploadError}
                  </div>
                )}
              </div>
            )}

            {sourceMode === "live" && (
              <div className="space-y-3">
                <div className="p-2.5 bg-[#0a140d] border border-[#22c55e]/30 font-mono text-[11px] text-[#a1a1aa] flex items-start gap-2">
                  <GitBranch className="w-4 h-4 text-[#4ade80] shrink-0 mt-0.5" />
                  <span>
                    Executes <code className="text-white">terraform plan</code> against live AWS state in the target directory and opens real GitHub remediation PRs when drift is detected.
                  </span>
                </div>

                <div className="space-y-1">
                  <label htmlFor="live-target-repo" className="text-[10px] font-mono uppercase text-[#71717a] block">
                    TARGET GITHUB REPOSITORY
                  </label>
                  <input
                    id="live-target-repo"
                    type="text"
                    value={targetRepo}
                    onChange={(e) => setTargetRepo(e.target.value)}
                    placeholder="DevRushi-engg/vaultdrop"
                    className="w-full bg-[#0d0d0f] border border-white/10 text-white text-xs font-mono p-2 focus:border-[#22c55e] outline-none"
                  />
                </div>

                <div className="space-y-1">
                  <label htmlFor="live-target-branch" className="text-[10px] font-mono uppercase text-[#71717a] block">
                    TARGET BASE BRANCH
                  </label>
                  <input
                    id="live-target-branch"
                    type="text"
                    value={targetBranch}
                    onChange={(e) => setTargetBranch(e.target.value)}
                    placeholder="main"
                    className="w-full bg-[#0d0d0f] border border-white/10 text-white text-xs font-mono p-2 focus:border-[#22c55e] outline-none"
                  />
                </div>

                <div className="space-y-1">
                  <label htmlFor="live-terraform-dir" className="text-[10px] font-mono uppercase text-[#71717a] block">
                    LOCAL TERRAFORM WORKSPACE DIR
                  </label>
                  <input
                    id="live-terraform-dir"
                    type="text"
                    value={terraformDir}
                    onChange={(e) => setTerraformDir(e.target.value)}
                    placeholder="/home/rushi/Desktop/vaultdrop-saas/terraform"
                    className="w-full bg-[#0d0d0f] border border-white/10 text-white text-xs font-mono p-2 focus:border-[#22c55e] outline-none"
                  />
                </div>
              </div>
            )}

            {launchError && (
              <div className="p-2.5 bg-[#1a0a0a] border border-[#e61919]/50 text-[11px] font-mono text-[#ff6666] flex items-start gap-2">
                <AlertTriangle className="w-4 h-4 text-[#e61919] shrink-0 mt-0.5" />
                <span>{launchError}</span>
              </div>
            )}
          </div>

          {/* Engine Parameters */}
          <div className="tactical-panel p-4 space-y-4">
            <div className="flex items-center justify-between border-b border-white/[0.08] pb-2 text-xs font-mono">
              <span className="font-bold text-white tracking-wider uppercase">2. EXECUTION PARAMETERS</span>
              <Shield className="w-4 h-4 text-[#71717a]" />
            </div>

            {/* Provider */}
            <div className="space-y-1">
              <label htmlFor="pipeline-llm-provider" className="text-[10px] font-mono uppercase text-[#71717a] block">
                AI REASONING PROVIDER
              </label>
              <select
                id="pipeline-llm-provider"
                value={llmProvider}
                onChange={(e) => setLlmProvider(e.target.value)}
                className="w-full bg-[#0d0d0f] border border-white/10 text-white text-xs font-mono p-2 focus:border-[#e61919] outline-none"
              >
                <option value="mock">Deterministic Mock (Instant & High-Fidelity)</option>
                <option value="gemini">Google Gemini 2.5 Flash</option>
                <option value="openai">OpenAI GPT-4o</option>
              </select>
            </div>

            {/* Dry Run Checkbox */}
            <label
              htmlFor="pipeline-dry-run"
              className="flex items-center justify-between p-2.5 bg-[#0d0d0f] border border-white/5 font-mono text-xs cursor-pointer"
            >
              <div>
                <div className="text-white font-medium">SIMULATION / DRY RUN</div>
                <div className="text-[10px] text-[#71717a]">Validate and generate PR without modifying remote git</div>
              </div>
              <input
                id="pipeline-dry-run"
                type="checkbox"
                checked={dryRun}
                onChange={(e) => setDryRun(e.target.checked)}
                className="w-4 h-4 accent-[#e61919]"
              />
            </label>
          </div>
        </div>

        {/* Right: 6-Stage Progress Pipeline + Telemetry Logs (8 cols) */}
        <div className="lg:col-span-8 space-y-4">
          {/* Stages Progression Grid */}
          <div className="tactical-panel p-5 space-y-4">
            <div className="space-y-2.5 border-b border-white/[0.08] pb-3 text-xs font-mono">
              <div className="flex items-center justify-between">
                <div className="flex items-center gap-2">
                  <span className="w-1.5 h-1.5 bg-[#e61919]" />
                  <span className="font-bold text-white tracking-[0.15em] uppercase">
                    6-STAGE DETERMINISTIC RECONCILIATION LOOP
                  </span>
                </div>
                <span className="text-[10px] text-[#71717a]">
                  ACTIVE STAGE: {currentStage > 0 ? `${currentStage} OF 6 (${progress}%)` : "STANDBY"}
                </span>
              </div>
              <div className="w-full h-1 bg-[#141414] overflow-hidden">
                <div
                  className={`h-full transition-all duration-300 ${
                    stageStatuses[5] === "quarantined"
                      ? "bg-[#f59e0b]"
                      : stageStatuses[5] === "failed"
                      ? "bg-[#e61919]"
                      : progress === 100
                      ? "bg-[#22c55e]"
                      : "bg-[#3b82f6]"
                  }`}
                  style={{ width: `${progress}%` }}
                />
              </div>
            </div>

            <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
              {STAGES.map((s) => {
                const status = stageStatuses[s.id];
                const msg = stageMessages[s.id];

                let borderStyle = "border-white/5 bg-[#0e0e11]";
                let icon = <Clock className="w-4 h-4 text-[#52525b]" />;

                if (status === "running") {
                  borderStyle = "border-[#3b82f6] bg-[#0c1626] shadow-[0_0_15px_rgba(59,130,246,0.2)]";
                  icon = <Loader2 className="w-4 h-4 text-[#60a5fa] animate-spin" />;
                } else if (status === "completed") {
                  borderStyle = "border-[#22c55e]/40 bg-[#0a1a0f]";
                  icon = <CheckCircle2 className="w-4 h-4 text-[#22c55e]" />;
                } else if (status === "quarantined" || status === "blocked") {
                  borderStyle = "border-[#f59e0b]/50 bg-[#1f170a]";
                  icon = <ShieldAlert className="w-4 h-4 text-[#fbbf24]" />;
                } else if (status === "failed") {
                  borderStyle = "border-[#e61919] bg-[#1a0a0a]";
                  icon = <XCircle className="w-4 h-4 text-[#e61919]" />;
                } else if (status === "skipped") {
                  borderStyle = "border-white/10 bg-[#0e0e11]";
                  icon = <Clock className="w-4 h-4 text-[#71717a]" />;
                }

                return (
                  <div
                    key={s.id}
                    className={`p-3.5 border transition-all relative ${borderStyle}`}
                  >
                    <div className="flex items-start justify-between">
                      <div className="flex items-center gap-2">
                        {icon}
                        <span className="font-mono text-xs font-bold text-white tracking-wider">
                          STAGE {s.id}: {s.name.toUpperCase()}
                        </span>
                      </div>
                      <Badge status={status} size="sm">
                        {status}
                      </Badge>
                    </div>

                    <p className="mt-1 text-[11px] font-mono text-[#888891] leading-relaxed">
                      {s.desc}
                    </p>

                    {msg && (
                      <div className="mt-2 text-[10px] font-mono text-[#eaeaea] bg-black/40 p-1.5 border border-white/5 truncate">
                        &gt; {msg}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          </div>

          {/* Real-time Telemetry Terminal Logs */}
          <div className="tactical-panel">
            <div className="p-3 border-b border-white/[0.08] bg-[#08080a] flex items-center justify-between text-xs font-mono">
              <div className="flex items-center gap-2 text-[#a1a1aa]">
                <Terminal className="w-4 h-4 text-[#e61919]" />
                <span className="font-bold tracking-wider">LIVE TELEMETRY LOGS</span>
              </div>
              <span className="text-[10px] text-[#52525b]">
                {logs.length} LINES RECORDED
              </span>
            </div>

            <div className="p-4 bg-[#050505] font-mono text-[11px] leading-relaxed h-[240px] overflow-y-auto space-y-1 text-[#888891] selection:bg-[#e61919] selection:text-white">
              {logs.length === 0 ? (
                <div className="text-[#52525b] italic">
                  Telemetry terminal idle. Select a target plan and launch the pipeline to observe live events.
                </div>
              ) : (
                logs.map((line, idx) => (
                  <div key={idx} className="flex items-start gap-2">
                    <span className="text-[#52525b] select-none text-[10px] w-6">
                      {idx + 1}
                    </span>
                    <span
                      className={
                        line.includes("[FATAL]") || line.includes("[FAILED]")
                          ? "text-[#ff4d4d]"
                          : line.includes("[QUARANTINED]") || line.includes("[GUARDRAIL]")
                          ? "text-[#fbbf24]"
                          : line.includes("[SKIPPED]")
                          ? "text-[#a1a1aa]"
                          : line.includes("[COMPLETED]") || line.includes("[SUCCESS]")
                          ? "text-[#4ade80]"
                          : line.includes("[RUNNING]")
                          ? "text-[#60a5fa]"
                          : "text-[#eaeaea]"
                      }
                    >
                      {line}
                    </span>
                  </div>
                ))
              )}
              <div ref={terminalBottomRef} />
            </div>
          </div>

          {/* Results Summary Card if Complete or Quarantined */}
          {finalRecord && (
            <div
              className={`tactical-panel p-5 space-y-4 border-l-4 ${
                finalRecord.status === "QUARANTINED" || stageStatuses[5] === "quarantined"
                  ? "border-l-[#f59e0b] bg-[#1a1409]"
                  : finalRecord.status === "FAILED" || stageStatuses[5] === "failed"
                  ? "border-l-[#e61919] bg-[#1a0a0a]"
                  : "border-l-[#22c55e] bg-[#0b140e]"
              }`}
            >
              <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                <div className="flex items-center gap-2">
                  {finalRecord.status === "QUARANTINED" || stageStatuses[5] === "quarantined" ? (
                    <ShieldAlert className="w-5 h-5 text-[#fbbf24]" />
                  ) : finalRecord.status === "FAILED" || stageStatuses[5] === "failed" ? (
                    <XCircle className="w-5 h-5 text-[#e61919]" />
                  ) : (
                    <CheckCircle2 className="w-5 h-5 text-[#22c55e]" />
                  )}
                  <span className="font-mono text-sm font-bold text-white tracking-wider">
                    {finalRecord.status === "QUARANTINED" || stageStatuses[5] === "quarantined"
                      ? "DESTRUCTIVE DRIFT QUARANTINED — HUMAN REVIEW MANDATORY"
                      : finalRecord.status === "FAILED" || stageStatuses[5] === "failed"
                      ? "PIPELINE RECONCILIATION HALTED"
                      : "PIPELINE EXECUTION DEBRIEF COMPLETE"}
                  </span>
                </div>
                <div className="flex items-center gap-2">
                  <button
                    onClick={() => {
                      setIsRunning(false);
                      setCurrentStage(0);
                      setStageStatuses({
                        1: "pending",
                        2: "pending",
                        3: "pending",
                        4: "pending",
                        5: "pending",
                        6: "pending",
                      });
                      setStageMessages({});
                      setFinalRecord(null);
                      setLogs([]);
                    }}
                    className="px-3 py-1.5 bg-[#141414] hover:bg-[#1a1a1a] border border-white/10 text-xs font-mono text-[#a1a1aa] flex items-center gap-1.5 transition-colors"
                  >
                    <RotateCcw className="w-3.5 h-3.5" />
                    <span>RESET</span>
                  </button>
                  <Link
                    href={`/reports/${finalRecord.id}`}
                    className={`px-3 py-1.5 font-mono text-xs font-bold tracking-wider flex items-center gap-1.5 transition-colors ${
                      finalRecord.status === "QUARANTINED" || stageStatuses[5] === "quarantined"
                        ? "bg-[#f59e0b] hover:bg-[#d97706] text-black"
                        : "bg-[#22c55e] hover:bg-[#16a34a] text-black"
                    }`}
                  >
                    <span>
                      {finalRecord.status === "QUARANTINED" || stageStatuses[5] === "quarantined"
                        ? "INSPECT QUARANTINE DEBRIEF"
                        : "INSPECT FULL DEBRIEF"}
                    </span>
                    <ArrowRight className="w-3.5 h-3.5" />
                  </Link>
                </div>
              </div>

              {(finalRecord.status === "QUARANTINED" || stageStatuses[5] === "quarantined") && (
                <div className="p-3 bg-black/40 border border-[#f59e0b]/30 font-mono text-xs text-[#fcd34d] flex items-start gap-2">
                  <AlertTriangle className="w-4 h-4 text-[#f59e0b] shrink-0 mt-0.5" />
                  <div>
                    <span className="font-bold uppercase tracking-wider block">Safety Policy Active</span>
                    <span>
                      Automated PR creation was halted because this plan involves destructive deletion or replacement of cloud infrastructure. Review the diff in the debrief before applying any manual changes.
                    </span>
                  </div>
                </div>
              )}

              <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 font-mono text-xs">
                <div className="p-2.5 bg-black/40 border border-white/10">
                  <span className="text-[10px] text-[#71717a] block uppercase">STATUS</span>
                  <span
                    className={`font-bold ${
                      finalRecord.status === "QUARANTINED" || stageStatuses[5] === "quarantined"
                        ? "text-[#fbbf24]"
                        : "text-white"
                    }`}
                  >
                    {finalRecord.status === "QUEUED" && stageStatuses[5] === "quarantined"
                      ? "QUARANTINED"
                      : finalRecord.status}
                  </span>
                </div>
                <div className="p-2.5 bg-black/40 border border-white/10">
                  <span className="text-[10px] text-[#71717a] block uppercase">DRIFT FINGERPRINT</span>
                  <span className="text-white font-bold truncate block">
                    {finalRecord.drift_report?.fingerprint || "N/A"}
                  </span>
                </div>
                <div className="p-2.5 bg-black/40 border border-white/10">
                  <span className="text-[10px] text-[#71717a] block uppercase">PULL REQUEST</span>
                  {finalRecord.status === "QUARANTINED" || stageStatuses[5] === "quarantined" ? (
                    <span className="text-[#fbbf24] font-bold truncate block">
                      BLOCKED BY SAFETY POLICY
                    </span>
                  ) : finalRecord.status === "FAILED" ? (
                    <span className="text-[#ff4d4d] font-bold truncate block">
                      {finalRecord.error || "EXECUTION FAILED"}
                    </span>
                  ) : finalRecord.pr_result?.pr_url ? (
                    <a
                      href={finalRecord.pr_result.pr_url}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="text-[#3b82f6] hover:text-[#60a5fa] hover:underline font-bold flex items-center gap-1.5 mt-0.5"
                    >
                      <GitPullRequest className="w-3.5 h-3.5 shrink-0" />
                      <span className="truncate">
                        {finalRecord.pr_result.pr_number
                          ? `PR #${finalRecord.pr_result.pr_number}`
                          : finalRecord.pr_result.pr_url}
                      </span>
                      <span className="text-[10px] px-1.5 py-0.5 bg-[#3b82f6]/15 border border-[#3b82f6]/30 text-[#60a5fa] shrink-0">
                        {finalRecord.pr_result.action}
                      </span>
                      <ExternalLink className="w-3.5 h-3.5 shrink-0" />
                    </a>
                  ) : (
                    <span className="text-[#888891] font-bold truncate block">
                      {finalRecord.status === "NO_DRIFT" ? "NO PR NEEDED (NO DRIFT)" : "SIMULATED / DRY-RUN"}
                    </span>
                  )}
                </div>
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
