import { lazy, Suspense, useCallback, useEffect, useState } from "react";
import { api } from "./api/client";
import { BackupRestoreModal } from "./components/BackupRestoreModal";
import { ErrorBoundary } from "./components/ErrorBoundary";
import { Layout, type NavTab } from "./components/Layout";
import { LoginScreen } from "./components/LoginScreen";
import { StartupWizard } from "./components/StartupWizard";
import { SupportBundleModal } from "./components/SupportBundleModal";
import { useLiveTelemetry } from "./hooks/useLiveTelemetry";
import { DashboardPage } from "./pages/DashboardPage";
import type {
  AuthStatus,
  OnboardingStateUpdatePayload,
  RecordedClientConfigSummary,
} from "./types";

const DrillsPage = lazy(() =>
  import("./pages/DrillsPage").then((m) => ({ default: m.DrillsPage }))
);
const EventsPage = lazy(() =>
  import("./pages/EventsPage").then((m) => ({ default: m.EventsPage }))
);
const HostsPage = lazy(() =>
  import("./pages/HostsPage").then((m) => ({ default: m.HostsPage }))
);
const IntegrationsPage = lazy(() =>
  import("./pages/IntegrationsPage").then((m) => ({ default: m.IntegrationsPage }))
);
const IpCheckerPage = lazy(() =>
  import("./pages/IpCheckerPage").then((m) => ({ default: m.IpCheckerPage }))
);
const NotificationsPage = lazy(() =>
  import("./pages/NotificationsPage").then((m) => ({ default: m.NotificationsPage }))
);
const NutClientsPage = lazy(() =>
  import("./pages/NutClientsPage").then((m) => ({ default: m.NutClientsPage }))
);
const NutConfigPage = lazy(() =>
  import("./pages/NutConfigPage").then((m) => ({ default: m.NutConfigPage }))
);
const RepeaterLinkPage = lazy(() =>
  import("./pages/RepeaterLinkPage").then((m) => ({ default: m.RepeaterLinkPage }))
);
const RepeatersPage = lazy(() =>
  import("./pages/RepeatersPage").then((m) => ({ default: m.RepeatersPage }))
);
const SystemSettingsPage = lazy(() =>
  import("./pages/SystemSettingsPage").then((m) => ({ default: m.SystemSettingsPage }))
);
const UpsControlPage = lazy(() =>
  import("./pages/UpsControlPage").then((m) => ({ default: m.UpsControlPage }))
);

const REPEATER_ALLOWED_TABS: NavTab[] = ["repeater_link", "nut", "events", "settings"];
const ALL_VALID_TABS: NavTab[] = [
  "dashboard",
  "repeaters",
  "repeater_link",
  "hosts",
  "ip_checker",
  "drills",
  "clients",
  "recorded_configs",
  "integrations",
  "nut",
  "control",
  "notifications",
  "events",
  "settings",
];

function readTabFromHash(): NavTab {
  if (typeof window === "undefined") return "dashboard";
  const raw = window.location.hash.replace(/^#/, "").trim() as NavTab;
  return ALL_VALID_TABS.includes(raw) ? raw : "dashboard";
}

export function App() {
  const [authStatus, setAuthStatus] = useState<AuthStatus | null>(null);
  const [activeTab, setActiveTabState] = useState<NavTab>(() => readTabFromHash());

  const setActiveTab = useCallback((next: NavTab) => {
    setActiveTabState(next);
    if (typeof window !== "undefined") {
      const targetHash = `#${next}`;
      if (window.location.hash !== targetHash) {
        window.history.pushState(null, "", targetHash);
      }
    }
  }, []);

  useEffect(() => {
    const onHashChange = () => {
      setActiveTabState(readTabFromHash());
    };
    window.addEventListener("hashchange", onHashChange);
    window.addEventListener("popstate", onHashChange);
    return () => {
      window.removeEventListener("hashchange", onHashChange);
      window.removeEventListener("popstate", onHashChange);
    };
  }, []);
  const [clientSetupHostId, setClientSetupHostId] = useState<number | null>(null);
  const [prefillHost, setPrefillHost] = useState<{ name: string; ip_or_host: string } | null>(
    null
  );
  const [selectedRecordedConfig, setSelectedRecordedConfig] =
    useState<RecordedClientConfigSummary | null>(null);
  const [clientsSubTab, setClientsSubTab] = useState<"setup" | "saved">("setup");
  const [wizardOpen, setWizardOpen] = useState(false);
  const [wizardMinimized, setWizardMinimized] = useState(false);
  const [wizardAutoChecked, setWizardAutoChecked] = useState(false);
  const [backupModalOpen, setBackupModalOpen] = useState(false);
  const [backupModalTab, setBackupModalTab] = useState<"backup" | "restore">("backup");
  const [supportModalOpen, setSupportModalOpen] = useState(false);

  const openBackupRestore = useCallback((tab: "backup" | "restore" = "backup") => {
    setBackupModalTab(tab);
    setBackupModalOpen(true);
  }, []);

  useEffect(() => {
    void api
      .getAuthStatus()
      .then(setAuthStatus)
      .catch(() =>
        setAuthStatus({
          enabled: false,
          authenticated: true,
          username: "admin",
          password_configured: false,
        })
      );
  }, []);

  const appUnlocked = Boolean(authStatus && (!authStatus.enabled || authStatus.authenticated));
  const live = useLiveTelemetry(appUnlocked);

  const role = live.systemInfo?.role ?? "main";
  const nutActive = live.systemInfo?.nut_active ?? true;
  const ipCheckerAvailable = Boolean(live.systemInfo?.ip_checker_enabled) && !nutActive;
  const instanceName =
    live.systemInfo?.instance_name || live.onboarding?.instance_name || "WebNUT";

  useEffect(() => {
    if (role === "repeater" && !REPEATER_ALLOWED_TABS.includes(activeTab)) {
      setActiveTab("repeater_link");
    } else if (activeTab === "ip_checker" && live.systemInfo && !ipCheckerAvailable) {
      setActiveTab("hosts");
    }
  }, [role, activeTab, live.systemInfo, ipCheckerAvailable]);

  useEffect(() => {
    if (!wizardAutoChecked && live.onboarding && appUnlocked) {
      setWizardAutoChecked(true);
      if (!live.onboarding.completed && !live.onboarding.skipped) {
        setWizardMinimized(false);
        setWizardOpen(true);
      }
    }
  }, [wizardAutoChecked, live.onboarding, appUnlocked]);

  const clearPrefillHost = useCallback(() => setPrefillHost(null), []);

  if (authStatus === null) {
    return (
      <div className="min-h-[100dvh] bg-surface-950 text-slate-400 flex items-center justify-center text-sm">
        Loading WebNUT...
      </div>
    );
  }

  if (authStatus.enabled && !authStatus.authenticated) {
    return (
      <LoginScreen
        defaultUsername={authStatus.username}
        onAuthenticated={(next) => {
          setAuthStatus(next);
          setWizardAutoChecked(false);
        }}
      />
    );
  }

  const effectiveTab: NavTab =
    role === "repeater" && !REPEATER_ALLOWED_TABS.includes(activeTab)
      ? "repeater_link"
      : activeTab === "ip_checker" && !ipCheckerAvailable
      ? "hosts"
      : activeTab === "recorded_configs"
      ? "clients"
      : activeTab;

  const openNutClientSetup = (hostId: number) => {
    setClientSetupHostId(hostId);
    setClientsSubTab("setup");
    setActiveTab("clients");
  };

  const handleLoadRecordedConfig = (rec: RecordedClientConfigSummary) => {
    setSelectedRecordedConfig(rec);
    setClientsSubTab("setup");
    setActiveTab("clients");
  };

  const handleRenameInstance = async (name: string) => {
    await api.updateSystemIdentity(name);
    await live.refreshAll();
  };

  const handleUpdateOnboarding = async (payload: OnboardingStateUpdatePayload) => {
    await api.updateOnboardingState(payload);
    if (payload.completed || payload.skipped) {
      setWizardOpen(false);
      setWizardMinimized(false);
    }
    await live.refreshAll();
  };

  const handleOpenWizard = async () => {
    await api.resetOnboardingState();
    await live.refreshAll();
    setWizardMinimized(false);
    setWizardOpen(true);
  };

  const handleUpdateAuthConfig = async (payload: {
    enabled: boolean;
    username: string;
    password?: string;
    current_password?: string;
  }) => {
    const next = await api.updateAuthConfig(payload);
    setAuthStatus(next);
  };

  const handleLogout = async () => {
    const next = await api.logout();
    setAuthStatus(next);
  };

  return (
    <Layout
      role={role}
      instanceName={instanceName}
      nutActive={nutActive}
      ipCheckerEnabled={ipCheckerAvailable}
      hostCount={live.hosts.length}
      wizardMinimized={wizardOpen && wizardMinimized}
      onRenameInstance={handleRenameInstance}
      authStatus={authStatus}
      onLogout={handleLogout}
      activeTab={effectiveTab}
      onSelectTab={setActiveTab}
      wsConnected={live.wsConnected}
      telemetry={live.telemetry}
      orchestrator={live.orchestrator}
      services={live.services}
      repeaterLink={live.repeaterLink}
      versionStatus={live.versionStatus}
      checkingUpdates={live.checkingUpdates}
      onCheckUpdates={live.checkUpdatesNow}
    >
      <ErrorBoundary key={effectiveTab}>
        <Suspense
          fallback={
            <div className="p-8 text-center text-xs text-slate-400">Loading view...</div>
          }
        >
          {effectiveTab === "repeater_link" && (
            <RepeaterLinkPage
              linkStatus={live.repeaterLink}
              telemetry={live.telemetry}
              onRefresh={live.refreshAll}
              onNavigateUpsSetup={() => setActiveTab("nut")}
            />
          )}
          {effectiveTab === "dashboard" && (
            <DashboardPage
              telemetry={live.telemetry}
              hosts={live.hosts}
              orchestrator={live.orchestrator}
              recentEvents={live.recentEvents}
              onNavigateNut={() => setActiveTab("nut")}
              onNavigateHosts={() => setActiveTab("hosts")}
            />
          )}
          {effectiveTab === "repeaters" && (
            <RepeatersPage
              nodes={live.repeaterNodes}
              telemetry={live.telemetry}
              onRefresh={live.refreshAll}
            />
          )}
          {effectiveTab === "hosts" && (
            <HostsPage
              hosts={live.hosts}
              repeaterNodes={live.repeaterNodes}
              orchestrator={live.orchestrator}
              telemetry={live.telemetry}
              prefillHost={prefillHost}
              onClearPrefillHost={clearPrefillHost}
              onRefresh={live.refreshAll}
              onOpenNutClientSetup={openNutClientSetup}
              onOpenIpChecker={ipCheckerAvailable ? () => setActiveTab("ip_checker") : undefined}
              onOpenSettings={() => setActiveTab("settings")}
            />
          )}
          {effectiveTab === "ip_checker" && (
            <IpCheckerPage
              onAddAsHost={(draft) => {
                setPrefillHost(draft);
                setActiveTab("hosts");
              }}
            />
          )}
          {effectiveTab === "drills" && (
            <DrillsPage
              hosts={live.hosts}
              telemetry={live.telemetry}
              latestDrillUpdate={live.latestDrillUpdate}
              onRefresh={live.refreshAll}
            />
          )}
          {effectiveTab === "clients" && (
            <NutClientsPage
              hosts={live.hosts}
              telemetry={live.telemetry}
              preselectedHostId={clientSetupHostId}
              onClearPreselectedHost={() => setClientSetupHostId(null)}
              preselectedConfig={selectedRecordedConfig}
              onClearPreselectedConfig={() => setSelectedRecordedConfig(null)}
              subTab={clientsSubTab}
              onChangeSubTab={setClientsSubTab}
              onLoadRecordedConfig={handleLoadRecordedConfig}
            />
          )}
          {effectiveTab === "integrations" && (
            <IntegrationsPage
              instanceName={instanceName}
              telemetry={live.telemetry}
              hosts={live.hosts}
              orchestrator={live.orchestrator}
            />
          )}
          {effectiveTab === "nut" && (
            <NutConfigPage
              services={live.services}
              telemetry={live.telemetry}
              nutActive={nutActive}
              onRefresh={live.refreshAll}
              repeaterMode={role === "repeater"}
              onOpenSupportBundle={() => setSupportModalOpen(true)}
              onOpenSettings={() => setActiveTab("settings")}
            />
          )}
          {effectiveTab === "control" && (
            <UpsControlPage
              telemetry={live.telemetry}
              onRefresh={live.refreshAll}
            />
          )}
          {effectiveTab === "notifications" && <NotificationsPage />}
          {effectiveTab === "events" && (
            <EventsPage
              latestEventId={live.recentEvents[0]?.id ?? null}
              onOpenSupportBundle={() => setSupportModalOpen(true)}
            />
          )}
          {effectiveTab === "settings" && (
            <SystemSettingsPage
              role={role}
              instanceName={instanceName}
              nutActive={nutActive}
              telemetry={live.telemetry}
              versionStatus={live.versionStatus}
              checkingUpdates={live.checkingUpdates}
              authStatus={authStatus}
              onRenameInstance={handleRenameInstance}
              onCheckUpdates={live.checkUpdatesNow}
              onUpdateAuthConfig={handleUpdateAuthConfig}
              onLogout={handleLogout}
              onOpenBackupRestore={openBackupRestore}
              onOpenSupportBundle={() => setSupportModalOpen(true)}
              onOpenWizard={() => void handleOpenWizard()}
              onRefresh={live.refreshAll}
            />
          )}
        </Suspense>
      </ErrorBoundary>

      <BackupRestoreModal
        open={backupModalOpen}
        initialTab={backupModalTab}
        nutActive={nutActive}
        onClose={() => setBackupModalOpen(false)}
        onRestored={() => void live.refreshAll()}
      />

      <SupportBundleModal
        open={supportModalOpen}
        onClose={() => setSupportModalOpen(false)}
      />

      <StartupWizard
        open={wizardOpen}
        minimized={wizardMinimized}
        role={role}
        nutActive={nutActive}
        onboarding={live.onboarding}
        telemetry={live.telemetry}
        hostsCount={live.hosts.length}
        repeatersCount={live.repeaterNodes.length}
        onMinimize={setWizardMinimized}
        onNavigateTab={setActiveTab}
        onRenameInstance={handleRenameInstance}
        onUpdateOnboarding={handleUpdateOnboarding}
        onOpenBackupRestore={openBackupRestore}
        onOpenSupportBundle={() => {
          setWizardMinimized(true);
          setSupportModalOpen(true);
        }}
        onRefresh={live.refreshAll}
      />
    </Layout>
  );
}

export default App;
