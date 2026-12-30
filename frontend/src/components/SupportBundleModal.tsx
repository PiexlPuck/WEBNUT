import { useEffect, useMemo, useState } from "react";
import {
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Download,
  FileArchive,
  Layers,
  ShieldCheck,
  Sliders,
  Zap,
} from "lucide-react";
import { api, ApiError } from "../api/client";
import { Modal } from "./Modal";
import type {
  SupportBundlePreset,
  SupportBundleSectionId,
  SupportBundleSectionInfo,
} from "../types";

interface SupportBundleModalProps {
  open: boolean;
  onClose: () => void;
}

const FALLBACK_SECTIONS: SupportBundleSectionInfo[] = [
  {
    id: "system_summary",
    label: "System, Telemetry & Daemon Summary",
    description:
      "WebNUT version, role, migration state, NUT daemon statuses, orchestrator state, and live UPS telemetry.",
    in_simple: true,
    in_full: true,
  },
  {
    id: "nut_configs",
    label: "Active NUT Config Files (/etc/nut)",
    description:
      "Sanitized nut.conf, ups.conf, upsd.conf, upsd.users, and upsmon.conf (passwords & SNMP secrets redacted).",
    in_simple: true,
    in_full: true,
  },
  {
    id: "usb_hardware_diag",
    label: "USB, Serial & Driver Diagnostics",
    description:
      "Live /dev/bus/usb tree & permissions, lsusb, serial TTY symlinks, nut-scanner output, /run/nut PIDs, and container capabilities.",
    in_simple: true,
    in_full: true,
  },
  {
    id: "event_logs",
    label: "Activity & Error Logs",
    description:
      "Recent WebNUT activity log entries (last 200 in Simple mode, up to 2,000 in Full System mode).",
    in_simple: true,
    in_full: true,
  },
  {
    id: "connected_clients",
    label: "WebNUT NUT Server & Connected Clients",
    description:
      "Port 3493 virtual/mirrored UPS stream counts and currently connected LAN NUT clients.",
    in_simple: false,
    in_full: true,
  },
  {
    id: "database_config",
    label: "Sanitized Database Configuration",
    description:
      "Managed Hosts, recovery policies, Remote Nodes, schedules, drill/self-test reports, alerts, and integration flags (secrets redacted).",
    in_simple: false,
    in_full: true,
  },
  {
    id: "network_and_processes",
    label: "Network, Ports, Supervisor & Environment",
    description:
      "Container OS info, non-secret WEBNUT_* env vars, ip addr/route, listening ports, disk usage, and supervisord status.",
    in_simple: false,
    in_full: true,
  },
  {
    id: "nut_backups",
    label: "NUT Config Backups & Migration Baseline",
    description:
      "Recent /etc/nut/.backups snapshots and pre-migration .host_nut_backup files (secrets redacted).",
    in_simple: false,
    in_full: true,
  },
];

function sameIdSet(a: SupportBundleSectionId[], b: SupportBundleSectionId[]): boolean {
  if (a.length !== b.length) return false;
  const setB = new Set(b);
  return a.every((item) => setB.has(item));
}

export function SupportBundleModal({ open, onClose }: SupportBundleModalProps) {
  const [sectionsMeta, setSectionsMeta] = useState<SupportBundleSectionInfo[]>(FALLBACK_SECTIONS);
  const [preset, setPreset] = useState<SupportBundlePreset>("simple");
  const [selectedIds, setSelectedIds] = useState<SupportBundleSectionId[]>(() =>
    FALLBACK_SECTIONS.filter((s) => s.in_simple).map((s) => s.id)
  );
  const [showAdvanced, setShowAdvanced] = useState(false);
  const [downloading, setDownloading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [downloadedFile, setDownloadedFile] = useState<string | null>(null);

  const simpleIds = useMemo(
    () => sectionsMeta.filter((s) => s.in_simple).map((s) => s.id),
    [sectionsMeta]
  );
  const fullIds = useMemo(
    () => sectionsMeta.filter((s) => s.in_full).map((s) => s.id),
    [sectionsMeta]
  );

  useEffect(() => {
    if (!open) return;
    setError(null);
    setDownloadedFile(null);
    void api
      .getSupportBundleOptions()
      .then((opts) => {
        if (opts.sections.length > 0) {
          setSectionsMeta(opts.sections);
          setSelectedIds((prev) => {
            if (preset === "simple") return opts.simple_sections;
            if (preset === "full") return opts.full_sections;
            return prev.length > 0 ? prev : opts.simple_sections;
          });
        }
      })
      .catch(() => {
        // Fallback metadata already populated
      });
  }, [open, preset]);

  const handleChoosePreset = (nextPreset: "simple" | "full") => {
    setPreset(nextPreset);
    setSelectedIds(nextPreset === "simple" ? simpleIds : fullIds);
    setDownloadedFile(null);
    setError(null);
  };

  const handleToggleSection = (id: SupportBundleSectionId) => {
    setDownloadedFile(null);
    setError(null);
    setSelectedIds((prev) => {
      const exists = prev.includes(id);
      const next = exists ? prev.filter((x) => x !== id) : [...prev, id];
      if (sameIdSet(next, simpleIds)) {
        setPreset("simple");
      } else if (sameIdSet(next, fullIds)) {
        setPreset("full");
      } else {
        setPreset("custom");
      }
      return next;
    });
  };

  const handleGenerate = async () => {
    if (selectedIds.length === 0) {
      setError("Select at least one diagnostic item to include in the support ZIP.");
      return;
    }
    setDownloading(true);
    setError(null);
    setDownloadedFile(null);
    try {
      const { blob, filename } = await api.downloadSupportBundle({
        preset,
        sections: preset === "custom" ? selectedIds : undefined,
      });
      const url = URL.createObjectURL(blob);
      const link = document.createElement("a");
      link.href = url;
      link.download = filename;
      document.body.appendChild(link);
      link.click();
      document.body.removeChild(link);
      window.setTimeout(() => URL.revokeObjectURL(url), 5000);
      setDownloadedFile(filename);
    } catch (err) {
      setError(
        err instanceof ApiError
          ? err.message
          : err instanceof Error
          ? err.message
          : "Failed to generate support bundle"
      );
    } finally {
      setDownloading(false);
    }
  };

  return (
    <Modal
      open={open}
      title="Create Support Diagnostic Bundle (.zip)"
      onClose={onClose}
      maxWidth="max-w-2xl"
    >
      <div className="space-y-4">
        <p className="text-xs text-slate-400 leading-relaxed">
          Package your WebNUT logs, USB/driver checks, and configuration into a single{" "}
          <code>.zip</code> file for troubleshooting or sharing in bug reports.
        </p>

        {/* 2 Primary Preset Cards: Simple (Default) vs Full System */}
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
          <button
            type="button"
            onClick={() => handleChoosePreset("simple")}
            className={`text-left rounded-xl border p-4 transition-colors ${
              preset === "simple"
                ? "border-indigo-500 bg-indigo-600/15 text-white"
                : "border-slate-800 bg-surface-950/70 text-slate-300 hover:border-slate-700"
            }`}
          >
            <div className="flex items-center justify-between gap-2">
              <span className="inline-flex items-center gap-2 text-xs font-semibold text-white">
                <Zap className="h-4 w-4 text-indigo-400 shrink-0" />
                Simple (Default)
              </span>
              <span className="text-[10px] font-mono px-2 py-0.5 rounded bg-indigo-500/20 text-indigo-300 border border-indigo-500/30">
                {simpleIds.length} items
              </span>
            </div>
            <p className="text-[11px] text-slate-400 mt-1.5 leading-relaxed">
              Fast &amp; compact: system summary, active <code>/etc/nut/*</code> configs, live
              USB/serial driver checks, and last 200 activity logs.
            </p>
          </button>

          <button
            type="button"
            onClick={() => handleChoosePreset("full")}
            className={`text-left rounded-xl border p-4 transition-colors ${
              preset === "full"
                ? "border-indigo-500 bg-indigo-600/15 text-white"
                : "border-slate-800 bg-surface-950/70 text-slate-300 hover:border-slate-700"
            }`}
          >
            <div className="flex items-center justify-between gap-2">
              <span className="inline-flex items-center gap-2 text-xs font-semibold text-white">
                <Layers className="h-4 w-4 text-sky-400 shrink-0" />
                Full System
              </span>
              <span className="text-[10px] font-mono px-2 py-0.5 rounded bg-sky-500/15 text-sky-300 border border-sky-500/30">
                {fullIds.length} items
              </span>
            </div>
            <p className="text-[11px] text-slate-400 mt-1.5 leading-relaxed">
              Complete system snapshot: everything in Simple plus sanitized DB configs, network &amp;
              ports, connected clients, backups, and up to 2,000 logs.
            </p>
          </button>
        </div>

        {preset === "custom" && (
          <div className="rounded-xl border border-amber-500/35 bg-amber-500/10 px-3.5 py-2 flex items-center justify-between text-xs text-amber-200">
            <span className="inline-flex items-center gap-1.5 font-medium">
              <Sliders className="h-3.5 w-3.5 text-amber-400" />
              Custom Selection ({selectedIds.length} of {sectionsMeta.length} sections selected)
            </span>
            <button
              type="button"
              onClick={() => handleChoosePreset("simple")}
              className="text-[11px] text-amber-300 hover:text-white underline"
            >
              Reset to Simple
            </button>
          </div>
        )}

        {/* Collapsible Advanced Menu */}
        <div className="rounded-xl border border-slate-800 bg-surface-950/60 overflow-hidden">
          <button
            type="button"
            onClick={() => setShowAdvanced((v) => !v)}
            className="w-full px-4 py-2.5 flex items-center justify-between text-left hover:bg-surface-900/70 transition-colors"
          >
            <span className="inline-flex items-center gap-2 text-xs font-medium text-slate-200">
              {showAdvanced ? (
                <ChevronDown className="h-3.5 w-3.5 text-indigo-400" />
              ) : (
                <ChevronRight className="h-3.5 w-3.5 text-indigo-400" />
              )}
              Advanced — Select Exactly What to Include
            </span>
            <span className="text-[11px] font-mono text-slate-400">
              {selectedIds.length}/{sectionsMeta.length} selected
            </span>
          </button>

          {showAdvanced && (
            <div className="px-4 pb-3.5 pt-2 border-t border-slate-800 space-y-2.5">
              <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-slate-400">
                <span>Check or uncheck individual diagnostic modules:</span>
                <div className="flex items-center gap-3">
                  <button
                    type="button"
                    onClick={() => handleChoosePreset("simple")}
                    className="text-indigo-300 hover:text-indigo-200 underline"
                  >
                    Simple defaults
                  </button>
                  <button
                    type="button"
                    onClick={() => handleChoosePreset("full")}
                    className="text-sky-300 hover:text-sky-200 underline"
                  >
                    Select all
                  </button>
                </div>
              </div>

              <div className="grid grid-cols-1 gap-2 max-h-64 overflow-y-auto pr-1">
                {sectionsMeta.map((sec) => {
                  const checked = selectedIds.includes(sec.id);
                  return (
                    <label
                      key={sec.id}
                      className={`flex items-start gap-2.5 rounded-lg border p-2.5 cursor-pointer transition-colors ${
                        checked
                          ? "border-indigo-500/40 bg-indigo-500/10"
                          : "border-slate-800 bg-surface-900/50 hover:border-slate-700"
                      }`}
                    >
                      <input
                        type="checkbox"
                        checked={checked}
                        onChange={() => handleToggleSection(sec.id)}
                        className="mt-0.5 rounded border-slate-600 bg-surface-950 text-indigo-500"
                      />
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-2 flex-wrap">
                          <span className="text-xs font-medium text-white">{sec.label}</span>
                          {sec.in_simple && (
                            <span className="text-[10px] px-1.5 py-0.5 rounded bg-slate-800 text-slate-300">
                              Simple
                            </span>
                          )}
                        </div>
                        <p className="text-[11px] text-slate-400 mt-0.5 leading-snug">
                          {sec.description}
                        </p>
                      </div>
                    </label>
                  );
                })}
              </div>
            </div>
          )}
        </div>

        {/* Secret Redaction Notice */}
        <div className="rounded-xl border border-emerald-500/25 bg-emerald-500/5 px-3.5 py-2.5 flex items-start gap-2.5 text-[11px] text-emerald-200/90">
          <ShieldCheck className="h-4 w-4 text-emerald-400 shrink-0 mt-0.5" />
          <span>
            <strong>Safe to share:</strong> All NUT passwords, SNMP communities/keys, SSH
            passwords &amp; private keys, webhook/Pushover tokens, API keys, and Web UI password
            hashes are automatically redacted before creating the ZIP.
          </span>
        </div>

        {error && (
          <div className="rounded-xl border border-rose-500/40 bg-rose-500/10 px-3.5 py-2.5 text-xs text-rose-300">
            {error}
          </div>
        )}

        {downloadedFile && (
          <div className="rounded-xl border border-emerald-500/40 bg-emerald-500/10 px-3.5 py-2.5 flex items-center gap-2 text-xs text-emerald-200">
            <CheckCircle2 className="h-4 w-4 text-emerald-400 shrink-0" />
            <span className="min-w-0">
              Downloaded <code className="font-mono break-all">{downloadedFile}</code>
            </span>
          </div>
        )}

        <div className="flex items-center justify-end gap-2 pt-3 border-t border-slate-800">
          <button
            type="button"
            onClick={onClose}
            className="px-4 py-2 rounded-lg bg-surface-800 hover:bg-surface-700 text-xs text-slate-300"
          >
            Close
          </button>
          <button
            type="button"
            onClick={() => void handleGenerate()}
            disabled={downloading || selectedIds.length === 0}
            className="inline-flex items-center gap-1.5 px-4 py-2 rounded-lg bg-indigo-600 hover:bg-indigo-500 text-xs font-semibold text-white disabled:opacity-50"
          >
            {downloading ? (
              <>
                <FileArchive className="h-3.5 w-3.5 animate-pulse" />
                Building ZIP...
              </>
            ) : (
              <>
                <Download className="h-3.5 w-3.5" />
                Generate &amp; Download ZIP
              </>
            )}
          </button>
        </div>
      </div>
    </Modal>
  );
}
