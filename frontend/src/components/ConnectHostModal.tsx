import { useEffect, useState } from "react";
import {
  Check,
  ChevronDown,
  ChevronRight,
  Copy,
  KeyRound,
  Terminal,
  Upload,
} from "lucide-react";
import { api, ApiError } from "../api/client";
import { copyToClipboard } from "../utils/clipboard";
import { Modal } from "./Modal";
import type {
  HostRecord,
  NutClientConfigRequest,
  NutClientConfigResponse,
  NutClientPlatform,
  NutClientsOverview,
  SshDeployRequest,
  SshDeployResponse,
  TelemetrySnapshot,
} from "../types";

interface ConnectHostModalProps {
  host: HostRecord | null;
  telemetry: TelemetrySnapshot;
  onClose: () => void;
  onDeployed: () => Promise<void>;
  onOpenFullSetup?: (hostId: number) => void;
}

const PLATFORMS: { id: NutClientPlatform; label: string }[] = [
  { id: "linux_debian", label: "Debian / Ubuntu / Proxmox" },
  { id: "linux_rhel", label: "RHEL / Rocky / Fedora" },
  { id: "truenas", label: "TrueNAS SCALE / CORE" },
  { id: "synology", label: "Synology DSM" },
  { id: "windows", label: "Windows (WinNUT)" },
];

export function ConnectHostModal({
  host,
  telemetry,
  onClose,
  onDeployed,
  onOpenFullSetup,
}: ConnectHostModalProps) {
  const [modeTab, setModeTab] = useState<"ssh" | "manual">("ssh");
  const [overview, setOverview] = useState<NutClientsOverview | null>(null);
  const [loadingOverview, setLoadingOverview] = useState(false);

  // Automatic SSH Deploy state
  const [sshForm, setSshForm] = useState<SshDeployRequest>({
    ssh_port: 22,
    ssh_username: "root",
    ssh_password: "",
    ssh_sudo_password: "",
    ssh_auth_type: "password",
    save_credentials: true,
    nut_username: "",
    nut_password: "",
    final_delay: 5,
    shutdown_cmd: "/sbin/shutdown -h +0",
  });
  const [deploying, setDeploying] = useState(false);
  const [deployResult, setDeployResult] = useState<SshDeployResponse | null>(null);

  // Manual Script / Config Generator state
  const [manualForm, setManualForm] = useState<NutClientConfigRequest>({
    platform: "linux_debian",
    server_host: "",
    nut_port: 3493,
    ups_name: "ups1",
    username: "monuser",
    password: "",
    final_delay: 5,
    poll_freq: 5,
    deadtime: 15,
    shutdown_cmd: "/sbin/shutdown -h +0",
    use_sudo: true,
  });
  const [showAdvancedManual, setShowAdvancedManual] = useState(false);
  const [generating, setGenerating] = useState(false);
  const [genError, setGenError] = useState<string | null>(null);
  const [generated, setGenerated] = useState<NutClientConfigResponse | null>(null);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  useEffect(() => {
    if (!host) return;

    const defaultPlatform = host.nut_client_platform || "linux_debian";
    const isNonLinux = defaultPlatform !== "linux_debian" && defaultPlatform !== "linux_rhel";
    setModeTab(isNonLinux ? "manual" : "ssh");
    setDeployResult(null);
    setGenerated(null);
    setGenError(null);
    setShowAdvancedManual(false);

    const hostUpsName = host.virtual_ups_name || host.nut_ups_name || telemetry.ups_list[0]?.name || "ups1";

    setSshForm({
      ssh_port: host.ssh_port || 22,
      ssh_username: host.ssh_username || "root",
      ssh_password: host.ssh_password || "",
      ssh_sudo_password: host.ssh_sudo_password || "",
      ssh_auth_type: host.ssh_auth_type || "password",
      save_credentials: true,
      nut_username: host.nut_client_user || "",
      nut_password: "",
      final_delay: 5,
      shutdown_cmd: host.ssh_shutdown_cmd || "/sbin/shutdown -h +0",
    });

    setManualForm({
      platform: defaultPlatform,
      server_host: "",
      nut_port: 3493,
      ups_name: hostUpsName,
      username: host.nut_client_user || "monuser",
      password: "",
      final_delay: 5,
      poll_freq: 5,
      deadtime: 15,
      shutdown_cmd: host.ssh_shutdown_cmd || "/sbin/shutdown -h +0",
      host_id: host.id,
      device_name: host.name,
      save_record: true,
      use_sudo: true,
    });

    setLoadingOverview(true);
    void api
      .getNutClients()
      .then((data) => {
        setOverview(data);
        const defaultUser =
          host.nut_client_user ||
          data.saved_accounts[0]?.username ||
          data.available_users.find((u) => u !== "admin") ||
          "monuser";
        setManualForm((prev) => ({
          ...prev,
          server_host: prev.server_host || data.server_ip,
          nut_port: data.nut_port || prev.nut_port,
          username: prev.username && prev.username !== "monuser" ? prev.username : defaultUser,
        }));
      })
      .catch(() => {
        // ignore overview load error; fields stay editable
      })
      .finally(() => setLoadingOverview(false));
  }, [host, telemetry.ups_list]);

  if (!host) return null;

  const clientUpsName = host.virtual_ups_name || host.nut_ups_name || host.name;

  const copyText = async (key: string, value: string) => {
    await copyToClipboard(value);
    setCopiedKey(key);
    setTimeout(() => setCopiedKey(null), 1600);
  };

  const handleUseSavedAccount = async (username: string) => {
    try {
      const revealed = await api.revealMonitorAccount(username);
      setManualForm((prev) => ({
        ...prev,
        username: revealed.username,
        password: revealed.password,
      }));
      setSshForm((prev) => ({
        ...prev,
        nut_username: revealed.username,
        nut_password: revealed.password,
      }));
    } catch (err) {
      setGenError(err instanceof ApiError ? err.message : "Failed to load saved account");
    }
  };

  const handleRunSshDeploy = async () => {
    setDeploying(true);
    setDeployResult(null);
    try {
      const res = await api.deployHostClient(host.id, sshForm);
      setDeployResult(res);
      await onDeployed();
    } catch (err) {
      setDeployResult({
        ok: false,
        steps: [],
        error: err instanceof ApiError ? err.message : "SSH deployment failed",
        virtual_ups_name: "",
        server_host: "",
        nut_port: 3493,
      });
    } finally {
      setDeploying(false);
    }
  };

  const handleGenerateManual = async () => {
    setGenerating(true);
    setGenError(null);
    try {
      const res = await api.generateNutClientConfig({
        ...manualForm,
        host_id: host.id,
        device_name: host.name,
        save_record: true,
      });
      setGenerated(res);
      await onDeployed();
    } catch (err) {
      setGenError(err instanceof ApiError ? err.message : "Failed to generate client config");
    } finally {
      setGenerating(false);
    }
  };

  const isLinuxManual =
    manualForm.platform === "linux_debian" || manualForm.platform === "linux_rhel";

  return (
    <Modal
      open={host !== null}
      title={`Connect NUT Client — ${host.name}`}
      onClose={onClose}
      maxWidth="max-w-3xl"
    >
      <div className="space-y-4">
        <div className="rounded-xl border border-slate-800 bg-surface-950/70 px-3.5 py-2.5 flex flex-wrap items-center justify-between gap-2 text-xs">
          <div className="text-slate-300">
            Host IP: <code className="text-white">{host.ip_or_host}</code> • Client UPS Name:{" "}
            <code className="text-indigo-300">{clientUpsName}</code>
          </div>
          <div className="flex items-center gap-2">
            {onOpenFullSetup && (
              <button
                type="button"
                onClick={() => {
                  const id = host.id;
                  onClose();
                  onOpenFullSetup(id);
                }}
                className="text-[11px] text-sky-300 hover:text-sky-200 underline"
              >
                Open Full Client Setup
              </button>
            )}
            {(overview?.saved_accounts.length ?? 0) > 0 && (
              <select
                value=""
                onChange={(e) => {
                  if (e.target.value) void handleUseSavedAccount(e.target.value);
                }}
                className="w-full sm:w-auto max-w-full rounded-lg bg-surface-900 border border-indigo-500/40 px-2.5 py-1 text-xs text-indigo-200"
              >
                <option value="">Use Saved Monitor Account...</option>
                {overview?.saved_accounts.map((acc) => (
                  <option key={acc.username} value={acc.username}>
                    {acc.username}
                    {acc.notes ? ` — ${acc.notes}` : ""}
                  </option>
                ))}
              </select>
            )}
          </div>
        </div>

        {/* Mode Switcher */}
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 rounded-xl bg-surface-950 p-1 border border-slate-800">
          <button
            type="button"
            onClick={() => setModeTab("ssh")}
            className={`py-2 px-3 rounded-lg text-xs font-medium inline-flex items-center justify-center gap-1.5 transition-colors ${
              modeTab === "ssh"
                ? "bg-emerald-600 text-white"
                : "text-slate-400 hover:text-white"
            }`}
          >
            <Upload className="h-3.5 w-3.5 shrink-0" />
            Automatic SSH Deploy (Linux / Proxmox)
          </button>
          <button
            type="button"
            onClick={() => setModeTab("manual")}
            className={`py-2 px-3 rounded-lg text-xs font-medium inline-flex items-center justify-center gap-1.5 transition-colors ${
              modeTab === "manual"
                ? "bg-indigo-600 text-white"
                : "text-slate-400 hover:text-white"
            }`}
          >
            <Terminal className="h-3.5 w-3.5 shrink-0" />
            Manual Script / NAS &amp; Windows Config
          </button>
        </div>

        {modeTab === "ssh" ? (
          <div className="space-y-4">
            <p className="text-xs text-slate-400">
              WebNUT connects via SSH/SFTP, installs <code>nut-client</code>, writes{" "}
              <code>nut.conf</code> + <code>upsmon.conf</code> pointing at{" "}
              <code>{clientUpsName}@webnut</code>, and enables <code>nut-monitor</code>.
            </p>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div>
                <label className="block text-xs text-slate-400 mb-1">SSH Auth Method</label>
                <select
                  value={sshForm.ssh_auth_type}
                  onChange={(e) =>
                    setSshForm({
                      ...sshForm,
                      ssh_auth_type: e.target.value as "password" | "key",
                    })
                  }
                  className="w-full rounded-lg bg-surface-950 border border-slate-700 px-3 py-2 text-xs text-white"
                >
                  <option value="password">Password Authentication</option>
                  <option value="key">WebNUT Instance SSH Key</option>
                </select>
              </div>
              <div>
                <label className="block text-xs text-slate-400 mb-1">SSH Username</label>
                <input
                  value={sshForm.ssh_username}
                  onChange={(e) => setSshForm({ ...sshForm, ssh_username: e.target.value })}
                  className="w-full rounded-lg bg-surface-950 border border-slate-700 px-3 py-2 text-xs font-mono text-white"
                />
              </div>
              {sshForm.ssh_auth_type === "password" && (
                <div>
                  <label className="block text-xs text-slate-400 mb-1">SSH Password</label>
                  <input
                    type="password"
                    value={sshForm.ssh_password}
                    onChange={(e) => setSshForm({ ...sshForm, ssh_password: e.target.value })}
                    className="w-full rounded-lg bg-surface-950 border border-slate-700 px-3 py-2 text-xs font-mono text-white"
                  />
                </div>
              )}
              <div>
                <label className="block text-xs text-slate-400 mb-1">SSH Port</label>
                <input
                  type="number"
                  value={sshForm.ssh_port}
                  onChange={(e) => setSshForm({ ...sshForm, ssh_port: Number(e.target.value) })}
                  className="w-full rounded-lg bg-surface-950 border border-slate-700 px-3 py-2 text-xs font-mono text-white"
                />
              </div>
              <div>
                <label className="block text-xs text-slate-400 mb-1">
                  Sudo Password (if non-root &amp; different)
                </label>
                <input
                  type="password"
                  value={sshForm.ssh_sudo_password}
                  onChange={(e) =>
                    setSshForm({ ...sshForm, ssh_sudo_password: e.target.value })
                  }
                  placeholder="Leave blank if root or same as SSH password"
                  className="w-full rounded-lg bg-surface-950 border border-slate-700 px-3 py-2 text-xs font-mono text-white"
                />
              </div>
              {sshForm.nut_username && (
                <div className="flex items-end pb-2 text-[11px] text-emerald-300 gap-1.5">
                  <KeyRound className="h-3.5 w-3.5 shrink-0" />
                  Using monitor account: <code className="font-mono">{sshForm.nut_username}</code>
                </div>
              )}
            </div>

            <label className="inline-flex items-center gap-2 text-xs text-slate-200 cursor-pointer">
              <input
                type="checkbox"
                checked={sshForm.save_credentials}
                onChange={(e) => setSshForm({ ...sshForm, save_credentials: e.target.checked })}
                className="rounded border-slate-600 bg-surface-950 text-indigo-500"
              />
              Save encrypted SSH credentials on this host (for SSH fallback shutdown)
            </label>

            {deployResult && (
              <div
                className={`rounded-xl border p-3 text-xs space-y-2 ${
                  deployResult.ok
                    ? "border-emerald-500/40 bg-emerald-500/10 text-emerald-300"
                    : "border-rose-500/40 bg-rose-500/10 text-rose-300"
                }`}
              >
                <div className="font-semibold">
                  {deployResult.ok
                    ? `Deployed cleanly (${deployResult.virtual_ups_name}@${deployResult.server_host}:${deployResult.nut_port})`
                    : deployResult.error}
                </div>
                {deployResult.steps.length > 0 && (
                  <ul className="list-disc pl-5 space-y-0.5 text-slate-200 font-mono">
                    {deployResult.steps.map((s, idx) => (
                      <li key={idx}>{s}</li>
                    ))}
                  </ul>
                )}
              </div>
            )}

            <div className="flex justify-end gap-2 pt-3 border-t border-slate-800">
              <button
                type="button"
                onClick={onClose}
                className="px-4 py-2 rounded-lg bg-surface-800 text-xs text-slate-300"
              >
                Close
              </button>
              <button
                type="button"
                onClick={() => void handleRunSshDeploy()}
                disabled={
                  deploying ||
                  !sshForm.ssh_username.trim() ||
                  (sshForm.ssh_auth_type === "password" && !sshForm.ssh_password.trim())
                }
                className="px-4 py-2 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-xs font-medium text-white disabled:opacity-50"
              >
                {deploying ? "Deploying via SSH/SFTP..." : "Deploy NUT Client Now"}
              </button>
            </div>
          </div>
        ) : (
          <div className="space-y-4">
            <div className="flex flex-wrap gap-1.5">
              {PLATFORMS.map((p) => (
                <button
                  key={p.id}
                  type="button"
                  onClick={() => setManualForm({ ...manualForm, platform: p.id })}
                  className={`px-3 py-1.5 rounded-lg text-xs font-medium border transition-colors ${
                    manualForm.platform === p.id
                      ? "bg-indigo-600/20 text-indigo-300 border-indigo-500/40"
                      : "bg-surface-950 text-slate-400 border-slate-800 hover:text-white"
                  }`}
                >
                  {p.label}
                </button>
              ))}
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3">
              <div>
                <label className="block text-xs text-slate-400 mb-1">WebNUT Server IP</label>
                <input
                  value={manualForm.server_host}
                  onChange={(e) => setManualForm({ ...manualForm, server_host: e.target.value })}
                  placeholder={loadingOverview ? "Detecting..." : "192.168.1.10"}
                  className="w-full rounded-lg bg-surface-950 border border-slate-700 px-3 py-2 text-xs font-mono text-white"
                />
              </div>
              <div>
                <label className="block text-xs text-slate-400 mb-1">WebNUT Server Port</label>
                <input
                  type="number"
                  value={manualForm.nut_port}
                  onChange={(e) =>
                    setManualForm({ ...manualForm, nut_port: Number(e.target.value) })
                  }
                  className="w-full rounded-lg bg-surface-950 border border-slate-700 px-3 py-2 text-xs font-mono text-white"
                />
              </div>
              <div>
                <label className="block text-xs text-slate-400 mb-1">Client UPS Name</label>
                <input
                  value={manualForm.ups_name}
                  onChange={(e) => setManualForm({ ...manualForm, ups_name: e.target.value })}
                  className="w-full rounded-lg bg-surface-950 border border-slate-700 px-3 py-2 text-xs font-mono text-white"
                />
              </div>
              <div>
                <label className="block text-xs text-slate-400 mb-1">Monitor Username</label>
                <input
                  value={manualForm.username}
                  onChange={(e) => setManualForm({ ...manualForm, username: e.target.value })}
                  className="w-full rounded-lg bg-surface-950 border border-slate-700 px-3 py-2 text-xs font-mono text-white"
                />
              </div>
              <div className="sm:col-span-2">
                <label className="block text-xs text-slate-400 mb-1">Monitor Password</label>
                <input
                  type="text"
                  value={manualForm.password}
                  onChange={(e) => setManualForm({ ...manualForm, password: e.target.value })}
                  placeholder="Select a saved account above or enter NUT user password"
                  className="w-full rounded-lg bg-surface-950 border border-slate-700 px-3 py-2 text-xs font-mono text-white"
                />
              </div>
            </div>

            {isLinuxManual && (
              <div className="rounded-xl border border-slate-800 bg-surface-950/70 px-3.5 py-2.5">
                <label className="inline-flex items-start gap-2.5 text-xs text-slate-200 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={manualForm.use_sudo ?? true}
                    onChange={(e) => setManualForm({ ...manualForm, use_sudo: e.target.checked })}
                    className="mt-0.5 rounded border-slate-600 bg-surface-950 text-indigo-500"
                  />
                  <span>
                    <strong>Use <code>sudo</code> in install script</strong>
                    <span className="block text-[11px] text-slate-400">
                      Turn off for Proxmox VE or root shells where <code>sudo</code> is not
                      installed.
                    </span>
                  </span>
                </label>
              </div>
            )}

            <div>
              <button
                type="button"
                onClick={() => setShowAdvancedManual(!showAdvancedManual)}
                className="inline-flex items-center gap-1.5 text-xs text-slate-400 hover:text-white"
              >
                {showAdvancedManual ? (
                  <ChevronDown className="h-3.5 w-3.5" />
                ) : (
                  <ChevronRight className="h-3.5 w-3.5" />
                )}
                Advanced Client Options (Final Shutdown Delay, Polling, Shutdown Command)
              </button>
              {showAdvancedManual && (
                <div className="mt-3 grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3 rounded-xl border border-slate-800 bg-surface-950/60 p-3">
                  <div>
                    <label className="block text-[11px] text-slate-400 mb-1">
                      Final Shutdown Delay (sec)
                    </label>
                    <input
                      type="number"
                      min={0}
                      value={manualForm.final_delay}
                      onChange={(e) =>
                        setManualForm({ ...manualForm, final_delay: Number(e.target.value) })
                      }
                      className="w-full rounded-lg bg-surface-950 border border-slate-700 px-2.5 py-1.5 text-xs text-white"
                    />
                  </div>
                  <div>
                    <label className="block text-[11px] text-slate-400 mb-1">
                      Poll Interval (sec)
                    </label>
                    <input
                      type="number"
                      min={1}
                      value={manualForm.poll_freq}
                      onChange={(e) =>
                        setManualForm({ ...manualForm, poll_freq: Number(e.target.value) })
                      }
                      className="w-full rounded-lg bg-surface-950 border border-slate-700 px-2.5 py-1.5 text-xs text-white"
                    />
                  </div>
                  <div>
                    <label className="block text-[11px] text-slate-400 mb-1">
                      Deadtime (sec)
                    </label>
                    <input
                      type="number"
                      min={1}
                      value={manualForm.deadtime}
                      onChange={(e) =>
                        setManualForm({ ...manualForm, deadtime: Number(e.target.value) })
                      }
                      className="w-full rounded-lg bg-surface-950 border border-slate-700 px-2.5 py-1.5 text-xs text-white"
                    />
                  </div>
                  <div>
                    <label className="block text-[11px] text-slate-400 mb-1">
                      Shutdown Command
                    </label>
                    <input
                      value={manualForm.shutdown_cmd}
                      onChange={(e) =>
                        setManualForm({ ...manualForm, shutdown_cmd: e.target.value })
                      }
                      className="w-full rounded-lg bg-surface-950 border border-slate-700 px-2.5 py-1.5 text-xs font-mono text-white"
                    />
                  </div>
                </div>
              )}
            </div>

            {genError && (
              <div className="rounded-xl border border-rose-500/40 bg-rose-500/10 px-3 py-2 text-xs text-rose-300">
                {genError}
              </div>
            )}

            <div className="flex justify-end gap-2">
              <button
                type="button"
                onClick={onClose}
                className="px-4 py-2 rounded-lg bg-surface-800 text-xs text-slate-300"
              >
                Close
              </button>
              <button
                type="button"
                onClick={() => void handleGenerateManual()}
                disabled={generating || !manualForm.server_host.trim() || !manualForm.password.trim()}
                className="px-4 py-2 rounded-lg bg-indigo-600 hover:bg-indigo-500 text-xs font-medium text-white disabled:opacity-50"
              >
                {generating ? "Generating..." : "Generate Config / Script"}
              </button>
            </div>

            {generated && (
              <div className="pt-3 border-t border-slate-800 space-y-3">
                <h4 className="text-xs font-semibold text-white">{generated.title}</h4>
                {generated.one_liner && (
                  <div className="rounded-xl border border-slate-800 bg-surface-950 p-3 space-y-2">
                    <div className="flex items-center justify-between">
                      <span className="text-[11px] font-medium text-emerald-300">
                        One-Line Setup Script
                      </span>
                      <button
                        type="button"
                        onClick={() => void copyText("modal-oneliner", generated.one_liner!)}
                        className="inline-flex items-center gap-1 px-2 py-1 rounded bg-surface-800 text-[11px] text-slate-200"
                      >
                        {copiedKey === "modal-oneliner" ? (
                          <Check className="h-3 w-3 text-emerald-400" />
                        ) : (
                          <Copy className="h-3 w-3" />
                        )}
                        Copy
                      </button>
                    </div>
                    <pre className="text-[11px] font-mono text-slate-200 whitespace-pre-wrap break-all">
                      {generated.one_liner}
                    </pre>
                  </div>
                )}

                {generated.gui_fields.length > 0 && (
                  <div className="rounded-xl border border-slate-800 bg-surface-950 divide-y divide-slate-800/70">
                    {generated.gui_fields.map((gf) => (
                      <div
                        key={gf.label}
                        className="px-3 py-2 flex flex-wrap items-center justify-between gap-2 text-xs"
                      >
                        <span className="text-slate-400">{gf.label}</span>
                        <div className="flex items-center gap-2 min-w-0">
                          <span className="font-mono text-white break-all">{gf.value}</span>
                          <button
                            type="button"
                            onClick={() => void copyText(`gf-${gf.label}`, gf.value)}
                            className="p-1 rounded bg-surface-800 text-slate-300 shrink-0"
                          >
                            {copiedKey === `gf-${gf.label}` ? (
                              <Check className="h-3 w-3 text-emerald-400" />
                            ) : (
                              <Copy className="h-3 w-3" />
                            )}
                          </button>
                        </div>
                      </div>
                    ))}
                  </div>
                )}

                {generated.files.map((f) => (
                  <div key={f.path} className="rounded-xl border border-slate-800 bg-surface-950 p-3">
                    <div className="flex items-center justify-between mb-1.5">
                      <span className="text-[11px] font-mono text-indigo-300">{f.path}</span>
                      <button
                        type="button"
                        onClick={() => void copyText(`file-${f.path}`, f.content)}
                        className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-surface-800 text-[11px] text-slate-200"
                      >
                        {copiedKey === `file-${f.path}` ? (
                          <Check className="h-3 w-3 text-emerald-400" />
                        ) : (
                          <Copy className="h-3 w-3" />
                        )}
                        Copy
                      </button>
                    </div>
                    <pre className="text-[11px] font-mono text-slate-300 whitespace-pre-wrap break-words overflow-x-auto">
                      {f.content}
                    </pre>
                  </div>
                ))}

                {generated.notes.length > 0 && (
                  <ul className="list-disc pl-5 space-y-1 text-[11px] text-slate-400">
                    {generated.notes.map((n, i) => (
                      <li key={i}>{n}</li>
                    ))}
                  </ul>
                )}
              </div>
            )}
          </div>
        )}
      </div>
    </Modal>
  );
}
