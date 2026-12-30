import { useEffect, useMemo, useRef, useState, type ChangeEvent, type DragEvent } from "react";
import {
  ArchiveRestore,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  FolderOpen,
  HardDriveDownload,
  Layers,
  RefreshCw,
  Server,
  ShieldAlert,
  Sliders,
  Upload,
} from "lucide-react";
import { api, ApiError } from "../api/client";
import { Modal } from "./Modal";
import type {
  BackupInspectResponse,
  BackupPreset,
  BackupRestoreResponse,
  BackupSectionId,
  BackupSectionInfo,
} from "../types";

interface BackupRestoreModalProps {
  open: boolean;
  initialTab?: "backup" | "restore";
  nutActive?: boolean;
  onClose: () => void;
  onRestored?: () => void;
}

const FALLBACK_SECTIONS: BackupSectionInfo[] = [
  {
    id: "nut_configs",
    label: "NUT Config Files (nut_configs/)",
    description:
      "Human-readable /etc/nut files (nut.conf, ups.conf, upsd.conf, upsd.users, upsmon.conf) stored in a viewable nut_configs/ folder inside the ZIP.",
    in_full: true,
    in_nut_only: true,
    in_webnut_only: false,
    contains_secrets: true,
  },
  {
    id: "system_and_orchestrator",
    label: "System & Orchestrator Settings",
    description:
      "Instance name, onboarding state, recovery orchestrator thresholds, and NUT connection mode.",
    in_full: true,
    in_nut_only: false,
    in_webnut_only: true,
    contains_secrets: true,
  },
  {
    id: "hosts_and_clients",
    label: "Managed Hosts & NUT Clients",
    description:
      "All managed hosts (including saved SSH credentials), NUT monitor accounts, and saved client configs.",
    in_full: true,
    in_nut_only: false,
    in_webnut_only: true,
    contains_secrets: true,
  },
  {
    id: "alerts_and_integrations",
    label: "Alerts & Integrations",
    description:
      "Notification providers (Pushover, Discord, Slack, ntfy, webhook), alert rules, and integration settings/API keys.",
    in_full: true,
    in_nut_only: false,
    in_webnut_only: true,
    contains_secrets: true,
  },
  {
    id: "schedules_and_repeaters",
    label: "Schedules & Remote Nodes",
    description:
      "UPS self-test schedules, flow drill schedules, paired remote repeater nodes, and repeater link settings.",
    in_full: true,
    in_nut_only: false,
    in_webnut_only: true,
    contains_secrets: true,
  },
  {
    id: "auth_and_ssh",
    label: "Web UI Login & Instance SSH Keypair",
    description:
      "Optional Web UI login configuration and WebNUT's Ed25519 SSH keypair (re-encrypted on restore).",
    in_full: true,
    in_nut_only: false,
    in_webnut_only: true,
    contains_secrets: true,
  },
  {
    id: "history_and_logs",
    label: "Activity Logs & Test Reports",
    description:
      "Activity log entries (latest 5,000), UPS self-test reports, and flow drill reports.",
    in_full: true,
    in_nut_only: false,
    in_webnut_only: false,
    contains_secrets: false,
  },
];

function sameIdSet(a: BackupSectionId[], b: BackupSectionId[]): boolean {
  if (a.length !== b.length) return false;
  const setB = new Set(b);
  return a.every((item) => setB.has(item));
}

export function BackupRestoreModal({
  open,
  initialTab = "backup",
  nutActive = true,
  onClose,
  onRestored,
}: BackupRestoreModalProps) {
  const [activeTab, setActiveTab] = useState<"backup" | "restore">(initialTab);

  // Backup tab state
  const [sectionsMeta, setSectionsMeta] = useState<BackupSectionInfo[]>(FALLBACK_SECTIONS);
  const [preset, setPreset] = useState<BackupPreset>("full");
  const [selectedIds, setSelectedIds] = useState<BackupSectionId[]>(() =>
    FALLBACK_SECTIONS.filter((s) => s.in_full).map((s) => s.id)
  );
  const [showCustomList, setShowCustomList] = useState(false);
  const [downloading, setDownloading] = useState(false);
  const [backupError, setBackupError] = useState<string | null>(null);
  const [downloadedFile, setDownloadedFile] = useState<string | null>(null);

  // Restore tab state
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const [dragActive, setDragActive] = useState(false);
  const [uploadFile, setUploadFile] = useState<File | null>(null);
  const [inspecting, setInspecting] = useState(false);
  const [inspectData, setInspectData] = useState<BackupInspectResponse | null>(null);
  const [restoreSelection, setRestoreSelection] = useState<BackupSectionId[]>([]);
  const [reloadNut, setReloadNut] = useState<boolean>(nutActive);
  const [confirmingRestore, setConfirmingRestore] = useState(false);
  const [restoring, setRestoring] = useState(false);
  const [restoreError, setRestoreError] = useState<string | null>(null);
  const [restoreResult, setRestoreResult] = useState<BackupRestoreResponse | null>(null);

  const fullIds = useMemo(
    () => sectionsMeta.filter((s) => s.in_full).map((s) => s.id),
    [sectionsMeta]
  );
  const nutOnlyIds = useMemo(
    () => sectionsMeta.filter((s) => s.in_nut_only).map((s) => s.id),
    [sectionsMeta]
  );
  const webnutOnlyIds = useMemo(
    () => sectionsMeta.filter((s) => s.in_webnut_only).map((s) => s.id),
    [sectionsMeta]
  );

  useEffect(() => {
    if (!open) return;
    setActiveTab(initialTab);
    setBackupError(null);
    setDownloadedFile(null);
    setRestoreError(null);
    setConfirmingRestore(false);
    setReloadNut(nutActive);
    void api
      .getBackupOptions()
      .then((res) => {
        if (res.sections.length > 0) {
          setSectionsMeta(res.sections);
          setSelectedIds((prev) =>
            prev.length > 0 ? prev : res.full_sections
          );
        }
      })
      .catch(() => {
        // Keep fallback metadata
      });
  }, [open, initialTab, nutActive]);

  const selectPreset = (next: BackupPreset) => {
    setPreset(next);
    setBackupError(null);
    setDownloadedFile(null);
    if (next === "full") {
      setSelectedIds(fullIds);
    } else if (next === "nut_only") {
      setSelectedIds(nutOnlyIds);
    } else if (next === "webnut_only") {
      setSelectedIds(webnutOnlyIds);
    } else {
      setShowCustomList(true);
    }
  };

  const toggleBackupSection = (id: BackupSectionId) => {
    setBackupError(null);
    setDownloadedFile(null);
    setSelectedIds((prev) => {
      const next = prev.includes(id) ? prev.filter((item) => item !== id) : [...prev, id];
      if (sameIdSet(next, fullIds)) {
        setPreset("full");
      } else if (sameIdSet(next, nutOnlyIds)) {
        setPreset("nut_only");
      } else if (sameIdSet(next, webnutOnlyIds)) {
        setPreset("webnut_only");
      } else {
        setPreset("custom");
      }
      return next;
    });
  };

  const handleDownloadBackup = async () => {
    if (selectedIds.length === 0) {
      setBackupError("Select at least one section to include in the backup.");
      return;
    }
    setDownloading(true);
    setBackupError(null);
    setDownloadedFile(null);
    try {
      const { blob, filename } = await api.downloadBackupZip({
        preset,
        sections: preset === "custom" ? selectedIds : [],
      });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = filename;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      setDownloadedFile(filename);
    } catch (err) {
      setBackupError(
        err instanceof ApiError ? err.message : "Failed to create backup archive."
      );
    } finally {
      setDownloading(false);
    }
  };

  const handlePickFile = async (file: File) => {
    setUploadFile(file);
    setInspectData(null);
    setRestoreResult(null);
    setRestoreError(null);
    setConfirmingRestore(false);
    setInspecting(true);
    try {
      const res = await api.inspectBackupZip(file);
      setInspectData(res);
      setRestoreSelection(res.sections.filter((s) => s.available).map((s) => s.id));
    } catch (err) {
      setRestoreError(
        err instanceof ApiError ? err.message : "Could not inspect backup ZIP archive."
      );
    } finally {
      setInspecting(false);
    }
  };

  const onFileInputChange = (e: ChangeEvent<HTMLInputElement>) => {
    const f = e.target.files?.[0];
    if (f) void handlePickFile(f);
    e.target.value = "";
  };

  const onDropFile = (e: DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    setDragActive(false);
    const f = e.dataTransfer.files?.[0];
    if (f) void handlePickFile(f);
  };

  const toggleRestoreSection = (id: BackupSectionId) => {
    setConfirmingRestore(false);
    setRestoreSelection((prev) =>
      prev.includes(id) ? prev.filter((item) => item !== id) : [...prev, id]
    );
  };

  const handleExecuteRestore = async () => {
    if (!uploadFile || restoreSelection.length === 0) return;
    setRestoring(true);
    setRestoreError(null);
    try {
      const res = await api.restoreBackupZip(uploadFile, restoreSelection, reloadNut);
      setRestoreResult(res);
      setConfirmingRestore(false);
      if (onRestored) onRestored();
    } catch (err) {
      setRestoreError(
        err instanceof ApiError ? err.message : "Failed to restore backup archive."
      );
      setConfirmingRestore(false);
    } finally {
      setRestoring(false);
    }
  };

  const authSelectedForRestore = restoreSelection.includes("auth_and_ssh");
  const nutSelectedForRestore = restoreSelection.includes("nut_configs");

  return (
    <Modal
      open={open}
      onClose={onClose}
      title="Backup & Restore"
      maxWidth="max-w-2xl"
    >
      <div className="space-y-5">
        {/* Top Mode Tabs */}
        <div className="grid grid-cols-2 gap-1.5 p-1 rounded-xl bg-surface-950 border border-slate-800">
          <button
            type="button"
            onClick={() => setActiveTab("backup")}
            className={`inline-flex items-center justify-center gap-2 px-3 py-2 rounded-lg text-xs font-semibold transition-colors ${
              activeTab === "backup"
                ? "bg-indigo-600 text-white shadow-sm"
                : "text-slate-400 hover:text-slate-200 hover:bg-surface-900"
            }`}
          >
            <HardDriveDownload className="h-4 w-4 shrink-0" />
            Create Backup (.zip)
          </button>
          <button
            type="button"
            onClick={() => setActiveTab("restore")}
            className={`inline-flex items-center justify-center gap-2 px-3 py-2 rounded-lg text-xs font-semibold transition-colors ${
              activeTab === "restore"
                ? "bg-indigo-600 text-white shadow-sm"
                : "text-slate-400 hover:text-slate-200 hover:bg-surface-900"
            }`}
          >
            <ArchiveRestore className="h-4 w-4 shrink-0" />
            Restore Backup
          </button>
        </div>

        {/* === CREATE BACKUP TAB === */}
        {activeTab === "backup" && (
          <div className="space-y-4">
            {/* Security notice */}
            <div className="rounded-xl border border-amber-500/30 bg-amber-500/10 p-3 flex items-start gap-2.5">
              <ShieldAlert className="h-4 w-4 text-amber-400 shrink-0 mt-0.5" />
              <div className="text-[11px] text-amber-100/90 leading-relaxed">
                <span className="font-semibold text-amber-200">Store backups privately:</span>{" "}
                To keep <code className="font-mono text-amber-200">nut_configs/</code> viewable and
                make restores complete, backup archives contain{" "}
                <span className="font-semibold">live passwords, SNMP secrets, and keys</span>. Use{" "}
                <span className="font-semibold">Support Bundle</span> when sharing diagnostics
                publicly.
              </div>
            </div>

            {/* 4 Preset Cards */}
            <div className="space-y-2">
              <div className="text-xs font-semibold text-slate-300">What would you like to back up?</div>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                <button
                  type="button"
                  onClick={() => selectPreset("full")}
                  className={`text-left p-3.5 rounded-xl border transition-colors ${
                    preset === "full"
                      ? "bg-indigo-600/15 border-indigo-500/70 ring-1 ring-indigo-500/30"
                      : "bg-surface-950 border-slate-800 hover:border-slate-700"
                  }`}
                >
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex items-center gap-2 text-xs font-semibold text-white">
                      <Layers className="h-4 w-4 text-indigo-400" />
                      Full System
                    </div>
                    <span className="text-[10px] px-1.5 py-0.5 rounded bg-indigo-500/20 text-indigo-300 font-medium">
                      Default
                    </span>
                  </div>
                  <p className="mt-1.5 text-[11px] text-slate-400 leading-relaxed">
                    Readable <code className="font-mono text-slate-300">nut_configs/</code> + all
                    WebNUT settings, hosts, alerts, schedules, SSH keypair &amp; history logs.
                  </p>
                </button>

                <button
                  type="button"
                  onClick={() => selectPreset("nut_only")}
                  className={`text-left p-3.5 rounded-xl border transition-colors ${
                    preset === "nut_only"
                      ? "bg-indigo-600/15 border-indigo-500/70 ring-1 ring-indigo-500/30"
                      : "bg-surface-950 border-slate-800 hover:border-slate-700"
                  }`}
                >
                  <div className="flex items-center gap-2 text-xs font-semibold text-white">
                    <FolderOpen className="h-4 w-4 text-sky-400" />
                    NUT Configs Only
                  </div>
                  <p className="mt-1.5 text-[11px] text-slate-400 leading-relaxed">
                    Only the <code className="font-mono text-slate-300">nut_configs/</code> folder
                    (<code className="font-mono text-slate-300">nut.conf</code>,{" "}
                    <code className="font-mono text-slate-300">ups.conf</code>,{" "}
                    <code className="font-mono text-slate-300">upsd.*</code>,{" "}
                    <code className="font-mono text-slate-300">upsmon.conf</code>).
                  </p>
                </button>

                <button
                  type="button"
                  onClick={() => selectPreset("webnut_only")}
                  className={`text-left p-3.5 rounded-xl border transition-colors ${
                    preset === "webnut_only"
                      ? "bg-indigo-600/15 border-indigo-500/70 ring-1 ring-indigo-500/30"
                      : "bg-surface-950 border-slate-800 hover:border-slate-700"
                  }`}
                >
                  <div className="flex items-center gap-2 text-xs font-semibold text-white">
                    <Server className="h-4 w-4 text-emerald-400" />
                    WebNUT Config Only
                  </div>
                  <p className="mt-1.5 text-[11px] text-slate-400 leading-relaxed">
                    Hosts, client configs, alert providers, integrations, schedules, repeaters, and
                    auth/SSH keypair (excludes <code className="font-mono text-slate-300">/etc/nut</code>{" "}
                    &amp; logs).
                  </p>
                </button>

                <button
                  type="button"
                  onClick={() => selectPreset("custom")}
                  className={`text-left p-3.5 rounded-xl border transition-colors ${
                    preset === "custom"
                      ? "bg-indigo-600/15 border-indigo-500/70 ring-1 ring-indigo-500/30"
                      : "bg-surface-950 border-slate-800 hover:border-slate-700"
                  }`}
                >
                  <div className="flex items-center gap-2 text-xs font-semibold text-white">
                    <Sliders className="h-4 w-4 text-amber-400" />
                    Custom Selection
                  </div>
                  <p className="mt-1.5 text-[11px] text-slate-400 leading-relaxed">
                    Pick exactly which NUT and WebNUT configuration sections to include inside the
                    backup ZIP.
                  </p>
                </button>
              </div>
            </div>

            {/* Expandable Section Breakdown / Custom Checklist */}
            <div className="rounded-xl border border-slate-800 bg-surface-950/60 overflow-hidden">
              <button
                type="button"
                onClick={() => setShowCustomList((v) => !v)}
                className="w-full px-3.5 py-2.5 flex items-center justify-between text-xs font-medium text-slate-200 hover:bg-surface-900/70"
              >
                <span className="inline-flex items-center gap-2">
                  {showCustomList ? (
                    <ChevronDown className="h-3.5 w-3.5 text-slate-400" />
                  ) : (
                    <ChevronRight className="h-3.5 w-3.5 text-slate-400" />
                  )}
                  Included Sections ({selectedIds.length} of {sectionsMeta.length})
                </span>
                <span className="text-[11px] text-slate-500">
                  {showCustomList ? "Hide checklist" : "Customize"}
                </span>
              </button>
              {showCustomList && (
                <div className="border-t border-slate-800 divide-y divide-slate-800/70">
                  {sectionsMeta.map((sec) => {
                    const checked = selectedIds.includes(sec.id);
                    return (
                      <label
                        key={sec.id}
                        className="flex items-start gap-3 px-3.5 py-2.5 cursor-pointer hover:bg-surface-900/50"
                      >
                        <input
                          type="checkbox"
                          checked={checked}
                          onChange={() => toggleBackupSection(sec.id)}
                          className="mt-0.5 rounded border-slate-600 bg-surface-900 text-indigo-500 focus:ring-indigo-500"
                        />
                        <div className="min-w-0 flex-1">
                          <div className="flex flex-wrap items-center gap-2 text-xs font-medium text-slate-200">
                            <span>{sec.label}</span>
                            {sec.id === "nut_configs" && (
                              <span className="text-[10px] px-1.5 py-0.5 rounded bg-sky-500/15 text-sky-300 font-mono">
                                nut_configs/
                              </span>
                            )}
                          </div>
                          <p className="text-[11px] text-slate-400 mt-0.5">{sec.description}</p>
                        </div>
                      </label>
                    );
                  })}
                </div>
              )}
            </div>

            {backupError && (
              <div className="rounded-lg border border-rose-500/40 bg-rose-500/10 px-3 py-2 text-xs text-rose-200">
                {backupError}
              </div>
            )}
            {downloadedFile && (
              <div className="rounded-lg border border-emerald-500/40 bg-emerald-500/10 px-3 py-2 text-xs text-emerald-200 flex items-center gap-2">
                <CheckCircle2 className="h-4 w-4 text-emerald-400 shrink-0" />
                <span className="min-w-0">
                  Downloaded <code className="font-mono break-all">{downloadedFile}</code>
                </span>
              </div>
            )}

            <div className="flex items-center justify-end gap-2 pt-2 border-t border-slate-800">
              <button
                type="button"
                onClick={onClose}
                className="px-3.5 py-2 rounded-lg text-xs font-medium text-slate-300 hover:bg-surface-800"
              >
                Close
              </button>
              <button
                type="button"
                disabled={downloading || selectedIds.length === 0}
                onClick={() => void handleDownloadBackup()}
                className="inline-flex items-center gap-2 px-4 py-2 rounded-lg bg-indigo-600 hover:bg-indigo-500 disabled:opacity-50 text-xs font-semibold text-white"
              >
                <HardDriveDownload className="h-4 w-4" />
                {downloading ? "Creating Backup..." : "Download Backup (.zip)"}
              </button>
            </div>
          </div>
        )}

        {/* === RESTORE BACKUP TAB === */}
        {activeTab === "restore" && (
          <div className="space-y-4">
            {/* Upload Dropzone */}
            <div
              onDragOver={(e) => {
                e.preventDefault();
                setDragActive(true);
              }}
              onDragLeave={() => setDragActive(false)}
              onDrop={onDropFile}
              onClick={() => fileInputRef.current?.click()}
              className={`rounded-xl border-2 border-dashed p-5 text-center cursor-pointer transition-colors ${
                dragActive
                  ? "border-indigo-400 bg-indigo-500/10"
                  : "border-slate-700 hover:border-slate-600 bg-surface-950/60"
              }`}
            >
              <input
                ref={fileInputRef}
                type="file"
                accept=".zip,application/zip"
                className="hidden"
                onChange={onFileInputChange}
              />
              <Upload className="h-6 w-6 text-indigo-400 mx-auto mb-2" />
              <div className="text-xs font-semibold text-slate-200 break-all">
                {uploadFile ? uploadFile.name : "Drop a WebNUT backup .zip here, or click to browse"}
              </div>
              <div className="text-[11px] text-slate-400 mt-1">
                {inspecting
                  ? "Inspecting archive contents..."
                  : "Secrets are automatically re-encrypted for this server. Max 25 MB."}
              </div>
            </div>

            {restoreError && (
              <div className="rounded-lg border border-rose-500/40 bg-rose-500/10 px-3 py-2 text-xs text-rose-200">
                {restoreError}
              </div>
            )}

            {/* Inspection Summary & Selective Restore */}
            {inspectData && !restoreResult && (
              <div className="space-y-3.5">
                <div className="rounded-xl border border-slate-800 bg-surface-950 p-3.5 grid grid-cols-2 sm:grid-cols-4 gap-3 text-[11px]">
                  <div>
                    <div className="text-slate-500">Source Instance</div>
                    <div className="text-slate-200 font-semibold truncate">
                      {inspectData.instance_name || "Unknown"}
                    </div>
                  </div>
                  <div>
                    <div className="text-slate-500">Version</div>
                    <div className="text-slate-200 font-semibold">
                      {inspectData.webnut_version ? `v${inspectData.webnut_version}` : "Raw NUT"}
                    </div>
                  </div>
                  <div>
                    <div className="text-slate-500">Preset</div>
                    <div className="text-slate-200 font-semibold capitalize">
                      {inspectData.preset.replace("_", " ") || "Archive"}
                    </div>
                  </div>
                  <div>
                    <div className="text-slate-500">Created</div>
                    <div className="text-slate-200 font-semibold">
                      {inspectData.created_at
                        ? new Date(inspectData.created_at).toLocaleDateString()
                        : "—"}
                    </div>
                  </div>
                </div>

                {inspectData.warnings.length > 0 && (
                  <div className="rounded-lg border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-[11px] text-amber-200 space-y-1">
                    {inspectData.warnings.map((w, i) => (
                      <div key={i}>• {w}</div>
                    ))}
                  </div>
                )}

                <div className="rounded-xl border border-slate-800 bg-surface-950/60 overflow-hidden">
                  <div className="px-3.5 py-2 border-b border-slate-800 text-xs font-semibold text-slate-300">
                    Select sections to restore ({restoreSelection.length} selected)
                  </div>
                  <div className="divide-y divide-slate-800/70">
                    {inspectData.sections.map((sec) => {
                      const checked = restoreSelection.includes(sec.id);
                      return (
                        <label
                          key={sec.id}
                          className="flex items-start gap-3 px-3.5 py-2.5 cursor-pointer hover:bg-surface-900/50"
                        >
                          <input
                            type="checkbox"
                            checked={checked}
                            onChange={() => toggleRestoreSection(sec.id)}
                            className="mt-0.5 rounded border-slate-600 bg-surface-900 text-indigo-500 focus:ring-indigo-500"
                          />
                          <div className="min-w-0 flex-1">
                            <div className="text-xs font-medium text-slate-200">{sec.label}</div>
                            <div className="text-[11px] text-slate-400 mt-0.5">{sec.summary}</div>
                          </div>
                        </label>
                      );
                    })}
                  </div>
                </div>

                {nutSelectedForRestore && (
                  <label className="flex items-center gap-2.5 text-xs text-slate-300 cursor-pointer px-1">
                    <input
                      type="checkbox"
                      checked={reloadNut}
                      onChange={(e) => setReloadNut(e.target.checked)}
                      className="rounded border-slate-600 bg-surface-900 text-indigo-500 focus:ring-indigo-500"
                    />
                    <span>
                      Reload NUT daemons after restoring <code className="font-mono">nut_configs/</code>
                      {!nutActive && " (currently inactive in migration mode)"}
                    </span>
                  </label>
                )}

                {authSelectedForRestore && (
                  <div className="rounded-lg border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-[11px] text-amber-200">
                    Restoring <strong>Web UI Login &amp; Instance SSH Keypair</strong> will replace
                    your current login credentials and SSH keypair.
                  </div>
                )}

                {confirmingRestore && (
                  <div className="rounded-xl border border-rose-500/50 bg-rose-500/10 p-3 text-xs text-rose-100 space-y-2">
                    <div className="font-semibold">
                      Overwrite the {restoreSelection.length} selected section(s) with this backup?
                    </div>
                    <p className="text-[11px] text-rose-200/90">
                      Existing <code className="font-mono">/etc/nut</code> files are backed up to{" "}
                      <code className="font-mono">/etc/nut/.backups/</code> before being replaced.
                    </p>
                    <div className="flex items-center justify-end gap-2 pt-1">
                      <button
                        type="button"
                        onClick={() => setConfirmingRestore(false)}
                        className="px-3 py-1.5 rounded-lg bg-surface-800 hover:bg-surface-700 text-xs text-slate-200"
                      >
                        Cancel
                      </button>
                      <button
                        type="button"
                        disabled={restoring}
                        onClick={() => void handleExecuteRestore()}
                        className="px-3.5 py-1.5 rounded-lg bg-rose-600 hover:bg-rose-500 disabled:opacity-50 text-xs font-semibold text-white"
                      >
                        {restoring ? "Restoring..." : "Confirm & Restore"}
                      </button>
                    </div>
                  </div>
                )}

                {!confirmingRestore && (
                  <div className="flex items-center justify-end gap-2 pt-2 border-t border-slate-800">
                    <button
                      type="button"
                      onClick={onClose}
                      className="px-3.5 py-2 rounded-lg text-xs font-medium text-slate-300 hover:bg-surface-800"
                    >
                      Close
                    </button>
                    <button
                      type="button"
                      disabled={restoreSelection.length === 0 || restoring}
                      onClick={() => setConfirmingRestore(true)}
                      className="inline-flex items-center gap-2 px-4 py-2 rounded-lg bg-indigo-600 hover:bg-indigo-500 disabled:opacity-50 text-xs font-semibold text-white"
                    >
                      <ArchiveRestore className="h-4 w-4" />
                      Restore Selected Sections
                    </button>
                  </div>
                )}
              </div>
            )}

            {/* Restore Result */}
            {restoreResult && (
              <div className="space-y-3">
                <div className="rounded-xl border border-emerald-500/40 bg-emerald-500/10 p-4 space-y-2">
                  <div className="flex items-center gap-2 text-sm font-semibold text-emerald-200">
                    <CheckCircle2 className="h-5 w-5 text-emerald-400" />
                    Backup Restored Successfully
                  </div>
                  <div className="text-xs text-emerald-100/90 space-y-1">
                    {restoreResult.restored_sections.map((sid) => {
                      const humanLabel =
                        sectionsMeta.find((s) => s.id === sid)?.label ??
                        inspectData?.sections.find((s) => s.id === sid)?.label ??
                        sid;
                      return (
                        <div key={sid} className="flex items-center justify-between gap-2">
                          <span>{humanLabel}</span>
                          <span className="font-mono text-emerald-300 shrink-0">
                            {restoreResult.restored_counts[sid] ?? 0} item(s)
                          </span>
                        </div>
                      );
                    })}
                  </div>
                  {restoreResult.nut_reload_detail && (
                    <div className="text-[11px] text-slate-300 pt-1 border-t border-emerald-500/20">
                      NUT daemon status: {restoreResult.nut_reload_detail}
                    </div>
                  )}
                </div>

                {restoreResult.warnings.length > 0 && (
                  <div className="rounded-lg border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-[11px] text-amber-200 space-y-1">
                    {restoreResult.warnings.map((w, i) => (
                      <div key={i}>• {w}</div>
                    ))}
                  </div>
                )}

                <div className="flex items-center justify-end gap-2 pt-2 border-t border-slate-800">
                  <button
                    type="button"
                    onClick={onClose}
                    className="px-3.5 py-2 rounded-lg text-xs font-medium text-slate-300 hover:bg-surface-800"
                  >
                    Close
                  </button>
                  <button
                    type="button"
                    onClick={() => window.location.reload()}
                    className="inline-flex items-center gap-2 px-4 py-2 rounded-lg bg-indigo-600 hover:bg-indigo-500 text-xs font-semibold text-white"
                  >
                    <RefreshCw className="h-4 w-4" />
                    Refresh Web UI
                  </button>
                </div>
              </div>
            )}
          </div>
        )}
      </div>
    </Modal>
  );
}
