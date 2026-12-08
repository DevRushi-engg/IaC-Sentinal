"use client";

import React, { useState, useEffect } from "react";
import Link from "next/link";
import {
  ArrowRight,
  Clock,
  ExternalLink,
  Filter,
  GitPullRequest,
  Play,
  RefreshCw,
  Search,
  Trash2,
  X,
} from "lucide-react";
import { Badge } from "@/components/ui/Badge";
import { fetchReports, deleteReport } from "@/lib/api";
import { PipelineRunRecord } from "@/lib/types";

export default function ReportsListPage() {
  const [reports, setReports] = useState<PipelineRunRecord[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [filterRisk, setFilterRisk] = useState<string>("ALL");
  const [filterStatus, setFilterStatus] = useState<string>("ALL");
  const [searchQuery, setSearchQuery] = useState<string>("");
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);

  const loadReports = async () => {
    try {
      setLoading(true);
      setError(null);
      const data = await fetchReports();
      setReports(data);
    } catch (err: any) {
      setError(err?.message || "Failed to load audit archive.");
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    loadReports();
  }, []);

  const handleDelete = async (id: string) => {
    try {
      await deleteReport(id);
      setReports((prev) => prev.filter((r) => r.id !== id));
      setConfirmDeleteId(null);
    } catch (err: any) {
      setError(err?.message || `Failed to delete report ${id}`);
      setConfirmDeleteId(null);
    }
  };

  const filtered = reports.filter((r) => {
    const matchesRisk =
      filterRisk === "ALL" ||
      r.drift_report?.overall_risk === filterRisk;
    const matchesStatus =
      filterStatus === "ALL" || r.status === filterStatus;
    const matchesSearch =
      r.id.toLowerCase().includes(searchQuery.toLowerCase()) ||
      r.plan_name.toLowerCase().includes(searchQuery.toLowerCase()) ||
      (r.drift_report?.fingerprint || "").toLowerCase().includes(searchQuery.toLowerCase()) ||
      (r.proposal?.summary || "").toLowerCase().includes(searchQuery.toLowerCase());
    return matchesRisk && matchesStatus && matchesSearch;
  });

  return (
    <div className="flex-1 p-4 lg:p-8 max-w-[1600px] w-full mx-auto space-y-6">
      {/* Title */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 border-b border-white/[0.08] pb-4">
        <div>
          <div className="text-[10px] font-mono tracking-[0.2em] text-[#71717a] uppercase">
            AUDIT ARCHIVE // HISTORICAL TELEMETRY
          </div>
          <h1 className="text-xl lg:text-2xl font-mono font-bold tracking-tight text-white flex items-center gap-2 mt-1">
            <span className="w-2 h-5 bg-[#e61919]" />
            DRIFT DEBRIEFS & AUDIT RECORDS
          </h1>
        </div>

        <button
          onClick={loadReports}
          className="flex items-center gap-1.5 px-3 py-1.5 bg-[#141414] hover:bg-[#1a1a1a] border border-white/10 text-xs font-mono text-[#a1a1aa] hover:text-white transition-colors"
        >
          <RefreshCw className="w-3.5 h-3.5" />
          <span>REFRESH ARCHIVE</span>
        </button>
      </div>

      {error && (
        <div className="tactical-panel p-3 border-l-4 border-l-[#e61919] bg-[#1a0a0a] font-mono text-xs text-[#ff6666] flex items-center justify-between gap-3">
          <span>{error}</span>
          <button
            type="button"
            onClick={() => setError(null)}
            aria-label="Dismiss error"
            className="text-[#a1a1aa] hover:text-white"
          >
            <X className="w-4 h-4" />
          </button>
        </div>
      )}

      {/* Filter and Search Bar */}
      <div className="tactical-panel p-4 space-y-3">
        <div className="flex flex-col md:flex-row items-stretch md:items-center justify-between gap-4">
          <div className="flex items-center gap-2 flex-1 max-w-md bg-[#0a0a0a] border border-white/10 px-3 py-2 text-xs font-mono">
            <Search className="w-4 h-4 text-[#71717a] shrink-0" />
            <input
              type="text"
              aria-label="Search audit archive"
              placeholder="Search by Run ID, plan fixture, fingerprint, or resource..."
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              className="bg-transparent border-none outline-none text-white w-full placeholder:text-[#52525b]"
            />
            {searchQuery && (
              <button
                type="button"
                onClick={() => setSearchQuery("")}
                aria-label="Clear search query"
                className="text-[#71717a] hover:text-white"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-2 text-xs font-mono">
            <Filter className="w-3.5 h-3.5 text-[#71717a]" />
            <span className="text-[#71717a] uppercase text-[10px]">RISK:</span>
            {["ALL", "CRITICAL", "HIGH", "MEDIUM", "LOW"].map((level) => (
              <button
                key={level}
                type="button"
                onClick={() => setFilterRisk(level)}
                className={`px-2.5 py-1 text-[11px] border transition-colors ${
                  filterRisk === level
                    ? "bg-[#1f1f23] border-white/30 text-white font-bold"
                    : "bg-[#0d0d0f] border-white/5 text-[#888891] hover:text-white"
                }`}
              >
                {level}
              </button>
            ))}
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2 text-xs font-mono pt-2 border-t border-white/[0.06]">
          <span className="text-[#71717a] uppercase text-[10px]">STATUS:</span>
          {["ALL", "SUCCESS", "QUARANTINED", "FAILED", "NO_DRIFT"].map((st) => (
            <button
              key={st}
              type="button"
              onClick={() => setFilterStatus(st)}
              className={`px-2.5 py-1 text-[11px] border transition-colors ${
                filterStatus === st
                  ? "bg-[#1f1f23] border-white/30 text-white font-bold"
                  : "bg-[#0d0d0f] border-white/5 text-[#888891] hover:text-white"
              }`}
            >
              {st}
            </button>
          ))}
        </div>
      </div>

      {/* Reports List */}
      <div className="tactical-panel divide-y divide-white/[0.04]">
        {loading ? (
          <div className="p-8 text-center text-xs font-mono text-[#71717a]">
            Loading audit archive from telemetry store...
          </div>
        ) : reports.length === 0 ? (
          <div className="p-10 text-center font-mono text-xs space-y-3">
            <div className="text-white font-bold uppercase tracking-wider">
              DRIFT DEBRIEF ARCHIVE IS EMPTY
            </div>
            <p className="text-[#71717a] max-w-lg mx-auto leading-relaxed">
              No live or fixture reconciliation runs have been recorded yet. Launch a Live AWS Scan or run an offline Terraform fixture in the Pipeline Orchestrator to generate audit debriefs.
            </p>
            <div className="pt-2">
              <Link
                href="/pipeline"
                className="inline-flex items-center gap-2 px-4 py-2 bg-[#e61919] hover:bg-[#c91414] text-white font-bold text-xs tracking-wider uppercase transition-colors"
              >
                <Play className="w-3.5 h-3.5" />
                <span>GO TO PIPELINE RUNNER</span>
              </Link>
            </div>
          </div>
        ) : filtered.length === 0 ? (
          <div className="p-8 text-center text-xs font-mono text-[#71717a]">
            No drift reports match the current filter criteria.
          </div>
        ) : (
          filtered.map((r) => (
            <div
              key={r.id}
              className="p-5 hover:bg-white/[0.02] transition-colors flex flex-col lg:flex-row lg:items-center justify-between gap-4 text-xs font-mono"
            >
              <div className="space-y-2 flex-1">
                <div className="flex flex-wrap items-center gap-2.5">
                  <span className="font-bold text-white text-sm">{r.id}</span>
                  <span className="text-[#52525b]">/</span>
                  <span className="text-[#eaeaea] font-semibold">{r.plan_name}</span>
                  <Badge status={r.status}>{r.status}</Badge>
                  {r.drift_report && (
                    <Badge variant="risk" risk={r.drift_report.overall_risk}>
                      {r.drift_report.overall_risk}
                    </Badge>
                  )}
                  <span className="text-[10px] text-[#71717a] bg-white/5 px-2 py-0.5 border border-white/5">
                    PROVIDER: {r.llm_provider.toUpperCase()}
                  </span>
                </div>

                <p className="text-[#a1a1aa] text-xs leading-relaxed max-w-3xl">
                  {r.proposal?.summary ||
                    `Completed deterministic drift audit for ${r.plan_name}.`}
                </p>

                <div className="flex flex-wrap items-center gap-4 text-[11px] text-[#71717a]">
                  <span className="flex items-center gap-1.5">
                    <Clock className="w-3 h-3" />
                    {new Date(r.created_at).toLocaleString()}
                  </span>
                  <span>|</span>
                  <span>
                    FINGERPRINT:{" "}
                    <code className="text-white">
                      {r.drift_report?.fingerprint || "none"}
                    </code>
                  </span>
                  <span>|</span>
                  <span>
                    DRIFTED RESOURCES:{" "}
                    <strong className="text-white">
                      {r.drift_report?.total_resources_drifted || 0}
                    </strong>
                  </span>
                </div>
              </div>

              <div className="flex flex-wrap items-center gap-3 self-end lg:self-center">
                {r.pr_result?.pr_url && r.status !== "QUARANTINED" && (
                  <a
                    href={r.pr_result.pr_url}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="px-3 py-2 bg-[#0c1626] hover:bg-[#132238] border border-[#3b82f6]/40 text-[#60a5fa] font-mono text-xs font-semibold flex items-center gap-1.5 transition-colors"
                  >
                    <GitPullRequest className="w-3.5 h-3.5" />
                    <span>
                      {r.pr_result.pr_number
                        ? `PR #${r.pr_result.pr_number}`
                        : r.pr_result.action}
                    </span>
                    <ExternalLink className="w-3.5 h-3.5" />
                  </a>
                )}
                {confirmDeleteId === r.id ? (
                  <div className="flex items-center gap-1.5 border border-[#e61919]/50 bg-[#1a0a0a] px-2 py-1">
                    <span className="text-[10px] text-[#ff6666] mr-1">DELETE?</span>
                    <button
                      type="button"
                      onClick={() => handleDelete(r.id)}
                      className="px-2 py-0.5 bg-[#e61919] text-white text-[10px] font-bold hover:bg-[#c91414]"
                    >
                      YES
                    </button>
                    <button
                      type="button"
                      onClick={() => setConfirmDeleteId(null)}
                      className="px-2 py-0.5 bg-[#141414] text-[#a1a1aa] text-[10px] hover:text-white"
                    >
                      NO
                    </button>
                  </div>
                ) : (
                  <button
                    type="button"
                    onClick={() => setConfirmDeleteId(r.id)}
                    aria-label={`Delete report record ${r.id}`}
                    title="Delete record"
                    className="p-2 text-[#71717a] hover:text-[#e61919] hover:bg-white/5 transition-colors"
                  >
                    <Trash2 className="w-4 h-4" />
                  </button>
                )}
                <Link
                  href={`/reports/${r.id}`}
                  className="px-3.5 py-2 bg-[#1a1a1a] hover:bg-[#262626] border border-white/10 hover:border-white/20 text-white font-mono text-xs font-semibold tracking-wider flex items-center gap-2 transition-all"
                >
                  <span>INSPECT DEBRIEF</span>
                  <ArrowRight className="w-3.5 h-3.5" />
                </Link>
              </div>
            </div>
          ))
        )}
      </div>
    </div>
  );
}
