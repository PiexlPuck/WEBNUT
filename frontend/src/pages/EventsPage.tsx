import { useCallback, useEffect, useState } from "react";
import { ChevronDown, ChevronRight, FileArchive, RefreshCw, Search, Trash2 } from "lucide-react";
import { api } from "../api/client";
import { ConfirmDialog } from "../components/ConfirmDialog";
import { SeverityBadge } from "../components/StatusBadge";
import type { EventLogEntry } from "../types";

interface EventsPageProps {
  latestEventId?: number | null;
  onOpenSupportBundle?: () => void;
}

export function EventsPage({ latestEventId = null, onOpenSupportBundle }: EventsPageProps) {
  const [items, setItems] = useState<EventLogEntry[]>([]);
  const [total, setTotal] = useState(0);
  const [category, setCategory] = useState("all");
  const [severity, setSeverity] = useState("all");
  const [search, setSearch] = useState("");
  const [offset, setOffset] = useState(0);
  const [expandedId, setExpandedId] = useState<number | null>(null);
  const [confirmClearOpen, setConfirmClearOpen] = useState(false);
  const [clearing, setClearing] = useState(false);
  const limit = 30;

  const loadEvents = useCallback(async () => {
    const res = await api.getEvents({ category, severity, search, limit, offset });
    setItems(res.items);
    setTotal(res.total);
  }, [category, severity, search, offset]);

  useEffect(() => {
    void loadEvents();
  }, [loadEvents]);

  useEffect(() => {
    if (latestEventId !== null && offset === 0) {
      void loadEvents();
    }
  }, [latestEventId, offset, loadEvents]);

  const handleConfirmClear = async () => {
    setClearing(true);
    try {
      await api.clearEvents();
      setOffset(0);
      setConfirmClearOpen(false);
      await loadEvents();
    } finally {
      setClearing(false);
    }
  };

  return (
    <div className="space-y-6">
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
        <div>
          <h2 className="text-2xl font-bold text-white tracking-tight">Event &amp; Audit Log</h2>
          <p className="text-sm text-slate-400">
            Timeline of UPS power transitions, NUT config reloads, WoL packets, and notifications
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {onOpenSupportBundle && (
            <button
              type="button"
              onClick={onOpenSupportBundle}
              className="inline-flex items-center gap-1.5 px-3 py-2 rounded-lg bg-indigo-600/20 hover:bg-indigo-600/30 border border-indigo-500/40 text-xs font-medium text-indigo-200"
            >
              <FileArchive className="h-3.5 w-3.5 text-indigo-400 shrink-0" />
              Create Support Bundle
            </button>
          )}
          <button
            type="button"
            onClick={() => void loadEvents()}
            className="inline-flex items-center gap-1.5 px-3 py-2 rounded-lg bg-surface-800 hover:bg-surface-700 border border-slate-700 text-xs font-medium text-slate-200"
          >
            <RefreshCw className="h-3.5 w-3.5 shrink-0" />
            Refresh
          </button>
          <button
            type="button"
            onClick={() => setConfirmClearOpen(true)}
            className="inline-flex items-center gap-1.5 px-3 py-2 rounded-lg bg-rose-500/15 hover:bg-rose-500/25 border border-rose-500/30 text-xs font-medium text-rose-300"
          >
            <Trash2 className="h-3.5 w-3.5 shrink-0" />
            Clear Log
          </button>
        </div>
      </div>

      {/* Filters */}
      <div className="rounded-xl border border-slate-800 bg-surface-900 p-4 grid grid-cols-1 sm:grid-cols-4 gap-3">
        <div className="sm:col-span-2 relative">
          <Search className="h-4 w-4 text-slate-500 absolute left-3 top-2.5" />
          <input
            type="text"
            value={search}
            onChange={(e) => {
              setOffset(0);
              setSearch(e.target.value);
            }}
            placeholder="Search messages, event types, details..."
            className="w-full rounded-lg bg-surface-950 border border-slate-700 pl-9 pr-3 py-2 text-sm text-white"
          />
        </div>
        <select
          value={category}
          onChange={(e) => {
            setOffset(0);
            setCategory(e.target.value);
          }}
          className="w-full rounded-lg bg-surface-950 border border-slate-700 px-3 py-2 text-sm text-slate-200"
        >
          <option value="all">All Categories</option>
          <option value="ups">UPS</option>
          <option value="orchestrator">Orchestrator</option>
          <option value="wol">Wake-on-LAN</option>
          <option value="nut_config">NUT Config</option>
          <option value="nut_service">NUT Services</option>
          <option value="notification">Notifications</option>
          <option value="hosts">Hosts</option>
          <option value="repeater">Remote Nodes</option>
          <option value="system">System</option>
        </select>
        <select
          value={severity}
          onChange={(e) => {
            setOffset(0);
            setSeverity(e.target.value);
          }}
          className="w-full rounded-lg bg-surface-950 border border-slate-700 px-3 py-2 text-sm text-slate-200"
        >
          <option value="all">All Severities</option>
          <option value="info">Info</option>
          <option value="success">Success</option>
          <option value="warning">Warning</option>
          <option value="error">Error</option>
        </select>
      </div>

      {/* Events List */}
      <div className="rounded-2xl border border-slate-800 bg-surface-900 overflow-hidden">
        <div className="divide-y divide-slate-800/70">
          {items.map((ev) => {
            const expanded = expandedId === ev.id;
            return (
              <div key={ev.id} className="p-3.5 sm:p-4 hover:bg-surface-800/30">
                <div className="flex flex-col sm:flex-row sm:items-start sm:justify-between gap-1.5 sm:gap-4">
                  <div className="flex items-start gap-2.5 min-w-0 flex-1">
                    <button
                      type="button"
                      onClick={() => setExpandedId(expanded ? null : ev.id)}
                      aria-label={expanded ? "Collapse event details" : "Expand event details"}
                      className="p-1 -ml-1 rounded text-slate-500 hover:text-slate-200 shrink-0 disabled:opacity-30"
                      disabled={!ev.details}
                    >
                      {ev.details ? (
                        expanded ? (
                          <ChevronDown className="h-4 w-4" />
                        ) : (
                          <ChevronRight className="h-4 w-4" />
                        )
                      ) : (
                        <span className="inline-block w-4 h-4" />
                      )}
                    </button>
                    <div className="min-w-0 flex-1 space-y-1">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <SeverityBadge severity={ev.severity} />
                        <span className="sm:hidden text-[11px] text-slate-400 font-mono">
                          {new Date(ev.timestamp).toLocaleString()}
                        </span>
                      </div>
                      <p className="text-sm text-slate-100 break-words leading-snug">
                        {ev.message}
                      </p>
                      <p className="text-xs text-slate-500 font-mono break-all">
                        {ev.category} • {ev.event_type}
                      </p>
                    </div>
                  </div>
                  <span className="hidden sm:inline text-xs text-slate-400 font-mono shrink-0">
                    {new Date(ev.timestamp).toLocaleString()}
                  </span>
                </div>
                {expanded && ev.details && (
                  <pre className="mt-3 sm:ml-7 p-3 rounded-lg bg-surface-950 border border-slate-800 text-xs text-slate-300 font-mono overflow-x-auto">
                    {JSON.stringify(ev.details, null, 2)}
                  </pre>
                )}
              </div>
            );
          })}
          {items.length === 0 && (
            <div className="p-8 text-center text-sm text-slate-500">
              No matching events found.
            </div>
          )}
        </div>

        {total > limit && (
          <div className="px-4 py-3 border-t border-slate-800 flex flex-wrap items-center justify-between gap-2 text-xs text-slate-400">
            <span>
              Showing {offset + 1}–{Math.min(offset + limit, total)} of {total}
            </span>
            <div className="flex items-center gap-2">
              <button
                type="button"
                disabled={offset === 0}
                onClick={() => setOffset(Math.max(0, offset - limit))}
                className="px-3 py-1.5 rounded bg-surface-800 hover:bg-surface-700 disabled:opacity-40 text-slate-200"
              >
                Previous
              </button>
              <button
                type="button"
                disabled={offset + limit >= total}
                onClick={() => setOffset(offset + limit)}
                className="px-3 py-1.5 rounded bg-surface-800 hover:bg-surface-700 disabled:opacity-40 text-slate-200"
              >
                Next
              </button>
            </div>
          </div>
        )}
      </div>

      <ConfirmDialog
        open={confirmClearOpen}
        title="Clear Entire Activity Log"
        message="Delete all recorded event and audit log entries? This cannot be undone."
        confirmLabel="Clear Log"
        busy={clearing}
        onConfirm={() => void handleConfirmClear()}
        onCancel={() => setConfirmClearOpen(false)}
      />
    </div>
  );
}
