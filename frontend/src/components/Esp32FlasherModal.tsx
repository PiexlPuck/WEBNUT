import { useEffect, useRef, useState } from "react";
import {
  AlertTriangle,
  BookOpen,
  Cable,
  Check,
  Copy,
  Cpu,
  Download,
  ExternalLink,
  KeyRound,
  Lock,
  Play,
  Radio,
  ShieldCheck,
  Square,
  Terminal,
  Upload,
  Usb,
  Zap,
} from "lucide-react";
import { api, ApiError } from "../api/client";
import type {
  RepeaterJoinTokenCreateResponse,
  SatelliteFirmwareInfo,
} from "../types";
import { copyToClipboard } from "../utils/clipboard";
import { Modal } from "./Modal";

interface Esp32FlasherModalProps {
  open: boolean;
  onClose: () => void;
  onTokenCreated?: () => Promise<void> | void;
  initialTab?: "guide" | "flash" | "pair";
}

interface WebSerialPort {
  readonly readable: ReadableStream<Uint8Array> | null;
  open(options: { baudRate: number }): Promise<void>;
  close(): Promise<void>;
}

interface NavigatorWithWebSerial {
  serial?: {
    requestPort(): Promise<WebSerialPort>;
  };
}

function getWebSerial() {
  if (typeof navigator === "undefined") return undefined;
  return (navigator as unknown as NavigatorWithWebSerial).serial;
}

type FirmwareChoice = "real" | "sim" | "custom";

export function Esp32FlasherModal({
  open,
  onClose,
  onTokenCreated,
  initialTab = "guide",
}: Esp32FlasherModalProps) {
  const [tab, setTab] = useState<"guide" | "flash" | "pair">(initialTab);
  const [wiringMode, setWiringMode] = useState<"usb_hid" | "rs232">("usb_hid");
  const [fwInfo, setFwInfo] = useState<SatelliteFirmwareInfo | null>(null);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  // Web Serial Flasher state
  const [fwChoice, setFwChoice] = useState<FirmwareChoice>("real");
  const [customBinFile, setCustomBinFile] = useState<File | null>(null);
  const [eraseAll, setEraseAll] = useState(false);
  const [flashing, setFlashing] = useState(false);
  const [flashPct, setFlashPct] = useState<number | null>(null);
  const [flashStatus, setFlashStatus] = useState<string>("");
  const [flashError, setFlashError] = useState<string | null>(null);
  const [logs, setLogs] = useState<string[]>([]);

  // Live Serial Monitor state
  const [monitoring, setMonitoring] = useState(false);
  const monitorPortRef = useRef<WebSerialPort | null>(null);
  const monitorReaderRef = useRef<ReadableStreamDefaultReader<Uint8Array> | null>(null);
  const logBoxRef = useRef<HTMLPreElement | null>(null);

  // Inline Join Token generator
  const [tokenLabel, setTokenLabel] = useState("esp32-ups");
  const [tokenHours, setTokenHours] = useState(24);
  const [creatingToken, setCreatingToken] = useState(false);
  const [createdToken, setCreatedToken] = useState<RepeaterJoinTokenCreateResponse | null>(null);

  const isSecure = typeof window !== "undefined" && window.isSecureContext;
  const hasWebSerial =
    typeof navigator !== "undefined" && "serial" in navigator;

  useEffect(() => {
    if (open) {
      setTab(initialTab);
      void api
        .getSatelliteFirmwareInfo()
        .then(setFwInfo)
        .catch(() => setFwInfo(null));
    } else {
      void stopSerialMonitor();
    }
  }, [open, initialTab]);

  useEffect(() => {
    if (logBoxRef.current) {
      logBoxRef.current.scrollTop = logBoxRef.current.scrollHeight;
    }
  }, [logs]);

  const appendLog = (line: string) => {
    setLogs((prev) => {
      const next = [...prev, line];
      return next.length > 350 ? next.slice(next.length - 350) : next;
    });
  };

  const copyText = async (key: string, value: string) => {
    const ok = await copyToClipboard(value);
    if (ok) {
      setCopiedKey(key);
      window.setTimeout(() => setCopiedKey(null), 2000);
    }
  };

  const stopSerialMonitor = async () => {
    try {
      if (monitorReaderRef.current) {
        await monitorReaderRef.current.cancel();
        monitorReaderRef.current.releaseLock();
        monitorReaderRef.current = null;
      }
      if (monitorPortRef.current) {
        await monitorPortRef.current.close();
        monitorPortRef.current = null;
      }
    } catch {
      // ignore close errors
    } finally {
      setMonitoring(false);
    }
  };

  const startSerialMonitor = async () => {
    const serial = getWebSerial();
    if (!hasWebSerial || !serial) return;
    setFlashError(null);
    await stopSerialMonitor();
    try {
      const port = await serial.requestPort();
      await port.open({ baudRate: 115200 });
      monitorPortRef.current = port;
      setMonitoring(true);
      appendLog("--- Serial Monitor opened @ 115200 baud ---");
      const decoder = new TextDecoder();
      if (port.readable) {
        const reader = port.readable.getReader();
        monitorReaderRef.current = reader;
        while (true) {
          const { value, done } = await reader.read();
          if (done) break;
          if (value) {
            const chunk = decoder.decode(value, { stream: true });
            chunk
              .split(/\r?\n/)
              .filter((l) => l.length > 0)
              .forEach((l) => appendLog(l));
          }
        }
      }
    } catch (err) {
      if (err instanceof Error && err.name !== "NotFoundError") {
        setFlashError(err.message);
      }
    } finally {
      await stopSerialMonitor();
    }
  };

  const loadFirmwareBytes = async (): Promise<Uint8Array> => {
    if (fwChoice === "custom") {
      if (!customBinFile) {
        throw new Error("Select a merged factory .bin file first.");
      }
      const ab = await customBinFile.arrayBuffer();
      return new Uint8Array(ab);
    }
    const url =
      fwChoice === "sim"
        ? fwInfo?.sim_factory_bin_url ||
          "https://github.com/PiexlPuck/WEBNUT/releases/latest/download/webnut-esp32s3-sim-factory.bin"
        : fwInfo?.factory_bin_url ||
          "https://github.com/PiexlPuck/WEBNUT/releases/latest/download/webnut-esp32s3-factory.bin";

    appendLog(`Downloading firmware image: ${url}`);
    const resp = await fetch(url);
    if (!resp.ok) {
      throw new Error(
        `Could not download prebuilt binary (HTTP ${resp.status}). Use the Hosted HTTPS Web Flasher, upload a local .bin, or download the Firmware Source .zip below.`
      );
    }
    const ab = await resp.arrayBuffer();
    return new Uint8Array(ab);
  };

  const handleBrowserFlash = async () => {
    const serial = getWebSerial();
    if (!hasWebSerial || !serial) return;
    setFlashError(null);
    setFlashStatus("Preparing firmware...");
    setFlashPct(0);
    setFlashing(true);
    await stopSerialMonitor();

    let transportRef: { disconnect: () => Promise<void> } | null = null;
    try {
      const imageBytes = await loadFirmwareBytes();
      appendLog(`Loaded firmware image (${(imageBytes.byteLength / 1024).toFixed(1)} KB)`);

      const { ESPLoader, Transport } = await import("esptool-js");
      const port = await serial.requestPort();
      const transport = new Transport(
        port as unknown as ConstructorParameters<typeof Transport>[0],
        false
      );
      transportRef = transport;

      const loader = new ESPLoader({
        transport,
        baudrate: 460800,
        romBaudrate: 115200,
        terminal: {
          clean: () => setLogs([]),
          writeLine: (data: string) => appendLog(data),
          write: (data: string) => {
            const trimmed = data.replace(/\r|\n/g, "").trim();
            if (trimmed) appendLog(trimmed);
          },
        },
      });

      setFlashStatus("Connecting to ESP32-S3 bootloader (hold BOOT + tap RST if needed)...");
      const chip = await loader.main();
      appendLog(`Connected to chip: ${chip}`);

      setFlashStatus("Writing firmware to flash @ 0x0...");
      await loader.writeFlash({
        fileArray: [{ data: imageBytes, address: 0x0 }],
        flashSize: "keep",
        flashMode: "keep",
        flashFreq: "keep",
        eraseAll,
        compress: true,
        reportProgress: (_idx: number, written: number, total: number) => {
          const pct = total > 0 ? Math.min(100, Math.round((written / total) * 100)) : 0;
          setFlashPct(pct);
          setFlashStatus(`Flashing ESP32-S3... ${pct}%`);
        },
      });

      await loader.after("hard_reset");
      setFlashPct(100);
      setFlashStatus("Flash complete! ESP32-S3 rebooted — switch to Step 3 to pair.");
      appendLog("=== Flash complete! Connect to WebNUT-Setup-XXXX Wi-Fi or open Serial Monitor ===");
    } catch (err) {
      if (err instanceof Error && err.name === "NotFoundError") {
        setFlashStatus("");
      } else {
        const msg = err instanceof Error ? err.message : "ESP32-S3 flashing failed";
        setFlashError(msg);
        appendLog(`ERROR: ${msg}`);
      }
    } finally {
      if (transportRef) {
        try {
          await transportRef.disconnect();
        } catch {
          // ignore
        }
      }
      setFlashing(false);
    }
  };

  const handleGenerateToken = async (e: React.FormEvent) => {
    e.preventDefault();
    setCreatingToken(true);
    setFlashError(null);
    try {
      const res = await api.createRepeaterToken({
        label: tokenLabel.trim() || "esp32-ups",
        expires_hours: tokenHours,
        max_uses: 1,
      });
      setCreatedToken(res);
      if (onTokenCreated) await onTokenCreated();
    } catch (err) {
      setFlashError(
        err instanceof ApiError ? err.message : "Failed to generate join token"
      );
    } finally {
      setCreatingToken(false);
    }
  };

  const currentOrigin =
    typeof window !== "undefined" ? window.location.origin : "http://192.168.1.50:8765";
  const hostedFlasherUrl =
    fwInfo?.hosted_web_flasher_url || "https://piexlpuck.github.io/WEBNUT/";
  const pioCmd =
    fwChoice === "sim"
      ? "cd firmware/esp32-s3-satellite && pio run -e esp32-s3-sim -t upload"
      : "cd firmware/esp32-s3-satellite && pio run -e esp32-s3 -t upload";

  return (
    <Modal
      open={open}
      title="ESP32-S3 Telemetry Satellite — Guide, Wiring & Flasher"
      onClose={() => !flashing && onClose()}
      maxWidth="max-w-3xl"
    >
      <div className="space-y-5">
        {/* Top Step Tabs */}
        <div className="grid grid-cols-1 sm:grid-cols-3 gap-1.5 p-1 rounded-xl bg-surface-950 border border-slate-800">
          <button
            type="button"
            onClick={() => setTab("guide")}
            className={`inline-flex items-center justify-center gap-2 px-3 py-2 rounded-lg text-xs font-medium transition-colors ${
              tab === "guide"
                ? "bg-indigo-600 text-white"
                : "text-slate-400 hover:text-white"
            }`}
          >
            <BookOpen className="h-3.5 w-3.5 shrink-0" />
            <span>1. How It Works &amp; Hardware</span>
          </button>
          <button
            type="button"
            onClick={() => setTab("flash")}
            className={`inline-flex items-center justify-center gap-2 px-3 py-2 rounded-lg text-xs font-medium transition-colors ${
              tab === "flash"
                ? "bg-cyan-600 text-white"
                : "text-slate-400 hover:text-white"
            }`}
          >
            <Cpu className="h-3.5 w-3.5 shrink-0" />
            <span>2. Flash ESP32-S3</span>
          </button>
          <button
            type="button"
            onClick={() => setTab("pair")}
            className={`inline-flex items-center justify-center gap-2 px-3 py-2 rounded-lg text-xs font-medium transition-colors ${
              tab === "pair"
                ? "bg-emerald-600 text-white"
                : "text-slate-400 hover:text-white"
            }`}
          >
            <KeyRound className="h-3.5 w-3.5 shrink-0" />
            <span>3. Generate Token &amp; Pair</span>
          </button>
        </div>

        {/* TAB 1: HOW IT WORKS & HARDWARE REQUIRED */}
        {tab === "guide" && (
          <div className="space-y-5">
            <div className="rounded-xl border border-cyan-500/30 bg-cyan-500/5 p-4 space-y-3">
              <div className="flex items-center gap-2 text-sm font-semibold text-cyan-300">
                <ShieldCheck className="h-4 w-4 shrink-0" />
                Why Use an ESP32-S3 Satellite?
              </div>
              <p className="text-xs text-slate-300 leading-relaxed">
                Instead of dedicating a full Raspberry Pi or Docker host to a remote closet,
                network rack, or second VLAN, a ~$5 <strong>ESP32-S3</strong> plugs directly
                into a remote UPS (or acts as a cross-VLAN Wake-on-LAN relay) and streams
                end-to-end encrypted telemetry back to this WebNUT server — with{" "}
                <strong>zero local NUT server</strong> on the microcontroller.
              </p>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5 pt-1 text-xs">
                <div className="rounded-lg bg-surface-950/80 border border-slate-800 p-3 space-y-1">
                  <div className="font-semibold text-white flex items-center gap-1.5">
                    <Usb className="h-3.5 w-3.5 text-indigo-400 shrink-0" />
                    1. Direct UPS Readout (No NUT)
                  </div>
                  <p className="text-slate-400 leading-relaxed">
                    Reads battery %, runtime, load, and OL/OB/LB flags via native USB-OTG HID
                    (`0x84`/`0x85`) or RS-232 Serial (`Megatec Q1`). WebNUT exposes it on port{" "}
                    <code>3493</code> like any local UPS.
                  </p>
                </div>
                <div className="rounded-lg bg-surface-950/80 border border-slate-800 p-3 space-y-1">
                  <div className="font-semibold text-white flex items-center gap-1.5">
                    <Radio className="h-3.5 w-3.5 text-sky-400 shrink-0" />
                    2. First-Boot Setup Portal
                  </div>
                  <p className="text-slate-400 leading-relaxed">
                    When unpaired, broadcasts a temporary <code>WebNUT-Setup-XXXX</code> Wi-Fi
                    hotspot (`http://192.168.4.1`) to configure Wi-Fi and pair with a one-time
                    Join Token (token never crosses the wire in plaintext).
                  </p>
                </div>
                <div className="rounded-lg bg-surface-950/80 border border-slate-800 p-3 space-y-1">
                  <div className="font-semibold text-white flex items-center gap-1.5">
                    <Lock className="h-3.5 w-3.5 text-emerald-400 shrink-0" />
                    3. Portal Lockdown &amp; AES-256-GCM
                  </div>
                  <p className="text-slate-400 leading-relaxed">
                    Immediately after pairing, the ESP32-S3 <strong>shuts down its local web server</strong>{" "}
                    completely. All telemetry &amp; WoL commands use P-256 ECDH + hardware
                    AES-256-GCM with monotonic anti-replay nonces.
                  </p>
                </div>
                <div className="rounded-lg bg-surface-950/80 border border-slate-800 p-3 space-y-1">
                  <div className="font-semibold text-white flex items-center gap-1.5">
                    <Zap className="h-3.5 w-3.5 text-amber-400 shrink-0" />
                    4. Server-Controlled Unpairing
                  </div>
                  <p className="text-slate-400 leading-relaxed">
                    Only clicking <strong>Unpair &amp; Remove</strong> in WebNUT sends a signed
                    revocation receipt to re-open the setup portal. (Holding physical{" "}
                    <code>BOOT</code> for 10s acts as an emergency local reset.)
                  </p>
                </div>
              </div>
            </div>

            {/* Hardware & Wiring Checklist */}
            <div className="rounded-xl border border-slate-800 bg-surface-950/70 p-4 space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="text-sm font-semibold text-white flex items-center gap-2">
                  <Cable className="h-4 w-4 text-indigo-400 shrink-0" />
                  What Is Required &amp; Wiring
                </div>
                <div className="inline-flex rounded-lg bg-surface-900 border border-slate-800 p-0.5 text-xs">
                  <button
                    type="button"
                    onClick={() => setWiringMode("usb_hid")}
                    className={`px-2.5 py-1 rounded-md font-medium ${
                      wiringMode === "usb_hid"
                        ? "bg-indigo-600 text-white"
                        : "text-slate-400 hover:text-white"
                    }`}
                  >
                    USB UPS (Recommended)
                  </button>
                  <button
                    type="button"
                    onClick={() => setWiringMode("rs232")}
                    className={`px-2.5 py-1 rounded-md font-medium ${
                      wiringMode === "rs232"
                        ? "bg-indigo-600 text-white"
                        : "text-slate-400 hover:text-white"
                    }`}
                  >
                    RS-232 Serial UPS
                  </button>
                </div>
              </div>

              <ul className="space-y-1.5 text-xs text-slate-300 list-disc list-inside">
                <li>
                  <strong>Board:</strong> <strong>ESP32-S3</strong> dev board (recommended:{" "}
                  <code>ESP32-S3-DevKitC-1</code> with dual USB-C ports labeled{" "}
                  <code>UART</code>/<code>COM</code> and <code>USB</code>/<code>OTG</code>).{" "}
                  <span className="text-slate-400">
                    (Classic ESP32 / ESP32-C3 lack native USB-OTG Host hardware, though RS-232
                    UART works.)
                  </span>
                </li>
                <li>
                  <strong>Power (Important!):</strong> Plug the ESP32-S3&apos;s 5V USB power
                  adapter into a <strong>battery-backed outlet on the UPS</strong> so the
                  ESP32-S3 stays powered during a blackout to report <code>OB</code> and
                  battery drain.
                </li>
                <li>
                  <strong>Flashing Cable:</strong> A data-capable USB-C cable (not charge-only)
                  connected to Chrome, Edge, or Brave on a desktop/laptop.
                </li>
              </ul>

              {wiringMode === "usb_hid" ? (
                <div className="rounded-lg border border-indigo-500/30 bg-indigo-500/5 p-3 text-xs text-slate-300 space-y-1.5">
                  <div className="font-semibold text-indigo-300">
                    USB HID UPS Connection (APC, CyberPower, Eaton, Tripp Lite, EcoFlow)
                  </div>
                  <p>
                    1. Power the ESP32-S3 through its <code>UART</code> / <code>COM</code>{" "}
                    USB-C port.
                  </p>
                  <p>
                    2. Plug your UPS USB cable into the ESP32-S3&apos;s{" "}
                    <strong>
                      <code>USB</code> / <code>OTG</code>
                    </strong>{" "}
                    port using a USB-A-to-USB-C OTG adapter.
                  </p>
                  <p className="text-[11px] text-amber-300/90">
                    <strong>5V VBUS Note:</strong> On many <code>ESP32-S3-DevKitC-1</code>{" "}
                    boards, bridge the <code>USB-OTG</code> / <code>5V</code> solder pad on the
                    back (or place a powered USB hub inline) so the OTG port outputs 5V VBUS
                    sense to the UPS.
                  </p>
                </div>
              ) : (
                <div className="rounded-lg border border-indigo-500/30 bg-indigo-500/5 p-3 text-xs text-slate-300 space-y-2">
                  <div className="font-semibold text-indigo-300">
                    RS-232 Serial UPS Connection (Megatec / Q1 @ 2400 8N1)
                  </div>
                  <p className="text-amber-300/90 text-[11px]">
                    Never wire ±12V RS-232 pins directly to 3.3V ESP32 GPIOs — always use a{" "}
                    <strong>MAX3232 (3.3V)</strong> RS-232 transceiver module:
                  </p>
                  <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 font-mono text-[11px]">
                    <div className="rounded bg-surface-950 border border-slate-800 p-2">
                      MAX3232 VCC → <span className="text-emerald-300">3V3</span>
                    </div>
                    <div className="rounded bg-surface-950 border border-slate-800 p-2">
                      MAX3232 GND → <span className="text-slate-300">GND</span>
                    </div>
                    <div className="rounded bg-surface-950 border border-slate-800 p-2">
                      ROUT / RX → <span className="text-cyan-300">GPIO18</span>
                    </div>
                    <div className="rounded bg-surface-950 border border-slate-800 p-2">
                      TIN / TX → <span className="text-indigo-300">GPIO17</span>
                    </div>
                  </div>
                </div>
              )}
            </div>

            <div className="flex justify-end">
              <button
                type="button"
                onClick={() => setTab("flash")}
                className="inline-flex items-center gap-2 px-4 py-2 rounded-lg bg-cyan-600 hover:bg-cyan-500 text-xs font-semibold text-white"
              >
                Next: Flash ESP32-S3 Firmware →
              </button>
            </div>
          </div>
        )}

        {/* TAB 2: FLASH ESP32-S3 */}
        {tab === "flash" && (
          <div className="space-y-4">
            {/* Firmware Variant Picker */}
            <div className="space-y-2">
              <label className="block text-xs font-semibold text-slate-200">
                Choose Firmware Image
              </label>
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
                <button
                  type="button"
                  onClick={() => setFwChoice("real")}
                  className={`p-3 rounded-xl border text-left space-y-1 transition-colors ${
                    fwChoice === "real"
                      ? "border-cyan-500 bg-cyan-500/10 text-white"
                      : "border-slate-800 bg-surface-950 text-slate-300 hover:border-slate-700"
                  }`}
                >
                  <div className="text-xs font-semibold">Real UPS Firmware</div>
                  <div className="text-[11px] text-slate-400">
                    USB-OTG HID Host + UART Q1 + WoL Relay (<code>esp32-s3</code>)
                  </div>
                </button>
                <button
                  type="button"
                  onClick={() => setFwChoice("sim")}
                  className={`p-3 rounded-xl border text-left space-y-1 transition-colors ${
                    fwChoice === "sim"
                      ? "border-cyan-500 bg-cyan-500/10 text-white"
                      : "border-slate-800 bg-surface-950 text-slate-300 hover:border-slate-700"
                  }`}
                >
                  <div className="text-xs font-semibold">Bench Simulator</div>
                  <div className="text-[11px] text-slate-400">
                    Synthetic UPS metrics to test pairing without a UPS (
                    <code>esp32-s3-sim</code>)
                  </div>
                </button>
                <button
                  type="button"
                  onClick={() => setFwChoice("custom")}
                  className={`p-3 rounded-xl border text-left space-y-1 transition-colors ${
                    fwChoice === "custom"
                      ? "border-cyan-500 bg-cyan-500/10 text-white"
                      : "border-slate-800 bg-surface-950 text-slate-300 hover:border-slate-700"
                  }`}
                >
                  <div className="text-xs font-semibold">Custom Local .bin</div>
                  <div className="text-[11px] text-slate-400">
                    Flash your own merged factory <code>.bin</code> at <code>0x0</code>
                  </div>
                </button>
              </div>
            </div>

            {fwChoice === "custom" && (
              <div className="rounded-xl border border-slate-800 bg-surface-950 p-3">
                <label className="block text-xs font-medium text-slate-300 mb-1.5">
                  Select Merged Factory Binary (<code>0x0</code> offset)
                </label>
                <input
                  type="file"
                  accept=".bin,application/octet-stream"
                  onChange={(e) => setCustomBinFile(e.target.files?.[0] ?? null)}
                  className="w-full text-xs text-slate-300 file:mr-3 file:px-3 file:py-1.5 file:rounded-lg file:border-0 file:bg-indigo-600 file:text-white file:text-xs file:font-medium"
                />
              </div>
            )}

            {/* Web Serial Availability / HTTPS Detection */}
            {hasWebSerial && isSecure ? (
              <div className="rounded-xl border border-cyan-500/30 bg-cyan-500/5 p-4 space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <div className="text-xs font-semibold text-cyan-300">
                      1-Click Browser Web Serial Flasher Ready
                    </div>
                    <p className="text-[11px] text-slate-400 mt-0.5">
                      Plug your computer into the ESP32-S3 <code>UART</code> / <code>COM</code>{" "}
                      port. (On 1-port boards, hold <code>BOOT</code>, tap <code>RST</code>,
                      release <code>BOOT</code>.)
                    </p>
                  </div>
                  <label className="inline-flex items-center gap-2 text-xs text-slate-300 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={eraseAll}
                      onChange={(e) => setEraseAll(e.target.checked)}
                      disabled={flashing}
                      className="rounded border-slate-700 bg-surface-950 text-cyan-500"
                    />
                    Erase all flash (wipes NVS)
                  </label>
                </div>

                <div className="flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    disabled={flashing || (fwChoice === "custom" && !customBinFile)}
                    onClick={() => void handleBrowserFlash()}
                    className="inline-flex items-center gap-2 px-4 py-2 rounded-lg bg-cyan-600 hover:bg-cyan-500 text-xs font-semibold text-white disabled:opacity-50"
                  >
                    <Upload className="h-3.5 w-3.5 shrink-0" />
                    {flashing ? "Flashing..." : "Connect & Flash ESP32-S3"}
                  </button>

                  {!monitoring ? (
                    <button
                      type="button"
                      disabled={flashing}
                      onClick={() => void startSerialMonitor()}
                      className="inline-flex items-center gap-1.5 px-3 py-2 rounded-lg bg-surface-800 hover:bg-surface-700 border border-slate-700 text-xs font-medium text-slate-200 disabled:opacity-50"
                    >
                      <Play className="h-3.5 w-3.5 text-emerald-400 shrink-0" />
                      Serial Monitor (115200)
                    </button>
                  ) : (
                    <button
                      type="button"
                      onClick={() => void stopSerialMonitor()}
                      className="inline-flex items-center gap-1.5 px-3 py-2 rounded-lg bg-rose-500/20 hover:bg-rose-500/30 border border-rose-500/40 text-xs font-medium text-rose-200"
                    >
                      <Square className="h-3.5 w-3.5 shrink-0" />
                      Stop Monitor
                    </button>
                  )}
                </div>

                {flashPct !== null && (
                  <div className="space-y-1">
                    <div className="flex justify-between text-[11px] text-slate-300">
                      <span>{flashStatus}</span>
                      <span className="font-mono">{flashPct}%</span>
                    </div>
                    <div className="h-2 rounded-full bg-surface-950 overflow-hidden border border-slate-800">
                      <div
                        className="h-full bg-cyan-500 transition-all"
                        style={{ width: `${flashPct}%` }}
                      />
                    </div>
                  </div>
                )}
              </div>
            ) : (
              <div className="rounded-xl border border-amber-500/40 bg-amber-500/10 p-4 space-y-3 text-xs">
                <div className="flex items-start gap-2.5">
                  <AlertTriangle className="h-4 w-4 text-amber-400 shrink-0 mt-0.5" />
                  <div className="space-y-1.5 min-w-0">
                    <div className="font-semibold text-amber-200">
                      {!isSecure
                        ? "Plain HTTP LAN Address Detected — Use HTTPS Web Flasher or Enable Origin Flag"
                        : "Web Serial Requires Chrome, Microsoft Edge, or Brave on Desktop"}
                    </div>
                    <p className="text-amber-100/85 leading-relaxed">
                      {!isSecure ? (
                        <>
                          Browsers disable USB Web Serial on plain HTTP LAN IPs (
                          <code className="break-all">{currentOrigin}</code>). Click{" "}
                          <strong>Open HTTPS Web Flasher</strong> below to flash in 1 click, or
                          whitelist this WebNUT URL in Chrome for offline LAN flashing:
                        </>
                      ) : (
                        <>
                          Open this page on a desktop computer in Chrome, Edge, or Brave (or
                          download the PlatformIO source ZIP below).
                        </>
                      )}
                    </p>
                    <div className="flex flex-wrap items-center gap-2 pt-1">
                      <a
                        href={hostedFlasherUrl}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-lg bg-cyan-600 hover:bg-cyan-500 text-xs font-semibold text-white"
                      >
                        <ExternalLink className="h-3.5 w-3.5 shrink-0" />
                        Open HTTPS Web Flasher
                      </a>
                      {!isSecure && (
                        <button
                          type="button"
                          onClick={() =>
                            void copyText(
                              "flag",
                              "chrome://flags/#unsafely-treat-insecure-origin-as-secure"
                            )
                          }
                          className="inline-flex items-center gap-1.5 px-3 py-2 rounded-lg bg-surface-900 hover:bg-surface-800 border border-slate-700 text-[11px] font-mono text-slate-200"
                        >
                          {copiedKey === "flag" ? (
                            <Check className="h-3.5 w-3.5 text-emerald-400 shrink-0" />
                          ) : (
                            <Copy className="h-3.5 w-3.5 shrink-0" />
                          )}
                          {copiedKey === "flag"
                            ? "Copied chrome://flags URL"
                            : "Copy Offline Chrome Flag URL"}
                        </button>
                      )}
                    </div>
                  </div>
                </div>
              </div>
            )}

            {flashError && (
              <div className="rounded-xl border border-rose-500/40 bg-rose-500/10 px-3.5 py-2.5 text-xs text-rose-300">
                {flashError}
              </div>
            )}

            {logs.length > 0 && (
              <div className="space-y-1">
                <div className="flex items-center justify-between text-[11px] text-slate-400">
                  <span className="inline-flex items-center gap-1">
                    <Terminal className="h-3 w-3" /> ESP32-S3 Console Output
                  </span>
                  <button
                    type="button"
                    onClick={() => setLogs([])}
                    className="text-slate-400 hover:text-white"
                  >
                    Clear
                  </button>
                </div>
                <pre
                  ref={logBoxRef}
                  className="p-3 rounded-xl bg-surface-950 border border-slate-800 text-[11px] font-mono text-slate-300 max-h-44 overflow-y-auto whitespace-pre-wrap break-all"
                >
                  {logs.join("\n")}
                </pre>
              </div>
            )}

            {/* Offline Source ZIP & PlatformIO CLI Option */}
            <div className="rounded-xl border border-slate-800 bg-surface-950/70 p-4 space-y-2.5">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <div className="text-xs font-semibold text-white">
                    Offline / PlatformIO Source Build
                  </div>
                  <p className="text-[11px] text-slate-400">
                    Download the complete PlatformIO project directly from this WebNUT server to
                    customize pins or flash via CLI / VS Code.
                  </p>
                </div>
                <a
                  href="/api/satellites/firmware/source.zip"
                  download
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-surface-800 hover:bg-surface-700 border border-slate-700 text-xs font-medium text-indigo-300"
                >
                  <Download className="h-3.5 w-3.5 shrink-0" />
                  Download Firmware .zip
                </a>
              </div>
              <div className="flex items-center gap-1.5">
                <code className="flex-1 min-w-0 px-2.5 py-1.5 rounded-lg bg-surface-900 border border-slate-800 text-[11px] font-mono text-slate-300 break-all">
                  {pioCmd}
                </code>
                <button
                  type="button"
                  onClick={() => void copyText("pio", pioCmd)}
                  aria-label="Copy PlatformIO command"
                  className="p-2 rounded-lg bg-surface-800 hover:bg-surface-700 border border-slate-700 text-slate-200 shrink-0"
                >
                  {copiedKey === "pio" ? (
                    <Check className="h-3.5 w-3.5 text-emerald-400" />
                  ) : (
                    <Copy className="h-3.5 w-3.5" />
                  )}
                </button>
              </div>
            </div>

            <div className="flex justify-between pt-1">
              <button
                type="button"
                onClick={() => setTab("guide")}
                className="px-3.5 py-2 rounded-lg bg-surface-800 hover:bg-surface-700 text-xs font-medium text-slate-300"
              >
                ← Hardware Guide
              </button>
              <button
                type="button"
                onClick={() => setTab("pair")}
                className="px-4 py-2 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-xs font-semibold text-white"
              >
                Next: Generate Token &amp; Pair →
              </button>
            </div>
          </div>
        )}

        {/* TAB 3: GENERATE JOIN TOKEN & PAIR */}
        {tab === "pair" && (
          <div className="space-y-4">
            {!createdToken ? (
              <form
                onSubmit={(e) => void handleGenerateToken(e)}
                className="rounded-xl border border-slate-800 bg-surface-950/70 p-4 space-y-3"
              >
                <div className="text-xs font-semibold text-white">
                  Generate One-Time ESP32-S3 Pairing Token
                </div>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <div>
                    <label className="block text-xs text-slate-300 mb-1">
                      Satellite Name / Label
                    </label>
                    <input
                      value={tokenLabel}
                      onChange={(e) => setTokenLabel(e.target.value)}
                      placeholder="e.g., garage-ups"
                      className="w-full rounded-lg bg-surface-900 border border-slate-700 px-3 py-2 text-sm text-white"
                    />
                  </div>
                  <div>
                    <label className="block text-xs text-slate-300 mb-1">
                      Token Validity (hours)
                    </label>
                    <input
                      type="number"
                      min={1}
                      max={720}
                      value={tokenHours}
                      onChange={(e) => setTokenHours(Number(e.target.value))}
                      className="w-full rounded-lg bg-surface-900 border border-slate-700 px-3 py-2 text-sm text-white"
                    />
                  </div>
                </div>
                <button
                  type="submit"
                  disabled={creatingToken}
                  className="inline-flex items-center gap-2 px-4 py-2 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-xs font-semibold text-white disabled:opacity-50"
                >
                  <KeyRound className="h-3.5 w-3.5 shrink-0" />
                  {creatingToken ? "Generating..." : "Generate Join Token"}
                </button>
              </form>
            ) : (
              <div className="rounded-xl border border-emerald-500/30 bg-emerald-500/10 p-4 space-y-3">
                <div className="text-xs font-semibold text-emerald-300">
                  Join Token Ready (shown once — copy both values below)
                </div>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <div className="space-y-1">
                    <label className="text-[11px] text-slate-300">Main WebNUT URL</label>
                    <div className="flex items-center gap-1.5">
                      <input
                        readOnly
                        value={createdToken.main_url}
                        className="flex-1 min-w-0 rounded-lg bg-surface-950 border border-slate-700 px-3 py-1.5 text-xs font-mono text-white"
                      />
                      <button
                        type="button"
                        onClick={() => void copyText("murl", createdToken.main_url)}
                        aria-label="Copy Main WebNUT URL"
                        className="p-2 rounded-lg bg-surface-800 hover:bg-surface-700 border border-slate-700 text-slate-200 shrink-0"
                      >
                        {copiedKey === "murl" ? (
                          <Check className="h-3.5 w-3.5 text-emerald-400" />
                        ) : (
                          <Copy className="h-3.5 w-3.5" />
                        )}
                      </button>
                    </div>
                  </div>
                  <div className="space-y-1">
                    <label className="text-[11px] text-slate-300">Join Token</label>
                    <div className="flex items-center gap-1.5">
                      <input
                        readOnly
                        value={createdToken.token}
                        className="flex-1 min-w-0 rounded-lg bg-surface-950 border border-slate-700 px-3 py-1.5 text-xs font-mono text-emerald-300"
                      />
                      <button
                        type="button"
                        onClick={() => void copyText("jtok", createdToken.token)}
                        aria-label="Copy Join Token"
                        className="p-2 rounded-lg bg-surface-800 hover:bg-surface-700 border border-slate-700 text-slate-200 shrink-0"
                      >
                        {copiedKey === "jtok" ? (
                          <Check className="h-3.5 w-3.5 text-emerald-400" />
                        ) : (
                          <Copy className="h-3.5 w-3.5" />
                        )}
                      </button>
                    </div>
                  </div>
                </div>
              </div>
            )}

            <div className="rounded-xl border border-slate-800 bg-surface-950/70 p-4 space-y-2 text-xs text-slate-300">
              <div className="font-semibold text-white">Complete Pairing on the ESP32-S3</div>
              <ol className="list-decimal list-inside space-y-1.5 leading-relaxed">
                <li>
                  Connect your phone or laptop to the ESP32-S3&apos;s temporary Wi-Fi hotspot{" "}
                  <code>WebNUT-Setup-XXXX</code> and open <code>http://192.168.4.1</code>.
                </li>
                <li>
                  Enter your 2.4 GHz Wi-Fi SSID &amp; Password, click{" "}
                  <strong>Save &amp; Connect Wi-Fi</strong>, then open the ESP32-S3&apos;s new
                  LAN IP (or stay on the hotspot).
                </li>
                <li>
                  Click <strong>Auto-Discover WebNUT on LAN</strong> (or paste the Main WebNUT
                  URL above), paste the <strong>Join Token</strong>, name the satellite, and
                  click <strong>Pair with WebNUT</strong>.
                </li>
                <li>
                  The ESP32-S3 shuts down its setup hotspot &amp; webpage and appears immediately
                  on <strong>Remote Nodes</strong> with an <code>AES-256-GCM E2EE</code> badge!
                </li>
              </ol>
            </div>

            <div className="flex justify-between pt-1">
              <button
                type="button"
                onClick={() => setTab("flash")}
                className="px-3.5 py-2 rounded-lg bg-surface-800 hover:bg-surface-700 text-xs font-medium text-slate-300"
              >
                ← Back to Flasher
              </button>
              <button
                type="button"
                onClick={onClose}
                className="px-4 py-2 rounded-lg bg-indigo-600 hover:bg-indigo-500 text-xs font-semibold text-white"
              >
                Done
              </button>
            </div>
          </div>
        )}
      </div>
    </Modal>
  );
}
