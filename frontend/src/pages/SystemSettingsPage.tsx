import { useEffect, useState } from "react";
import {
  ArchiveRestore,
  CheckCircle2,
  Compass,
  FileArchive,
  HardDriveDownload,
  Lock,
  LogOut,
  RefreshCw,
  Save,
  Settings,
  ShieldAlert,
  ShieldCheck,
} from "lucide-react";
import { api, ApiError } from "../api/client";
import type {
  AppVersionStatus,
  AuthStatus,
  OrchestratorConfig,
  TelemetrySnapshot,
} from "../types";

interface SystemSettingsPageProps {
  role: "main" | "repeater";
  instanceName: string;
  nutActive: boolean;
  telemetry: TelemetrySnapshot;
  versionStatus: AppVersionStatus | null;
  checkingUpdates: boolean;
  authStatus: AuthStatus | null;
  onRenameInstance: (name: string) => Promise<void>;
  onCheckUpdates: () => Promise<void>;
  onUpdateAuthConfig: (payload: {
    enabled: boolean;
    username: string;
    password?: string;
    current_password?: string;
  }) => Promise<void>;
  onLogout: () => Promise<void>;
  onOpenBackupRestore: (tab?: "backup" | "restore") => void;
  onOpenSupportBundle: () => void;
  onOpenWizard: () => void;
  onRefresh: () => Promise<void>;
}

const DEFAULT_POLICY: OrchestratorConfig = {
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
};

export function SystemSettingsPage({
  role,
  instanceName,
  nutActive,
  telemetry,
  versionStatus,
  checkingUpdates,
  authStatus,
  onRenameInstance,
  onCheckUpdates,
  onUpdateAuthConfig,
  onLogout,
  onOpenBackupRestore,
  onOpenSupportBundle,
  onOpenWizard,
  onRefresh,
}: SystemSettingsPageProps) {
  // General identity state
  const [nameDraft, setNameDraft] = useState(instanceName || "WebNUT");
  const [savingName, setSavingName] = useState(false);
  const [nameFeedback, setNameFeedback] = useState<{ ok: boolean; msg: string } | null>(null);

  // Global orchestrator policy state (main only)
  const [policy, setPolicy] = useState<OrchestratorConfig>(DEFAULT_POLICY);
  const [policyLoading, setPolicyLoading] = useState(role === "main");
  const [savingPolicy, setSavingPolicy] = useState(false);
  const [policyFeedback, setPolicyFeedback] = useState<{ ok: boolean; msg: string } | null>(null);

  // Web UI Authentication state
  const [secEnabled, setSecEnabled] = useState(Boolean(authStatus?.enabled));
  const [secUsername, setSecUsername] = useState(authStatus?.username || "admin");
  const [secPassword, setSecPassword] = useState("");
  const [secCurrentPassword, setSecCurrentPassword] = useState("");
  const [savingSec, setSavingSec] = useState(false);
  const [secFeedback, setSecFeedback] = useState<{ ok: boolean; msg: string } | null>(null);

  useEffect(() => {
    setNameDraft(instanceName || "WebNUT");
  }, [instanceName]);

  useEffect(() => {
    setSecEnabled(Boolean(authStatus?.enabled));
    setSecUsername(authStatus?.username || "admin");
  }, [authStatus?.enabled, authStatus?.username]);

  useEffect(() => {
    if (role !== "main") return;
    setPolicyLoading(true);
    void api
      .getOrchestratorConfig()
      .then((cfg) => setPolicy(cfg))
      .catch(() => {
        // Keep defaults on transient error
      })
      .finally(() => setPolicyLoading(false));
  }, [role]);

  const handleSaveName = async (e: React.FormEvent) => {
    e.preventDefault();
    const cleaned = nameDraft.trim();
    if (!cleaned) return;
    setSavingName(true);
    setNameFeedback(null);
    try {
      await onRenameInstance(cleaned);
      setNameFeedback({ ok: true, msg: `Instance renamed to '${cleaned}'.` });
    } catch (err) {
      setNameFeedback({
        ok: false,
        msg: err instanceof Error ? err.message : "Failed to save instance name.",
      });
    } finally {
      setSavingName(false);
    }
  };

  const handleSavePolicy = async (e: React.FormEvent) => {
    e.preventDefault();
    setSavingPolicy(true);
    setPolicyFeedback(null);
    try {
      const updated = await api.updateOrchestratorConfig(policy);
      setPolicy(updated);
      setPolicyFeedback({ ok: true, msg: "Global recovery, disconnect & NUT server rules saved." });
      await onRefresh();
    } catch (err) {
      setPolicyFeedback({
        ok: false,
        msg: err instanceof ApiError ? err.message : "Failed to save global rules.",
      });
    } finally {
      setSavingPolicy(false);
    }
  };

  const handleSaveSecurity = async (e: React.FormEvent) => {
    e.preventDefault();
    setSavingSec(true);
    setSecFeedback(null);
    try {
      await onUpdateAuthConfig({
        enabled: secEnabled,
        username: secUsername.trim() || "admin",
        password: secPassword,
        current_password: secCurrentPassword,
      });
      setSecPassword("");
      setSecCurrentPassword("");
      setSecFeedback({
        ok: true,
        msg: secEnabled
          ? "Web UI login protection saved and active."
          : "Web UI login protection disabled.",
      });
    } catch (err) {
      setSecFeedback({
        ok: false,
        msg: err instanceof Error ? err.message : "Failed to save security settings.",
      });
    } finally {
      setSavingSec(false);
    }
  };

  return (
    <div className="space-y-6">
      {/* Header */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
        <div>
          <h2 className="text-xl font-bold text-white flex items-center gap-2">
            <Settings className="h-5 w-5 text-indigo-400" />
            System Settings
          </h2>
          <p className="text-xs text-slate-400 mt-1">
            Manage instance identity, global power &amp; disconnect rules, Web UI security,
            backups, diagnostics, and the setup wizard in one place.
          </p>
        </div>
      </div>

      {/* 1. General & Updates */}
      <div className="rounded-2xl border border-slate-800 bg-surface-900 p-5 space-y-4">
        <div className="flex items-center justify-between gap-3 border-b border-slate-800 pb-3">
          <div>
            <h3 className="text-sm font-semibold text-white">General &amp; Updates</h3>
            <p className="text-xs text-slate-400">
              Friendly name shown across WebNUT, Home Assistant, and alerts, plus GitHub version checks.
            </p>
          </div>
          <span className="text-xs font-mono px-2.5 py-1 rounded-lg bg-surface-950 border border-slate-800 text-slate-300 shrink-0">
            v{versionStatus?.current_version ?? "3.6.0"}
          </span>
        </div>

        <div className="grid grid-cols-1 lg:grid-cols-2 gap-5">
          <form onSubmit={(e) => void handleSaveName(e)} className="space-y-2.5">
            <label className="block text-xs font-medium text-slate-300">Instance Name</label>
            <div className="flex gap-2">
              <input
                required
                maxLength={64}
                value={nameDraft}
                onChange={(e) => setNameDraft(e.target.value)}
                placeholder="e.g., Home Rack WebNUT"
                className="flex-1 rounded-lg bg-surface-950 border border-slate-700 px-3 py-2 text-sm text-white"
              />
              <button
                type="submit"
                disabled={savingName || !nameDraft.trim()}
                className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-lg bg-indigo-600 hover:bg-indigo-500 disabled:opacity-50 text-xs font-medium text-white shrink-0"
              >
                <Save className="h-3.5 w-3.5" />
                {savingName ? "Saving..." : "Save"}
              </button>
            </div>
            {nameFeedback && (
              <div
                className={`text-xs ${
                  nameFeedback.ok ? "text-emerald-400" : "text-rose-400"
                }`}
              >
                {nameFeedback.msg}
              </div>
            )}
          </form>

          <div className="rounded-xl border border-slate-800 bg-surface-950/60 p-3.5 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
            <div className="space-y-0.5 text-xs">
              <div className="font-semibold text-white">Software Updates</div>
              {checkingUpdates ? (
                <div className="text-indigo-300">Checking GitHub for updates...</div>
              ) : versionStatus?.last_error ? (
                <div className="text-rose-400">Check failed: {versionStatus.last_error}</div>
              ) : versionStatus?.update_available && versionStatus.latest_version ? (
                <div className="text-amber-300">
                  Update available: v{versionStatus.latest_version} (current v
                  {versionStatus.current_version})
                </div>
              ) : versionStatus?.last_checked_at ? (
                <div className="text-emerald-400">
                  Up to date • Checked {new Date(versionStatus.last_checked_at).toLocaleTimeString()}
                </div>
              ) : (
                <div className="text-slate-400">Check GitHub for newer WebNUT releases.</div>
              )}
            </div>
            <button
              type="button"
              onClick={() => void onCheckUpdates()}
              disabled={checkingUpdates}
              className="inline-flex items-center justify-center gap-1.5 px-3 py-1.5 rounded-lg bg-surface-800 hover:bg-surface-700 border border-slate-700 text-xs font-medium text-slate-200 disabled:opacity-50 shrink-0"
            >
              <RefreshCw className={`h-3.5 w-3.5 ${checkingUpdates ? "animate-spin" : ""}`} />
              {checkingUpdates ? "Checking..." : "Check for Updates"}
            </button>
          </div>
        </div>
      </div>

      {/* 2. Global Recovery, Disconnect & NUT Server Rules (Main Role Only) */}
      {role === "main" && (
        <form
          onSubmit={(e) => void handleSavePolicy(e)}
          className="rounded-2xl border border-slate-800 bg-surface-900 p-5 space-y-4"
        >
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 border-b border-slate-800 pb-3">
            <div>
              <h3 className="text-sm font-semibold text-white">
                Global Recovery, Disconnect &amp; NUT Server Rules
              </h3>
              <p className="text-xs text-slate-400">
                System-wide defaults inherited by Managed Hosts and the WebNUT NUT Server (port{" "}
                {policy.repeater_port}).
              </p>
            </div>
            <button
              type="submit"
              disabled={savingPolicy || policyLoading}
              className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-lg bg-indigo-600 hover:bg-indigo-500 disabled:opacity-50 text-xs font-semibold text-white shrink-0"
            >
              <CheckCircle2 className="h-3.5 w-3.5" />
              {savingPolicy ? "Saving..." : "Save Global Rules"}
            </button>
          </div>

          {policyFeedback && (
            <div
              className={`rounded-lg border px-3 py-2 text-xs ${
                policyFeedback.ok
                  ? "border-emerald-500/40 bg-emerald-500/10 text-emerald-300"
                  : "border-rose-500/40 bg-rose-500/10 text-rose-300"
              }`}
            >
              {policyFeedback.msg}
            </div>
          )}

          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4">
            <div>
              <label className="block text-xs text-slate-400 mb-1">Monitored UPS</label>
              <select
                value={policy.monitored_ups}
                onChange={(e) => setPolicy({ ...policy, monitored_ups: e.target.value })}
                className="w-full rounded-lg bg-surface-950 border border-slate-700 px-3 py-2 text-sm text-white font-mono"
              >
                <option value="">
                  Auto ({telemetry.ups_list[0]?.name || "first detected UPS"})
                </option>
                {telemetry.ups_list.map((u) => (
                  <option key={u.name} value={u.name}>
                    {u.name}
                  </option>
                ))}
                {policy.monitored_ups &&
                  !telemetry.ups_list.some((u) => u.name === policy.monitored_ups) && (
                    <option value={policy.monitored_ups}>{policy.monitored_ups} (saved)</option>
                  )}
              </select>
              <p className="text-[11px] text-slate-500 mt-1">
                Primary UPS used to decide when hosts shut down and wake up.
              </p>
            </div>
            <div>
              <label className="block text-xs text-slate-400 mb-1">
                Default Wake Battery (%)
              </label>
              <input
                type="number"
                min={0}
                max={100}
                value={policy.min_battery_charge}
                onChange={(e) =>
                  setPolicy({ ...policy, min_battery_charge: Number(e.target.value) })
                }
                className="w-full rounded-lg bg-surface-950 border border-slate-700 px-3 py-2 text-sm text-white"
              />
              <p className="text-[11px] text-slate-500 mt-1">
                Wait until the UPS recharges to this % before waking hosts.
              </p>
            </div>
            <div>
              <label className="block text-xs text-slate-400 mb-1">
                Power Stability Wait (sec)
              </label>
              <input
                type="number"
                min={0}
                max={3600}
                value={policy.stability_hold_sec}
                onChange={(e) =>
                  setPolicy({ ...policy, stability_hold_sec: Number(e.target.value) })
                }
                className="w-full rounded-lg bg-surface-950 border border-slate-700 px-3 py-2 text-sm text-white"
              />
              <p className="text-[11px] text-slate-500 mt-1">
                Wait after AC power returns to avoid waking during brief blips.
              </p>
            </div>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-3 gap-4 pt-3 border-t border-slate-800/70">
            <div>
              <label className="block text-xs text-slate-400 mb-1">When AC Power Returns</label>
              <select
                value={policy.recovery_trigger_mode}
                onChange={(e) =>
                  setPolicy({
                    ...policy,
                    recovery_trigger_mode: e.target.value as OrchestratorConfig["recovery_trigger_mode"],
                  })
                }
                className="w-full rounded-lg bg-surface-950 border border-slate-700 px-3 py-2 text-sm text-white"
              >
                <option value="always_on_ob">Wake hosts after any battery event</option>
                <option value="only_after_shutdown">
                  Only wake hosts if a shutdown was triggered
                </option>
              </select>
              <p className="text-[11px] text-slate-500 mt-1">
                {policy.recovery_trigger_mode === "only_after_shutdown"
                  ? "Skips Wake-on-LAN if power returned before a shutdown rule triggered."
                  : "Runs Wake-on-LAN recovery whenever the UPS returns from On Battery to Online."}
              </p>
            </div>
            <div>
              <label className="block text-xs text-slate-400 mb-1">
                If UPS Communication Is Lost
              </label>
              <select
                value={policy.disconnect_policy}
                onChange={(e) =>
                  setPolicy({
                    ...policy,
                    disconnect_policy: e.target.value as OrchestratorConfig["disconnect_policy"],
                  })
                }
                className="w-full rounded-lg bg-surface-950 border border-slate-700 px-3 py-2 text-sm text-white"
              >
                <option value="keep_running">Keep hosts running &amp; alert only</option>
                <option value="shutdown_after_grace">
                  Wait grace period, then shut down hosts
                </option>
              </select>
              <p className="text-[11px] text-slate-500 mt-1">
                Applies when USB, SNMP, or external NUT comms drop unexpectedly.
              </p>
            </div>
            <div>
              <label className="block text-xs text-slate-400 mb-1">
                Disconnect Grace Period (minutes)
              </label>
              <input
                type="number"
                min={0}
                max={1440}
                disabled={policy.disconnect_policy === "keep_running"}
                value={Math.round(policy.disconnect_grace_sec / 60)}
                onChange={(e) =>
                  setPolicy({
                    ...policy,
                    disconnect_grace_sec: Math.max(0, Number(e.target.value)) * 60,
                  })
                }
                className="w-full rounded-lg bg-surface-950 border border-slate-700 px-3 py-2 text-sm text-white disabled:opacity-50"
              />
            </div>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4 pt-3 border-t border-slate-800/70">
            <div className="flex items-center">
              <label className="inline-flex items-center gap-2 text-xs text-slate-200 cursor-pointer">
                <input
                  type="checkbox"
                  checked={policy.auto_recovery_enabled}
                  onChange={(e) =>
                    setPolicy({ ...policy, auto_recovery_enabled: e.target.checked })
                  }
                  className="rounded border-slate-600 bg-surface-950 text-indigo-500"
                />
                Auto-Wake Hosts on Power Return
              </label>
            </div>
            <div className="flex items-center">
              <label className="inline-flex items-center gap-2 text-xs text-slate-200 cursor-pointer">
                <input
                  type="checkbox"
                  checked={policy.repeater_enabled}
                  onChange={(e) => setPolicy({ ...policy, repeater_enabled: e.target.checked })}
                  className="rounded border-slate-600 bg-surface-950 text-indigo-500"
                />
                Enable WebNUT NUT Server
              </label>
            </div>
            <div>
              <label className="block text-[11px] text-slate-400 mb-1">
                WebNUT Server Port (default 3493)
              </label>
              <input
                type="number"
                min={1}
                max={65535}
                value={policy.repeater_port}
                onChange={(e) => setPolicy({ ...policy, repeater_port: Number(e.target.value) })}
                className="w-full rounded-lg bg-surface-950 border border-slate-700 px-3 py-1.5 text-xs font-mono text-white"
              />
            </div>
            <div className="grid grid-cols-2 gap-2">
              <div>
                <label className="block text-[11px] text-slate-400 mb-1">Host Poll (s)</label>
                <input
                  type="number"
                  min={5}
                  max={600}
                  value={policy.host_poll_interval_sec}
                  onChange={(e) =>
                    setPolicy({ ...policy, host_poll_interval_sec: Number(e.target.value) })
                  }
                  className="w-full rounded-lg bg-surface-950 border border-slate-700 px-2.5 py-1.5 text-xs text-white"
                />
              </div>
              <div>
                <label className="block text-[11px] text-slate-400 mb-1">UPS Poll (s)</label>
                <input
                  type="number"
                  min={1}
                  max={60}
                  value={policy.ups_poll_interval_sec}
                  onChange={(e) =>
                    setPolicy({ ...policy, ups_poll_interval_sec: Number(e.target.value) })
                  }
                  className="w-full rounded-lg bg-surface-950 border border-slate-700 px-2.5 py-1.5 text-xs text-white"
                />
              </div>
            </div>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-3 gap-4 pt-3 border-t border-slate-800/70 rounded-xl bg-surface-950/40 p-3.5">
            <div>
              <label className="block text-[11px] text-slate-400 mb-1">
                Cold-Start Boot Grace (sec)
              </label>
              <input
                type="number"
                min={0}
                max={600}
                value={policy.cold_start_boot_grace_sec}
                onChange={(e) =>
                  setPolicy({
                    ...policy,
                    cold_start_boot_grace_sec: Math.max(0, Number(e.target.value)),
                  })
                }
                className="w-full rounded-lg bg-surface-950 border border-slate-700 px-3 py-1.5 text-xs text-white"
              />
              <p className="text-[11px] text-slate-500 mt-1">
                Delay after WebNUT boots before sending recovery wakes.
              </p>
            </div>
            <div className="flex items-center">
              <label className="inline-flex items-center gap-2 text-xs text-slate-200 cursor-pointer">
                <input
                  type="checkbox"
                  checked={policy.cold_start_resume_recovery}
                  onChange={(e) =>
                    setPolicy({ ...policy, cold_start_resume_recovery: e.target.checked })
                  }
                  className="rounded border-slate-600 bg-surface-950 text-indigo-500"
                />
                Resume interrupted recovery on boot
              </label>
            </div>
            <div className="flex items-center">
              <label className="inline-flex items-center gap-2 text-xs text-slate-200 cursor-pointer">
                <input
                  type="checkbox"
                  checked={policy.cold_start_wake_always_wake}
                  onChange={(e) =>
                    setPolicy({ ...policy, cold_start_wake_always_wake: e.target.checked })
                  }
                  className="rounded border-slate-600 bg-surface-950 text-indigo-500"
                />
                Wake &ldquo;Always Wake&rdquo; hosts on cold start
              </label>
            </div>
          </div>

          <div className="flex items-center justify-end pt-3 border-t border-slate-800/70 sm:hidden">
            <button
              type="submit"
              disabled={savingPolicy || policyLoading}
              className="w-full inline-flex items-center justify-center gap-1.5 px-4 py-2.5 rounded-lg bg-indigo-600 hover:bg-indigo-500 disabled:opacity-50 text-xs font-semibold text-white"
            >
              <CheckCircle2 className="h-3.5 w-3.5" />
              {savingPolicy ? "Saving..." : "Save Global Rules"}
            </button>
          </div>
        </form>
      )}

      {/* 3. Web UI Authentication */}
      <form
        onSubmit={(e) => void handleSaveSecurity(e)}
        className="rounded-2xl border border-slate-800 bg-surface-900 p-5 space-y-4"
      >
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 border-b border-slate-800 pb-3">
          <div className="flex items-center gap-2.5">
            <Lock
              className={`h-4 w-4 ${authStatus?.enabled ? "text-emerald-400" : "text-amber-400"}`}
            />
            <div>
              <h3 className="text-sm font-semibold text-white">Web UI Authentication</h3>
              <p className="text-xs text-slate-400">
                Protect UPS commands, host credentials, and backups with a login screen.
              </p>
            </div>
          </div>
          <span
            className={`self-start sm:self-center text-[11px] font-semibold px-2.5 py-1 rounded-full border ${
              authStatus?.enabled
                ? "bg-emerald-500/15 border-emerald-500/40 text-emerald-300"
                : "bg-amber-500/10 border-amber-500/40 text-amber-300"
            }`}
          >
            {authStatus?.enabled ? "Login Protection On" : "Web Auth Off"}
          </span>
        </div>

        {!authStatus?.enabled && (
          <div className="rounded-xl border border-amber-500/30 bg-amber-500/10 p-3 flex items-start gap-2.5 text-[11px] text-amber-100/90 leading-relaxed">
            <ShieldAlert className="h-4 w-4 text-amber-400 shrink-0 mt-0.5" />
            <div>
              <span className="font-semibold text-amber-200">What &ldquo;Web Auth Off&rdquo; means:</span>{" "}
              Anyone who can reach this IP and port on your network can change UPS rules, trigger
              shutdown commands, or download full backups. Enabling login adds a password screen
              and places a <strong>Sign Out</strong> button in the left sidebar.
            </div>
          </div>
        )}

        <label className="flex items-center gap-2.5 text-xs text-slate-200 cursor-pointer">
          <input
            type="checkbox"
            checked={secEnabled}
            onChange={(e) => setSecEnabled(e.target.checked)}
            className="rounded border-slate-600 bg-surface-950 text-indigo-500"
          />
          Require username &amp; password to access WebNUT UI
        </label>

        <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
          <div>
            <label className="block text-xs font-medium text-slate-300 mb-1">Username</label>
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
              <label className="block text-xs font-medium text-slate-300 mb-1">
                Current Password *
              </label>
              <input
                required
                type="password"
                value={secCurrentPassword}
                onChange={(e) => setSecCurrentPassword(e.target.value)}
                placeholder="Confirm current password"
                className="w-full rounded-lg bg-surface-950 border border-slate-700 px-3 py-2 text-sm text-white"
              />
            </div>
          )}
          <div>
            <label className="block text-xs font-medium text-slate-300 mb-1">
              {authStatus?.enabled ? "New Password" : "Password"}{" "}
              {authStatus?.password_configured ? "(blank keeps current)" : ""}
            </label>
            <input
              type="password"
              value={secPassword}
              onChange={(e) => setSecPassword(e.target.value)}
              placeholder={authStatus?.password_configured ? "••••••••" : "Enter password"}
              className="w-full rounded-lg bg-surface-950 border border-slate-700 px-3 py-2 text-sm text-white"
            />
          </div>
        </div>

        {secFeedback && (
          <div
            className={`rounded-lg border px-3 py-2 text-xs ${
              secFeedback.ok
                ? "border-emerald-500/40 bg-emerald-500/10 text-emerald-300"
                : "border-rose-500/40 bg-rose-500/10 text-rose-300"
            }`}
          >
            {secFeedback.msg}
          </div>
        )}

        <div className="flex flex-wrap items-center justify-between gap-2 pt-2 border-t border-slate-800/70">
          {authStatus?.enabled ? (
            <button
              type="button"
              onClick={() => void onLogout()}
              className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-lg bg-surface-800 hover:bg-rose-500/20 border border-slate-700 text-xs font-medium text-slate-200 hover:text-rose-200"
            >
              <LogOut className="h-3.5 w-3.5" />
              Sign Out
            </button>
          ) : (
            <span className="text-[11px] text-slate-500">
              Recommended whenever WebNUT is accessible beyond a trusted admin VLAN.
            </span>
          )}
          <button
            type="submit"
            disabled={savingSec}
            className="inline-flex items-center gap-1.5 px-4 py-2 rounded-lg bg-indigo-600 hover:bg-indigo-500 disabled:opacity-50 text-xs font-semibold text-white"
          >
            <ShieldCheck className="h-3.5 w-3.5" />
            {savingSec ? "Saving..." : "Save Security"}
          </button>
        </div>
      </form>

      {/* 4. System Tools & Maintenance */}
      <div className="space-y-3">
        <h3 className="text-sm font-semibold text-white">System Tools &amp; Maintenance</h3>
        <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
          {/* Backup & Restore */}
          <div className="rounded-2xl border border-slate-800 bg-surface-900 p-5 flex flex-col justify-between gap-4">
            <div className="space-y-2">
              <div className="flex items-center gap-2 text-sm font-semibold text-white">
                <HardDriveDownload className="h-4 w-4 text-emerald-400" />
                Backup &amp; Restore
              </div>
              <p className="text-xs text-slate-400 leading-relaxed">
                Download a restorable <code className="font-mono text-slate-300">.zip</code> with
                a viewable <code className="font-mono text-slate-300">nut_configs/</code> folder and
                portable WebNUT settings (Full, NUT-only, WebNUT-only, or Custom).
              </p>
              <div className="rounded-lg border border-amber-500/25 bg-amber-500/10 px-2.5 py-1.5 text-[11px] text-amber-200">
                Contains live passwords &amp; keys — keep private.
              </div>
            </div>
            <div className="flex flex-wrap gap-2">
              <button
                type="button"
                onClick={() => onOpenBackupRestore("backup")}
                className="flex-1 inline-flex items-center justify-center gap-1.5 px-3 py-2 rounded-lg bg-indigo-600 hover:bg-indigo-500 text-xs font-semibold text-white"
              >
                <HardDriveDownload className="h-3.5 w-3.5" />
                Create Backup
              </button>
              <button
                type="button"
                onClick={() => onOpenBackupRestore("restore")}
                className="inline-flex items-center justify-center gap-1.5 px-3 py-2 rounded-lg bg-surface-800 hover:bg-surface-700 border border-slate-700 text-xs font-medium text-slate-200"
              >
                <ArchiveRestore className="h-3.5 w-3.5" />
                Restore
              </button>
            </div>
          </div>

          {/* Support Bundle */}
          <div className="rounded-2xl border border-slate-800 bg-surface-900 p-5 flex flex-col justify-between gap-4">
            <div className="space-y-2">
              <div className="flex items-center gap-2 text-sm font-semibold text-white">
                <FileArchive className="h-4 w-4 text-sky-400" />
                Support Bundle
              </div>
              <p className="text-xs text-slate-400 leading-relaxed">
                Export USB diagnostics, daemon status, logs, and sanitized configs as a{" "}
                <code className="font-mono text-slate-300">.zip</code> for troubleshooting issues.
              </p>
              <div className="rounded-lg border border-emerald-500/25 bg-emerald-500/10 px-2.5 py-1.5 text-[11px] text-emerald-200">
                All passwords, tokens &amp; keys are automatically redacted — safe to share.
              </div>
            </div>
            <button
              type="button"
              onClick={onOpenSupportBundle}
              className="w-full inline-flex items-center justify-center gap-1.5 px-3 py-2 rounded-lg bg-surface-800 hover:bg-surface-700 border border-slate-700 text-xs font-semibold text-slate-100"
            >
              <FileArchive className="h-3.5 w-3.5 text-sky-400" />
              Create Support Bundle
            </button>
          </div>

          {/* Setup Wizard */}
          <div className="rounded-2xl border border-slate-800 bg-surface-900 p-5 flex flex-col justify-between gap-4">
            <div className="space-y-2">
              <div className="flex items-center gap-2 text-sm font-semibold text-white">
                <Compass className="h-4 w-4 text-indigo-400" />
                Setup Wizard
              </div>
              <p className="text-xs text-slate-400 leading-relaxed">
                Re-run the guided walkthrough anytime to review UPS setup, global rules, managed
                hosts, alerts, backups, and security tips.
                {!nutActive && " (Currently in Migration Mode.)"}
              </p>
            </div>
            <button
              type="button"
              onClick={onOpenWizard}
              className="w-full inline-flex items-center justify-center gap-1.5 px-3 py-2 rounded-lg bg-surface-800 hover:bg-surface-700 border border-slate-700 text-xs font-semibold text-slate-100"
            >
              <Compass className="h-3.5 w-3.5 text-indigo-400" />
              Launch Setup Wizard
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
