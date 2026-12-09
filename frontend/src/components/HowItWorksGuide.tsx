import { useState } from "react";
import { ArrowRight, ChevronDown, ChevronRight, HelpCircle, Radio, Server, Zap } from "lucide-react";

interface HowItWorksGuideProps {
  storageKey: string;
  focusArea?: "ups" | "hosts";
}

export function HowItWorksGuide({ storageKey, focusArea = "ups" }: HowItWorksGuideProps) {
  const [collapsed, setCollapsed] = useState<boolean>(() => {
    try {
      return localStorage.getItem(storageKey) === "1";
    } catch {
      return false;
    }
  });

  const toggle = () => {
    const next = !collapsed;
    setCollapsed(next);
    try {
      localStorage.setItem(storageKey, next ? "1" : "0");
    } catch {
      // ignore storage errors
    }
  };

  return (
    <div className="rounded-2xl border border-indigo-500/25 bg-indigo-500/5 overflow-hidden">
      <button
        type="button"
        onClick={toggle}
        className="w-full px-4 py-3 flex items-center justify-between text-left hover:bg-indigo-500/10 transition-colors"
      >
        <div className="flex items-center gap-2 text-xs font-semibold text-indigo-200">
          <HelpCircle className="h-4 w-4 text-indigo-400 shrink-0" />
          <span>How UPS, WebNUT Server &amp; Clients Connect</span>
          <span className="text-[11px] font-normal text-slate-400 hidden sm:inline">
            — quick 3-step overview
          </span>
        </div>
        <span className="inline-flex items-center gap-1 text-[11px] text-indigo-300">
          {collapsed ? "Show guide" : "Hide guide"}
          {collapsed ? <ChevronRight className="h-3.5 w-3.5" /> : <ChevronDown className="h-3.5 w-3.5" />}
        </span>
      </button>

      {!collapsed && (
        <div className="px-4 pb-4 pt-1 border-t border-indigo-500/15 space-y-3">
          <div className="grid grid-cols-1 md:grid-cols-3 gap-3 pt-2">
            <div
              className={`rounded-xl border p-3 ${
                focusArea === "ups"
                  ? "border-indigo-500/40 bg-surface-950/80"
                  : "border-slate-800 bg-surface-950/60"
              }`}
            >
              <div className="flex items-center gap-2 text-xs font-semibold text-white mb-1">
                <Zap className="h-3.5 w-3.5 text-amber-400" />
                1. Connect Your UPS
              </div>
              <p className="text-[11px] text-slate-400 leading-relaxed">
                Plug in a <strong>USB / Serial</strong> UPS, add a network <strong>SNMP UPS</strong>,
                or point WebNUT at an <strong>External NUT Server</strong>.
              </p>
            </div>

            <div className="rounded-xl border border-slate-800 bg-surface-950/60 p-3">
              <div className="flex items-center gap-2 text-xs font-semibold text-white mb-1">
                <Radio className="h-3.5 w-3.5 text-sky-400" />
                2. WebNUT NUT Server (:3493)
              </div>
              <p className="text-[11px] text-slate-400 leading-relaxed">
                WebNUT serves a dedicated <strong>Client UPS Name</strong> per host on port{" "}
                <code>3493</code> so shutdown battery % and disconnect rules are controlled right
                from this UI.
              </p>
            </div>

            <div
              className={`rounded-xl border p-3 ${
                focusArea === "hosts"
                  ? "border-indigo-500/40 bg-surface-950/80"
                  : "border-slate-800 bg-surface-950/60"
              }`}
            >
              <div className="flex items-center gap-2 text-xs font-semibold text-white mb-1">
                <Server className="h-3.5 w-3.5 text-emerald-400" />
                3. Managed Hosts &amp; Clients
              </div>
              <p className="text-[11px] text-slate-400 leading-relaxed">
                Add each server under <strong>Managed Hosts</strong> for shutdown &amp; Wake-on-LAN
                recovery, then click <strong>Connect Client</strong> to deploy or generate its NUT
                config.
              </p>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-[11px] text-slate-400">
            <span className="inline-flex items-center gap-1">
              <ArrowRight className="h-3 w-3 text-indigo-400" />
              <strong>External NUT Server</strong> = upstream NUT server WebNUT reads from.
            </span>
            <span className="inline-flex items-center gap-1">
              <ArrowRight className="h-3 w-3 text-indigo-400" />
              <strong>Remote Nodes (Repeaters)</strong> = optional secondary Pis/containers for
              remote USB UPSes or cross-VLAN Wake-on-LAN.
            </span>
          </div>
        </div>
      )}
    </div>
  );
}
