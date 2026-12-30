import { useEffect, useState } from "react";
import {
  Activity,
  AlertTriangle,
  ArchiveRestore,
  ArrowLeft,
  ArrowRight,
  Bell,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Compass,
  ExternalLink,
  FileArchive,
  FlaskConical,
  HardDriveDownload,
  LayoutGrid,
  Link2,
  Lock,
  Radio,
  Send,
  Server,
  Settings,
  Settings2,
  ShieldAlert,
  Sliders,
  Sparkles,
  X,
} from "lucide-react";
import { api, ApiError } from "../api/client";
import { Modal } from "./Modal";
import type { NavTab } from "./Layout";
import type { OnboardingState, OrchestratorConfig, TelemetrySnapshot } from "../types";

interface StartupWizardProps {
  open: boolean;
  minimized: boolean;
  role: "main" | "repeater";
  nutActive: boolean;
  onboarding: OnboardingState | null;
  telemetry: TelemetrySnapshot;
  hostsCount: number;
  repeatersCount: number;
  onMinimize: (minimized: boolean) => void;
  onNavigateTab: (tab: NavTab) => void;
  onRenameInstance: (name: string) => Promise<void>;
  onUpdateOnboarding: (payload: {
    instance_name?: string;
    completed?: boolean;
    skipped?: boolean;
    last_step?: number;
  }) => Promise<void>;
  onOpenBackupRestore: (tab?: "backup" | "restore") => void;
  onOpenSupportBundle: () => void;
  onRefresh: () => Promise<void>;
}

interface WizardStepDef {
  id: string;
  title: string;
  subtitle: string;
  targetTab?: NavTab;
  targetLabel?: string;
}

const MAIN_STEPS: WizardStepDef[] = [
  {
    id: "welcome",
    title: "Welcome & Name This WebNUT",
    subtitle: "Give this WebNUT server a friendly name and review your initial setup checklist.",
  },
  {
    id: "ups",
    title: "UPS & NUT Hardware Setup",
    subtitle: "Detect your USB, Serial, or SNMP UPS or connect an existing NUT server.",
    targetTab: "nut",
    targetLabel: "Open UPS Setup",
  },
  {
    id: "global_settings",
    title: "Global Power & Recovery Settings",
    subtitle: "Choose how WebNUT reacts to outages, low-battery shutdowns, disconnects, and reboots.",
    targetTab: "settings",
    targetLabel: "Open System Settings",
  },
  {
    id: "repeaters",
    title: "Remote Nodes (Repeaters) — Optional",
    subtitle: "Join secondary Raspberry Pis or servers running WEBNUT_ROLE=repeater over a secure tunnel.",
    targetTab: "repeaters",
    targetLabel: "Open Remote Nodes",
  },
  {
    id: "hosts",
    title: "Managed Hosts & Client Setup",
    subtitle: "Register servers for graceful UPS shutdown streaming and Wake-on-LAN auto-recovery.",
    targetTab: "hosts",
    targetLabel: "Open Managed Hosts",
  },
  {
    id: "alerts",
    title: "Alerts & Update Notifications",
    subtitle: "Configure Pushover so WebNUT alerts you on outages, self-tests, flow drills, and new releases.",
    targetTab: "notifications",
    targetLabel: "Open Alerts Page",
  },
  {
    id: "finish",
    title: "System Settings, Security, Backups & Support",
    subtitle: "Understand warnings, protect WebNUT with login auth, create a backup, and locate Support Bundles.",
    targetTab: "settings",
    targetLabel: "Open System Settings",
  },
];

const MIGRATION_PHASE1_STEPS: WizardStepDef[] = [
  {
    id: "mig_welcome",
    title: "Staged Migration Mode (Phase 1)",
    subtitle: "Your existing host NUT stays active while you prepare and verify WebNUT safely.",
  },
  {
    id: "ups",
    title: "Review Imported NUT Configs",
    subtitle: "Inspect /etc/nut configs imported from your host and check migration precheck diffs.",
    targetTab: "nut",
    targetLabel: "Open UPS Setup",
  },
  {
    id: "global_settings",
    title: "Global Power & Recovery Rules",
    subtitle: "Confirm default wake battery, disconnect policy, and NUT server port before cutover.",
    targetTab: "settings",
    targetLabel: "Open System Settings",
  },
  {
    id: "hosts",
    title: "Managed Hosts, Alerts & Client Prep",
    subtitle: "Pre-stage your managed hosts and alerts now so everything works immediately after cutover.",
    targetTab: "hosts",
    targetLabel: "Open Managed Hosts",
  },
  {
    id: "mig_cutover",
    title: "Cutover Command & System Settings",
    subtitle: "When ready, complete Phase 2 cutover and know where backups, auth & Support Bundles live.",
    targetTab: "settings",
    targetLabel: "Open System Settings",
  },
];

const POST_MIGRATION_STEPS: WizardStepDef[] = [
  {
    id: "post_mig_ups",
    title: "Migration Active — Live UPS Check",
    subtitle: "WebNUT now owns your UPS and NUT port. Confirm live telemetry is streaming cleanly.",
    targetTab: "nut",
    targetLabel: "Open UPS Setup",
  },
  {
    id: "post_mig_hosts",
    title: "Verify Hosts, Clients & Flow Drill",
    subtitle: "Confirm managed hosts and NUT clients are connected, or run a safe Dry-Run Flow Drill.",
    targetTab: "hosts",
    targetLabel: "Open Managed Hosts",
  },
  {
    id: "finish",
    title: "System Settings, Security & First Backup",
    subtitle: "Lock down Web UI auth, create a post-migration backup .zip, and locate Support Bundles.",
    targetTab: "settings",
    targetLabel: "Open System Settings",
  },
];

const REPEATER_STEPS: WizardStepDef[] = [
  {
    id: "rep_welcome",
    title: "Welcome & Name This Repeater",
    subtitle: "Identify this Repeater node's Web UI and inspect local UPS forwarding status.",
  },
  {
    id: "rep_ups",
    title: "Local UPS Hardware Setup",
    subtitle: "Scan and configure the USB, Serial, or SNMP UPS connected directly to this machine.",
    targetTab: "nut",
    targetLabel: "Open UPS Setup",
  },
  {
    id: "rep_pair",
    title: "Pair with Main WebNUT",
    subtitle: "Enter your Main WebNUT URL and Join Token so telemetry & controls stream automatically.",
    targetTab: "repeater_link",
    targetLabel: "Open Main Link",
  },
];

export function StartupWizard({
  open,
  minimized,
  role,
  nutActive,
  onboarding,
  telemetry,
  hostsCount,
  repeatersCount,
  onMinimize,
  onNavigateTab,
  onRenameInstance,
  onUpdateOnboarding,
  onOpenBackupRestore,
  onOpenSupportBundle,
  onRefresh,
}: StartupWizardProps) {
  const [forceFullGuide, setForceFullGuide] = useState(false);
  const isMigrationPhase1 = role === "main" && !nutActive;
  const isPostMigration =
    role === "main" && nutActive && Boolean(onboarding?.migrated_from_host_nut) && !forceFullGuide;
  const steps =
    role === "repeater"
      ? REPEATER_STEPS
      : isMigrationPhase1
      ? MIGRATION_PHASE1_STEPS
      : isPostMigration
      ? POST_MIGRATION_STEPS
      : MAIN_STEPS;
  const [stepIdx, setStepIdx] = useState(0);
  const [nameInput, setNameInput] = useState(onboarding?.instance_name || "WebNUT");
  const [savingName, setSavingName] = useState(false);

  // Global orchestrator defaults (Step 3 on Main)
  const [orchForm, setOrchForm] = useState<OrchestratorConfig>({
    monitored_ups: "",
    min_battery_charge: 25,
    stability_hold_sec: 60,
    host_poll_interval_sec: 30,
    ups_poll_interval_sec: 5,
    auto_recovery_enabled: true,
    recovery_trigger_mode: "always_on_ob",
    disconnect_policy: "keep_running",
    disconnect_grace_sec: 600,
    repeater_enabled: true,
    repeater_port: 3493,
    cold_start_boot_grace_sec: 30,
    cold_start_resume_recovery: true,
    cold_start_wake_always_wake: true,
  });
  const [orchLoaded, setOrchLoaded] = useState(false);
  const [orchDirty, setOrchDirty] = useState(false);
  const [orchSaving, setOrchSaving] = useState(false);
  const [orchFeedback, setOrchFeedback] = useState<{ ok: boolean; msg: string } | null>(null);
  const [showAdvancedOrch, setShowAdvancedOrch] = useState(false);

  // Inline Pushover quick config (Step 6 on Main)
  const [poForm, setPoForm] = useState({
    enabled: false,
    user_key: "",
    api_token: "",
  });
  const [poSaving, setPoSaving] = useState(false);
  const [poFeedback, setPoFeedback] = useState<{ ok: boolean; msg: string } | null>(null);
  const [busyAction, setBusyAction] = useState(false);

  useEffect(() => {
    if (!open) return;
    setNameInput(onboarding?.instance_name || "WebNUT");
    const savedIdx = onboarding?.last_step ?? 0;
    if (savedIdx >= 0 && savedIdx < steps.length) {
      setStepIdx(savedIdx);
    } else {
      setStepIdx(0);
    }
  }, [open, onboarding?.instance_name, onboarding?.last_step, steps.length]);

  useEffect(() => {
    if (!open) {
      setOrchLoaded(false);
      setOrchDirty(false);
      setOrchFeedback(null);
      return;
    }
    if (role !== "main" || orchLoaded) return;
    void (async () => {
      try {
        const [poRes, orchRes] = await Promise.all([
          api.getNotificationSettings(),
          api.getOrchestratorConfig(),
        ]);
        setPoForm({
          enabled: poRes.pushover.enabled,
          user_key: poRes.pushover.user_key,
          api_token: poRes.pushover.api_token,
        });
        setOrchForm(orchRes);
        setOrchLoaded(true);
      } catch {
        // ignore if unreachable
      }
    })();
  }, [open, role, orchLoaded]);

  useEffect(() => {
    if (stepIdx >= steps.length) {
      setStepIdx(Math.max(0, steps.length - 1));
    }
  }, [stepIdx, steps.length]);

  if (!open) {
    return null;
  }

  const currentStep = steps[Math.min(stepIdx, steps.length - 1)] ?? steps[0];
  const isFirst = stepIdx === 0;
  const isLast = stepIdx === steps.length - 1;

  const persistNameIfChanged = async () => {
    const trimmed = nameInput.trim();
    if (trimmed && trimmed !== (onboarding?.instance_name || "WebNUT")) {
      setSavingName(true);
      try {
        await onRenameInstance(trimmed);
      } finally {
        setSavingName(false);
      }
    }
  };

  const updateOrch = <K extends keyof OrchestratorConfig>(
    key: K,
    val: OrchestratorConfig[K]
  ) => {
    setOrchDirty(true);
    setOrchForm((prev) => ({ ...prev, [key]: val }));
  };

  const saveGlobalSettings = async (silentIfClean = false) => {
    if (silentIfClean && !orchDirty) return;
    setOrchSaving(true);
    setOrchFeedback(null);
    try {
      const updated = await api.updateOrchestratorConfig(orchForm);
      setOrchForm(updated);
      setOrchDirty(false);
      setOrchFeedback({ ok: true, msg: "Global power & recovery defaults saved." });
      await onRefresh();
    } catch (err) {
      setOrchFeedback({
        ok: false,
        msg: err instanceof ApiError ? err.message : "Failed to save global settings",
      });
    } finally {
      setOrchSaving(false);
    }
  };

  const goToStep = async (nextIdx: number) => {
    const clamped = Math.max(0, Math.min(steps.length - 1, nextIdx));
    if (stepIdx === 0) {
      await persistNameIfChanged();
    }
    if (currentStep.id === "global_settings") {
      await saveGlobalSettings(true);
    }
    setStepIdx(clamped);
    void onUpdateOnboarding({ last_step: clamped });
  };

  const handleOpenTargetPage = async (tab: NavTab) => {
    if (stepIdx === 0) {
      await persistNameIfChanged();
    }
    if (currentStep.id === "global_settings") {
      await saveGlobalSettings(true);
    }
    onNavigateTab(tab);
    onMinimize(true);
  };

  const handleSkip = async () => {
    setBusyAction(true);
    try {
      await onUpdateOnboarding({ skipped: true, last_step: stepIdx });
    } finally {
      setBusyAction(false);
    }
  };

  const handleFinish = async () => {
    setBusyAction(true);
    try {
      await persistNameIfChanged();
      if (currentStep.id === "global_settings") {
        await saveGlobalSettings(true);
      }
      await onUpdateOnboarding({
        completed: true,
        skipped: false,
        last_step: steps.length - 1,
      });
      onNavigateTab(role === "repeater" ? "repeater_link" : "dashboard");
    } finally {
      setBusyAction(false);
    }
  };

  const handleSaveAndTestPushover = async () => {
    setPoSaving(true);
    setPoFeedback(null);
    try {
      const existing = await api.getNotificationSettings();
      await api.updatePushover({
        enabled: true,
        user_key: poForm.user_key.trim(),
        api_token: poForm.api_token.trim(),
        device: existing.pushover.device,
        sound: existing.pushover.sound,
        emergency_retry_sec: existing.pushover.emergency_retry_sec,
        emergency_expire_sec: existing.pushover.emergency_expire_sec,
      });
      await api.sendTestNotification(0);
      setPoForm((prev) => ({ ...prev, enabled: true }));
      setPoFeedback({ ok: true, msg: "Pushover saved and test notification delivered!" });
      await onRefresh();
    } catch (err) {
      setPoFeedback({
        ok: false,
        msg: err instanceof ApiError ? err.message : "Failed to send Pushover test",
      });
    } finally {
      setPoSaving(false);
    }
  };

  // Floating minimized guide bar while configuring an actual page
  if (minimized) {
    return (
      <div className="fixed bottom-3 left-3 right-3 sm:bottom-4 sm:left-auto sm:right-4 z-40 sm:max-w-md rounded-2xl border border-indigo-500/40 bg-surface-900/95 backdrop-blur shadow-2xl p-3.5 flex flex-wrap items-center justify-between gap-2.5">
        <div className="flex items-center gap-2.5 min-w-0">
          <Compass className="h-4 w-4 text-indigo-400 shrink-0" />
          <div className="text-xs min-w-0">
            <div className="font-semibold text-white truncate">
              Step {stepIdx + 1}/{steps.length}: {currentStep.title}
            </div>
            <div className="text-[11px] text-slate-400">Configure this page, then continue</div>
          </div>
        </div>
        <div className="flex items-center gap-1.5 shrink-0">
          <button
            type="button"
            onClick={() => onMinimize(false)}
            className="px-2.5 py-1 rounded-lg bg-surface-800 hover:bg-surface-700 border border-slate-700 text-[11px] font-medium text-slate-200"
          >
            Back to Wizard
          </button>
          {!isLast ? (
            <button
              type="button"
              onClick={() => {
                onMinimize(false);
                void goToStep(stepIdx + 1);
              }}
              className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-indigo-600 hover:bg-indigo-500 text-[11px] font-medium text-white"
            >
              Next
              <ArrowRight className="h-3 w-3" />
            </button>
          ) : (
            <button
              type="button"
              onClick={() => void handleFinish()}
              className="px-2.5 py-1 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-[11px] font-medium text-white"
            >
              Finish
            </button>
          )}
          <button
            type="button"
            onClick={() => void handleSkip()}
            disabled={busyAction}
            className="px-2 py-1 rounded-lg text-[11px] text-slate-400 hover:text-white"
            title="Skip setup wizard"
          >
            Skip
          </button>
        </div>
      </div>
    );
  }

  return (
    <Modal
      open={open}
      title={`${onboarding?.instance_name || "WebNUT"} Setup Wizard (${stepIdx + 1} of ${steps.length})`}
      onClose={() => void handleSkip()}
      maxWidth="max-w-2xl"
    >
      <div className="space-y-5">
        {/* Progress bar */}
        <div className="flex items-center gap-1.5">
          {steps.map((s, idx) => (
            <button
              key={s.id}
              type="button"
              onClick={() => void goToStep(idx)}
              title={s.title}
              className={`h-1.5 flex-1 rounded-full transition-colors ${
                idx < stepIdx
                  ? "bg-emerald-500"
                  : idx === stepIdx
                  ? "bg-indigo-500"
                  : "bg-slate-800 hover:bg-slate-700"
              }`}
            />
          ))}
        </div>

        {/* Step Heading */}
        <div className="flex items-start justify-between gap-3">
          <div className="space-y-1">
            <h3 className="text-base font-semibold text-white flex items-center gap-2">
              <Sparkles className="h-4 w-4 text-indigo-400" />
              {currentStep.title}
            </h3>
            <p className="text-xs text-slate-400">{currentStep.subtitle}</p>
            {isPostMigration && (
              <button
                type="button"
                onClick={() => {
                  setForceFullGuide(true);
                  setStepIdx(0);
                }}
                className="text-[11px] text-indigo-300 hover:text-indigo-200 underline pt-0.5"
              >
                Switch to full 7-step walkthrough
              </button>
            )}
          </div>
          <button
            type="button"
            onClick={() => void handleSkip()}
            disabled={busyAction}
            className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-surface-800 hover:bg-surface-700 border border-slate-700 text-xs text-slate-300 shrink-0"
          >
            <X className="h-3.5 w-3.5" />
            Skip Setup
          </button>
        </div>

        {/* Step Body */}
        {currentStep.id === "welcome" || currentStep.id === "rep_welcome" ? (
          <div className="space-y-4">
            <div className="rounded-xl border border-slate-800 bg-surface-950/70 p-4 space-y-2.5">
              <label className="block text-xs font-medium text-slate-200">
                WebNUT Instance Name
              </label>
              <div className="flex flex-col sm:flex-row gap-2">
                <input
                  value={nameInput}
                  onChange={(e) => setNameInput(e.target.value)}
                  maxLength={64}
                  placeholder="e.g., Home Rack WebNUT"
                  className="flex-1 rounded-lg bg-surface-900 border border-slate-700 px-3 py-2 text-sm text-white"
                />
                <button
                  type="button"
                  onClick={() => void persistNameIfChanged()}
                  disabled={savingName || !nameInput.trim()}
                  className="px-3.5 py-2 rounded-lg bg-surface-800 hover:bg-surface-700 border border-slate-700 text-xs font-medium text-slate-200 disabled:opacity-50"
                >
                  {savingName ? "Saving..." : "Save Name"}
                </button>
              </div>
              <p className="text-[11px] text-slate-400">
                Shown in the sidebar header, browser tab title, Home Assistant, and notification titles.
              </p>
            </div>

            {role === "main" ? (
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5 text-xs">
                {[
                  {
                    label: "UPS Configured / Connected",
                    done: Boolean(onboarding?.has_ups_configured || onboarding?.has_ups_polling),
                    detail: `${telemetry.ups_list.length} active stream(s)`,
                  },
                  {
                    label: "Managed Hosts Added",
                    done: Boolean(onboarding?.has_hosts),
                    detail: `${hostsCount} host(s)`,
                  },
                  {
                    label: "Pushover Alerts Ready",
                    done: Boolean(onboarding?.has_pushover),
                    detail: onboarding?.has_pushover ? "Enabled" : "Not configured",
                  },
                  {
                    label: "Remote Nodes (Repeaters)",
                    done: Boolean(onboarding?.has_repeaters),
                    detail: `${repeatersCount} node(s)`,
                  },
                ].map((item) => (
                  <div
                    key={item.label}
                    className="rounded-xl border border-slate-800 bg-surface-950/60 p-3 flex items-center justify-between gap-2"
                  >
                    <div>
                      <div className="font-medium text-white">{item.label}</div>
                      <div className="text-[11px] text-slate-400">{item.detail}</div>
                    </div>
                    <span
                      className={`px-2 py-0.5 rounded border text-[10px] font-semibold uppercase ${
                        item.done
                          ? "bg-emerald-500/15 text-emerald-300 border-emerald-500/40"
                          : "bg-slate-800 text-slate-400 border-slate-700"
                      }`}
                    >
                      {item.done ? "Ready" : "Pending"}
                    </span>
                  </div>
                ))}
              </div>
            ) : (
              <div className="rounded-xl border border-slate-800 bg-surface-950/60 p-4 text-xs text-slate-300 space-y-2">
                <div className="font-semibold text-white">Repeater Mode Overview</div>
                <p>
                  This container runs with <code>WEBNUT_ROLE=repeater</code>. Use{" "}
                  <strong>UPS Setup</strong> to detect attached UPSes, then use{" "}
                  <strong>Main Link</strong> to pair with your Main WebNUT server.
                </p>
              </div>
            )}

            {nutActive && (
              <div className="rounded-xl border border-indigo-500/35 bg-indigo-500/10 p-4 space-y-2.5 text-xs">
                <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                  <div className="space-y-0.5">
                    <div className="font-semibold text-white flex items-center gap-2">
                      <ArchiveRestore className="h-4 w-4 text-indigo-300" />
                      Have a WebNUT Backup File?
                    </div>
                    <p className="text-[11px] text-indigo-100/80 leading-relaxed">
                      If you are moving from another server or rebuilding an SD card, restore a{" "}
                      <code className="font-mono text-indigo-200">.zip</code> backup now to bring
                      back your NUT configs, hosts, alerts, and keys automatically.
                    </p>
                  </div>
                  <button
                    type="button"
                    onClick={() => {
                      onMinimize(true);
                      onOpenBackupRestore("restore");
                    }}
                    className="shrink-0 inline-flex items-center gap-1.5 px-3.5 py-2 rounded-lg bg-indigo-600 hover:bg-indigo-500 text-xs font-semibold text-white self-start sm:self-center"
                  >
                    <ArchiveRestore className="h-3.5 w-3.5" />
                    Restore Backup (.zip)
                  </button>
                </div>
                <div className="text-[11px] text-indigo-200/80 border-t border-indigo-500/20 pt-2">
                  <strong>Tip:</strong> Once WebNUT is fully set up, we recommend creating a{" "}
                  <strong>Full System Backup</strong> under{" "}
                  <strong>System Settings &rarr; Backup &amp; Restore</strong>.
                </div>
              </div>
            )}
          </div>
        ) : null}

        {currentStep.id === "mig_welcome" && (
          <div className="space-y-4 text-xs">
            <div className="rounded-xl border border-slate-800 bg-surface-950/70 p-4 space-y-2.5">
              <label className="block text-xs font-medium text-slate-200">
                WebNUT Instance Name
              </label>
              <div className="flex flex-col sm:flex-row gap-2">
                <input
                  value={nameInput}
                  onChange={(e) => setNameInput(e.target.value)}
                  maxLength={64}
                  placeholder="e.g., Home Rack WebNUT"
                  className="flex-1 rounded-lg bg-surface-900 border border-slate-700 px-3 py-2 text-sm text-white"
                />
                <button
                  type="button"
                  onClick={() => void persistNameIfChanged()}
                  disabled={savingName || !nameInput.trim()}
                  className="px-3.5 py-2 rounded-lg bg-surface-800 hover:bg-surface-700 border border-slate-700 text-xs font-medium text-slate-200 disabled:opacity-50"
                >
                  {savingName ? "Saving..." : "Save Name"}
                </button>
              </div>
            </div>

            <div className="rounded-xl border border-rose-500/50 bg-rose-500/10 p-4 space-y-2">
              <div className="font-semibold text-rose-200 flex items-center gap-2">
                <AlertTriangle className="h-4 w-4 text-rose-400" />
                What the Red &ldquo;Migration Mode&rdquo; Banner Means
              </div>
              <p className="text-rose-100/90 leading-relaxed">
                WebNUT detected an existing host NUT install and imported your configs safely with{" "}
                <code className="font-mono">WEBNUT_NUT_ACTIVE=false</code>. While this banner is
                shown, WebNUT does <strong>not</strong> start local NUT drivers or bind port 3493 so
                your host NUT stays running without conflicts until you cut over.
              </p>
            </div>
          </div>
        )}

        {currentStep.id === "post_mig_ups" && (
          <div className="rounded-xl border border-slate-800 bg-surface-950/70 p-4 space-y-3 text-xs">
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-2 text-sm font-medium text-white">
                <Settings2 className="h-4 w-4 text-emerald-400" />
                <span>Post-Migration UPS &amp; Driver Check</span>
              </div>
              <span
                className={`px-2 py-0.5 rounded border font-semibold ${
                  telemetry.ups_list.length > 0
                    ? "bg-emerald-500/15 text-emerald-300 border-emerald-500/40"
                    : "bg-amber-500/15 text-amber-300 border-amber-500/40"
                }`}
              >
                {telemetry.ups_list.length > 0
                  ? `${telemetry.ups_list.length} UPS Live`
                  : "Driver Not Polling Yet"}
              </span>
            </div>
            <p className="text-slate-400 leading-relaxed">
              Migration cutover is complete and WebNUT now manages NUT directly. Verify your UPS
              battery and status are streaming below. If a USB driver shows an error, open{" "}
              <strong>UPS Setup</strong> to inspect the passthrough hint or generate a{" "}
              <strong>Support Bundle</strong>.
            </p>
            <div className="flex flex-wrap gap-2">
              <button
                type="button"
                onClick={() => void handleOpenTargetPage("nut")}
                className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-lg bg-indigo-600 hover:bg-indigo-500 text-xs font-medium text-white"
              >
                <ExternalLink className="h-3.5 w-3.5" />
                Open UPS Setup
              </button>
              <button
                type="button"
                onClick={() => {
                  onMinimize(true);
                  onOpenSupportBundle();
                }}
                className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-lg bg-surface-800 hover:bg-surface-700 border border-slate-700 text-xs font-medium text-slate-200"
              >
                <FileArchive className="h-3.5 w-3.5 text-sky-400" />
                Support Bundle
              </button>
            </div>
          </div>
        )}

        {currentStep.id === "post_mig_hosts" && (
          <div className="rounded-xl border border-slate-800 bg-surface-950/70 p-4 space-y-3 text-xs">
            <p className="text-slate-300 leading-relaxed">
              Since you already configured hosts during Phase 1, double-check they show online and
              run a safe <strong>Dry-Run Flow Drill</strong> to confirm shutdown/wake readiness.
            </p>
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5">
              <button
                type="button"
                onClick={() => void handleOpenTargetPage("hosts")}
                className="text-left rounded-xl border border-slate-800 hover:border-indigo-500/40 bg-surface-900 p-3 space-y-1"
              >
                <div className="font-semibold text-white flex items-center gap-1.5">
                  <Server className="h-3.5 w-3.5 text-indigo-400" />
                  Managed Hosts ({hostsCount})
                </div>
                <div className="text-[11px] text-slate-400">Confirm online &amp; MAC status.</div>
              </button>
              <button
                type="button"
                onClick={() => void handleOpenTargetPage("clients")}
                className="text-left rounded-xl border border-slate-800 hover:border-indigo-500/40 bg-surface-900 p-3 space-y-1"
              >
                <div className="font-semibold text-white flex items-center gap-1.5">
                  <Link2 className="h-3.5 w-3.5 text-sky-400" />
                  Client Setup
                </div>
                <div className="text-[11px] text-slate-400">Verify port 3493 connections.</div>
              </button>
              <button
                type="button"
                onClick={() => void handleOpenTargetPage("drills")}
                className="text-left rounded-xl border border-slate-800 hover:border-indigo-500/40 bg-surface-900 p-3 space-y-1"
              >
                <div className="font-semibold text-white flex items-center gap-1.5">
                  <FlaskConical className="h-3.5 w-3.5 text-emerald-400" />
                  Flow Drills
                </div>
                <div className="text-[11px] text-slate-400">Run a safe Dry-Run test.</div>
              </button>
            </div>
          </div>
        )}

        {(currentStep.id === "ups" || currentStep.id === "rep_ups") && (
          <div className="rounded-xl border border-slate-800 bg-surface-950/70 p-4 space-y-3 text-xs">
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-2 text-sm font-medium text-white">
                <Settings2 className="h-4 w-4 text-indigo-400" />
                <span>Current UPS Telemetry</span>
              </div>
              <span
                className={`px-2 py-0.5 rounded border font-semibold ${
                  telemetry.ups_list.length > 0
                    ? "bg-emerald-500/15 text-emerald-300 border-emerald-500/40"
                    : "bg-amber-500/15 text-amber-300 border-amber-500/40"
                }`}
              >
                {telemetry.ups_list.length > 0
                  ? `${telemetry.ups_list.length} UPS Active`
                  : "No UPS Active"}
              </span>
            </div>
            <p className="text-slate-400 leading-relaxed">
              In <strong>UPS Setup</strong>, click <strong>Scan Hardware (USB &amp; Serial)</strong>{" "}
              to auto-detect plugged-in UPSes, configure an <strong>SNMP Network UPS</strong>, or{" "}
              {role === "main"
                ? "connect an External NUT Server."
                : "verify local NUT daemons before streaming to Main."}
            </p>
            <button
              type="button"
              onClick={() => void handleOpenTargetPage("nut")}
              className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-lg bg-indigo-600 hover:bg-indigo-500 text-xs font-medium text-white"
            >
              <ExternalLink className="h-3.5 w-3.5" />
              Open UPS Setup &amp; Configure
            </button>
          </div>
        )}

        {currentStep.id === "global_settings" && (
          <div className="rounded-xl border border-slate-800 bg-surface-950/70 p-4 space-y-4 text-xs">
            {orchFeedback && (
              <div
                className={`rounded-lg border px-3 py-2 flex items-center gap-2 ${
                  orchFeedback.ok
                    ? "border-emerald-500/40 bg-emerald-500/10 text-emerald-300"
                    : "border-rose-500/40 bg-rose-500/10 text-rose-300"
                }`}
              >
                {orchFeedback.ok ? (
                  <CheckCircle2 className="h-3.5 w-3.5 shrink-0" />
                ) : (
                  <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
                )}
                <span>{orchFeedback.msg}</span>
              </div>
            )}

            <div className="space-y-2">
              <div className="font-medium text-slate-200">
                When the UPS switches to On Battery and AC power returns before Low Battery:
              </div>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                <button
                  type="button"
                  onClick={() => updateOrch("recovery_trigger_mode", "always_on_ob")}
                  className={`text-left rounded-lg border p-3 transition-colors ${
                    orchForm.recovery_trigger_mode === "always_on_ob"
                      ? "border-indigo-500 bg-indigo-500/15 text-white"
                      : "border-slate-800 bg-surface-900 text-slate-300 hover:border-slate-700"
                  }`}
                >
                  <div className="font-semibold text-xs">Wake hosts after any battery event</div>
                  <p className="text-[11px] text-slate-400 mt-0.5">
                    Send Wake-on-LAN to offline hosts whenever On Battery &rarr; AC Restored occurs.
                  </p>
                </button>
                <button
                  type="button"
                  onClick={() => updateOrch("recovery_trigger_mode", "only_after_shutdown")}
                  className={`text-left rounded-lg border p-3 transition-colors ${
                    orchForm.recovery_trigger_mode === "only_after_shutdown"
                      ? "border-indigo-500 bg-indigo-500/15 text-white"
                      : "border-slate-800 bg-surface-900 text-slate-300 hover:border-slate-700"
                  }`}
                >
                  <div className="font-semibold text-xs">
                    Only wake hosts if a shutdown was triggered
                  </div>
                  <p className="text-[11px] text-slate-400 mt-0.5">
                    Skip WoL on brief power blips unless Low Battery or a host shutdown rule fired.
                  </p>
                </button>
              </div>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
              <div>
                <label className="block text-[11px] text-slate-400 mb-1">Monitored UPS</label>
                <select
                  value={orchForm.monitored_ups}
                  onChange={(e) => updateOrch("monitored_ups", e.target.value)}
                  className="w-full rounded-lg bg-surface-900 border border-slate-700 px-2.5 py-1.5 text-xs text-white font-mono"
                >
                  <option value="">
                    Auto ({telemetry.ups_list[0]?.name || "first detected UPS"})
                  </option>
                  {telemetry.ups_list.map((u) => (
                    <option key={u.name} value={u.name}>
                      {u.name}
                    </option>
                  ))}
                  {orchForm.monitored_ups &&
                    !telemetry.ups_list.some((u) => u.name === orchForm.monitored_ups) && (
                      <option value={orchForm.monitored_ups}>
                        {orchForm.monitored_ups} (saved)
                      </option>
                    )}
                </select>
              </div>
              <div>
                <label className="block text-[11px] text-slate-400 mb-1">
                  Default Wake Battery (%)
                </label>
                <input
                  type="number"
                  min={0}
                  max={100}
                  value={orchForm.min_battery_charge}
                  onChange={(e) => updateOrch("min_battery_charge", Number(e.target.value))}
                  className="w-full rounded-lg bg-surface-900 border border-slate-700 px-2.5 py-1.5 text-xs text-white"
                />
              </div>
              <div>
                <label className="block text-[11px] text-slate-400 mb-1">
                  Power Stability Wait (sec)
                </label>
                <input
                  type="number"
                  min={0}
                  max={3600}
                  value={orchForm.stability_hold_sec}
                  onChange={(e) => updateOrch("stability_hold_sec", Number(e.target.value))}
                  className="w-full rounded-lg bg-surface-900 border border-slate-700 px-2.5 py-1.5 text-xs text-white"
                />
              </div>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
              <div className="sm:col-span-2">
                <label className="block text-[11px] text-slate-400 mb-1">
                  If UPS Communication Is Lost
                </label>
                <select
                  value={orchForm.disconnect_policy}
                  onChange={(e) =>
                    updateOrch(
                      "disconnect_policy",
                      e.target.value as OrchestratorConfig["disconnect_policy"]
                    )
                  }
                  className="w-full rounded-lg bg-surface-900 border border-slate-700 px-2.5 py-1.5 text-xs text-white"
                >
                  <option value="keep_running">Keep hosts running &amp; alert only</option>
                  <option value="shutdown_after_grace">
                    Wait grace period, then shut down hosts
                  </option>
                </select>
              </div>
              <div>
                <label className="block text-[11px] text-slate-400 mb-1">
                  Disconnect Grace Period (min)
                </label>
                <input
                  type="number"
                  min={0}
                  max={1440}
                  disabled={orchForm.disconnect_policy === "keep_running"}
                  value={Math.round(orchForm.disconnect_grace_sec / 60)}
                  onChange={(e) =>
                    updateOrch("disconnect_grace_sec", Math.max(0, Number(e.target.value)) * 60)
                  }
                  className="w-full rounded-lg bg-surface-900 border border-slate-700 px-2.5 py-1.5 text-xs text-white disabled:opacity-50"
                />
              </div>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5 pt-1">
              <label className="flex items-center gap-2 text-slate-200 cursor-pointer">
                <input
                  type="checkbox"
                  checked={orchForm.auto_recovery_enabled}
                  onChange={(e) => updateOrch("auto_recovery_enabled", e.target.checked)}
                  className="rounded border-slate-600 bg-surface-900 text-indigo-500"
                />
                Auto-Wake on Recovery
              </label>
              <label className="flex items-center gap-2 text-slate-200 cursor-pointer">
                <input
                  type="checkbox"
                  checked={orchForm.cold_start_resume_recovery}
                  onChange={(e) => updateOrch("cold_start_resume_recovery", e.target.checked)}
                  className="rounded border-slate-600 bg-surface-900 text-indigo-500"
                />
                Resume Interrupted Recovery on Boot
              </label>
              <label className="flex items-center gap-2 text-slate-200 cursor-pointer">
                <input
                  type="checkbox"
                  checked={orchForm.cold_start_wake_always_wake}
                  onChange={(e) => updateOrch("cold_start_wake_always_wake", e.target.checked)}
                  className="rounded border-slate-600 bg-surface-900 text-indigo-500"
                />
                Wake Offline &ldquo;Always Wake&rdquo; Hosts on Boot
              </label>
              <label className="flex items-center justify-between gap-2 text-slate-300">
                <span>Cold-Start Boot Grace (sec)</span>
                <input
                  type="number"
                  min={0}
                  max={600}
                  value={orchForm.cold_start_boot_grace_sec}
                  onChange={(e) =>
                    updateOrch("cold_start_boot_grace_sec", Math.max(0, Number(e.target.value)))
                  }
                  className="w-20 rounded-lg bg-surface-900 border border-slate-700 px-2 py-1 text-xs text-white"
                />
              </label>
            </div>

            <div className="pt-2 border-t border-slate-800/80 space-y-2.5">
              <button
                type="button"
                onClick={() => setShowAdvancedOrch((v) => !v)}
                className="inline-flex items-center gap-1.5 text-[11px] font-medium text-indigo-300 hover:text-indigo-200"
              >
                {showAdvancedOrch ? (
                  <ChevronDown className="h-3.5 w-3.5" />
                ) : (
                  <ChevronRight className="h-3.5 w-3.5" />
                )}
                Advanced Polling &amp; WebNUT NUT Server
              </button>
              {showAdvancedOrch && (
                <div className="grid grid-cols-1 sm:grid-cols-4 gap-2.5 pt-1">
                  <div>
                    <label className="block text-[11px] text-slate-400 mb-1">
                      UPS Poll (sec)
                    </label>
                    <input
                      type="number"
                      min={1}
                      max={300}
                      value={orchForm.ups_poll_interval_sec}
                      onChange={(e) =>
                        updateOrch("ups_poll_interval_sec", Math.max(1, Number(e.target.value)))
                      }
                      className="w-full rounded-lg bg-surface-900 border border-slate-700 px-2 py-1 text-xs text-white"
                    />
                  </div>
                  <div>
                    <label className="block text-[11px] text-slate-400 mb-1">
                      Host Poll (sec)
                    </label>
                    <input
                      type="number"
                      min={5}
                      max={3600}
                      value={orchForm.host_poll_interval_sec}
                      onChange={(e) =>
                        updateOrch("host_poll_interval_sec", Math.max(5, Number(e.target.value)))
                      }
                      className="w-full rounded-lg bg-surface-900 border border-slate-700 px-2 py-1 text-xs text-white"
                    />
                  </div>
                  <div>
                    <label className="block text-[11px] text-slate-400 mb-1">
                      NUT Server Port
                    </label>
                    <input
                      type="number"
                      min={1}
                      max={65535}
                      value={orchForm.repeater_port}
                      onChange={(e) =>
                        updateOrch("repeater_port", Math.max(1, Number(e.target.value)))
                      }
                      className="w-full rounded-lg bg-surface-900 border border-slate-700 px-2 py-1 text-xs text-white"
                    />
                  </div>
                  <label className="flex items-center gap-2 text-slate-200 cursor-pointer pt-4">
                    <input
                      type="checkbox"
                      checked={orchForm.repeater_enabled}
                      onChange={(e) => updateOrch("repeater_enabled", e.target.checked)}
                      className="rounded border-slate-600 bg-surface-900 text-indigo-500"
                    />
                    NUT Server Enabled
                  </label>
                </div>
              )}
            </div>

            <div className="flex justify-end pt-1">
              <button
                type="button"
                onClick={() => void saveGlobalSettings(false)}
                disabled={orchSaving}
                className="inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-lg bg-indigo-600 hover:bg-indigo-500 text-xs font-medium text-white disabled:opacity-50"
              >
                <CheckCircle2 className="h-3.5 w-3.5" />
                {orchSaving ? "Saving..." : "Save Global Settings"}
              </button>
            </div>
          </div>
        )}

        {currentStep.id === "repeaters" && (
          <div className="rounded-xl border border-slate-800 bg-surface-950/70 p-4 space-y-3 text-xs">
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-2 text-sm font-medium text-white">
                <Radio className="h-4 w-4 text-sky-400" />
                <span>Remote Nodes (Repeaters)</span>
              </div>
              <span className="font-mono text-slate-300">{repeatersCount} paired</span>
            </div>
            <p className="text-slate-400 leading-relaxed">
              If you have UPS units connected to other Raspberry Pis or servers, deploy{" "}
              <code>docker-compose.repeater.yml</code> there and generate a Join Token on the{" "}
              <strong>Remote Nodes</strong> page. All remote UPSes appear automatically across
              Dashboard, Hosts, Self-Tests, and Home Assistant.
            </p>
            <button
              type="button"
              onClick={() => void handleOpenTargetPage("repeaters")}
              className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-lg bg-surface-800 hover:bg-surface-700 border border-slate-700 text-xs font-medium text-slate-200"
            >
              <ExternalLink className="h-3.5 w-3.5" />
              Open Remote Nodes Page
            </button>
          </div>
        )}

        {currentStep.id === "hosts" && (
          <div className="rounded-xl border border-slate-800 bg-surface-950/70 p-4 space-y-3 text-xs">
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-2 text-sm font-medium text-white">
                <Server className="h-4 w-4 text-indigo-400" />
                <span>Managed Hosts &amp; Client Setup</span>
              </div>
              <span className="font-mono text-slate-300">{hostsCount} host(s)</span>
            </div>
            <p className="text-slate-400 leading-relaxed">
              Add your Proxmox, TrueNAS, Synology, Linux, or Windows machines under{" "}
              <strong>Managed Hosts</strong> with their MAC address and shutdown rules, then use{" "}
              <strong>Client Setup</strong> to one-click deploy <code>nut-client</code> via SSH or
              copy ready-made configs.
            </p>
            <div className="flex flex-wrap gap-2">
              <button
                type="button"
                onClick={() => void handleOpenTargetPage("hosts")}
                className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-lg bg-indigo-600 hover:bg-indigo-500 text-xs font-medium text-white"
              >
                <Server className="h-3.5 w-3.5" />
                Open Managed Hosts
              </button>
              <button
                type="button"
                onClick={() => void handleOpenTargetPage("clients")}
                className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-lg bg-surface-800 hover:bg-surface-700 border border-slate-700 text-xs font-medium text-slate-200"
              >
                <Link2 className="h-3.5 w-3.5" />
                Open Client Setup
              </button>
            </div>
          </div>
        )}

        {currentStep.id === "alerts" && (
          <div className="rounded-xl border border-slate-800 bg-surface-950/70 p-4 space-y-3 text-xs">
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-2 text-sm font-medium text-white">
                <Bell className="h-4 w-4 text-amber-400" />
                <span>Pushover Quick Setup</span>
              </div>
              <button
                type="button"
                onClick={() => void handleOpenTargetPage("notifications")}
                className="text-indigo-300 hover:text-indigo-200 underline"
              >
                Open Full Alerts Page
              </button>
            </div>

            {poFeedback && (
              <div
                className={`rounded-lg border px-3 py-2 flex items-center gap-2 ${
                  poFeedback.ok
                    ? "border-emerald-500/40 bg-emerald-500/10 text-emerald-300"
                    : "border-rose-500/40 bg-rose-500/10 text-rose-300"
                }`}
              >
                {poFeedback.ok ? (
                  <CheckCircle2 className="h-3.5 w-3.5 shrink-0" />
                ) : (
                  <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
                )}
                <span>{poFeedback.msg}</span>
              </div>
            )}

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div>
                <label className="block text-[11px] text-slate-400 mb-1">Pushover User Key</label>
                <input
                  type="password"
                  value={poForm.user_key}
                  onChange={(e) => setPoForm({ ...poForm, user_key: e.target.value })}
                  placeholder="User / Group key"
                  className="w-full rounded-lg bg-surface-900 border border-slate-700 px-3 py-1.5 text-xs font-mono text-white"
                />
              </div>
              <div>
                <label className="block text-[11px] text-slate-400 mb-1">Pushover API Token</label>
                <input
                  type="password"
                  value={poForm.api_token}
                  onChange={(e) => setPoForm({ ...poForm, api_token: e.target.value })}
                  placeholder="Application API token"
                  className="w-full rounded-lg bg-surface-900 border border-slate-700 px-3 py-1.5 text-xs font-mono text-white"
                />
              </div>
            </div>

            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="text-[11px] text-slate-400">
                WebNUT alerts once per new GitHub release, on power outages, and on drill failures.
              </span>
              <button
                type="button"
                onClick={() => void handleSaveAndTestPushover()}
                disabled={poSaving || !poForm.user_key.trim() || !poForm.api_token.trim()}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-indigo-600 hover:bg-indigo-500 text-xs font-medium text-white disabled:opacity-50"
              >
                <Send className="h-3.5 w-3.5" />
                {poSaving ? "Sending..." : "Save & Send Test"}
              </button>
            </div>
          </div>
        )}

        {currentStep.id === "mig_cutover" && (
          <div className="space-y-3 text-xs">
            <div className="rounded-xl border border-rose-500/40 bg-rose-500/10 p-4 space-y-2">
              <div className="font-semibold text-rose-200">Complete Phase 2 Cutover</div>
              <p className="text-rose-100/90 leading-relaxed">
                When your configs and hosts are ready, run this on your Docker host to stop/remove
                native host NUT and activate WebNUT:
              </p>
              <code className="block px-3 py-2 rounded-lg bg-surface-950 border border-rose-500/40 font-mono text-[11px] text-rose-200 select-all">
                ./scripts/install.sh --complete-migration
              </code>
            </div>

            <div className="rounded-xl border border-slate-800 bg-surface-950/70 p-4 space-y-2.5">
              <div className="font-semibold text-white flex items-center gap-2">
                <Settings className="h-4 w-4 text-indigo-400" />
                Everything in System Settings
              </div>
              <ul className="space-y-1.5 text-[11px] text-slate-300 list-disc pl-4">
                <li>
                  <strong>Global Rules:</strong> Recovery, disconnect policy, poll intervals &amp;
                  NUT server port.
                </li>
                <li>
                  <strong>Web UI Authentication:</strong> Protect this UI on your LAN (adds a{" "}
                  <strong>Sign Out</strong> button in the sidebar).
                </li>
                <li>
                  <strong>Backup &amp; Restore:</strong> Contains live passwords/keys — store
                  privately. Create a full backup right after cutover!
                </li>
                <li>
                  <strong>Support Bundle:</strong> Auto-redacts all secrets — safe to share when
                  troubleshooting USB or migration issues.
                </li>
              </ul>
              <div className="flex flex-wrap gap-2 pt-1">
                <button
                  type="button"
                  onClick={() => void handleOpenTargetPage("settings")}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-indigo-600 hover:bg-indigo-500 text-xs font-medium text-white"
                >
                  <Settings className="h-3.5 w-3.5" />
                  Open System Settings
                </button>
                <button
                  type="button"
                  onClick={() => {
                    onMinimize(true);
                    onOpenSupportBundle();
                  }}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-surface-800 hover:bg-surface-700 border border-slate-700 text-xs font-medium text-slate-200"
                >
                  <FileArchive className="h-3.5 w-3.5 text-sky-400" />
                  Support Bundle
                </button>
              </div>
            </div>
          </div>
        )}

        {currentStep.id === "finish" && (
          <div className="space-y-3 text-xs">
            <div className="rounded-xl border border-slate-800 bg-surface-950/70 p-4 space-y-3">
              <div className="flex items-center justify-between gap-2">
                <div className="font-semibold text-white flex items-center gap-2">
                  <Settings className="h-4 w-4 text-indigo-400" />
                  Where Everything Lives: System Settings
                </div>
                <button
                  type="button"
                  onClick={() => void handleOpenTargetPage("settings")}
                  className="text-indigo-300 hover:text-indigo-200 underline text-[11px]"
                >
                  Open System Settings
                </button>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5 text-[11px]">
                <div className="rounded-lg border border-amber-500/30 bg-amber-500/10 p-2.5 space-y-1">
                  <div className="font-semibold text-amber-200 flex items-center gap-1.5">
                    <Lock className="h-3.5 w-3.5" />
                    Web UI Auth (&ldquo;Web Auth Off&rdquo;)
                  </div>
                  <p className="text-amber-100/85 leading-relaxed">
                    When off, anyone on your LAN can control UPSes or export backups. Enable login
                    in <strong>System Settings</strong> (adds a sidebar <strong>Sign Out</strong>{" "}
                    button).
                  </p>
                </div>
                <div className="rounded-lg border border-slate-800 bg-surface-900 p-2.5 space-y-1">
                  <div className="font-semibold text-white flex items-center gap-1.5">
                    <ShieldAlert className="h-3.5 w-3.5 text-amber-400" />
                    Disconnect &amp; Global Rules
                  </div>
                  <p className="text-slate-400 leading-relaxed">
                    Controls wake battery %, stability wait, cold-start behavior, and whether lost
                    UPS comms keep hosts running or shut them down after a grace timer.
                  </p>
                </div>
                <div className="rounded-lg border border-emerald-500/30 bg-emerald-500/10 p-2.5 space-y-1">
                  <div className="font-semibold text-emerald-200 flex items-center gap-1.5">
                    <HardDriveDownload className="h-3.5 w-3.5" />
                    Backup &amp; Restore (.zip)
                  </div>
                  <p className="text-emerald-100/85 leading-relaxed">
                    <strong>Recommended after setup!</strong> Includes readable{" "}
                    <code className="font-mono">nut_configs/</code> and live secrets — store
                    privately.
                  </p>
                </div>
                <div className="rounded-lg border border-sky-500/30 bg-sky-500/10 p-2.5 space-y-1">
                  <div className="font-semibold text-sky-200 flex items-center gap-1.5">
                    <FileArchive className="h-3.5 w-3.5" />
                    Support Bundle (.zip)
                  </div>
                  <p className="text-sky-100/85 leading-relaxed">
                    Generates USB &amp; log diagnostics for troubleshooting. Automatically{" "}
                    <strong>redacts all secrets</strong> so it is safe to share publicly.
                  </p>
                </div>
              </div>

              <div className="flex flex-wrap gap-2 pt-1">
                <button
                  type="button"
                  onClick={() => {
                    onMinimize(true);
                    onOpenBackupRestore("backup");
                  }}
                  className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-xs font-semibold text-white"
                >
                  <HardDriveDownload className="h-3.5 w-3.5" />
                  Create Full Backup (.zip)
                </button>
                <button
                  type="button"
                  onClick={() => {
                    onMinimize(true);
                    onOpenSupportBundle();
                  }}
                  className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-lg bg-surface-800 hover:bg-surface-700 border border-slate-700 text-xs font-medium text-slate-200"
                >
                  <FileArchive className="h-3.5 w-3.5 text-sky-400" />
                  Support Bundle
                </button>
              </div>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5">
              <button
                type="button"
                onClick={() => void handleOpenTargetPage("control")}
                className="text-left rounded-xl border border-slate-800 hover:border-indigo-500/40 bg-surface-950/70 p-3 space-y-1"
              >
                <div className="flex items-center gap-2 font-semibold text-white">
                  <Sliders className="h-3.5 w-3.5 text-indigo-400" />
                  UPS Control
                </div>
                <p className="text-[11px] text-slate-400">
                  Instant commands &amp; self-test schedules.
                </p>
              </button>
              <button
                type="button"
                onClick={() => void handleOpenTargetPage("drills")}
                className="text-left rounded-xl border border-slate-800 hover:border-indigo-500/40 bg-surface-950/70 p-3 space-y-1"
              >
                <div className="flex items-center gap-2 font-semibold text-white">
                  <FlaskConical className="h-3.5 w-3.5 text-sky-400" />
                  Flow Drills
                </div>
                <p className="text-[11px] text-slate-400">
                  Test shutdown &rarr; WoL recovery safely.
                </p>
              </button>
              <button
                type="button"
                onClick={() => void handleOpenTargetPage("integrations")}
                className="text-left rounded-xl border border-slate-800 hover:border-indigo-500/40 bg-surface-950/70 p-3 space-y-1"
              >
                <div className="flex items-center gap-2 font-semibold text-white">
                  <LayoutGrid className="h-3.5 w-3.5 text-emerald-400" />
                  Integrations
                </div>
                <p className="text-[11px] text-slate-400">
                  Home Assistant, Homepage &amp; Grafana.
                </p>
              </button>
            </div>
          </div>
        )}

        {currentStep.id === "rep_pair" && (
          <div className="rounded-xl border border-slate-800 bg-surface-950/70 p-4 space-y-3 text-xs">
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-2 text-sm font-medium text-white">
                <Activity className="h-4 w-4 text-sky-400" />
                <span>Main WebNUT Pairing</span>
              </div>
              <span
                className={`px-2 py-0.5 rounded border font-semibold ${
                  onboarding?.repeater_paired
                    ? "bg-emerald-500/15 text-emerald-300 border-emerald-500/40"
                    : "bg-slate-800 text-slate-300 border-slate-700"
                }`}
              >
                {onboarding?.repeater_paired ? "Paired" : "Not Paired Yet"}
              </span>
            </div>
            <p className="text-slate-400 leading-relaxed">
              Generate a Join Token on your Main WebNUT server under <strong>Repeaters</strong>, then
              paste your Main URL and token into <strong>Main Link</strong>.
            </p>
            <div className="flex flex-wrap gap-2">
              <button
                type="button"
                onClick={() => void handleOpenTargetPage("repeater_link")}
                className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-lg bg-indigo-600 hover:bg-indigo-500 text-xs font-medium text-white"
              >
                <ExternalLink className="h-3.5 w-3.5" />
                Open Main Link &amp; Pair
              </button>
              <button
                type="button"
                onClick={() => void handleOpenTargetPage("settings")}
                className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-lg bg-surface-800 hover:bg-surface-700 border border-slate-700 text-xs font-medium text-slate-200"
              >
                <Settings className="h-3.5 w-3.5" />
                System Settings
              </button>
            </div>
            <p className="text-[11px] text-slate-500">
              Use <strong>System Settings</strong> anytime for Web UI login auth, Backup &amp;
              Restore (contains live secrets), and redacted Support Bundles.
            </p>
          </div>
        )}

        {/* Footer navigation */}
        <div className="flex items-center justify-between gap-2 pt-3 border-t border-slate-800">
          <button
            type="button"
            onClick={() => void goToStep(stepIdx - 1)}
            disabled={isFirst || busyAction}
            className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-lg bg-surface-800 hover:bg-surface-700 border border-slate-700 text-xs font-medium text-slate-200 disabled:opacity-40"
          >
            <ArrowLeft className="h-3.5 w-3.5" />
            Back
          </button>

          <div className="flex items-center gap-2">
            {!isLast ? (
              <button
                type="button"
                onClick={() => void goToStep(stepIdx + 1)}
                disabled={busyAction}
                className="inline-flex items-center gap-1.5 px-4 py-2 rounded-lg bg-indigo-600 hover:bg-indigo-500 text-xs font-medium text-white"
              >
                Next Step
                <ArrowRight className="h-3.5 w-3.5" />
              </button>
            ) : (
              <button
                type="button"
                onClick={() => void handleFinish()}
                disabled={busyAction}
                className="inline-flex items-center gap-1.5 px-4 py-2 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-xs font-medium text-white"
              >
                <CheckCircle2 className="h-3.5 w-3.5" />
                Finish Setup
              </button>
            )}
          </div>
        </div>
      </div>
    </Modal>
  );
}
