import { useState } from "react";
import {
  BookOpen,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  HelpCircle,
  Radio,
  Server,
  Terminal,
  Zap,
} from "lucide-react";

const STORAGE_KEY = "webnut_client_explainer_collapsed";

export function ClientSetupExplainer() {
  const [collapsed, setCollapsed] = useState<boolean>(() => {
    try {
      return localStorage.getItem(STORAGE_KEY) === "1";
    } catch {
      return false;
    }
  });

  const toggle = () => {
    const next = !collapsed;
    setCollapsed(next);
    try {
      localStorage.setItem(STORAGE_KEY, next ? "1" : "0");
    } catch {
      // ignore storage errors
    }
  };

  return (
    <div className="rounded-2xl border border-indigo-500/30 bg-gradient-to-br from-indigo-500/10 via-surface-900 to-surface-900 overflow-hidden">
      <button
        type="button"
        onClick={toggle}
        className="w-full px-5 py-3.5 flex items-center justify-between text-left hover:bg-indigo-500/10 transition-colors"
      >
        <div className="flex items-center gap-2.5">
          <BookOpen className="h-4 w-4 text-indigo-400 shrink-0" />
          <div>
            <h3 className="text-sm font-semibold text-white">
              Client Setup Guide — How NUT Clients Work with WebNUT
            </h3>
            <p className="text-[11px] text-slate-400">
              Understand Client UPS Names, SSH vs Manual setup, sudo options, and every field below
            </p>
          </div>
        </div>
        <span className="inline-flex items-center gap-1 text-xs font-medium text-indigo-300 shrink-0">
          {collapsed ? "Show Full Guide" : "Hide Guide"}
          {collapsed ? <ChevronRight className="h-4 w-4" /> : <ChevronDown className="h-4 w-4" />}
        </span>
      </button>

      {!collapsed && (
        <div className="px-5 pb-5 pt-3 border-t border-indigo-500/20 space-y-5">
          {/* Section 1: Visual Flow & Client UPS Name vs Physical UPS */}
          <div className="space-y-2.5">
            <h4 className="text-xs font-semibold uppercase tracking-wider text-indigo-300 flex items-center gap-1.5">
              <Zap className="h-3.5 w-3.5" />
              1. How NUT Clients Connect to WebNUT
            </h4>
            <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
              <div className="rounded-xl border border-slate-800 bg-surface-950/80 p-3.5">
                <div className="text-xs font-semibold text-white mb-1 flex items-center gap-1.5">
                  <Zap className="h-3.5 w-3.5 text-amber-400" />
                  Physical UPS
                </div>
                <p className="text-[11px] text-slate-400 leading-relaxed">
                  Your real UPS (e.g. <code>ups1</code>) reports battery %, load, and{" "}
                  <strong>On Battery / Low Battery</strong> status to WebNUT.
                </p>
              </div>
              <div className="rounded-xl border border-indigo-500/30 bg-surface-950/80 p-3.5">
                <div className="text-xs font-semibold text-white mb-1 flex items-center gap-1.5">
                  <Radio className="h-3.5 w-3.5 text-sky-400" />
                  WebNUT NUT Server (:3493)
                </div>
                <p className="text-[11px] text-slate-400 leading-relaxed">
                  Exposes both the physical UPS and a custom <strong>Client UPS Name</strong> for
                  each Managed Host (e.g. <code>proxmox_1@webnut-ip:3493</code>).
                </p>
              </div>
              <div className="rounded-xl border border-slate-800 bg-surface-950/80 p-3.5">
                <div className="text-xs font-semibold text-white mb-1 flex items-center gap-1.5">
                  <Server className="h-3.5 w-3.5 text-emerald-400" />
                  NUT Client on Your Host
                </div>
                <p className="text-[11px] text-slate-400 leading-relaxed">
                  Runs <code>nut-monitor</code> (Linux) or built-in UPS client (Synology/TrueNAS)
                  and cleanly shuts down when WebNUT signals its Client UPS Name.
                </p>
              </div>
            </div>

            <div className="rounded-xl border border-sky-500/25 bg-sky-500/5 px-3.5 py-2.5 text-xs text-sky-100">
              <strong>Client UPS Name vs. Physical UPS Name:</strong> Always pick your{" "}
              <strong>Managed Host</strong> (if registered) so the client uses its dedicated{" "}
              <strong>Client UPS Name</strong> (e.g. <code>proxmox_1</code>). That lets you change
              each host&apos;s shutdown battery % or on-battery delay in the WebNUT UI without ever
              editing config files on the host again. Using the raw physical UPS name (e.g.{" "}
              <code>ups1</code>) only shuts down when the UPS itself hits Low Battery.
            </div>
          </div>

          {/* Section 2: Two Ways to Set Up */}
          <div className="space-y-2.5">
            <h4 className="text-xs font-semibold uppercase tracking-wider text-indigo-300 flex items-center gap-1.5">
              <Terminal className="h-3.5 w-3.5" />
              2. Two Ways to Set Up a Client
            </h4>
            <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
              <div className="rounded-xl border border-emerald-500/25 bg-surface-950/70 p-3.5 space-y-1">
                <div className="flex items-center gap-1.5 text-xs font-semibold text-emerald-300">
                  <CheckCircle2 className="h-3.5 w-3.5" />
                  Option A: Automatic SSH Deploy (Recommended for Linux / Proxmox)
                </div>
                <p className="text-[11px] text-slate-300 leading-relaxed">
                  From <strong>Managed Hosts → Connect Client</strong> (or right below when a host
                  is selected), WebNUT installs <code>nut-client</code>, writes{" "}
                  <code>nut.conf</code> and <code>upsmon.conf</code>, and starts{" "}
                  <code>nut-monitor</code> automatically over SSH.
                </p>
              </div>
              <div className="rounded-xl border border-slate-800 bg-surface-950/70 p-3.5 space-y-1">
                <div className="flex items-center gap-1.5 text-xs font-semibold text-slate-200">
                  <Terminal className="h-3.5 w-3.5 text-indigo-400" />
                  Option B: Manual Script or GUI Values (NAS / Windows / Manual Linux)
                </div>
                <p className="text-[11px] text-slate-300 leading-relaxed">
                  Choose your OS below to generate a one-line install script (Linux) or copy-paste
                  GUI values (<strong>TrueNAS</strong>, <strong>Synology DSM</strong>,{" "}
                  <strong>Windows WinNUT</strong>).
                </p>
              </div>
            </div>
          </div>

          {/* Section 3: Plain-English Glossary */}
          <div className="space-y-2">
            <h4 className="text-xs font-semibold uppercase tracking-wider text-indigo-300 flex items-center gap-1.5">
              <HelpCircle className="h-3.5 w-3.5" />
              3. What Each Setting Means
            </h4>
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-2.5 text-[11px]">
              <div className="rounded-lg border border-slate-800/80 bg-surface-950/60 p-2.5">
                <div className="font-semibold text-slate-200">WebNUT Server IP &amp; Port</div>
                <p className="text-slate-400 mt-0.5">
                  The LAN IP of this WebNUT machine and port <code>3493</code> where clients poll
                  status.
                </p>
              </div>
              <div className="rounded-lg border border-slate-800/80 bg-surface-950/60 p-2.5">
                <div className="font-semibold text-slate-200">Client UPS Name</div>
                <p className="text-slate-400 mt-0.5">
                  The UPS identifier in <code>MONITOR &lt;name&gt;@&lt;ip&gt;</code>. Selecting a
                  Managed Host fills this automatically.
                </p>
              </div>
              <div className="rounded-lg border border-slate-800/80 bg-surface-950/60 p-2.5">
                <div className="font-semibold text-slate-200">Monitor Username &amp; Password</div>
                <p className="text-slate-400 mt-0.5">
                  Secondary NUT login used by clients to read UPS status. Create one reusable login
                  under <strong>Saved Monitor Accounts</strong>.
                </p>
              </div>
              <div className="rounded-lg border border-slate-800/80 bg-surface-950/60 p-2.5">
                <div className="font-semibold text-slate-200">Use sudo in install script</div>
                <p className="text-slate-400 mt-0.5">
                  Keep <strong>ON</strong> for normal Linux users (Ubuntu/Debian/RHEL). Turn{" "}
                  <strong>OFF</strong> on Proxmox VE or root shells where <code>sudo</code> isn&apos;t
                  installed.
                </p>
              </div>
              <div className="rounded-lg border border-slate-800/80 bg-surface-950/60 p-2.5">
                <div className="font-semibold text-slate-200">Final Shutdown Delay (Advanced)</div>
                <p className="text-slate-400 mt-0.5">
                  Seconds (<code>FINALDELAY</code>) the host waits after receiving a shutdown signal
                  before halting (default <code>5s</code>).
                </p>
              </div>
              <div className="rounded-lg border border-slate-800/80 bg-surface-950/60 p-2.5">
                <div className="font-semibold text-slate-200">Live Clients &amp; Saved Configs</div>
                <p className="text-slate-400 mt-0.5">
                  Once running, your host appears in <strong>Live Connected Clients</strong> and
                  its generated script is archived under the <strong>Saved Configs</strong> tab.
                </p>
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
