import { useState, type ReactNode } from "react";
import {
  Activity,
  AlertTriangle,
  ArrowUpCircle,
  Bell,
  Check,
  Compass,
  Copy,
  Edit2,
  FileArchive,
  FileText,
  FlaskConical,
  HardDriveDownload,
  LayoutGrid,
  Link2,
  Lock,
  LogOut,
  Power,
  Radio,
  RefreshCw,
  Search,
  Server,
  Settings2,
  Sliders,
  Wifi,
  WifiOff,
  X,
  Zap,
} from "lucide-react";
import { Modal } from "./Modal";
import { copyToClipboard } from "../utils/clipboard";
import { safeHttpUrl } from "../utils/url";
import type {
  AppVersionStatus,
  AuthStatus,
  NutServiceStatus,
  OrchestratorState,
  RepeaterLinkStatus,
  TelemetrySnapshot,
} from "../types";

export type NavTab =
  | "dashboard"
  | "repeaters"
  | "repeater_link"
  | "hosts"
  | "ip_checker"
  | "drills"
  | "clients"
  | "recorded_configs"
  | "integrations"
  | "nut"
  | "control"
  | "notifications"
  | "events";

interface LayoutProps {
  role?: "main" | "repeater";
  instanceName?: string;
  nutActive?: boolean;
  ipCheckerEnabled?: boolean;
  hostCount?: number;
  onRenameInstance?: (name: string) => Promise<void>;
  onOpenWizard?: () => void;
  onOpenBackupRestore?: () => void;
  onOpenSupportBundle?: () => void;
  authStatus?: AuthStatus | null;
  onUpdateAuthConfig?: (payload: {
    enabled: boolean;
    username: string;
    password?: string;
    current_password?: string;
  }) => Promise<void>;
  onLogout?: () => Promise<void>;
  activeTab: NavTab;
  onSelectTab: (tab: NavTab) => void;
  wsConnected: boolean;
  telemetry: TelemetrySnapshot;
  orchestrator: OrchestratorState;
  services: NutServiceStatus[];
  repeaterLink?: RepeaterLinkStatus | null;
  versionStatus: AppVersionStatus | null;
  checkingUpdates: boolean;
  onCheckUpdates: () => Promise<void>;
  children: ReactNode;
}

interface NavGroup {
  id: string;
  label: string;
  icon: typeof Activity;
  defaultTab: NavTab;
  tabs: { id: NavTab; label: string; icon: typeof Activity }[];
}

const MAIN_NAV_GROUPS: NavGroup[] = [
  {
    id: "overview",
    label: "Overview",
    icon: Activity,
    defaultTab: "dashboard",
    tabs: [{ id: "dashboard", label: "Overview", icon: Activity }],
  },
  {
    id: "ups_power",
    label: "UPS Setup & Control",
    icon: Settings2,
    defaultTab: "nut",
    tabs: [
      { id: "nut", label: "UPS Setup", icon: Settings2 },
      { id: "control", label: "UPS Control", icon: Sliders },
      { id: "repeaters", label: "Remote Nodes", icon: Radio },
    ],
  },
  {
    id: "hosts_recovery",
    label: "Hosts & Recovery",
    icon: Server,
    defaultTab: "hosts",
    tabs: [
      { id: "hosts", label: "Managed Hosts", icon: Server },
      { id: "clients", label: "Client Setup", icon: Link2 },
      { id: "drills", label: "Flow Drills", icon: FlaskConical },
    ],
  },
  {
    id: "integrations",
    label: "Integrations",
    icon: LayoutGrid,
    defaultTab: "integrations",
    tabs: [{ id: "integrations", label: "Integrations", icon: LayoutGrid }],
  },
  {
    id: "alerts",
    label: "Alerts",
    icon: Bell,
    defaultTab: "notifications",
    tabs: [{ id: "notifications", label: "Alerts", icon: Bell }],
  },
  {
    id: "events",
    label: "Activity Log",
    icon: FileText,
    defaultTab: "events",
    tabs: [{ id: "events", label: "Activity Log", icon: FileText }],
  },
];

const REPEATER_NAV_GROUPS: NavGroup[] = [
  {
    id: "repeater_link",
    label: "Main Link",
    icon: Radio,
    defaultTab: "repeater_link",
    tabs: [{ id: "repeater_link", label: "Main Link", icon: Radio }],
  },
  {
    id: "nut",
    label: "UPS Setup",
    icon: Settings2,
    defaultTab: "nut",
    tabs: [{ id: "nut", label: "UPS Setup", icon: Settings2 }],
  },
  {
    id: "events",
    label: "Local Logs",
    icon: FileText,
    defaultTab: "events",
    tabs: [{ id: "events", label: "Local Logs", icon: FileText }],
  },
];

export function Layout({
  role = "main",
  instanceName = "WebNUT",
  nutActive = true,
  ipCheckerEnabled = false,
  hostCount = 0,
  onRenameInstance,
  onOpenWizard,
  onOpenBackupRestore,
  onOpenSupportBundle,
  authStatus,
  onUpdateAuthConfig,
  onLogout,
  activeTab,
  onSelectTab,
  wsConnected,
  telemetry,
  orchestrator,
  services,
  repeaterLink,
  versionStatus,
  checkingUpdates,
  onCheckUpdates,
  children,
}: LayoutProps) {
  const baseGroups = role === "repeater" ? REPEATER_NAV_GROUPS : MAIN_NAV_GROUPS;
  const navGroups =
    role === "main" && ipCheckerEnabled && !nutActive
      ? baseGroups.map((g) =>
          g.id === "hosts_recovery"
            ? {
                ...g,
                tabs: [
                  ...g.tabs,
                  { id: "ip_checker" as NavTab, label: "IP Checker", icon: Search },
                ],
              }
            : g
        )
      : baseGroups;
  const activeGroup =
    navGroups.find((g) => g.tabs.some((t) => t.id === activeTab)) ?? navGroups[0];
  const [bannerDismissed, setBannerDismissed] = useState(false);
  const [copiedCmd, setCopiedCmd] = useState(false);
  const [copiedMigrationCmd, setCopiedMigrationCmd] = useState(false);
  const [renameModalOpen, setRenameModalOpen] = useState(false);
  const [renameDraft, setRenameDraft] = useState(instanceName);
  const [renaming, setRenaming] = useState(false);
  const [securityModalOpen, setSecurityModalOpen] = useState(false);
  const [secEnabled, setSecEnabled] = useState(false);
  const [secUsername, setSecUsername] = useState("admin");
  const [secPassword, setSecPassword] = useState("");
  const [secCurrentPassword, setSecCurrentPassword] = useState("");
  const [secError, setSecError] = useState<string | null>(null);
  const [savingSec, setSavingSec] = useState(false);

  const handleOpenSecurity = () => {
    setSecEnabled(Boolean(authStatus?.enabled));
    setSecUsername(authStatus?.username || "admin");
    setSecPassword("");
    setSecCurrentPassword("");
    setSecError(null);
    setSecurityModalOpen(true);
  };

  const handleSaveSecurity = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!onUpdateAuthConfig) return;
    setSavingSec(true);
    setSecError(null);
    try {
      await onUpdateAuthConfig({
        enabled: secEnabled,
        username: secUsername.trim() || "admin",
        password: secPassword,
        current_password: secCurrentPassword,
      });
      setSecurityModalOpen(false);
    } catch (err) {
      setSecError(err instanceof Error ? err.message : "Failed to save security settings");
    } finally {
      setSavingSec(false);
    }
  };

  const handleOpenRename = () => {
    setRenameDraft(instanceName || "WebNUT");
    setRenameModalOpen(true);
  };

  const handleSaveRename = async (e: React.FormEvent) => {
    e.preventDefault();
    const cleaned = renameDraft.trim();
    if (!cleaned || !onRenameInstance) return;
    setRenaming(true);
    try {
      await onRenameInstance(cleaned);
      setRenameModalOpen(false);
    } finally {
      setRenaming(false);
    }
  };

  const updateCmd =
    "curl -fsSL https://raw.githubusercontent.com/PiexlPuck/WEBNUT/main/scripts/install.sh | bash -s -- --update";
  const migrationCmd = "./scripts/install.sh --complete-migration";
  const copyUpdateCmd = async () => {
    const ok = await copyToClipboard(updateCmd);
    if (ok) {
      setCopiedCmd(true);
      window.setTimeout(() => setCopiedCmd(false), 2000);
    }
  };
  const copyMigrationCmd = async () => {
    const ok = await copyToClipboard(migrationCmd);
    if (ok) {
      setCopiedMigrationCmd(true);
      window.setTimeout(() => setCopiedMigrationCmd(false), 2000);
    }
  };
  const primaryUps = telemetry.ups_list[0];
  const upsStatus = !nutActive
    ? "NUT INACTIVE"
    : primaryUps?.status ?? (telemetry.connected ? "NO UPS" : "DISCONNECTED");
  const isOb = nutActive && upsStatus.includes("OB");
  const isOl = nutActive && upsStatus.includes("OL");

  const statusClasses = !nutActive
    ? "bg-rose-500/20 text-rose-200 border-rose-500/60"
    : !telemetry.connected
    ? "bg-slate-800 text-slate-300 border-slate-700"
    : isOb
    ? "bg-amber-500/15 text-amber-300 border-amber-500/40"
    : isOl
    ? "bg-emerald-500/15 text-emerald-300 border-emerald-500/40"
    : "bg-sky-500/15 text-sky-300 border-sky-500/40";

  return (
    <div className="min-h-screen bg-surface-950 text-slate-100 flex flex-col lg:flex-row">
      {/* Sidebar */}
      <aside className="w-full lg:w-64 lg:sticky lg:top-0 lg:h-screen bg-surface-900 border-b lg:border-b-0 lg:border-r border-slate-800/80 flex flex-col shrink-0">
        <div className="px-4 py-3.5 border-b border-slate-800/80 space-y-2">
          <div className="flex items-center gap-2.5 min-w-0">
            <div className="h-8 w-8 shrink-0 rounded-lg bg-indigo-500/20 border border-indigo-400/30 flex items-center justify-center text-indigo-400">
              <Zap className="h-4 w-4" />
            </div>
            <div className="flex items-center gap-1.5 min-w-0 flex-1">
              <h1
                title={instanceName || "WebNUT"}
                className="text-sm font-bold tracking-tight text-white leading-snug break-words"
              >
                {instanceName || "WebNUT"}
              </h1>
              {onRenameInstance && (
                <button
                  type="button"
                  onClick={handleOpenRename}
                  title="Rename this WebNUT instance"
                  className="p-0.5 rounded text-slate-500 hover:text-slate-200 hover:bg-surface-800 shrink-0"
                >
                  <Edit2 className="h-3 w-3" />
                </button>
              )}
              {role === "repeater" && (
                <span className="shrink-0 text-[10px] font-semibold uppercase tracking-wider px-1.5 py-0.5 rounded bg-sky-500/15 text-sky-300 border border-sky-500/30">
                  Repeater
                </span>
              )}
            </div>
          </div>
          <div className="flex items-center justify-between gap-2">
            <p className="text-[11px] text-slate-400 leading-tight">
              {role === "repeater" ? "Remote UPS Repeater Node" : "UPS & Power Orchestrator"}
            </p>
            <div className="flex items-center gap-1.5 shrink-0">
              <button
                onClick={() => {
                  setBannerDismissed(false);
                  void onCheckUpdates();
                }}
                disabled={checkingUpdates}
                title="Check for WebNUT updates"
                className="lg:hidden inline-flex items-center gap-1 px-2 py-0.5 rounded bg-surface-800 hover:bg-surface-700 border border-slate-700/80 text-[11px] text-slate-300 disabled:opacity-50"
              >
                <RefreshCw className={`h-3 w-3 ${checkingUpdates ? "animate-spin" : ""}`} />
                <span>v{versionStatus?.current_version ?? "3.1.0"}</span>
              </button>
              <span
                title={wsConnected ? "Live WebSocket Connected" : "Reconnecting..."}
                className={`inline-flex items-center gap-1 text-[11px] px-2 py-0.5 rounded-full border ${
                  wsConnected
                    ? "bg-emerald-500/10 text-emerald-400 border-emerald-500/30"
                    : "bg-rose-500/10 text-rose-400 border-rose-500/30"
                }`}
              >
                {wsConnected ? <Wifi className="h-3 w-3" /> : <WifiOff className="h-3 w-3" />}
                {wsConnected ? "Live" : "Off"}
              </span>
            </div>
          </div>
        </div>

        <nav className="p-3 flex lg:flex-col gap-1 overflow-x-auto lg:flex-1 lg:overflow-y-auto">
          {navGroups.map((group) => {
            const Icon = group.icon;
            const active = activeGroup.id === group.id;
            return (
              <button
                key={group.id}
                onClick={() => {
                  if (!group.tabs.some((t) => t.id === activeTab)) {
                    onSelectTab(group.defaultTab);
                  }
                }}
                className={`flex items-center justify-between gap-2.5 px-3.5 py-2.5 rounded-lg text-sm font-medium transition-colors whitespace-nowrap ${
                  active
                    ? "bg-indigo-600/20 text-indigo-300 border border-indigo-500/30"
                    : "text-slate-400 hover:text-slate-100 hover:bg-surface-800/70 border border-transparent"
                }`}
              >
                <span className="flex items-center gap-2.5">
                  <Icon className="h-4 w-4 shrink-0" />
                  <span>{group.label}</span>
                </span>
                {group.id === "hosts_recovery" && (
                  <span
                    title={`${hostCount} managed host${hostCount === 1 ? "" : "s"}`}
                    className={`text-[10px] font-mono px-1.5 py-0.5 rounded ${
                      active ? "bg-indigo-500/25 text-indigo-200" : "bg-surface-800 text-slate-500"
                    }`}
                  >
                    {hostCount}
                  </span>
                )}
              </button>
            );
          })}
        </nav>

        <div className="hidden lg:block mt-auto p-4 border-t border-slate-800/80 space-y-3 text-xs">
          <div className="flex items-center justify-between">
            <span className="text-slate-400">UPS Status</span>
            <span className={`px-2 py-0.5 rounded border font-mono font-semibold ${statusClasses}`}>
              {upsStatus}
            </span>
          </div>
          {role === "repeater" ? (
            <div className="flex items-center justify-between">
              <span className="text-slate-400">Main Link</span>
              <span
                className={`px-2 py-0.5 rounded border font-mono text-[11px] font-semibold ${
                  repeaterLink?.connected
                    ? "bg-emerald-500/15 text-emerald-300 border-emerald-500/40"
                    : repeaterLink?.paired
                    ? "bg-amber-500/15 text-amber-300 border-amber-500/40"
                    : "bg-slate-800 text-slate-300 border-slate-700"
                }`}
              >
                {repeaterLink?.connected
                  ? "CONNECTED"
                  : repeaterLink?.paired
                  ? "RECONNECTING"
                  : "UNPAIRED"}
              </span>
            </div>
          ) : (
            <div className="flex items-center justify-between">
              <span className="text-slate-400">Recovery State</span>
              <span className="font-mono text-slate-200">{orchestrator.state}</span>
            </div>
          )}
          <div className="pt-2 border-t border-slate-800/60 space-y-1.5">
            <div className="text-[11px] uppercase tracking-wider text-slate-500 font-semibold">
              NUT Daemons
            </div>
            {services.map((svc) => (
              <div key={svc.name} className="flex items-center justify-between">
                <span className="text-slate-400 font-mono">{svc.name}</span>
                <span
                  className={`inline-flex items-center gap-1 ${
                    svc.status === "running"
                      ? "text-emerald-400"
                      : svc.status === "error"
                      ? "text-rose-400"
                      : "text-slate-400"
                  }`}
                >
                  <Power className="h-3 w-3" />
                  {svc.status}
                </span>
              </div>
            ))}
          </div>

          <div className="pt-2 border-t border-slate-800/60 space-y-1.5">
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-1.5">
                <span className="text-slate-400 font-mono">
                  v{versionStatus?.current_version ?? "3.0.0"}
                </span>
                {versionStatus?.update_available && (
                  <span
                    title={`Update available: v${versionStatus.latest_version}`}
                    className="h-2 w-2 rounded-full bg-amber-400 animate-pulse"
                  />
                )}
              </div>
              <button
                onClick={() => {
                  setBannerDismissed(false);
                  void onCheckUpdates();
                }}
                disabled={checkingUpdates}
                title="Check for WebNUT updates"
                className="inline-flex items-center gap-1 px-2 py-1 rounded bg-surface-800 hover:bg-surface-700 border border-slate-700/80 text-[11px] text-slate-300 disabled:opacity-50"
              >
                <RefreshCw className={`h-3 w-3 ${checkingUpdates ? "animate-spin" : ""}`} />
                {checkingUpdates ? "Checking..." : "Update"}
              </button>
            </div>

            {checkingUpdates ? (
              <div className="text-[11px] text-indigo-300">Checking GitHub for updates...</div>
            ) : versionStatus?.last_error ? (
              <div
                title={versionStatus.last_error}
                className="text-[11px] text-rose-400 truncate"
              >
                Check failed: {versionStatus.last_error}
              </div>
            ) : versionStatus?.update_available && versionStatus.latest_version ? (
              <button
                onClick={() => setBannerDismissed(false)}
                className="text-[11px] text-amber-300 hover:text-amber-200 underline text-left"
              >
                v{versionStatus.latest_version} available — view update command
              </button>
            ) : versionStatus?.last_checked_at ? (
              <div className="text-[11px] text-emerald-400/90">
                Up to date • {new Date(versionStatus.last_checked_at).toLocaleTimeString()}
              </div>
            ) : null}

            {onOpenWizard && (
              <button
                type="button"
                onClick={onOpenWizard}
                className="w-full mt-1 inline-flex items-center justify-center gap-1.5 px-2.5 py-1.5 rounded-lg bg-surface-800 hover:bg-surface-700 border border-slate-700/80 text-[11px] font-medium text-slate-300"
              >
                <Compass className="h-3.5 w-3.5 text-indigo-400" />
                Setup Wizard
              </button>
            )}
            {onOpenBackupRestore && (
              <button
                type="button"
                onClick={onOpenBackupRestore}
                title="Back up or restore NUT configs & WebNUT settings as a .zip"
                className="w-full inline-flex items-center justify-center gap-1.5 px-2.5 py-1.5 rounded-lg bg-surface-800 hover:bg-surface-700 border border-slate-700/80 text-[11px] font-medium text-slate-300"
              >
                <HardDriveDownload className="h-3.5 w-3.5 text-emerald-400" />
                Backup &amp; Restore
              </button>
            )}
            {onOpenSupportBundle && (
              <button
                type="button"
                onClick={onOpenSupportBundle}
                title="Download sanitized logs, USB diagnostics & configs as a .zip"
                className="w-full inline-flex items-center justify-center gap-1.5 px-2.5 py-1.5 rounded-lg bg-surface-800 hover:bg-surface-700 border border-slate-700/80 text-[11px] font-medium text-slate-300"
              >
                <FileArchive className="h-3.5 w-3.5 text-sky-400" />
                Support Bundle
              </button>
            )}
            {onUpdateAuthConfig && (
              <div className="flex items-center gap-1.5">
                <button
                  type="button"
                  onClick={handleOpenSecurity}
                  title={
                    authStatus?.enabled
                      ? "Web UI login protection is enabled"
                      : "Web UI authentication is off — click to set a password"
                  }
                  className={`flex-1 inline-flex items-center justify-center gap-1.5 px-2.5 py-1.5 rounded-lg border text-[11px] font-medium ${
                    authStatus?.enabled
                      ? "bg-surface-800 hover:bg-surface-700 border-slate-700/80 text-slate-300"
                      : "bg-amber-500/10 hover:bg-amber-500/20 border-amber-500/40 text-amber-300"
                  }`}
                >
                  <Lock className={`h-3.5 w-3.5 ${authStatus?.enabled ? "text-emerald-400" : "text-amber-400"}`} />
                  {authStatus?.enabled ? "Login On" : "Web Auth Off"}
                </button>
                {authStatus?.enabled && onLogout && (
                  <button
                    type="button"
                    onClick={() => void onLogout()}
                    title="Sign out"
                    className="inline-flex items-center justify-center px-2 py-1.5 rounded-lg bg-surface-800 hover:bg-rose-500/20 border border-slate-700/80 text-[11px] text-slate-300 hover:text-rose-300"
                  >
                    <LogOut className="h-3.5 w-3.5" />
                  </button>
                )}
              </div>
            )}
          </div>
        </div>
      </aside>

      {/* Main Content */}
      <main className="flex-1 min-w-0 p-4 sm:p-6 lg:p-8 max-w-7xl w-full mx-auto">
        {!nutActive && (
          <div
            role="alert"
            className="mb-6 rounded-xl border border-rose-500/70 bg-rose-600/20 p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3 shadow-lg shadow-rose-950/30"
          >
            <div className="flex items-start gap-3">
              <AlertTriangle className="h-5 w-5 text-rose-400 shrink-0 mt-0.5" />
              <div className="text-xs space-y-1.5">
                <div className="text-sm font-bold text-rose-100">
                  NUT Is Currently Inactive (Migration Mode)
                </div>
                <p className="text-rose-200/90 leading-relaxed">
                  WebNUT is running without starting local NUT daemons or binding port 3493 so your
                  existing host NUT can remain active while you configure everything. Config edits
                  are saved to disk and will take effect after cutover.
                </p>
                <div className="flex flex-wrap items-center gap-2 text-rose-100 pt-0.5">
                  <span>When ready to remove host NUT &amp; activate WebNUT, run:</span>
                  <code className="select-all px-2 py-0.5 rounded bg-rose-950/80 border border-rose-500/50 font-mono text-[11px] text-rose-200">
                    {migrationCmd}
                  </code>
                  <button
                    type="button"
                    onClick={() => void copyMigrationCmd()}
                    className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-rose-500/30 hover:bg-rose-500/45 border border-rose-400/40 text-[11px] font-medium text-white"
                  >
                    {copiedMigrationCmd ? (
                      <Check className="h-3 w-3 text-emerald-300" />
                    ) : (
                      <Copy className="h-3 w-3" />
                    )}
                    {copiedMigrationCmd ? "Copied" : "Copy"}
                  </button>
                </div>
              </div>
            </div>
            {ipCheckerEnabled && (
              <button
                type="button"
                onClick={() => onSelectTab("ip_checker")}
                className="shrink-0 inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-rose-500/30 hover:bg-rose-500/45 border border-rose-400/50 text-xs font-semibold text-white self-start sm:self-center"
              >
                <Search className="h-3.5 w-3.5" />
                Active IP Checker
              </button>
            )}
          </div>
        )}
        {versionStatus?.update_available && !bannerDismissed && (
          <div className="mb-6 rounded-xl border border-indigo-500/40 bg-indigo-500/10 p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
            <div className="flex items-start gap-3">
              <ArrowUpCircle className="h-5 w-5 text-indigo-400 shrink-0 mt-0.5" />
              <div className="text-xs space-y-1">
                <div className="text-sm font-semibold text-white">
                  WEBNUT Update Available: v{versionStatus.latest_version}
                  <span className="ml-2 text-xs font-normal text-slate-400">
                    (running v{versionStatus.current_version})
                  </span>
                </div>
                <div className="flex flex-wrap items-center gap-2 text-slate-300">
                  <span>Run on host:</span>
                  <code className="select-all px-2 py-0.5 rounded bg-surface-950 border border-slate-700 font-mono text-[11px] text-indigo-300">
                    {updateCmd}
                  </code>
                  <button
                    onClick={() => void copyUpdateCmd()}
                    className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-surface-800 hover:bg-surface-700 text-[11px] text-slate-200"
                  >
                    {copiedCmd ? (
                      <Check className="h-3 w-3 text-emerald-400" />
                    ) : (
                      <Copy className="h-3 w-3" />
                    )}
                    {copiedCmd ? "Copied" : "Copy"}
                  </button>
                </div>
              </div>
            </div>
            <div className="flex items-center gap-2 shrink-0">
              {safeHttpUrl(versionStatus.release_url) && (
                <a
                  href={safeHttpUrl(versionStatus.release_url)!}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="px-3 py-1.5 rounded-lg bg-indigo-600 hover:bg-indigo-500 text-xs font-medium text-white"
                >
                  View on GitHub
                </a>
              )}
              <button
                onClick={() => setBannerDismissed(true)}
                className="p-1.5 rounded-lg text-slate-400 hover:text-white hover:bg-surface-800"
                title="Dismiss"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
          </div>
        )}
        {activeGroup.tabs.length > 1 && (
          <div className="mb-6 flex flex-wrap items-center gap-1.5 rounded-xl bg-surface-900/90 border border-slate-800 p-1.5">
            {activeGroup.tabs.map((tab) => {
              const SubIcon = tab.icon;
              const isSubActive = activeTab === tab.id;
              return (
                <button
                  key={tab.id}
                  type="button"
                  onClick={() => onSelectTab(tab.id)}
                  className={`inline-flex items-center gap-2 px-3.5 py-2 rounded-lg text-xs font-medium transition-colors ${
                    isSubActive
                      ? "bg-indigo-600 text-white shadow-sm"
                      : "text-slate-400 hover:text-white hover:bg-surface-800"
                  }`}
                >
                  <SubIcon className="h-3.5 w-3.5" />
                  <span>{tab.label}</span>
                </button>
              );
            })}
          </div>
        )}
        {children}
      </main>

      <Modal
        open={renameModalOpen}
        title="Rename WebNUT Instance"
        onClose={() => !renaming && setRenameModalOpen(false)}
        maxWidth="max-w-sm"
      >
        <form onSubmit={(e) => void handleSaveRename(e)} className="space-y-4">
          <div>
            <label className="block text-xs font-medium text-slate-300 mb-1.5">
              Instance Name
            </label>
            <input
              required
              maxLength={64}
              value={renameDraft}
              onChange={(e) => setRenameDraft(e.target.value)}
              placeholder="e.g., Home Rack WebNUT"
              className="w-full rounded-lg bg-surface-950 border border-slate-700 px-3 py-2 text-sm text-white"
            />
            <p className="text-[11px] text-slate-400 mt-1.5">
              Shown in the sidebar, browser tab title, Home Assistant, and Pushover notifications.
            </p>
          </div>
          <div className="flex justify-end gap-2 pt-2 border-t border-slate-800">
            <button
              type="button"
              onClick={() => setRenameModalOpen(false)}
              disabled={renaming}
              className="px-3.5 py-1.5 rounded-lg bg-surface-800 hover:bg-surface-700 text-xs font-medium text-slate-300"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={renaming || !renameDraft.trim()}
              className="px-4 py-1.5 rounded-lg bg-indigo-600 hover:bg-indigo-500 text-xs font-medium text-white disabled:opacity-50"
            >
              {renaming ? "Saving..." : "Save Name"}
            </button>
          </div>
        </form>
      </Modal>

      <Modal
        open={securityModalOpen}
        title="Web UI Authentication"
        onClose={() => !savingSec && setSecurityModalOpen(false)}
        maxWidth="max-w-sm"
      >
        <form onSubmit={(e) => void handleSaveSecurity(e)} className="space-y-4">
          <label className="flex items-center gap-2.5 text-xs text-slate-200 cursor-pointer">
            <input
              type="checkbox"
              checked={secEnabled}
              onChange={(e) => setSecEnabled(e.target.checked)}
              className="rounded border-slate-600 bg-surface-950 text-indigo-500"
            />
            Require username &amp; password to access WebNUT UI
          </label>
          <div>
            <label className="block text-xs font-medium text-slate-300 mb-1.5">Username</label>
            <input
              required
              maxLength={64}
              value={secUsername}
              onChange={(e) => setSecUsername(e.target.value)}
              className="w-full rounded-lg bg-surface-950 border border-slate-700 px-3 py-2 text-sm text-white"
            />
          </div>
          {authStatus?.enabled && (
            <div>
              <label className="block text-xs font-medium text-slate-300 mb-1.5">
                Current Password *
              </label>
              <input
                required
                type="password"
                value={secCurrentPassword}
                onChange={(e) => setSecCurrentPassword(e.target.value)}
                placeholder="Confirm your current password"
                className="w-full rounded-lg bg-surface-950 border border-slate-700 px-3 py-2 text-sm text-white"
              />
            </div>
          )}
          <div>
            <label className="block text-xs font-medium text-slate-300 mb-1.5">
              {authStatus?.enabled ? "New Password" : "Password"}{" "}
              {authStatus?.password_configured ? "(leave blank to keep existing)" : ""}
            </label>
            <input
              type="password"
              value={secPassword}
              onChange={(e) => setSecPassword(e.target.value)}
              placeholder={authStatus?.password_configured ? "••••••••" : "Enter password"}
              className="w-full rounded-lg bg-surface-950 border border-slate-700 px-3 py-2 text-sm text-white"
            />
          </div>
          {secError && (
            <div className="rounded-lg border border-rose-500/40 bg-rose-500/10 px-3 py-2 text-xs text-rose-300">
              {secError}
            </div>
          )}
          <div className="flex justify-end gap-2 pt-2 border-t border-slate-800">
            <button
              type="button"
              onClick={() => setSecurityModalOpen(false)}
              disabled={savingSec}
              className="px-3.5 py-1.5 rounded-lg bg-surface-800 hover:bg-surface-700 text-xs font-medium text-slate-300"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={savingSec}
              className="px-4 py-1.5 rounded-lg bg-indigo-600 hover:bg-indigo-500 text-xs font-medium text-white disabled:opacity-50"
            >
              {savingSec ? "Saving..." : "Save Security"}
            </button>
          </div>
        </form>
      </Modal>
    </div>
  );
}
