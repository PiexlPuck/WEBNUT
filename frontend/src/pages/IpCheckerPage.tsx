import { useEffect, useMemo, useState } from "react";
import { Loader2, Plus, RefreshCw, Search, Trash2 } from "lucide-react";
import { api, ApiError } from "../api/client";
import { ConfirmDialog } from "../components/ConfirmDialog";
import type { DiscoveredIpEntry, IpCheckerStatus } from "../types";

interface IpCheckerPageProps {
  onAddAsHost?: (draft: { name: string; ip_or_host: string }) => void;
}

export function IpCheckerPage({ onAddAsHost }: IpCheckerPageProps) {
  const [status, setStatus] = useState<IpCheckerStatus | null>(null);
  const [entries, setEntries] = useState<DiscoveredIpEntry[]>([]);
  const [subnet, setSubnet] = useState("");
  const [search, setSearch] = useState("");
  const [loading, setLoading] = useState(true);
  const [scanning, setScanning] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [banner, setBanner] = useState<string | null>(null);
  const [confirmClearOpen, setConfirmClearOpen] = useState(false);
  const [clearing, setClearing] = useState(false);

  const loadData = async () => {
    setLoading(true);
    setError(null);
    try {
      const [st, list] = await Promise.all([
        api.getIpCheckerStatus(),
        api.getIpCheckerEntries(),
      ]);
      setStatus(st);
      setEntries(list);
      setSubnet((prev) => prev || st.last_scan_subnet || st.detected_subnets[0] || "192.168.1.0/24");
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Failed to load Active IP Checker data");
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void loadData();
  }, []);

  const handleScan = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = subnet.trim();
    if (!trimmed) return;
    setScanning(true);
    setError(null);
    setBanner(null);
    try {
      const res = await api.runIpCheckerScan(trimmed);
      setEntries(res.entries);
      setBanner(
        `Scan complete on ${res.subnet}: ${res.active_count} active host(s) found out of ${res.scanned_count} IP(s). Saved to database.`
      );
      const st = await api.getIpCheckerStatus();
      setStatus(st);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Active IP scan failed");
    } finally {
      setScanning(false);
    }
  };

  const handleDeleteEntry = async (entryId: number) => {
    setError(null);
    try {
      await api.deleteIpCheckerEntry(entryId);
      setEntries((prev) => prev.filter((item) => item.id !== entryId));
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Failed to delete entry");
    }
  };

  const handleClearAll = async () => {
    setError(null);
    setBanner(null);
    setClearing(true);
    try {
      const res = await api.clearIpCheckerEntries();
      setEntries([]);
      setBanner(`Cleared ${res.deleted} saved IP record(s) from database.`);
      const st = await api.getIpCheckerStatus();
      setStatus(st);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Failed to clear saved entries");
    } finally {
      setClearing(false);
      setConfirmClearOpen(false);
    }
  };

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return entries;
    return entries.filter(
      (item) =>
        item.ip_address.toLowerCase().includes(q) ||
        item.hostname.toLowerCase().includes(q)
    );
  }, [entries, search]);

  return (
    <div className="space-y-6">
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
        <div>
          <h2 className="text-xl font-bold text-white flex items-center gap-2">
            <Search className="h-5 w-5 text-indigo-400" />
            Active IP Checker
          </h2>
          <p className="text-xs text-slate-400 mt-1">
            Manual-only LAN scanner available during NUT Migration Mode. Only runs when you click
            Scan Now and replaces any previous saved scan results with the new IP addresses &amp; hostnames.
          </p>
        </div>
        <button
          type="button"
          onClick={() => void loadData()}
          disabled={loading || scanning}
          className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-surface-800 hover:bg-surface-700 border border-slate-700 text-xs font-medium text-slate-200 disabled:opacity-50 self-start sm:self-auto"
        >
          <RefreshCw className={`h-3.5 w-3.5 ${loading ? "animate-spin" : ""}`} />
          Refresh
        </button>
      </div>

      {/* Manual Scan Bar */}
      <form
        onSubmit={(e) => void handleScan(e)}
        className="rounded-xl bg-surface-900 border border-slate-800 p-4 space-y-3"
      >
        <div className="flex flex-col sm:flex-row gap-3 sm:items-end">
          <div className="flex-1">
            <label className="block text-xs font-medium text-slate-300 mb-1.5">
              Target IPv4 Subnet (CIDR, up to /22)
            </label>
            <input
              required
              value={subnet}
              onChange={(e) => setSubnet(e.target.value)}
              placeholder="e.g., 192.168.100.0/24"
              className="w-full rounded-lg bg-surface-950 border border-slate-700 px-3 py-2 text-sm font-mono text-white"
            />
          </div>
          <button
            type="submit"
            disabled={scanning || !subnet.trim()}
            className="inline-flex items-center justify-center gap-2 px-4 py-2 rounded-lg bg-indigo-600 hover:bg-indigo-500 text-xs font-semibold text-white disabled:opacity-50"
          >
            {scanning ? (
              <>
                <Loader2 className="h-4 w-4 animate-spin" />
                Scanning Subnet...
              </>
            ) : (
              <>
                <Search className="h-4 w-4" />
                Scan Now
              </>
            )}
          </button>
        </div>

        {status?.detected_subnets && status.detected_subnets.length > 0 && (
          <div className="flex flex-wrap items-center gap-2 text-[11px] text-slate-400">
            <span>Detected LAN subnets:</span>
            {status.detected_subnets.map((cidr) => (
              <button
                key={cidr}
                type="button"
                onClick={() => setSubnet(cidr)}
                className="px-2 py-0.5 rounded bg-surface-800 hover:bg-surface-700 border border-slate-700 font-mono text-indigo-300"
              >
                {cidr}
              </button>
            ))}
          </div>
        )}
      </form>

      {error && (
        <div className="rounded-lg border border-rose-500/40 bg-rose-500/10 px-4 py-3 text-xs text-rose-300">
          {error}
        </div>
      )}

      {banner && (
        <div className="rounded-lg border border-emerald-500/40 bg-emerald-500/10 px-4 py-3 text-xs text-emerald-300">
          {banner}
        </div>
      )}

      {/* Saved Results Table */}
      <div className="rounded-xl bg-surface-900 border border-slate-800 overflow-hidden">
        <div className="p-4 border-b border-slate-800 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div className="text-xs text-slate-300">
            <span className="font-semibold text-white">{entries.length}</span> saved IP record(s)
            {status?.last_scan_at && (
              <span className="text-slate-400 ml-2">
                • Last scan: {new Date(status.last_scan_at).toLocaleString()}
              </span>
            )}
          </div>
          <div className="flex flex-wrap items-center gap-2 w-full sm:w-auto">
            <input
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Filter IP or hostname..."
              className="rounded-lg bg-surface-950 border border-slate-700 px-3 py-1.5 text-xs text-white flex-1 min-w-0 sm:w-48"
            />
            {entries.length > 0 && (
              <button
                type="button"
                onClick={() => setConfirmClearOpen(true)}
                className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg bg-rose-500/15 hover:bg-rose-500/25 border border-rose-500/30 text-xs font-medium text-rose-300 shrink-0"
              >
                <Trash2 className="h-3.5 w-3.5" />
                Clear Saved
              </button>
            )}
          </div>
        </div>

        {loading ? (
          <div className="p-8 text-center text-xs text-slate-400">Loading saved IPs...</div>
        ) : filtered.length === 0 ? (
          <div className="p-8 text-center text-xs text-slate-400">
            {entries.length === 0
              ? 'No saved IPs yet. Enter your subnet and click "Scan Now" to discover active hosts.'
              : "No saved IPs match your filter."}
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead className="bg-surface-950/60 text-slate-400 uppercase text-[11px]">
                <tr>
                  <th className="px-4 py-2.5 font-semibold">IP Address</th>
                  <th className="px-4 py-2.5 font-semibold">Hostname</th>
                  <th className="px-4 py-2.5 font-semibold">Last Seen</th>
                  <th className="px-4 py-2.5 font-semibold text-right">Action</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-800/70">
                {filtered.map((item) => (
                  <tr key={item.id} className="hover:bg-surface-800/40">
                    <td className="px-4 py-2.5 font-mono text-white">{item.ip_address}</td>
                    <td className="px-4 py-2.5 text-slate-200">
                      {item.hostname || <span className="text-slate-500">—</span>}
                    </td>
                    <td className="px-4 py-2.5 text-slate-400">
                      {new Date(item.last_seen_at).toLocaleString()}
                    </td>
                    <td className="px-4 py-2.5 text-right whitespace-nowrap space-x-1.5">
                      {onAddAsHost && (
                        <button
                          type="button"
                          onClick={() =>
                            onAddAsHost({
                              name: item.hostname ? item.hostname.split(".")[0] : item.ip_address,
                              ip_or_host: item.ip_address,
                            })
                          }
                          title="Add to Managed Hosts"
                          className="inline-flex items-center gap-1 px-2 py-1 rounded bg-indigo-600/20 hover:bg-indigo-600/35 border border-indigo-500/30 text-[11px] font-medium text-indigo-200"
                        >
                          <Plus className="h-3 w-3" />
                          Add Host
                        </button>
                      )}
                      <button
                        type="button"
                        onClick={() => void handleDeleteEntry(item.id)}
                        title="Remove entry"
                        className="p-1 rounded text-slate-400 hover:text-rose-300 hover:bg-rose-500/10"
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

      <ConfirmDialog
        open={confirmClearOpen}
        title="Clear Saved IP Records"
        message={`Delete all ${entries.length} saved IP scan record(s) from the database?`}
        confirmLabel="Clear Saved"
        busy={clearing}
        onConfirm={() => void handleClearAll()}
        onCancel={() => setConfirmClearOpen(false)}
      />
    </div>
  );
}
