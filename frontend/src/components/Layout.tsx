import { useEffect, useState, type ReactNode } from "react";
import {
  Activity,
  AlertTriangle,
  ArrowUpCircle,
  Bell,
  Check,
  Copy,
  Edit2,
  FileText,
  FlaskConical,
  LayoutGrid,
  Link2,
  LogOut,
  Menu,
  Power,
  Radio,
  RefreshCw,
  Search,
  Server,
  Settings,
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
  | "events"
  | "settings";

interface LayoutProps {
  role?: "main" | "repeater";
  instanceName?: string;
  nutActive?: boolean;
  ipCheckerEnabled?: boolean;
  hostCount?: number;
  wizardMinimized?: boolean;
  onRenameInstance?: (name: string) => Promise<void>;
  authStatus?: AuthStatus | null;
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
  {
    id: "settings",
    label: "System Settings",
    icon: Settings,
    defaultTab: "settings",
    tabs: [{ id: "settings", label: "System Settings", icon: Settings }],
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
  {
    id: "settings",
    label: "System Settings",
    icon: Settings,
    defaultTab: "settings",
    tabs: [{ id: "settings", label: "System Settings", icon: Settings }],
  },
];

export function Layout({
  role = "main",
  instanceName = "WebNUT",
  nutActive = true,
  ipCheckerEnabled = false,
  hostCount = 0,
  wizardMinimized = false,
  onRenameInstance,
  authStatus,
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

  const [mobileDrawerOpen, setMobileDrawerOpen] = useState(false);
  const [bannerDismissed, setBannerDismissed] = useState(false);
  const [copiedCmd, setCopiedCmd] = useState(false);
  const [copiedMigrationCmd, setCopiedMigrationCmd] = useState(false);
  const [renameModalOpen, setRenameModalOpen] = useState(false);
  const [renameDraft, setRenameDraft] = useState(instanceName);
  const [renaming, setRenaming] = useState(false);

  useEffect(() => {
    if (!mobileDrawerOpen) return;
    const prev = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setMobileDrawerOpen(false);
    };
    window.addEventListener("keydown", onKey);
    return () => {
      document.body.style.overflow = prev;
      window.removeEventListener("keydown", onKey);
    };
  }, [mobileDrawerOpen]);

  const handleOpenRename = () => {
    setMobileDrawerOpen(false);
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

  const currentVersionLabel = versionStatus?.current_version ?? "3.6.0";

  const renderSidebarFooter = (isMobileDrawer: boolean) => (
    <div className="mt-auto p-4 border-t border-slate-800/80 space-y-3 text-xs">
      <div className="flex items-center justify-between gap-2">
        <span className="text-slate-400">UPS Status</span>
        <span className={`px-2 py-0.5 rounded border font-mono font-semibold ${statusClasses}`}>
          {upsStatus}
        </span>
      </div>
      {role === "repeater" ? (
        <div className="flex items-center justify-between gap-2">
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
        <div className="flex items-center justify-between gap-2">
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
            <span className="text-slate-400 font-mono">v{currentVersionLabel}</span>
            {versionStatus?.update_available && (
              <span
                title={`Update available: v${versionStatus.latest_version}`}
                className="h-2 w-2 rounded-full bg-amber-400 animate-pulse"
              />
            )}
          </div>
          <button
            type="button"
            onClick={() => {
              setBannerDismissed(false);
              void onCheckUpdates();
            }}
            disabled={checkingUpdates}
            title="Check for WebNUT updates"
            className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded bg-surface-800 hover:bg-surface-700 border border-slate-700/80 text-[11px] text-slate-300 disabled:opacity-50"
          >
            <RefreshCw className={`h-3 w-3 ${checkingUpdates ? "animate-spin" : ""}`} />
            {checkingUpdates ? "Checking..." : "Update"}
          </button>
        </div>

        {checkingUpdates ? (
          <div className="text-[11px] text-indigo-300">Checking GitHub for updates...</div>
        ) : versionStatus?.last_error ? (
          <div title={versionStatus.last_error} className="text-[11px] text-rose-400 truncate">
            Check failed: {versionStatus.last_error}
          </div>
        ) : versionStatus?.update_available && versionStatus.latest_version ? (
          <button
            type="button"
            onClick={() => {
              setBannerDismissed(false);
              if (isMobileDrawer) setMobileDrawerOpen(false);
            }}
            className="text-[11px] text-amber-300 hover:text-amber-200 underline text-left"
          >
            v{versionStatus.latest_version} available — view update command
          </button>
        ) : versionStatus?.last_checked_at ? (
          <div className="text-[11px] text-emerald-400/90">
            Up to date • {new Date(versionStatus.last_checked_at).toLocaleTimeString()}
          </div>
        ) : null}

        {authStatus?.enabled && onLogout && (
          <button
            type="button"
            onClick={() => {
              if (isMobileDrawer) setMobileDrawerOpen(false);
              void onLogout();
            }}
            title="Sign out of WebNUT"
            className="w-full mt-1 inline-flex items-center justify-center gap-1.5 px-2.5 py-2 rounded-lg bg-surface-800 hover:bg-rose-500/20 border border-slate-700/80 text-xs font-medium text-slate-300 hover:text-rose-200"
          >
            <LogOut className="h-3.5 w-3.5" />
            Sign Out
          </button>
        )}
      </div>
    </div>
  );

  const renderNavItems = (closeDrawerOnSelect: boolean) =>
    navGroups.map((group) => {
      const Icon = group.icon;
      const active = activeGroup.id === group.id;
      return (
        <button
          key={group.id}
          type="button"
          onClick={() => {
            if (!group.tabs.some((t) => t.id === activeTab)) {
              onSelectTab(group.defaultTab);
            }
            if (closeDrawerOnSelect) {
              setMobileDrawerOpen(false);
            }
          }}
          className={`w-full flex items-center justify-between gap-2.5 px-3.5 py-2.5 rounded-lg text-sm font-medium transition-colors ${
            active
              ? "bg-indigo-600/20 text-indigo-300 border border-indigo-500/30"
              : "text-slate-400 hover:text-slate-100 hover:bg-surface-800/70 border border-transparent"
          }`}
        >
          <span className="flex items-center gap-2.5 min-w-0">
            <Icon className="h-4 w-4 shrink-0" />
            <span className="truncate">{group.label}</span>
          </span>
          {group.id === "hosts_recovery" && (
            <span
              title={`${hostCount} managed host${hostCount === 1 ? "" : "s"}`}
              className={`text-[10px] font-mono px-1.5 py-0.5 rounded shrink-0 ${
                active ? "bg-indigo-500/25 text-indigo-200" : "bg-surface-800 text-slate-500"
              }`}
            >
              {hostCount}
            </span>
          )}
        </button>
      );
    });

  return (
    <div className="min-h-[100dvh] bg-surface-950 text-slate-100 flex flex-col lg:flex-row">
      {/* Mobile Sticky Top Header (< 1024px) */}
      <header className="lg:hidden sticky top-0 z-30 bg-surface-900/95 backdrop-blur border-b border-slate-800/90 px-3 py-2.5 flex items-center justify-between gap-2">
        <div className="flex items-center gap-2 min-w-0 flex-1">
          <button
            type="button"
            onClick={() => setMobileDrawerOpen(true)}
            aria-label="Open navigation menu"
            className="relative p-2 rounded-lg bg-surface-800 hover:bg-surface-700 border border-slate-700/80 text-slate-200 shrink-0"
          >
            <Menu className="h-5 w-5" />
            {versionStatus?.update_available && (
              <span className="absolute -top-1 -right-1 h-2.5 w-2.5 rounded-full bg-amber-400 border border-surface-900" />
            )}
          </button>
          <div className="h-7 w-7 shrink-0 rounded-lg bg-indigo-500/20 border border-indigo-400/30 flex items-center justify-center text-indigo-400">
            <Zap className="h-3.5 w-3.5" />
          </div>
          <div className="min-w-0 flex-1">
            <div className="text-sm font-bold text-white truncate leading-tight">
              {instanceName || "WebNUT"}
            </div>
            <div className="text-[11px] text-indigo-300 truncate leading-tight">
              {activeGroup.label}
            </div>
          </div>
        </div>

        <div className="flex items-center gap-1.5 shrink-0">
          <span
            className={`px-2 py-0.5 rounded border font-mono text-[10px] font-semibold max-w-[115px] truncate ${statusClasses}`}
            title={`UPS Status: ${upsStatus}`}
          >
            {upsStatus}
          </span>
          <span
            title={wsConnected ? "Live WebSocket Connected" : "Reconnecting..."}
            className={`inline-flex items-center gap-1 text-[10px] px-2 py-0.5 rounded-full border ${
              wsConnected
                ? "bg-emerald-500/10 text-emerald-400 border-emerald-500/30"
                : "bg-rose-500/10 text-rose-400 border-rose-500/30"
            }`}
          >
            {wsConnected ? <Wifi className="h-3 w-3" /> : <WifiOff className="h-3 w-3" />}
            <span className="hidden xs:inline">{wsConnected ? "Live" : "Off"}</span>
          </span>
        </div>
      </header>

      {/* Mobile Slide-Over Navigation Drawer (< 1024px) */}
      {mobileDrawerOpen && (
        <div
          className="lg:hidden fixed inset-0 z-40 flex"
          role="dialog"
          aria-modal="true"
          aria-label="Navigation menu"
        >
          <div
            className="fixed inset-0 bg-black/70 backdrop-blur-sm"
            onClick={() => setMobileDrawerOpen(false)}
          />
          <div className="relative z-10 w-72 max-w-[85vw] h-[100dvh] bg-surface-900 border-r border-slate-800 flex flex-col shadow-2xl">
            <div className="px-4 py-3.5 border-b border-slate-800/80 flex items-center justify-between gap-2">
              <div className="flex items-center gap-2 min-w-0 flex-1">
                <div className="h-8 w-8 shrink-0 rounded-lg bg-indigo-500/20 border border-indigo-400/30 flex items-center justify-center text-indigo-400">
                  <Zap className="h-4 w-4" />
                </div>
                <div className="min-w-0 flex-1">
                  <div className="text-sm font-bold text-white truncate">
                    {instanceName || "WebNUT"}
                  </div>
                  <div className="text-[11px] text-slate-400 truncate">
                    {role === "repeater" ? "Remote Repeater Node" : "UPS & Power Orchestrator"}
                  </div>
                </div>
                {onRenameInstance && (
                  <button
                    type="button"
                    onClick={handleOpenRename}
                    aria-label="Rename this WebNUT instance"
                    className="p-2 rounded-lg text-slate-400 hover:text-white hover:bg-surface-800 shrink-0"
                  >
                    <Edit2 className="h-3.5 w-3.5" />
                  </button>
                )}
              </div>
              <button
                type="button"
                onClick={() => setMobileDrawerOpen(false)}
                aria-label="Close navigation menu"
                className="p-2 rounded-lg text-slate-400 hover:text-white hover:bg-surface-800 shrink-0"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            <nav className="p-3 flex flex-col gap-1 flex-1 overflow-y-auto">
              {renderNavItems(true)}
            </nav>

            {renderSidebarFooter(true)}
          </div>
        </div>
      )}

      {/* Desktop Sidebar (>= 1024px) */}
      <aside className="hidden lg:flex lg:w-64 lg:sticky lg:top-0 lg:h-screen bg-surface-900 border-r border-slate-800/80 flex-col shrink-0">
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
                  aria-label="Rename this WebNUT instance"
                  title="Rename this WebNUT instance"
                  className="p-1.5 rounded text-slate-500 hover:text-slate-200 hover:bg-surface-800 shrink-0"
                >
                  <Edit2 className="h-3.5 w-3.5" />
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
            <span
              title={wsConnected ? "Live WebSocket Connected" : "Reconnecting..."}
              className={`inline-flex items-center gap-1 text-[11px] px-2 py-0.5 rounded-full border shrink-0 ${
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

        <nav className="p-3 flex flex-col gap-1 flex-1 overflow-y-auto">
          {renderNavItems(false)}
        </nav>

        {renderSidebarFooter(false)}
      </aside>

      {/* Main Content */}
      <main
        className={`flex-1 min-w-0 p-3.5 sm:p-6 lg:p-8 max-w-7xl w-full mx-auto ${
          wizardMinimized ? "pb-28 sm:pb-24" : ""
        }`}
      >
        {!nutActive && (
          <div
            role="alert"
            className="mb-6 rounded-xl border border-rose-500/70 bg-rose-600/20 p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3 shadow-lg shadow-rose-950/30"
          >
            <div className="flex items-start gap-3 min-w-0">
              <AlertTriangle className="h-5 w-5 text-rose-400 shrink-0 mt-0.5" />
              <div className="text-xs space-y-1.5 min-w-0">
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
                  <code className="select-all break-all px-2 py-0.5 rounded bg-rose-950/80 border border-rose-500/50 font-mono text-[11px] text-rose-200">
                    {migrationCmd}
                  </code>
                  <button
                    type="button"
                    onClick={() => void copyMigrationCmd()}
                    className="inline-flex items-center gap-1 px-2 py-1 rounded bg-rose-500/30 hover:bg-rose-500/45 border border-rose-400/40 text-[11px] font-medium text-white"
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
            <div className="flex items-start gap-3 min-w-0">
              <ArrowUpCircle className="h-5 w-5 text-indigo-400 shrink-0 mt-0.5" />
              <div className="text-xs space-y-1 min-w-0">
                <div className="text-sm font-semibold text-white">
                  WEBNUT Update Available: v{versionStatus.latest_version}
                  <span className="ml-2 text-xs font-normal text-slate-400">
                    (running v{versionStatus.current_version})
                  </span>
                </div>
                <div className="flex flex-wrap items-center gap-2 text-slate-300">
                  <span>Run on host:</span>
                  <code className="select-all break-all px-2 py-0.5 rounded bg-surface-950 border border-slate-700 font-mono text-[11px] text-indigo-300">
                    {updateCmd}
                  </code>
                  <button
                    type="button"
                    onClick={() => void copyUpdateCmd()}
                    className="inline-flex items-center gap-1 px-2 py-1 rounded bg-surface-800 hover:bg-surface-700 text-[11px] text-slate-200"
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
                type="button"
                onClick={() => setBannerDismissed(true)}
                aria-label="Dismiss update banner"
                className="p-2 rounded-lg text-slate-400 hover:text-white hover:bg-surface-800"
                title="Dismiss"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
          </div>
        )}

        {activeGroup.tabs.length > 1 && (
          <div className="mb-5 sm:mb-6 flex flex-wrap items-center gap-1.5 rounded-xl bg-surface-900/90 border border-slate-800 p-1.5">
            {activeGroup.tabs.map((tab) => {
              const SubIcon = tab.icon;
              const isSubActive = activeTab === tab.id;
              return (
                <button
                  key={tab.id}
                  type="button"
                  onClick={() => onSelectTab(tab.id)}
                  className={`inline-flex items-center gap-2 px-3 py-2 rounded-lg text-xs font-medium transition-colors ${
                    isSubActive
                      ? "bg-indigo-600 text-white shadow-sm"
                      : "text-slate-400 hover:text-white hover:bg-surface-800"
                  }`}
                >
                  <SubIcon className="h-3.5 w-3.5 shrink-0" />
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
    </div>
  );
}
