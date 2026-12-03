import { exec } from "node:child_process";
import fs from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { performance } from "node:perf_hooks";
import type { BrowserWindow } from "electron";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import type * as PrintDelivery from "./printDelivery";
const { LocalPrintJournal, PrintNotSentError, deliverPrintJob } = require("./printDelivery.cjs") as typeof PrintDelivery;
import type * as Diagnostics from "./printDiagnostics";
const { PrintDiagnostics, classifyDiagnosticError } = require("./printDiagnostics.cjs") as typeof Diagnostics;
import type * as DeviceCheck from "./remoteDeviceCheck";
const { pollRemoteDeviceCheck } = require("./remoteDeviceCheck.cjs") as typeof DeviceCheck;

import type * as KitchenTicket from "./kitchenTicket";
const { renderKitchenTicketCore, renderKitchenTicketSheets, kitchenNameTranslation, buildKitchenEscPos, resolveKitchenPrinterLayout } = require("./kitchenTicket.cjs") as typeof KitchenTicket;
import type * as TicketFonts from './ticketFonts';
const { buildPreciseTicket } = require('./ticketFonts.cjs') as typeof TicketFonts;

import type * as ReceiptTicket from "./receiptTicket";
const { renderNonFiscalReceiptTicket: renderReceiptCore } = require("./receiptTicket.cjs") as typeof ReceiptTicket;

type RuntimeConfig = {
  VITE_SUPABASE_URL: string;
  VITE_SUPABASE_ANON_KEY: string;
};

type WorkerConfig = {
  consumerId: string;
  deviceName: string;
  pollMs: number;
  claimLimit: number;
  autoStart: boolean;
};

type SessionSnapshot = {
  access_token: string;
  refresh_token: string;
  expires_at: number | null;
};

type WorkerLogRow = {
  at: string;
  level: "INFO" | "WARN" | "ERROR";
  message: string;
};

type RestaurantScope = {
  id: string;
  name: string;
  city: string | null;
  role: "owner" | "admin" | "manager" | "staff";
};

type JobRow = {
  id: string;
  department: string | null;
  payload: Record<string, unknown> | null;
  route: Record<string, unknown> | null;
  created_at: string;
  serviceClaimed?: boolean;
};

type PhysicalReceiptJobRow = {
  id: string;
  payload: Record<string, unknown> | null;
  created_at: string;
};

type NonFiscalReceiptJobRow = {
  id: string;
  payload: Record<string, unknown> | null;
  created_at: string;
};

type FiscalReceiptPrintJobRow = {
  id: string;
  payload: Record<string, unknown> | null;
  created_at: string;
};

type LivePrinter = {
  id: string;
  name: string;
  host: string;
  port: number;
  enabled: boolean;
  departments: string[];
};

type LiveRoutes = {
  byId: Map<string, LivePrinter>;
  byDepartment: Map<string, LivePrinter>;
  defaultPrinterId: string | null;
  pinPrinterId: string | null;
  kitchenLayout?: unknown;
  receiptLayout?: unknown;
};

type DiscoverPrinter = {
  host: string;
  port: number;
  connection_type: "ethernet" | "wifi" | "unknown";
  interface_name: string | null;
  interface_ip: string | null;
  source: "lan_scan";
  label: string;
};

type DiscoverRtDevice = {
  host: string;
  port: number;
  brand: "epson" | "custom" | "axon" | "rch" | "olivetti" | "other";
  api_path: string;
  connection_type: "ethernet" | "wifi" | "unknown";
  interface_name: string | null;
  interface_ip: string | null;
  source: "lan_scan";
  label: string;
};

type WorkerPublicState = {
  config: WorkerConfig;
  auth: {
    user: { id: string; email: string | null } | null;
    restaurant: RestaurantScope | null;
  };
  service: {
    running: boolean;
    processing: boolean;
    assignedPrinterId: string | null;
    stats: {
      claimed: number;
      printed: number;
      failed: number;
      lastRunAt: string | null;
      lastError: string | null;
    };
  };
  logs: WorkerLogRow[];
};

type PrintWorkerDeps = {
  runtimeConfig: RuntimeConfig;
  userDataPath: string;
  appVersion: string;
  onMainLog?: (level: "INFO" | "WARN" | "ERROR", message: string) => void;
};

const CONFIG_FILENAME = "desktop-print-worker.json";
const DISCOVERY_PORTS = [9100, 515, 631];
const RT_DISCOVERY_PORTS = [8008, 80, 443];
const DISCOVERY_TIMEOUT_MIN = 120;
const DISCOVERY_TIMEOUT_MAX = 2000;
const DISCOVERY_TIMEOUT_DEFAULT = 350;
const DISCOVERY_CONCURRENCY = 96;
const DISCOVERY_MAX_HOSTS = 1024;
const LOG_CAP = 500;

const roleRank: Record<RestaurantScope["role"], number> = {
  owner: 1,
  admin: 2,
  manager: 3,
  staff: 4,
};

function normalizeError(error: unknown) {
  if (!error) return "Errore sconosciuto";
  if (typeof error === "string") return error;
  if (error instanceof Error) return error.message || "Errore sconosciuto";
  try {
    return JSON.stringify(error);
  } catch {
    return String(error);
  }
}

function isMissingRpcError(error: unknown, rpcName: string) {
  const message = normalizeError(error).toLowerCase();
  const needle = String(rpcName || "").trim().toLowerCase();
  if (!needle) return false;
  return (
    message.includes(needle) &&
    (message.includes("schema cache") ||
      message.includes("could not find") ||
      message.includes("does not exist") ||
      message.includes("not found"))
  );
}

function sanitizeConsumerId(value: unknown) {
  const raw = String(value ?? "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._:-]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64);
  if (raw) return raw;
  const host = String(os.hostname() || "")
    .toLowerCase()
    .replace(/[^a-z0-9-]/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40);
  const prefix = process.platform === "win32" ? "win" : process.platform === "darwin" ? "mac" : "bridge";
  return `${prefix}-bridge-${host || "main"}`.slice(0, 64);
}

function sanitizeDeviceName(value: unknown) {
  const normalized = String(value ?? "").trim().replace(/\s+/g, " ").slice(0, 80);
  return normalized || `Bridge ${os.hostname()}`;
}

function sanitizePollMs(value: unknown) {
  const n = Number(value);
  if (!Number.isFinite(n)) return 1000;
  // Older installations persisted a 2500ms pause on top of every network cycle.
  return Math.max(500, Math.min(1000, Math.trunc(n)));
}

function sanitizeClaimLimit(value: unknown) {
  // One lease covers one physical operation; waiting batches can outlive a lease.
  void value;
  return 1;
}

function sanitizePrinterPort(value: unknown) {
  const n = Number(value);
  if (!Number.isFinite(n)) return 9100;
  const port = Math.trunc(n);
  return port >= 1 && port <= 65535 ? port : 9100;
}

function normalizePhysicalBrand(value: unknown) {
  const brand = String(value ?? "").trim().toLowerCase();
  return brand || "epson";
}

function sanitizePhysicalPort(value: unknown, brand: string) {
  const parsed = Number(value);
  if (Number.isInteger(parsed) && parsed >= 1 && parsed <= 65535) return parsed;
  return brand === "epson" ? 8008 : 9100;
}

function defaultPhysicalPathByBrand(brand: string) {
  return brand === "epson" ? "/cgi-bin/fpmate.cgi" : "/";
}

function sanitizePhysicalPath(value: unknown, brand = "epson") {
  const pathValue = String(value ?? "").trim();
  if (!pathValue) return defaultPhysicalPathByBrand(brand);
  return pathValue.startsWith("/") ? pathValue : `/${pathValue}`;
}

function normalizePaymentMethod(value: unknown) {
  const method = String(value ?? "").trim().toLowerCase();
  return method === "card" ? "card" : "cash";
}

function buildNonFiscalTestXml() {
  const now = new Date();
  const dateStr = now.toLocaleDateString("it-IT", { day: "2-digit", month: "2-digit", year: "numeric" });
  const timeStr = now.toLocaleTimeString("it-IT", { hour: "2-digit", minute: "2-digit", second: "2-digit" });
  return (
    `<?xml version="1.0" encoding="UTF-8"?>\n` +
    `<FPMessage>\n` +
    `  <beginNonFiscal operator="1"/>\n` +
    `  <printNormal data="================================"/>\n` +
    `  <printNormal data="   SCONTRINO DI PROVA"/>\n` +
    `  <printNormal data="   TEST RECEIPT"/>\n` +
    `  <printNormal data=""/>\n` +
    `  <printNormal data="   Mangiamo Desktop"/>\n` +
    `  <printNormal data="   Connessione OK"/>\n` +
    `  <printNormal data="   ${dateStr}  ${timeStr}"/>\n` +
    `  <printNormal data="================================"/>\n` +
    `  <endNonFiscal/>\n` +
    `</FPMessage>`
  );
}

function normalizeDepartment(value: unknown) {
  const dep = String(value ?? "").trim().toLowerCase();
  return dep || "cucina";
}

function toSessionSnapshot(raw: unknown): SessionSnapshot | null {
  if (!raw || typeof raw !== "object") return null;
  const session = raw as Record<string, unknown>;
  const accessToken = String(session.access_token || "").trim();
  const refreshToken = String(session.refresh_token || "").trim();
  if (!accessToken || !refreshToken) return null;
  const expiresAt = Number(session.expires_at);
  return {
    access_token: accessToken,
    refresh_token: refreshToken,
    expires_at: Number.isFinite(expiresAt) ? Math.trunc(expiresAt) : null,
  };
}

function sameSession(a: SessionSnapshot | null, b: SessionSnapshot | null) {
  if (!a && !b) return true;
  if (!a || !b) return false;
  return a.access_token === b.access_token && a.refresh_token === b.refresh_token && Number(a.expires_at || 0) === Number(b.expires_at || 0);
}

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function openRawSocket(host: string, port: number, payload: Buffer, timeoutMs = 25000, beforeWrite?: () => Promise<void>) {
  return new Promise<void>((resolve, reject) => {
    const socket = new net.Socket();
    let done = false;
    let writeStarted = false;
    const complete = (error?: Error | null) => {
      if (done) return;
      done = true;
      socket.destroy();
      if (error) reject(writeStarted ? error : new PrintNotSentError(error.message));
      else resolve();
    };
    socket.setNoDelay(true);
    socket.setTimeout(timeoutMs);
    socket.once("error", (error) => complete(error));
    socket.once("timeout", () => complete(new Error("Timeout stampante")));
    socket.connect(port, host, () => {
      const write = () => {
        if (done) return;
        writeStarted = true;
        socket.write(payload, (error) => {
          if (error) { complete(error); return; }
          socket.end(() => complete(null));
        });
      };
      if (beforeWrite) void beforeWrite().then(write).catch(error => complete(new Error(normalizeError(error))));
      else write();
    });
    socket.once("close", (hadError) => {
      if (hadError) return;
      if (!done) complete(new Error("Connessione stampante chiusa prima della conferma di invio"));
    });
  });
}


function wrapText(input: string, width: number) {
  const text = String(input || "").trim();
  if (!text) return [""];
  if (text.length <= width) return [text];
  const words = text.split(/\s+/);
  const lines: string[] = [];
  let current = "";
  for (const word of words) {
    if (!current) {
      current = word;
      continue;
    }
    if (`${current} ${word}`.length <= width) {
      current += ` ${word}`;
      continue;
    }
    lines.push(current);
    current = word;
  }
  if (current) lines.push(current);
  return lines;
}

function formatTimestamp(value: unknown) {
  if (!value) return "";
  const date = new Date(String(value));
  if (Number.isNaN(date.getTime())) return String(value);
  const year = date.getFullYear();
  const month = date.getMonth() + 1;
  const day = date.getDate();
  const hours = String(date.getHours()).padStart(2, "0");
  const minutes = String(date.getMinutes()).padStart(2, "0");
  return `${year}/${month}/${day} ${hours}:${minutes}`;
}

function prettifyDishName(value: unknown) {
  const raw = String(value || "").trim().replace(/\s+/g, " ");
  if (!raw) return "";
  if (/[a-zàèéìòù]/.test(raw)) return raw;
  return raw
    .toLowerCase()
    .split(" ")
    .map((part) => (part ? `${part[0]?.toUpperCase() || ""}${part.slice(1)}` : part))
    .join(" ");
}

function isPinSlipJob(job: JobRow) {
  return normalizeDepartment(job.department) === "pin" && job.payload?.purpose === "pin_slip";
}

/** Bound table labels on narrow receipt paper, including common CJK labels. */
function compactTableLabel(value: unknown) {
  const clean = String(value ?? "").slice(0, 160)
    .replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, " ").replace(/\s+/g, " ").trim().toUpperCase();
  let result = "";
  let columns = 0;
  for (const char of clean) {
    const point = char.codePointAt(0)!;
    const width = /\p{Mark}/u.test(char) ? 0 :
      (point >= 0x1100 && (point <= 0x115f || point === 0x2329 || point === 0x232a ||
        (point >= 0x2e80 && point <= 0xa4cf) || (point >= 0xac00 && point <= 0xd7a3) ||
        (point >= 0xf900 && point <= 0xfaff) || (point >= 0xfe10 && point <= 0xfe6f) ||
        (point >= 0xff01 && point <= 0xff60) || (point >= 0xffe0 && point <= 0xffe6) ||
        (point >= 0x1f300 && point <= 0x1faff) || point >= 0x20000)) ? 2 : 1;
    if (columns + width > 12) break;
    result += char;
    columns += width;
  }
  return result.trim() || "-";
}

function renderPinSlip(job: JobRow) {
  const payload = (job.payload || {}) as Record<string, unknown>;
  const items = Array.isArray(payload.items) ? payload.items : [];
  const firstItem = (items[0] || {}) as Record<string, unknown>;
  const pinRaw = String(firstItem.name || "").replace(/^PIN:\s*/i, "").trim();
  if (!/^[0-9]{4,6}$/.test(pinRaw)) throw new PrintNotSentError("INVALID_PIN_SLIP");
  return `TAV. ${compactTableLabel(payload.table_number)}\nPIN: ${pinRaw}`;
}

/** A marker is a contract, including unknown/null markers; never a legacy hint. */
function serviceTicketMetadata(job: JobRow): { intent: "information" | "prepare" | "cancel"; groupId: string; revision: number } | null {
  const payload = job.payload;
  const marked = payload != null && ["service_protocol_version", "service_group_id", "service_batch_id", "execution_fence"].some(key => Object.prototype.hasOwnProperty.call(payload, key));
  if (!marked && !job.serviceClaimed) return null;
  const invalid = () => { throw new PrintNotSentError("INVALID_SERVICE_PRINT_PROTOCOL"); };
  if (!payload || payload.service_protocol_version !== 1) return invalid();
  const uuid = (value: unknown) => typeof value === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value);
  const text = (value: unknown, max: number) => typeof value === "string" && value.trim().length > 0 && value.length <= max && !/[\p{Cc}\p{Cf}]/u.test(value);
  const quantity = (value: unknown) => typeof value === "number" && Number.isInteger(value) && value > 0 && value <= 999;
  if (!uuid(payload.service_group_id) || !uuid(payload.session_id) || !uuid(payload.order_id) ||
    !Number.isSafeInteger(payload.execution_revision) || Number(payload.execution_revision) < 1 ||
    !text(payload.dedupe_key, 240) || !["information", "prepare", "cancel"].includes(String(payload.intent)) ||
    payload.purpose === "pin_slip" || [normalizeDepartment(job.department), normalizeDepartment(payload.department)].some(department => ["pin", "cash"].includes(department)) ||
    !Array.isArray(payload.items)) return invalid();
  for (const rawItem of payload.items) {
    if (!rawItem || typeof rawItem !== "object" || Array.isArray(rawItem)) return invalid();
    const item = rawItem as Record<string, unknown>;
    if (!quantity(item.quantity) || !text(item.name, 1024) || (item.order_item_id !== undefined && !uuid(item.order_item_id))) return invalid();
  }
  if (payload.intent === "prepare") {
    const timestamp = (value: unknown) => {
      if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?(?:Z|[+-]\d{2}:\d{2})$/.test(value) || !Number.isFinite(Date.parse(value))) return false;
      const [year, month, day, hour, minute, second] = value.slice(0, 19).split(/[-T:]/).map(Number);
      return year >= 1 && month >= 1 && month <= 12 && day >= 1 && day <= new Date(Date.UTC(year + 400, month, 0)).getUTCDate() && hour <= 23 && minute <= 59 && second <= 59;
    };
    if (!uuid(payload.service_batch_id) || !uuid(payload.execution_fence) || !timestamp(payload.not_before) || !timestamp(payload.expires_at) ||
      Date.parse(String(payload.expires_at)) <= Date.parse(String(payload.not_before)) || payload.items.length !== 1 ||
      !uuid((payload.items[0] as Record<string, unknown>).order_item_id)) return invalid();
  }
  // No comparison to the device clock: the service renewal RPC is authority for admission/TTL.
  return { intent: payload.intent as "information" | "prepare" | "cancel", groupId: String(payload.service_group_id), revision: Number(payload.execution_revision) };
}

function serviceTicketHeader(service: NonNullable<ReturnType<typeof serviceTicketMetadata>>) {
  const labels = {
    information: ["INFORMAZIONE - ATTENDI IL VIA", "NON INIZIARE LA PREPARAZIONE"],
    prepare: ["VIA PREPARAZIONE", "Confermare avvio sul KDS"],
    cancel: ["ANNULLAMENTO - VERIFICA CON LO STAFF", "Non annulla lavorazioni gia iniziate"],
  };
  return [...labels[service.intent], `USCITA ${service.groupId.slice(0, 8)} REV.${service.revision}`];
}
function renderAnnotatedKitchenTicket(job: JobRow, liveLayout?: unknown) {
 const payload=job.payload??{};
 const snapshot=(payload.layout&&typeof payload.layout==='object'?payload.layout:{}) as Record<string,unknown>;
 const layout=liveLayout??snapshot.kitchen;
 const service=serviceTicketMetadata(job);
 return renderKitchenTicketCore({...payload,department:String(payload.department??job.department??'cucina'),created_at:String(payload.created_at??job.created_at??'')},
  {jobId:job.id,layout,serviceHeadings:service?serviceTicketHeader(service):undefined});
}

/** Every cut sheet of one kitchen job (several when categories print separately). */
function renderAnnotatedKitchenSheets(job: JobRow, liveLayout?: unknown) {
 const payload=job.payload??{};
 const snapshot=(payload.layout&&typeof payload.layout==='object'?payload.layout:{}) as Record<string,unknown>;
 const layout=liveLayout??snapshot.kitchen;
 const service=serviceTicketMetadata(job);
 return renderKitchenTicketSheets({...payload,department:String(payload.department??job.department??'cucina'),created_at:String(payload.created_at??job.created_at??'')},
  {jobId:job.id,layout,serviceHeadings:service?serviceTicketHeader(service):undefined});
}

function renderTicket(job: JobRow, layout?: unknown) {
  serviceTicketMetadata(job);
  return isPinSlipJob(job) ? renderPinSlip(job) : renderAnnotatedKitchenTicket(job, layout).text;
}


function formatCurrency(value: unknown) {
  const n = Number(value);
  if (!Number.isFinite(n)) return "EUR 0,00";
  const str = Math.abs(n).toFixed(2).replace(".", ",");
  return `EUR ${str}`;
}

function padRow(label: string, value: string, width: number) {
  const gap = width - label.length - value.length;
  return label + " ".repeat(Math.max(1, gap)) + value;
}

function renderNonFiscalReceiptTicket(job: NonFiscalReceiptJobRow) {
  const width = 42;
  const payload = (job.payload || {}) as Record<string, unknown>;
  const restaurantName = String(payload.restaurant_name || "").trim() || "Ristorante";
  const tableLabel = String(payload.table_number || "").trim() || "-";
  const paidAt = formatTimestamp(payload.paid_at || job.created_at);
  const paymentMethod = normalizePaymentMethod(payload.payment_method);
  const paymentLabel = paymentMethod === "card" ? "Carta" : "Contanti";
  const paymentScope = String(payload.payment_scope || "").toLowerCase().trim();
  const personsAtPayment = Math.max(1, Math.trunc(Number(payload.persons_at_payment ?? 1) || 1));
  const ayceTotal = Number(payload.ayce_total) || 0;
  const coverTotal = Number(payload.cover_total) || 0;
  const extrasTotal = Number(payload.extras_total) || 0;
  const totalAmount = Number(payload.total_amount) || 0;
  const extrasLabel = paymentScope === "roman_split"
    ? (personsAtPayment === 1 ? "1 Quota" : `${personsAtPayment} Quote`)
    : "Extra";

  const center = (text: string) => {
    if (text.length >= width) return text;
    const pad = Math.floor((width - text.length) / 2);
    return " ".repeat(pad) + text;
  };

  const lines: string[] = [];
  lines.push("=".repeat(width));
  lines.push(center(restaurantName));
  lines.push("=".repeat(width));
  lines.push(center("SCONTRINO NON FISCALE"));
  lines.push("-".repeat(width));
  lines.push(center(`Tavolo: ${tableLabel}`));
  if (paidAt) lines.push(center(`Data:   ${paidAt}`));
  lines.push("-".repeat(width));

  if (ayceTotal > 0) lines.push(padRow("AYCE", formatCurrency(ayceTotal), width));
  if (extrasTotal > 0) lines.push(padRow(extrasLabel, formatCurrency(extrasTotal), width));
  if (coverTotal > 0) lines.push(padRow("Coperto", formatCurrency(coverTotal), width));

  lines.push("-".repeat(width));
  lines.push(padRow("TOTALE", formatCurrency(totalAmount), width));
  lines.push(padRow("Pagamento", paymentLabel, width));
  lines.push("=".repeat(width));
  lines.push(center("Grazie per la visita!"));
  lines.push(center("*** NON FISCALE ***"));
  lines.push("=".repeat(width));
  return lines.join("\n");
}

function renderFiscalReceiptTicket(job: FiscalReceiptPrintJobRow) {
  const width = 42;
  const payload = (job.payload || {}) as Record<string, unknown>;
  const schemaRoot = (payload.schema && typeof payload.schema === "object" ? payload.schema : {}) as Record<string, unknown>;
  const ekabs = (schemaRoot.ekabs_v0 && typeof schemaRoot.ekabs_v0 === "object" ? schemaRoot.ekabs_v0 : {}) as Record<string, unknown>;
  const head = (ekabs.head && typeof ekabs.head === "object" ? ekabs.head : {}) as Record<string, unknown>;
  const proof = (payload.fiscal_proof && typeof payload.fiscal_proof === "object" ? payload.fiscal_proof : {}) as Record<string, unknown>;
  const compliance = String(proof.compliance_number ?? "");
  if (proof.version !== 1 || !String(proof.operation_id ?? "").trim() || !String(proof.record_id ?? "").trim() ||
    proof.provider_state !== "COMPLETED" || proof.provider_mode !== "FINISHED" ||
    !["test", "live"].includes(String(proof.environment)) || !/^DCW\d+\/\d+-\d+$/.test(compliance) ||
    !payload.payment_event_id || proof.source_event_id !== payload.payment_event_id || head.number !== compliance) {
    throw new PrintNotSentError("FISCAL_COPY_PROOF_REQUIRED: copia sospesa; recuperare il documento AdE verificato dal conto.");
  }
  const seller = (head.seller && typeof head.seller === "object" ? head.seller : {}) as Record<string, unknown>;
  const data = (ekabs.data && typeof ekabs.data === "object" ? ekabs.data : {}) as Record<string, unknown>;
  const linesData = Array.isArray(data.lines) ? data.lines : [];
  const vatAmounts = Array.isArray(data.vat_amounts) ? data.vat_amounts : [];
  const payments = Array.isArray(data.payment_types) ? data.payment_types : [];
  const restaurantName = String(seller.name || payload.restaurant_name || "").trim() || "Ristorante";
  const receiptNumber = String(head.number || payload.receipt_id || "").trim() || "-";
  const paidAt = typeof head.date === "number"
    ? formatTimestamp(new Date(head.date * 1000).toISOString())
    : formatTimestamp(payload.paid_at || job.created_at);
  const paymentMethod = normalizePaymentMethod((payments[0] as Record<string, unknown> | undefined)?.name || payload.payment_method);
  const paymentLabel = paymentMethod === "card" ? "Carta" : paymentMethod === "cash" ? "Contanti" : "Altro";
  const totalAmount = String(data.full_amount_incl_vat || payload.total_amount || "").trim();

  const center = (text: string) => {
    if (text.length >= width) return text;
    const pad = Math.floor((width - text.length) / 2);
    return " ".repeat(pad) + text;
  };

  const lines: string[] = [];
  lines.push("=".repeat(width));
  lines.push(center(restaurantName));
  lines.push("=".repeat(width));
  lines.push(center("COPIA DOCUMENTO COMMERCIALE"));
  if (proof.environment === "test") lines.push(center("TEST - NON VALIDO FISCALMENTE"));
  lines.push("-".repeat(width));
  lines.push(`DOC: ${receiptNumber}`);
  if (paidAt) lines.push(`DATA: ${paidAt}`);
  lines.push("-".repeat(width));

  for (const rawLine of linesData) {
    const line = (rawLine && typeof rawLine === "object" ? rawLine : {}) as Record<string, unknown>;
    const label = String(line.text || "").trim() || "Voce";
    const item = (line.item && typeof line.item === "object" ? line.item : {}) as Record<string, unknown>;
    const qty = Number(item.quantity || 1);
    const unitPrice = Number(item.price_per_unit || 0);
    const lineTotal = Number((((line.vat_amounts as Array<Record<string, unknown>> | undefined)?.[0] || {}) as Record<string, unknown>).incl_vat || qty * unitPrice || 0);
    const printedLabel = qty > 1 && !/x\d+$/i.test(label) ? `${label} x${qty}` : label;
    const wrapped = wrapText(printedLabel, width - 12);
    wrapped.forEach((chunk, chunkIndex) => {
      if (chunkIndex === 0) {
        lines.push(padRow(chunk, formatCurrency(lineTotal), width));
      } else {
        lines.push(chunk);
      }
    });
  }

  if (vatAmounts.length > 0) {
    lines.push("-".repeat(width));
    const rates = vatAmounts.map(rawVat => String((rawVat as Record<string, unknown>).percentage ?? "").trim()).filter(Boolean);
    lines.push(...wrapText(`Aliquote IVA: ${rates.map(rate => `${rate}%`).join(", ")}`, width));
    // The official total is computed from eight-decimal entries. Summing
    // separately rounded two-decimal VAT groups can differ by one cent.
    lines.push(padRow("IVA totale", formatCurrency(data.total_vat_amount || 0), width));
  }

  lines.push("-".repeat(width));
  lines.push(padRow("TOTALE", formatCurrency(totalAmount || 0), width));
  lines.push(padRow("Pagamento", paymentLabel, width));
  lines.push("=".repeat(width));
  lines.push(center(proof.environment === "test" ? "Ambiente di prova Fiskaly SIGN IT" : "Documento registrato via Fiskaly SIGN IT"));
  lines.push(center("PDF originale: consulta il conto"));
  lines.push("=".repeat(width));
  return lines.join("\n");
}

function isBoldLine(line: string) {
  const trimmed = line.trim();
  if (!trimmed) return false;
  if (/^tavolo:/i.test(trimmed)) return true;
  if (/^pin:/i.test(trimmed)) return true;
  // Product names use normal weight; table/PIN remain prominent.
  return false;
}

function getLinePrintSize(line: string) {
  const trimmed = line.trim();
  if (!trimmed) return 0x00;
  if (/^tavolo:/i.test(trimmed)) {
    // Double width + double height for table.
    return 0x11;
  }
  if (/^pin:/i.test(trimmed)) {
    // Double width + double height for PIN slip.
    return 0x11;
  }
  // Keep date and other lines in normal size.
  return 0x00;
}

function buildEscPosPayload(ticketText: string, options?: { align?: "left" | "center"; pinSlip?: boolean }) {
  const ESC = 0x1b;
  const GS = 0x1d;
  // Leave three extra blank lines below the PIN before cutting the slip.
  const EXTRA_FEED_LINES = options?.pinSlip ? 8 : 5;
  const lines = ticketText.split(/\r?\n/);
  const alignCenter = options?.pinSlip || options?.align === "center";
  const chunks = [
    Buffer.from([ESC, 0x40]),
    // Use the simple, readable Font A for ordinary tickets and PIN slips.
    Buffer.from([ESC, 0x4d, 0x00]),
    // Keep 42 Font-A columns within an 80 mm head; no added character spacing.
    Buffer.from([ESC, 0x20, options?.pinSlip ? 0x02 : 0x00]),
    // 36 dots leaves breathing room around a normal 24-dot text row.
    ...(options?.pinSlip ? [] : [Buffer.from([ESC, 0x33, 36])]),
    // Align whole ticket block according to printer paper width.
    Buffer.from([ESC, 0x61, alignCenter ? 0x01 : 0x00]),
  ];
  let bold = false;
  let size = 0x00;
  for (const line of lines) {
    const shouldBold = options?.pinSlip || isBoldLine(line);
    if (shouldBold !== bold) {
      chunks.push(Buffer.from([ESC, 0x45, shouldBold ? 0x01 : 0x00]));
      bold = shouldBold;
    }
    const nextSize = getLinePrintSize(line);
    if (nextSize !== size) {
      chunks.push(Buffer.from([GS, 0x21, nextSize]));
      size = nextSize;
    }
    chunks.push(Buffer.from(`${line}\n`, "utf8"));
  }
  if (bold) chunks.push(Buffer.from([ESC, 0x45, 0x00]));
  if (size !== 0x00) chunks.push(Buffer.from([GS, 0x21, 0x00]));
  if (alignCenter) chunks.push(Buffer.from([ESC, 0x61, 0x00]));
  if (options?.pinSlip) chunks.push(Buffer.from([ESC, 0x4d, 0x01]));
  else chunks.push(Buffer.from([ESC, 0x32])); // restore default line spacing
  chunks.push(Buffer.from([ESC, 0x64, EXTRA_FEED_LINES]));
  chunks.push(Buffer.from([GS, 0x56, 0x00]));
  return Buffer.concat(chunks);
}

function classifyInterfaceConnectionType(interfaceName: string): "ethernet" | "wifi" | "unknown" {
  const normalized = interfaceName.toLowerCase();
  if (!normalized) return "unknown";
  if (
    normalized.includes("wi-fi") ||
    normalized.includes("wifi") ||
    normalized.includes("wireless") ||
    normalized.includes("wlan")
  ) {
    return "wifi";
  }
  if (normalized.includes("ethernet") || normalized.includes("lan") || normalized.startsWith("eth")) {
    return "ethernet";
  }
  return "unknown";
}

function inferRtBrandFromContent(content: string): DiscoverRtDevice["brand"] | null {
  const normalized = String(content || "").toLowerCase();
  if (!normalized) return null;
  if (normalized.includes("epson") || normalized.includes("fpmate") || normalized.includes("fp90")) return "epson";
  if (normalized.includes("custom")) return "custom";
  if (normalized.includes("olivetti")) return "olivetti";
  if (normalized.includes("axon")) return "axon";
  if (normalized.includes("rch")) return "rch";
  return null;
}

function inferRtBrandByPort(port: number): DiscoverRtDevice["brand"] {
  if (port === 8008) return "epson";
  return "other";
}

function formatRtDeviceLabel(brand: DiscoverRtDevice["brand"], host: string) {
  const brandLabel =
    brand === "epson"
      ? "Epson RT"
      : brand === "custom"
      ? "Custom RT"
      : brand === "olivetti"
      ? "Olivetti RT"
      : brand === "axon"
      ? "Axon RT"
      : brand === "rch"
      ? "RCH RT"
      : "RT device";
  return `${brandLabel} ${host}`;
}

async function fingerprintRtHttp(host: string, port: number, timeoutMs: number) {
  const protocol = port === 443 ? "https" : "http";
  const endpoint = `${protocol}://${host}:${port}/`;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), Math.max(300, timeoutMs));
  try {
    const response = await fetch(endpoint, {
      method: "GET",
      signal: controller.signal,
    });
    const text = await response.text().catch(() => "");
    const headerHints = [
      response.headers.get("server") || "",
      response.headers.get("x-powered-by") || "",
    ]
      .filter(Boolean)
      .join(" ");
    return `${headerHints}\n${text}`.slice(0, 3000);
  } catch {
    return "";
  } finally {
    clearTimeout(timeout);
  }
}

function normalizeIpv4(address: string) {
  const raw = String(address || "").trim();
  const parts = raw.split(".");
  if (parts.length !== 4) return null;
  const octets = parts.map((part) => Number(part));
  if (octets.some((octet) => !Number.isInteger(octet) || octet < 0 || octet > 255)) return null;
  return octets.join(".");
}

function collectLanTargets() {
  const interfaces = os.networkInterfaces();
  const targetsByHost = new Map<
    string,
    { host: string; interfaceName: string; interfaceIp: string; connectionType: "ethernet" | "wifi" | "unknown" }
  >();

  for (const [interfaceName, rows] of Object.entries(interfaces)) {
    for (const row of rows || []) {
      const rawFamily = (row as { family: string | number }).family;
      const family = typeof rawFamily === "string" ? rawFamily : rawFamily === 4 ? "IPv4" : "IPv6";
      if (family !== "IPv4") continue;
      if (row.internal) continue;
      const ipv4 = normalizeIpv4(row.address || "");
      if (!ipv4) continue;
      const [first, second, third, current] = ipv4.split(".").map((part) => Number(part));
      if (first === 127) continue;
      if (first === 169 && second === 254) continue;
      const prefix = `${first}.${second}.${third}`;
      const connectionType = classifyInterfaceConnectionType(interfaceName);

      for (let host = 1; host <= 254; host += 1) {
        if (host === current) continue;
        const candidate = `${prefix}.${host}`;
        if (targetsByHost.has(candidate)) continue;
        targetsByHost.set(candidate, {
          host: candidate,
          interfaceName,
          interfaceIp: ipv4,
          connectionType,
        });
      }
    }
  }

  return Array.from(targetsByHost.values()).slice(0, DISCOVERY_MAX_HOSTS);
}

function probeTcpPort(host: string, port: number, timeoutMs: number) {
  return new Promise<boolean>((resolve) => {
    const socket = new net.Socket();
    let done = false;
    const complete = (isOpen: boolean) => {
      if (done) return;
      done = true;
      socket.destroy();
      resolve(isOpen);
    };
    socket.setTimeout(timeoutMs);
    socket.once("connect", () => complete(true));
    socket.once("timeout", () => complete(false));
    socket.once("error", () => complete(false));
    socket.connect(port, host);
  });
}

async function runWithConcurrency<T>(items: T[], concurrency: number, worker: (item: T, idx: number) => Promise<void>) {
  if (!items.length) return;
  const safeConcurrency = Math.max(1, Math.min(concurrency, items.length));
  let index = 0;
  const runners = Array.from({ length: safeConcurrency }, async () => {
    while (index < items.length) {
      const currentIndex = index;
      index += 1;
      await worker(items[currentIndex], currentIndex);
    }
  });
  await Promise.all(runners);
}

export class DesktopPrintWorker {
  private readonly diagnostics: InstanceType<typeof PrintDiagnostics>;
  private diagnosticsIdentityTimer: NodeJS.Timeout | null = null;
  private diagnosticsIdentityPending = false;
  private lastPollAt: string | null = null;
  private lastSuccessAt: string | null = null;
  private identityGeneration = 0;
  private serviceStartPromise: Promise<WorkerPublicState> | null = null;
  private serviceStartGeneration = 0;
  /** Only an explicit "Ferma" from staff keeps the service down; every other
   * stop (session sync, restart race, failed start) is healed by the watchdog. */
  private serviceStoppedByUser = false;
  private lastAgentHeartbeatAt = 0;
  private nextDeviceCheckAt = 0;
  private deviceCheckInFlight = false;
  private nextReceiptQueue = 0;
  private readonly runtimeConfig: RuntimeConfig;
  private readonly appVersion: string;
  private readonly onMainLog?: (level: "INFO" | "WARN" | "ERROR", message: string) => void;
  private readonly configPath: string;
  private readonly deliveryJournal: InstanceType<typeof LocalPrintJournal>;
  private readonly logs: WorkerLogRow[] = [];
  private readonly authState: { user: { id: string; email: string | null } | null; restaurant: RestaurantScope | null } = {
    user: null,
    restaurant: null,
  };
  private config: WorkerConfig = {
    consumerId: sanitizeConsumerId(""),
    deviceName: sanitizeDeviceName(`Bridge ${os.hostname()}`),
    pollMs: 1000,
    claimLimit: 1,
    autoStart: true,
  };
  private savedSession: SessionSnapshot | null = null;
  private supabase: SupabaseClient | null = null;
  private physicalReceiptRpcAvailable = true;
  private nonFiscalReceiptRpcAvailable = true;
  private fiscalReceiptRpcAvailable = true;
  private serviceProtocolRpcAvailable = true;
  private serviceProtocolRegistered = false;
  private boundWindow: BrowserWindow | null = null;
  private updatePaused = false;
  private readonly updateIdleWaiters = new Set<() => void>();
  private service = {
    running: false,
    processing: false,
    timer: null as NodeJS.Timeout | null,
    assignedPrinterId: null as string | null,
    stats: {
      claimed: 0,
      printed: 0,
      failed: 0,
      lastRunAt: null as string | null,
      lastError: null as string | null,
    },
  };

  constructor(deps: PrintWorkerDeps) {
    this.runtimeConfig = deps.runtimeConfig;
    this.appVersion = deps.appVersion;
    this.onMainLog = deps.onMainLog;
    this.configPath = path.join(deps.userDataPath, CONFIG_FILENAME);
    this.deliveryJournal = new LocalPrintJournal(path.join(deps.userDataPath, "desktop-print-delivery-journal.json"));
    this.diagnostics = new PrintDiagnostics({
      filename: path.join(deps.userDataPath, "desktop-print-diagnostics.json"),
      appVersion: deps.appVersion,
      health: () => ({
        service_state: this.updatePaused ? "paused" : this.service.processing ? "processing" : this.service.running ? "running" : "stopped",
        ...(this.lastPollAt ? { last_poll_at: this.lastPollAt } : {}),
        ...(this.lastSuccessAt ? { last_success_at: this.lastSuccessAt } : {}),
      }),
    });
  }

  attachWindow(win: BrowserWindow | null) {
    this.boundWindow = win;
    this.broadcastState();
  }

  getPublicState(): WorkerPublicState {
    return {
      config: { ...this.config },
      auth: {
        user: this.authState.user ? { ...this.authState.user } : null,
        restaurant: this.authState.restaurant ? { ...this.authState.restaurant } : null,
      },
      service: {
        running: this.service.running,
        processing: this.service.processing,
        assignedPrinterId: this.service.assignedPrinterId,
        stats: { ...this.service.stats },
      },
      logs: [...this.logs],
    };
  }

  async init() {
    // Disk/network diagnostics never gate the physical bridge startup.
    void this.diagnostics.start();
    await this.loadPersistedState();
    if (this.config.autoStart && this.savedSession) {
      try {
        await this.startService();
      } catch (error) {
        this.pushLog("WARN", `Avvio automatico non riuscito: ${normalizeError(error)}`);
      }
    }
    void this.refreshDiagnosticsIdentity();
    this.diagnosticsIdentityTimer = setInterval(() => {
      void this.ensureServiceRunning();
      void this.refreshDiagnosticsIdentity();
    }, 15000);
    this.diagnosticsIdentityTimer.unref?.();
  }

  /** Watchdog: a bridge with a saved session must be printing unless staff
   * stopped it. Restarts after failed/invalidated starts (network at boot,
   * renderer session sync racing the autostart) instead of staying silent. */
  async ensureServiceRunning() {
    if (!this.config.autoStart || !this.savedSession || this.serviceStoppedByUser || this.updatePaused) return;
    if (this.service.running || this.serviceStartPromise) return;
    try {
      this.pushLog("WARN", "Servizio stampa non attivo: riavvio automatico");
      await this.startService();
    } catch (error) {
      this.recordDiagnostic("poll_error", { phase: "service", error_code: classifyDiagnosticError(error) }, "error");
      this.pushLog("WARN", `Riavvio automatico non riuscito: ${normalizeError(error)}`);
    }
  }

  async shutdown() {
    if (this.diagnosticsIdentityTimer) clearInterval(this.diagnosticsIdentityTimer);
    this.diagnosticsIdentityTimer = null;
    // Presence RPC is best effort; a stalled backend cannot hold app exit open.
    void this.stopService();
    await this.diagnostics?.shutdown(1200);
  }

  recordPowerEvent(type: "suspend" | "resume") { this.recordDiagnostic(type, { phase: "power" }); this.diagnostics?.recordHealth(); }

  /** Updater lifecycle, so a repeated "update ready" prompt can be traced remotely. */
  recordUpdateEvent(type: "update_available" | "update_downloaded" | "update_install" | "update_error", targetVersion?: string | null, errorCode?: string) {
    const details: Diagnostics.DiagnosticDetails = { phase: "update" };
    if (targetVersion) details.target_version = String(targetVersion);
    if (errorCode) details.error_code = errorCode;
    this.recordDiagnostic(type, details, type === "update_error" ? "warn" : "info");
  }

  recordAppError(code: "UNCAUGHT_EXCEPTION" | "UNHANDLED_REJECTION" | "RENDER_PROCESS_GONE" | "CHILD_PROCESS_GONE") {
    this.recordDiagnostic("app_error", { phase: "app", error_code: code }, "error");
  }

  private recordDiagnostic(type: Diagnostics.DiagnosticEventType, details: Diagnostics.DiagnosticDetails = {}, level: Diagnostics.DiagnosticEvent["level"] = "info", scope = this.diagnostics?.captureScope()) {
    try { this.diagnostics?.record(type, details, level, scope); } catch { /* Never affect printing; never recurse through the logger. */ }
  }

  private bindDiagnosticsIdentity(client: SupabaseClient) {
    const userId = this.authState.user?.id;
    const restaurantId = this.authState.restaurant?.id;
    const agentId = this.config.consumerId;
    if (!userId || !restaurantId) return;
    const uploader: Diagnostics.DiagnosticUploader = async (scope, events, signal) => {
      const { data, error } = await client.rpc("printing_record_agent_events", {
        p_restaurant_id: scope.restaurantId, p_agent_id: scope.agentId, p_events: events,
      }).abortSignal(signal);
      if (error) throw error;
      return data;
    };
    // The recorder validates the existing agent's owning user. A brand-new stopped
    // bridge keeps its spool until normal service startup registers the agent.
    this.diagnostics?.setScope({ userId, restaurantId, agentId }, uploader);
  }

  private async refreshDiagnosticsIdentity() {
    if (this.diagnosticsIdentityPending || !this.savedSession || this.service.running || this.service.processing || this.serviceStartPromise) return;
    this.diagnosticsIdentityPending = true;
    try {
      await this.ensureSignedIn();
      // Never write stopped presence here: it could race an active print heartbeat.
      // Diagnostics use the existing registered agent without claiming any jobs.
    } catch { /* Offline diagnostics wait for the existing saved identity to authenticate. */ }
    finally { this.diagnosticsIdentityPending = false; }
  }

  async saveConfig(partial: Partial<WorkerConfig>) {
    if (partial.consumerId != null && sanitizeConsumerId(partial.consumerId) !== this.config.consumerId) {
      this.identityGeneration++;
      this.diagnostics?.setScope(null);
    }
    this.config = {
      ...this.config,
      ...partial,
      consumerId: sanitizeConsumerId(partial.consumerId ?? this.config.consumerId),
      deviceName: sanitizeDeviceName(partial.deviceName ?? this.config.deviceName),
      pollMs: sanitizePollMs(partial.pollMs ?? this.config.pollMs),
      claimLimit: sanitizeClaimLimit(partial.claimLimit ?? this.config.claimLimit),
      autoStart: partial.autoStart == null ? this.config.autoStart : Boolean(partial.autoStart),
    };
    await this.persistState();
    this.pushLog("INFO", "Configurazione worker stampa aggiornata");
    return this.getPublicState();
  }

  async syncSession(rawSession: unknown) {
    const snapshot = toSessionSnapshot(rawSession);
    if (!snapshot) throw new Error("SESSION_INVALID");
    if (sameSession(this.savedSession, snapshot)) return this.getPublicState();
    this.identityGeneration++;
    // JWT claims only detect a possible account transition; getUser remains authority.
    let nextUserId: string | null = null;
    try { nextUserId = JSON.parse(Buffer.from(snapshot.access_token.split(".")[1], "base64url").toString("utf8")).sub || null; } catch { /* Unrecognised tokens must authenticate afresh. */ }
    if (!nextUserId || (this.authState.user && nextUserId !== this.authState.user.id)) {
      this.diagnostics?.setScope(null);
      this.authState.user = null;
      this.authState.restaurant = null;
      this.supabase = null;
      this.lastPollAt = null;
      this.lastSuccessAt = null;
      if (this.service.running) await this.stopService();
    }
    this.savedSession = snapshot;
    await this.persistState();
    this.pushLog("INFO", "Sessione desktop sincronizzata");
    if (this.config.autoStart && !this.service.running) {
      try {
        await this.startService();
      } catch (error) {
        this.pushLog("WARN", `Auto-start non riuscito: ${normalizeError(error)}`);
      }
    }
    void this.refreshDiagnosticsIdentity();
    return this.getPublicState();
  }

  async clearSession() {
    this.identityGeneration++;
    this.diagnostics?.setScope(null);
    this.lastPollAt = null;
    this.lastSuccessAt = null;
    this.savedSession = null;
    this.authState.user = null;
    this.authState.restaurant = null;
    this.supabase = null;
    await this.stopService();
    await this.persistState();
    this.pushLog("INFO", "Sessione desktop rimossa");
    return this.getPublicState();
  }

  async startService(): Promise<WorkerPublicState> {
    this.serviceStoppedByUser = false;
    if (this.serviceStartPromise) return this.serviceStartPromise;
    const generation = ++this.serviceStartGeneration;
    const pending = this.startServiceAfterReview(generation);
    this.serviceStartPromise = pending;
    try { return await pending; } finally { if (this.serviceStartPromise === pending) this.serviceStartPromise = null; }
  }

  private async startServiceAfterReview(generation: number) {
    if (this.service.running) return this.getPublicState();
    await this.ensureSignedIn();
    if (!this.authState.restaurant?.id) {
      throw new Error("Nessun ristorante associato all'account.");
    }
    const restaurantId = this.authState.restaurant.id;
    const { data: review, error: reviewError } = await this.ensureSupabaseClient().rpc("print_hold_startup_jobs", {
      p_restaurant_id: restaurantId, p_consumer_id: this.config.consumerId,
    });
    if (reviewError) throw new Error(`Verifica stampe arretrate non disponibile: ${normalizeError(reviewError)}`);
    if (review?.ok !== true || !Number.isSafeInteger(review.held_count) || review.held_count < 0) throw new Error("Verifica stampe arretrate non confermata. Nessuna stampa avviata.");
    if (generation !== this.serviceStartGeneration || this.authState.restaurant?.id !== restaurantId) return this.getPublicState();
    if (review.held_count > 0) this.pushLog("WARN", `${review.held_count} stampe arretrate sospese: controlla la coda in Stampanti.`);
    this.service.running = true;
    this.recordDiagnostic("service_start", { phase: "service", service_state: "running" });
    this.lastAgentHeartbeatAt = 0;
    this.nextReceiptQueue = 0;
    this.service.assignedPrinterId = null;
    this.service.stats = {
      claimed: 0,
      printed: 0,
      failed: 0,
      lastRunAt: null,
      lastError: null,
    };
    this.physicalReceiptRpcAvailable = true;
    this.nonFiscalReceiptRpcAvailable = true;
    this.fiscalReceiptRpcAvailable = true;
    this.pushLog("INFO", `Servizio stampa avviato (${this.config.consumerId})`);
    this.broadcastState();
    void this.runTick();
    return this.getPublicState();
  }

  /** Drain the current claim/send/ack cycle without invalidating its generation.
   * Pausing polling first closes the race between the idle check and quit. */
  async prepareForUpdate(timeoutMs = 60000): Promise<void> {
    if (!this.updatePaused) this.recordDiagnostic("update_pause", { phase: "update", service_state: "paused" });
    this.updatePaused = true;
    if (this.service.timer) { clearTimeout(this.service.timer); this.service.timer = null; }
    if (!this.service.processing) return;
    await new Promise<void>((resolve, reject) => {
      const ready = () => { clearTimeout(timer); this.updateIdleWaiters.delete(ready); resolve(); };
      const timer = setTimeout(() => { this.updateIdleWaiters.delete(ready); reject(new Error('PRINT_JOBS_ACTIVE')); }, timeoutMs);
      this.updateIdleWaiters.add(ready);
    });
  }

  resumeAfterUpdate() {
    if (!this.updatePaused) return;
    this.updatePaused = false;
    this.recordDiagnostic("update_resume", { phase: "update", service_state: this.service.running ? "running" : "stopped" });
    if (this.service.running && !this.service.processing) void this.runTick();
  }

  async stopService(options: { byUser?: boolean } = {}) {
    const wasRunning = this.service.running;
    if (options.byUser) this.serviceStoppedByUser = true;
    this.serviceStartGeneration += 1;
    // The in-flight start belongs to the invalidated generation and will return
    // without running. Never hand it to the next startService() caller, or the
    // service stays silently stopped (UMAIYA 2026-11-20 13:28-14:15).
    this.serviceStartPromise = null;
    this.service.running = false;
    if (wasRunning) this.recordDiagnostic("service_stop", { phase: "service", service_state: "stopped" });
    if (this.service.timer) {
      clearTimeout(this.service.timer);
      this.service.timer = null;
    }
    try {
      await this.heartbeatAgent(false);
    } catch {
      // ignore
    }
    this.pushLog("INFO", "Servizio stampa fermato");
    this.broadcastState();
    return this.getPublicState();
  }

  async discoverPrinters(timeoutMs?: number) {
    return this.discoverNetworkPrinters(timeoutMs);
  }

  async discoverRtDevices(timeoutMs?: number) {
    return this.discoverNetworkRtDevices(timeoutMs);
  }

  async testRtReceipt(config: { host: string; port: number; brand: string; api_path: string }): Promise<{ ok: boolean; error?: string; elapsed_ms?: number }> {
    const host = String(config?.host ?? "").trim();
    const brand = normalizePhysicalBrand(config?.brand);
    const port = sanitizePhysicalPort(config?.port, brand);
    const apiPath = sanitizePhysicalPath(config?.api_path, brand);
    if (!host) return { ok: false, error: "PHYSICAL_RT_HOST_MISSING" };

    const endpoint = `http://${host}:${port}${apiPath}`;
    const body = buildNonFiscalTestXml();
    const t0 = Date.now();
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 15000);

    try {
      const response = await fetch(endpoint, {
        method: "POST",
        headers: { "content-type": "application/xml; charset=utf-8" },
        body,
        signal: controller.signal,
      });
      const responseText = await response.text().catch(() => "");
      const elapsed = Date.now() - t0;

      if (!response.ok) {
        return { ok: false, error: `HTTP ${response.status}: ${responseText.slice(0, 300) || "errore"}`, elapsed_ms: elapsed };
      }
      if (/\b(error|fault|ko)\b/i.test(responseText)) {
        return { ok: false, error: responseText.slice(0, 300) || "RT_ERROR_RESPONSE", elapsed_ms: elapsed };
      }

      this.pushLog("INFO", `Test RT receipt OK → ${endpoint} (${elapsed}ms)`);
      return { ok: true, elapsed_ms: elapsed };
    } catch (err: unknown) {
      const elapsed = Date.now() - t0;
      const message = err instanceof Error ? err.message : String(err);
      this.pushLog("WARN", `Test RT receipt FAIL → ${endpoint}: ${message}`);
      return { ok: false, error: message, elapsed_ms: elapsed };
    } finally {
      clearTimeout(timeout);
    }
  }

  private pushLog(level: WorkerLogRow["level"], message: string) {
    const entry: WorkerLogRow = { at: new Date().toISOString(), level, message };
    this.logs.push(entry);
    if (this.logs.length > LOG_CAP) this.logs.shift();
    this.onMainLog?.(level, `[print-worker] ${message}`);
    if (this.boundWindow && !this.boundWindow.isDestroyed()) {
      this.boundWindow.webContents.send("desktop:printer-log", entry);
    }
  }

  private broadcastState() {
    if (this.boundWindow && !this.boundWindow.isDestroyed()) {
      this.boundWindow.webContents.send("desktop:printer-state", this.getPublicState());
    }
  }

  private async persistState() {
    await fs.mkdir(path.dirname(this.configPath), { recursive: true });
    await fs.writeFile(
      this.configPath,
      `${JSON.stringify({ config: this.config, session: this.savedSession }, null, 2)}\n`,
      "utf8",
    );
  }

  private async loadPersistedState() {
    try {
      const raw = await fs.readFile(this.configPath, "utf8");
      const parsed = JSON.parse(raw) as Record<string, unknown>;
      const savedConfig = (parsed.config && typeof parsed.config === "object"
        ? parsed.config
        : {}) as Record<string, unknown>;
      this.config = {
        consumerId: sanitizeConsumerId(savedConfig.consumerId ?? this.config.consumerId),
        deviceName: sanitizeDeviceName(savedConfig.deviceName ?? this.config.deviceName),
        pollMs: sanitizePollMs(savedConfig.pollMs ?? this.config.pollMs),
        claimLimit: sanitizeClaimLimit(savedConfig.claimLimit ?? this.config.claimLimit),
        autoStart: savedConfig.autoStart == null ? this.config.autoStart : Boolean(savedConfig.autoStart),
      };
      this.savedSession = toSessionSnapshot(parsed.session || null);
    } catch {
      // first run
    }
  }

  private ensureSupabaseClient() {
    const url = String(this.runtimeConfig.VITE_SUPABASE_URL || "").trim();
    const anonKey = String(this.runtimeConfig.VITE_SUPABASE_ANON_KEY || "").trim();
    if (!url || !anonKey) {
      throw new Error("Config desktop Supabase non valida.");
    }
    if (!this.supabase) {
      this.supabase = createClient(url, anonKey, {
        auth: {
          persistSession: false,
          autoRefreshToken: true,
          detectSessionInUrl: false,
        },
      });
    }
    return this.supabase;
  }

  private async ensureSignedIn() {
    const generation = this.identityGeneration;
    const client = this.ensureSupabaseClient();
    const { data, error } = await client.auth.getUser();
    if (generation !== this.identityGeneration) throw new PrintNotSentError("PRINT_SERVICE_CHANGED");
    if (!error && data?.user) {
      const restaurant = this.authState.user?.id === data.user.id && this.authState.restaurant
        ? this.authState.restaurant : await this.resolveRestaurantForCurrentUser(data.user.id);
      if (generation !== this.identityGeneration) throw new PrintNotSentError("PRINT_SERVICE_CHANGED");
      this.authState.user = { id: data.user.id, email: data.user.email ?? null };
      this.authState.restaurant = restaurant;
      this.bindDiagnosticsIdentity(client);
      return;
    }

    if (!this.savedSession) {
      throw new Error("Sessione desktop assente: effettua login nell'app.");
    }

    const { data: restored, error: restoreError } = await client.auth.setSession({
      access_token: this.savedSession.access_token,
      refresh_token: this.savedSession.refresh_token,
    });
    if (generation !== this.identityGeneration) throw new PrintNotSentError("PRINT_SERVICE_CHANGED");
    if (restoreError || !restored?.user) {
      throw restoreError || new Error("SESSION_INVALID");
    }

    const restaurant = await this.resolveRestaurantForCurrentUser(restored.user.id);
    if (generation !== this.identityGeneration) throw new PrintNotSentError("PRINT_SERVICE_CHANGED");
    this.authState.user = { id: restored.user.id, email: restored.user.email ?? null };
    this.authState.restaurant = restaurant;
    this.bindDiagnosticsIdentity(client);
    const refreshedSnapshot = toSessionSnapshot(restored.session || null);
    if (refreshedSnapshot && !sameSession(this.savedSession, refreshedSnapshot)) {
      this.savedSession = refreshedSnapshot;
      await this.persistState();
    }
  }

  private async resolveRestaurantForCurrentUser(userId: string): Promise<RestaurantScope | null> {
    const client = this.ensureSupabaseClient();

    const { data: owned, error: ownerError } = await client
      .from("restaurants")
      .select("id,name,city")
      .eq("owner_id", userId)
      .order("created_at", { ascending: false })
      .limit(1)
      .maybeSingle();
    if (ownerError) throw ownerError;
    if (owned?.id) {
      return {
        id: owned.id,
        name: owned.name,
        city: owned.city ?? null,
        role: "owner",
      };
    }

    const { data: roles, error: rolesError } = await client
      .from("user_roles")
      .select("role, restaurant_id, created_at")
      .eq("user_id", userId)
      .not("restaurant_id", "is", null)
      .in("role", ["admin", "manager", "staff"]);
    if (rolesError) throw rolesError;

    const rankedRows = (roles || [])
      .map((row) => ({
        role: row.role as RestaurantScope["role"],
        restaurant_id: String(row.restaurant_id || ""),
        created_at: String(row.created_at || ""),
      }))
      .filter((row) => Boolean(row.role) && Boolean(row.restaurant_id))
      .sort((a, b) => {
        const roleDelta = (roleRank[a.role] || 99) - (roleRank[b.role] || 99);
        if (roleDelta !== 0) return roleDelta;
        return new Date(a.created_at).getTime() - new Date(b.created_at).getTime();
      });

    const best = rankedRows[0];
    if (!best) return null;

    const { data: roleRestaurant, error: restaurantError } = await client
      .from("restaurants")
      .select("id,name,city")
      .eq("id", best.restaurant_id)
      .maybeSingle();
    if (restaurantError) throw restaurantError;
    if (!roleRestaurant?.id) return null;

    return {
      id: roleRestaurant.id,
      name: roleRestaurant.name,
      city: roleRestaurant.city ?? null,
      role: best.role,
    };
  }

  private async fetchAssignedPrinterId() {
    if (!this.authState.restaurant?.id) return null;
    const client = this.ensureSupabaseClient();
    const { data, error } = await client.rpc("printing_list_agents", {
      p_restaurant_id: this.authState.restaurant.id,
    });
    if (error) throw error;
    const rows = Array.isArray(data) ? data : [];
    const current = rows.find((row) => String((row as Record<string, unknown>).agent_id || "").trim() === this.config.consumerId);
    return String((current as Record<string, unknown> | undefined)?.printer_id || "").trim() || null;
  }

  private async heartbeatAgent(isActive: boolean) {
    this.serviceProtocolRegistered = false;
    if (!this.authState.restaurant?.id) return;
    try {
      const client = this.ensureSupabaseClient();
      const generation = this.identityGeneration;
      const restaurantId = this.authState.restaurant.id;
      const agentId = this.config.consumerId;
      let serverAssigned: string | null = null;
      try {
        serverAssigned = await this.fetchAssignedPrinterId();
      } catch (error) {
        this.pushLog("WARN", `Lettura assegnazione agente fallita: ${normalizeError(error)}`);
      }
      if (generation !== this.identityGeneration || restaurantId !== this.authState.restaurant?.id || agentId !== this.config.consumerId) return;

      const { data, error } = await client.rpc("printing_register_agent", {
        p_restaurant_id: restaurantId,
        p_agent_id: agentId,
        p_printer_id: serverAssigned || this.service.assignedPrinterId || null,
        p_device_name: this.config.deviceName,
        p_app_version: this.appVersion,
        p_is_active: isActive,
      });
      if (error) throw error;
      if (generation !== this.identityGeneration || restaurantId !== this.authState.restaurant?.id || agentId !== this.config.consumerId) return;
      this.bindDiagnosticsIdentity(client);
      if (isActive && this.serviceProtocolRpcAvailable) {
        const { error: protocolError } = await client.rpc("printing_register_service_protocol", {
          p_agent_id: this.config.consumerId, p_protocol_version: 1, p_restaurant_id: this.authState.restaurant.id,
        });
        if (protocolError) {
          if (isMissingRpcError(protocolError, "printing_register_service_protocol")) this.disableServiceProtocol();
          else this.pushLog("WARN", `Registrazione protocollo servizio fallita: ${normalizeError(protocolError)}`);
        } else this.serviceProtocolRegistered = true;
      }

      const nextAssigned =
        String((data as Record<string, unknown> | null)?.printer_id || "").trim() || serverAssigned || null;
      if (this.service.assignedPrinterId !== nextAssigned) {
        this.service.assignedPrinterId = nextAssigned;
        this.broadcastState();
      }
    } catch (error) {
      this.pushLog("WARN", `Heartbeat agente fallito: ${normalizeError(error)}`);
    }
  }

  private disableServiceProtocol() {
    if (this.serviceProtocolRpcAvailable) this.pushLog("WARN", "Protocollo servizio non disponibile sul server: bridge in sola stampa legacy.");
    this.serviceProtocolRpcAvailable = false;
    this.serviceProtocolRegistered = false;
  }


  private async fetchLivePrinterRoutes(restaurantId: string): Promise<LiveRoutes> {
    const client = this.ensureSupabaseClient();
    const { data, error } = await client
      .from("restaurants")
      .select("settings")
      .eq("id", restaurantId)
      .maybeSingle();
    if (error) throw error;
    const settings = (data?.settings && typeof data.settings === "object" ? data.settings : {}) as Record<string, unknown>;
    const printing =
      settings.printing && typeof settings.printing === "object" ? (settings.printing as Record<string, unknown>) : {};
    const pinPrinting = settings.pin_slip_printing && typeof settings.pin_slip_printing === "object"
      ? settings.pin_slip_printing as Record<string, unknown> : {};
    const printersRaw = Array.isArray(printing.printers) ? printing.printers : [];
    const byId = new Map<string, LivePrinter>();
    const byDepartment = new Map<string, LivePrinter>();

    for (const rawPrinter of printersRaw) {
      const printer = (rawPrinter && typeof rawPrinter === "object" ? rawPrinter : {}) as Record<string, unknown>;
      const id = String(printer.id || "").trim();
      if (!id) continue;
      const mapped: LivePrinter = {
        id,
        name: String(printer.name || "").trim() || id,
        host: String(printer.host || "").trim(),
        port: sanitizePrinterPort(printer.port),
        enabled: printer.enabled !== false,
        departments: Array.isArray(printer.departments)
          ? printer.departments.map((entry) => normalizeDepartment(entry)).filter(Boolean)
          : [],
      };
      byId.set(id, mapped);
      if (mapped.enabled && mapped.host) {
        for (const dep of mapped.departments) {
          if (!byDepartment.has(dep)) byDepartment.set(dep, mapped);
        }
      }
    }

    return {
      byId,
      byDepartment,
      kitchenLayout: (printing.ticket_layout as Record<string, unknown> | undefined)?.kitchen,
      receiptLayout: (printing.ticket_layout as Record<string, unknown> | undefined)?.receipt,
      defaultPrinterId: String(printing.default_printer_id || "").trim() || null,
      pinPrinterId: String(pinPrinting.printer_id || "").trim() || null,
    };
  }

  private resolveRouteForJob(job: JobRow, liveRoutes: LiveRoutes | null) {
    const snapshotRoute = (job.route && typeof job.route === "object" ? job.route : {}) as Record<string, unknown>;
    const snapshotId = String(snapshotRoute.id || snapshotRoute.printer_id || "").trim() || null;
    const snapshotHost = String(snapshotRoute.host || "").trim();
    const snapshotPort = sanitizePrinterPort(snapshotRoute.port);
    const dep = normalizeDepartment(job.department);

    if (isPinSlipJob(job)) {
      // PINs have an explicit target, independent of kitchen routing and of the auto-print toggle.
      // A removed/changed printer or an unavailable live configuration must fail closed.
      if (!snapshotId || snapshotId !== liveRoutes?.pinPrinterId) return null;
      const printer = liveRoutes.byId.get(snapshotId);
      return printer?.enabled && printer.host
        ? { id: printer.id, name: printer.name, host: printer.host, port: printer.port }
        : null;
    }
    if (dep === "test" && snapshotHost) {
      return { id: snapshotId, name: String(snapshotRoute.name || snapshotHost), host: snapshotHost, port: snapshotPort };
    }
    if (liveRoutes?.byDepartment) {
      const byDep = liveRoutes.byDepartment.get(dep);
      if (byDep && byDep.enabled && byDep.host) {
        return { id: byDep.id, name: byDep.name, host: byDep.host, port: byDep.port };
      }
    }
    // A removed/reassigned department must not spill into the default printer.
    if (liveRoutes) return null;
    if (snapshotHost) {
      return {
        id: snapshotId,
        name: String(snapshotRoute.name || snapshotId || snapshotHost),
        host: snapshotHost,
        port: snapshotPort,
      };
    }
    return null;
  }

  /** Best effort: add menu translations for departments printing translated
   * dish names. Any failure prints the menu names; a ticket is never held back. */
  async withMenuTranslations(job: JobRow, layout: unknown): Promise<JobRow> {
    const items = Array.isArray(job.payload?.items) ? job.payload.items as Array<Record<string, unknown>> : [];
    if (!items.length || !kitchenNameTranslation(layout, String(job.payload?.department ?? job.department ?? ''))) return job;
    const ids = [...new Set(items.map(item => String(item?.menu_item_id ?? '')).filter(id => /^[0-9a-f-]{36}$/i.test(id)))];
    if (!ids.length) return job;
    try {
      const { data, error } = await this.ensureSupabaseClient().from("menu_items").select("id,translations").in("id", ids);
      if (error) throw error;
      const byId = new Map((Array.isArray(data) ? data : []).map(row => [String((row as Record<string, unknown>).id), (row as Record<string, unknown>).translations]));
      return { ...job, payload: { ...job.payload, items: items.map(item => {
        const translations = byId.get(String(item?.menu_item_id ?? ''));
        return translations && typeof translations === 'object' && !Array.isArray(translations) ? { ...item, translations } : item;
      }) } };
    } catch (error) {
      this.pushLog("WARN", `Nomi tradotti non disponibili, stampo i nomi del menu: ${normalizeError(error)}`);
      return job;
    }
  }

  private async sendToPrinter(job: JobRow, routeOverride: { host: string; port: number } | null, kitchenLayout?: unknown, beforeWrite?: () => Promise<void>) {
    if (serviceTicketMetadata(job) && !beforeWrite) throw new PrintNotSentError("SERVICE_PRINT_RENEWAL_REQUIRED");
    const host = String(routeOverride?.host || "").trim();
    const port = sanitizePrinterPort(routeOverride?.port);
    if (!host) throw new PrintNotSentError("NO_PRINTER_HOST");
    const snapshot = (job.payload?.layout ?? {}) as Record<string, unknown>;
    const chosenLayout = resolveKitchenPrinterLayout(job.payload?.layout_test === true ? snapshot.kitchen : kitchenLayout ?? snapshot.kitchen, host, port);
    const translates = !isPinSlipJob(job) && !!kitchenNameTranslation(chosenLayout, String(job.payload?.department ?? job.department ?? ''));
    const printable = translates ? await this.withMenuTranslations(job, chosenLayout) : job;
    let payload: Buffer;
    try {
      if (isPinSlipJob(job)) payload = buildEscPosPayload(renderPinSlip(job), { pinSlip: true });
      else {
        // One socket write for the whole job: every sheet ends with its own cut,
        // so separate category sheets stay atomic with the single acknowledgement.
        payload = Buffer.concat(renderAnnotatedKitchenSheets(printable, chosenLayout).map(({ lines }) =>
          lines.some(line => line.size_pt != null) ? buildPreciseTicket(lines, chosenLayout) : Buffer.from(buildKitchenEscPos(lines, chosenLayout))));
      }
    } catch (error) { throw new PrintNotSentError(normalizeError(error)); }
    let lastError: unknown = null;
    for (let attempt = 1; attempt <= 2; attempt += 1) {
      try {
        await openRawSocket(host, port, payload, 25000, beforeWrite);
        return;
      } catch (error) {
        lastError = error;
        if (attempt >= 2 || !(error instanceof PrintNotSentError)) break;
        await sleep(500);
      }
    }
    const message = `${normalizeError(lastError)} (target ${host}:${port})`;
    if (lastError instanceof PrintNotSentError) throw new PrintNotSentError(message);
    throw new Error(message);
  }

  private async completePrintJob(job: Pick<JobRow, "id">, success: boolean, errorMessage: string | null, meta: Record<string, unknown> = {}, consumerId = this.config.consumerId) {
    const client = this.ensureSupabaseClient();
    const { error } = await client.rpc("print_complete_job", {
      p_job_id: job.id,
      p_consumer_id: consumerId,
      p_success: success,
      p_error: success ? null : String(errorMessage || "PRINT_FAILED").slice(0, 500),
      p_meta: {
        source: "desktop_all_in_one",
        device_name: this.config.deviceName,
        app_version: this.appVersion,
        ...meta,
      },
    });
    if (error) throw error;
  }

  private async postPhysicalReceipt(route: Record<string, unknown>, payload: Record<string, unknown>): Promise<string> {
    const brand = String(route.brand ?? "").trim().toLowerCase();
    if (brand !== "epson") {
      throw new PrintNotSentError("PHYSICAL_RT_BRAND_UNSUPPORTED: emissione fiscale RT non disponibile per questo marchio; adapter non validato.");
    }
    // No fiscal adapter is qualified in this release. The legacy total-only
    // payload cannot prove tax treatment or the device's programmed departments.
    // Payload flags cannot substitute for qualification. Reject before any I/O.
    void payload;
    throw new PrintNotSentError("PHYSICAL_RT_FISCAL_MAPPING_UNVERIFIED: emissione fiscale RT disabilitata; mancano adapter Epson validato, dettaglio fiscale e verifica dei reparti/IVA della stampante.");
  }

  private async sendToPhysicalReceiptDevice(job: PhysicalReceiptJobRow) {
    const payload = (job.payload && typeof job.payload === "object" ? job.payload : {}) as Record<string, unknown>;
    const route = (payload.route && typeof payload.route === "object" ? payload.route : {}) as Record<string, unknown>;

    // A POST may have emitted the document even if its response was lost.
    const receiptId = await this.postPhysicalReceipt(route, payload);
    if (typeof receiptId !== "string" || !receiptId.trim()) {
      throw new Error("PHYSICAL_RT_EMISSION_UNPROVEN: identificativo fiscale autorevole assente; verificare il dispositivo prima di una ristampa manuale.");
    }
    return receiptId;
  }

  private async completeReceiptDelivery(queue: Exclude<PrintDelivery.PrintQueue, "kitchen">, jobId: string, success: boolean, errorMessage: string | null, meta: Record<string, unknown>, consumerId = this.config.consumerId) {
    const client = this.ensureSupabaseClient();
    const { error } = await client.rpc("print_ack_receipt_delivery", {
      p_queue: queue,
      p_job_id: jobId,
      p_consumer_id: consumerId,
      p_success: success,
      p_receipt_id: meta.receipt_id || null,
      p_error: errorMessage,
      p_meta: { source: "desktop_all_in_one", device_name: this.config.deviceName, app_version: this.appVersion, ...meta },
    });
    if (error) throw error;
  }

  private async deliverReceipt(queue: Exclude<PrintDelivery.PrintQueue, "kitchen">, job: { id: string; delivery_generation?: number; payload?: Record<string, unknown> | null }, send: () => Promise<void | string>) {
    if (!this.authState.restaurant?.id) throw new PrintNotSentError("RESTAURANT_NOT_FOUND");
    const route = job.payload?.route && typeof job.payload.route === "object" ? job.payload.route as Record<string, unknown> : {};
    const target: Diagnostics.DiagnosticDetails = {
      host: typeof route.host === "string" ? route.host : undefined,
      port: queue === "physical" ? sanitizePhysicalPort(route.port, normalizePhysicalBrand(route.brand)) : sanitizePrinterPort(route.port),
    };
    const outcome = await this.deliverDiagnosed({ queue, jobId: job.id, restaurantId: this.authState.restaurant.id, consumerId: this.config.consumerId, generation: Number(job.delivery_generation) || 0 }, async () => {
      const { error } = await this.ensureSupabaseClient().rpc("print_renew_receipt_claim", { p_queue: queue, p_job_id: job.id, p_consumer_id: this.config.consumerId });
      if (error) throw new PrintNotSentError(normalizeError(error));
      return send();
    }, (success, errorMessage, meta) => this.completeReceiptDelivery(queue, job.id, success, errorMessage, meta), target);
    if (outcome === "sent") this.service.stats.printed += 1;
    else this.service.stats.failed += 1;
    this.pushLog(outcome === "sent" ? "INFO" : "ERROR", `Ricevuta ${queue} ${String(job.id).slice(0, 8)}: ${outcome}; verificare uscita carta`);
  }

  private async deliverDiagnosed(operation: PrintDelivery.PrintOperation, send: () => Promise<void | string>, acknowledge: Parameters<typeof deliverPrintJob>[3], target: Diagnostics.DiagnosticDetails = {}, claim = true) {
    const scope = this.diagnostics?.captureScope();
    const startedAt = performance.now();
    const details: Diagnostics.DiagnosticDetails = { ...target, job_id: operation.jobId, queue: operation.queue || "kitchen" };
    const duration = () => Math.min(86400000, Math.max(0, Math.trunc(performance.now() - startedAt)));
    let errorRecorded = false;
    if (claim) this.recordDiagnostic("job_claim", { ...details, phase: "claim" }, "info", scope);
    try {
      const outcome = await deliverPrintJob(this.deliveryJournal, operation, async () => {
        try {
          const result = await send();
          // This means confirmed transport send, never proof that paper emerged.
          this.recordDiagnostic("job_sent", { ...details, phase: "transport", duration_ms: duration() }, "info", scope);
          return result;
        } catch (error) {
          errorRecorded = true;
          this.recordDiagnostic("job_error", { ...details, phase: "transport", duration_ms: duration(), error_code: classifyDiagnosticError(error, "transport") }, "error", scope);
          throw error;
        }
      }, async (...args) => {
        try { await acknowledge(...args); }
        catch (error) {
          errorRecorded = true;
          this.recordDiagnostic("job_error", { ...details, phase: "ack", duration_ms: duration(), error_code: classifyDiagnosticError(error, "ack") }, "error", scope);
          throw error;
        }
      });
      if (outcome !== "sent" && !errorRecorded) this.recordDiagnostic("job_error", { ...details, phase: "transport", duration_ms: duration(), error_code: outcome === "uncertain" ? "DELIVERY_UNCERTAIN" : "NOT_SENT" }, "error", scope);
      return outcome;
    } catch (error) {
      if (!errorRecorded) this.recordDiagnostic("job_error", { ...details, phase: "diagnostics", duration_ms: duration(), error_code: "DELIVERY_JOURNAL_FAILED" }, "error", scope);
      throw error;
    }
  }

  private async sendToNonFiscalReceiptPrinter(job: NonFiscalReceiptJobRow, liveLayout?: unknown, liveKitchenLayout?: unknown) {
    const payload = (job.payload && typeof job.payload === "object" ? job.payload : {}) as Record<string, unknown>;
    const route = (payload.route && typeof payload.route === "object" ? payload.route : {}) as Record<string, unknown>;
    const host = String(route.host ?? "").trim();
    const port = sanitizePrinterPort(route.port ?? 9100);
    if (!host) throw new PrintNotSentError("NO_PRINTER_HOST");
    const snapshot = (payload.layout ?? {}) as Record<string, unknown>;
    const layout = payload.layout_test === true ? snapshot.receipt : liveLayout;
    const normalized = (require("./receiptTicket.cjs") as typeof ReceiptTicket).normalizeReceiptLayout(layout);
    {
      const kitchen=payload.layout_test===true?snapshot.kitchen:liveKitchenLayout;
      const hardware=resolveKitchenPrinterLayout({...((kitchen&&typeof kitchen==='object')?kitchen:{}),printable_dots:normalized.printable_dots,raster:normalized.raster??{dpi:203,protocol:'gs-v0'}},host,port);
      normalized.native_profile=hardware.native_profile;normalized.printable_dots=hardware.printable_dots;normalized.raster=hardware.raster;
    }
    let escPosPayload:Buffer;
    try {
      const result = renderReceiptCore({ ...payload, paid_at: String(payload.paid_at || job.created_at || '') } as ReceiptTicket.NonFiscalReceiptPayload, { layout:normalized });
      escPosPayload = result.lines.some(line=>line.size_pt!=null)?buildPreciseTicket(result.lines,normalized):Buffer.from(buildKitchenEscPos(result.lines, normalized));
    } catch(error){throw new PrintNotSentError(normalizeError(error));}
    let lastError: unknown = null;
    for (let attempt = 1; attempt <= 2; attempt += 1) {
      try {
        await openRawSocket(host, port, escPosPayload);
        return;
      } catch (error) {
        lastError = error;
        if (attempt >= 2 || !(error instanceof PrintNotSentError)) break;
        await sleep(500);
      }
    }
    const message = `${normalizeError(lastError)} (target ${host}:${port})`;
    if (lastError instanceof PrintNotSentError) throw new PrintNotSentError(message);
    throw new Error(message);
  }

  private async sendToFiscalReceiptPrinter(job: FiscalReceiptPrintJobRow) {
    const payload = (job.payload && typeof job.payload === "object" ? job.payload : {}) as Record<string, unknown>;
    const route = (payload.route && typeof payload.route === "object" ? payload.route : {}) as Record<string, unknown>;
    const host = String(route.host ?? "").trim();
    const port = sanitizePrinterPort(route.port ?? 9100);
    if (!host) throw new PrintNotSentError("NO_PRINTER_HOST");
    const ticketText = renderFiscalReceiptTicket(job);
    const escPosPayload = buildEscPosPayload(ticketText, { align: "center" });
    let lastError: unknown = null;
    for (let attempt = 1; attempt <= 2; attempt += 1) {
      try {
        await openRawSocket(host, port, escPosPayload);
        return;
      } catch (error) {
        lastError = error;
        if (attempt >= 2 || !(error instanceof PrintNotSentError)) break;
        await sleep(500);
      }
    }
    const message = `${normalizeError(lastError)} (target ${host}:${port})`;
    if (lastError instanceof PrintNotSentError) throw new PrintNotSentError(message);
    throw new Error(message);
  }

  private async runTick() {
    if (!this.service.running || this.service.processing || this.updatePaused) return;
    if (this.service.timer) clearTimeout(this.service.timer);
    this.service.timer = null;
    const tickStartedAt = Date.now();
    const failedAtStart = this.service.stats.failed;
    this.lastPollAt = new Date(tickStartedAt).toISOString();
    let diagnosticScope = this.diagnostics?.captureScope();
    const generation = this.serviceStartGeneration;
    const restaurantId = this.authState.restaurant?.id;
    const consumerId = this.config.consumerId;
    const assertCurrentRun = () => {
      if (!this.service.running || generation !== this.serviceStartGeneration || restaurantId !== this.authState.restaurant?.id || consumerId !== this.config.consumerId) {
        throw new PrintNotSentError("PRINT_SERVICE_CHANGED");
      }
    };
    let didWork = false;
    let tickFailed = false;
    this.service.processing = true;
    this.broadcastState();
    try {
      await this.ensureSignedIn();
      diagnosticScope = this.diagnostics?.captureScope();
      if (!this.authState.restaurant?.id) throw new Error("Ristorante non risolto.");
      assertCurrentRun();
      // Presence is metadata; lease/permission checks still run for every job.
      if (!this.lastAgentHeartbeatAt || Date.now() - this.lastAgentHeartbeatAt >= 15000) {
        await this.heartbeatAgent(true);
        this.lastAgentHeartbeatAt = Date.now();
      }
      const client = this.ensureSupabaseClient();
      if (restaurantId && !this.deviceCheckInFlight && Date.now() >= this.nextDeviceCheckAt) {
        const identity = this.identityGeneration;
        this.nextDeviceCheckAt = Date.now() + 10000;
        this.deviceCheckInFlight = true;
        void pollRemoteDeviceCheck(client, restaurantId, consumerId, () => collectLanTargets().map((row) => row.host), () =>
          this.service.running && !this.updatePaused && generation === this.serviceStartGeneration
          && identity === this.identityGeneration
          && restaurantId === this.authState.restaurant?.id && consumerId === this.config.consumerId,
        ).catch(() => {}).finally(() => { this.deviceCheckInFlight = false; });
      }
      // Reconcile only cloud acknowledgements. Persisted sends are never sent again.
      for (const pending of await this.deliveryJournal.list()) {
        if (pending.restaurantId !== this.authState.restaurant.id) continue;
        await this.deliverDiagnosed(pending, async () => {
          throw new Error("Recovery must not send a physical ticket");
        }, (success, errorMessage, meta) => pending.queue && pending.queue !== "kitchen"
          ? this.completeReceiptDelivery(pending.queue, pending.jobId, success, errorMessage, meta, pending.consumerId)
          : this.completePrintJob({ id: pending.jobId }, success, errorMessage, meta, pending.consumerId), {}, false);
      }
      assertCurrentRun();
      const { data, error } = await client.rpc("print_claim_jobs", {
        p_restaurant_id: this.authState.restaurant.id,
        p_consumer_id: this.config.consumerId,
        p_limit: this.config.claimLimit,
      });
      if (error) throw error;
      let jobs = (Array.isArray(data) ? data : []) as JobRow[];
      if (jobs.length === 0 && this.serviceProtocolRegistered && this.serviceProtocolRpcAvailable) {
        assertCurrentRun();
        const { data: serviceData, error: serviceError } = await client.rpc("print_claim_service_jobs", {
          p_consumer_id: consumerId, p_limit: this.config.claimLimit, p_protocol_version: 1, p_restaurant_id: restaurantId,
        });
        assertCurrentRun();
        if (serviceError) {
          if (isMissingRpcError(serviceError, "print_claim_service_jobs")) this.disableServiceProtocol(); else throw serviceError;
        } else jobs = (Array.isArray(serviceData) ? serviceData : []).map(row => ({ ...row, serviceClaimed: true })) as JobRow[];
      }
      didWork = jobs.length > 0;
      this.service.stats.claimed += jobs.length;
      if (jobs.length > 0) this.pushLog("INFO", `Claimati ${jobs.length} job`);

      let liveRoutes: LiveRoutes | null = null;
      if (jobs.length > 0) try {
        liveRoutes = await this.fetchLivePrinterRoutes(this.authState.restaurant.id);
      } catch (routesError) {
        this.pushLog("WARN", `Risoluzione route live fallita: ${normalizeError(routesError)}`);
      }

      for (const job of jobs) {
        let observed = false;
        try {
          const route = this.resolveRouteForJob(job, liveRoutes);
          observed = true;
          const outcome = await this.deliverDiagnosed({
            jobId: job.id, restaurantId: this.authState.restaurant.id, consumerId: this.config.consumerId,
          }, async () => {
            const service = serviceTicketMetadata(job);
            const renewService = async () => {
              assertCurrentRun();
              if (!this.serviceProtocolRpcAvailable) throw new PrintNotSentError("SERVICE_PRINT_RENEWAL_REQUIRED");
              const { data: renewed, error: renewError } = await client.rpc("print_renew_service_claim", { p_consumer_id: consumerId, p_job_id: job.id, p_protocol_version: 1 });
              assertCurrentRun();
              if (renewError) {
                if (isMissingRpcError(renewError, "print_renew_service_claim")) this.disableServiceProtocol();
                throw new PrintNotSentError(normalizeError(renewError));
              }
              if (!renewed || renewed.ok !== true || !Number.isFinite(renewed.lease_seconds) || renewed.lease_seconds <= 0) throw new PrintNotSentError("SERVICE_PRINT_RENEWAL_REQUIRED");
            };
            if (!service) {
              const { error: renewError } = await client.rpc("print_renew_claim", { p_job_id: job.id, p_consumer_id: consumerId });
              if (renewError) throw new PrintNotSentError(normalizeError(renewError));
            }
            assertCurrentRun();
            if (!isPinSlipJob(job) && !liveRoutes) throw new PrintNotSentError("KITCHEN_LAYOUT_UNAVAILABLE");
            await this.sendToPrinter(job, route, liveRoutes?.kitchenLayout, service ? renewService : undefined);
          }, (success, errorMessage, meta) => this.completePrintJob(job, success, errorMessage, meta), { host: route?.host, port: route?.port });
          if (outcome === "sent") {
            this.service.stats.printed += 1;
            this.pushLog("INFO", `Inviato job ${String(job.id).slice(0, 8)} -> ${normalizeDepartment(job.department)} (verificare uscita carta)`);
          } else {
            this.service.stats.failed += 1;
            this.pushLog("ERROR", outcome === "uncertain" ? `Esito incerto job ${String(job.id).slice(0, 8)}: verificare carta prima della ristampa manuale` : `Job ${String(job.id).slice(0, 8)} non inviato; retry server`);
          }
        } catch (jobError) {
          if (!observed) {
            this.recordDiagnostic("job_claim", { job_id: job.id, queue: "kitchen", phase: "claim" }, "info", diagnosticScope);
            this.recordDiagnostic("job_error", { job_id: job.id, queue: "kitchen", phase: "transport", error_code: classifyDiagnosticError(jobError, "transport") }, "error", diagnosticScope);
          }
          const message = normalizeError(jobError);
          this.service.stats.failed += 1;
          this.pushLog("ERROR", `Conferma sospesa job ${String(job.id).slice(0, 8)}: ${message}. Nessun reinvio automatico.`);
          throw jobError;
        }
      }

      assertCurrentRun();
      // Check one receipt queue per cycle, rotating fairly. Never preclaim batches
      // or overlap physical operations while another lease is being delivered.
      const receiptQueues = [
        this.physicalReceiptRpcAvailable ? "physical" : null,
        this.nonFiscalReceiptRpcAvailable ? "non_fiscal" : null,
        this.fiscalReceiptRpcAvailable ? "fiscal" : null,
      ].filter(Boolean);
      const receiptQueue = receiptQueues.length ? receiptQueues[this.nextReceiptQueue++ % receiptQueues.length] : null;
      if (receiptQueue === "physical") {
        try {
          const { data: physicalData, error: physicalError } = await client.rpc("physical_receipt_claim_jobs", {
            p_restaurant_id: this.authState.restaurant.id,
            p_consumer_id: this.config.consumerId,
            p_limit: this.config.claimLimit,
          });

          if (physicalError) {
            if (isMissingRpcError(physicalError, "physical_receipt_claim_jobs")) {
              this.physicalReceiptRpcAvailable = false;
              this.pushLog("WARN", "RPC physical_receipt_claim_jobs non trovata: applica la migrazione RT fisico.");
            } else {
              throw physicalError;
            }
          } else {
            const physicalJobs = (Array.isArray(physicalData) ? physicalData : []) as PhysicalReceiptJobRow[];
            didWork ||= physicalJobs.length > 0;
            this.service.stats.claimed += physicalJobs.length;
            if (physicalJobs.length > 0) {
              this.pushLog("INFO", `Claimati ${physicalJobs.length} job RT fisico`);
            }

            for (const job of physicalJobs) {
              try {
                await this.deliverReceipt("physical", job, () => { assertCurrentRun(); return this.sendToPhysicalReceiptDevice(job); });
              } catch (jobError) {
                const message = normalizeError(jobError);
                this.service.stats.failed += 1;
                this.pushLog("ERROR", `Conferma RT sospesa ${String(job.id).slice(0, 8)}: ${message}; nessun reinvio`);
                throw jobError;
              }
            }
          }
        } catch (physicalTickError) {
          tickFailed = true;
          this.recordDiagnostic("poll_error", { queue: "physical", phase: "poll", error_code: classifyDiagnosticError(physicalTickError) }, "error", diagnosticScope);
          this.pushLog("ERROR", `Tick RT fisico: ${normalizeError(physicalTickError)}`);
        }
      }

      if (receiptQueue === "non_fiscal") {
        try {
          const { data: nfrData, error: nfrError } = await client.rpc("non_fiscal_receipt_claim_jobs", {
            p_restaurant_id: this.authState.restaurant.id,
            p_consumer_id: this.config.consumerId,
            p_limit: this.config.claimLimit,
          });

          if (nfrError) {
            if (isMissingRpcError(nfrError, "non_fiscal_receipt_claim_jobs")) {
              this.nonFiscalReceiptRpcAvailable = false;
              this.pushLog("WARN", "RPC non_fiscal_receipt_claim_jobs non trovata: applica la migrazione.");
            } else {
              throw nfrError;
            }
          } else {
            const nfrJobs = (Array.isArray(nfrData) ? nfrData : []) as NonFiscalReceiptJobRow[];
            didWork ||= nfrJobs.length > 0;
            this.service.stats.claimed += nfrJobs.length;
            if (nfrJobs.length > 0) {
              this.pushLog("INFO", `Claimati ${nfrJobs.length} job scontrino non fiscale`);
              try {
                // Fetch only when paper is needed; do not cache edited layouts.
                liveRoutes = await this.fetchLivePrinterRoutes(this.authState.restaurant.id);
              } catch (routesError) {
                liveRoutes = null;
                this.pushLog("WARN", `Risoluzione route ricevuta fallita: ${normalizeError(routesError)}`);
              }
            }

            for (const job of nfrJobs) {
              try {
                await this.deliverReceipt("non_fiscal", job, () => { assertCurrentRun(); if (!liveRoutes) throw new PrintNotSentError("RECEIPT_LAYOUT_UNAVAILABLE"); return this.sendToNonFiscalReceiptPrinter(job, liveRoutes.receiptLayout, liveRoutes.kitchenLayout); });
              } catch (jobError) {
                const message = normalizeError(jobError);
                this.service.stats.failed += 1;
                this.pushLog("ERROR", `Conferma NFR sospesa ${String(job.id).slice(0, 8)}: ${message}; nessun reinvio`);
                throw jobError;
              }
            }
          }
        } catch (nfrTickError) {
          tickFailed = true;
          this.recordDiagnostic("poll_error", { queue: "non_fiscal", phase: "poll", error_code: classifyDiagnosticError(nfrTickError) }, "error", diagnosticScope);
          this.pushLog("ERROR", `Tick scontrino non fiscale: ${normalizeError(nfrTickError)}`);
        }
      }

      if (receiptQueue === "fiscal") {
        try {
          const { data: fiscalData, error: fiscalError } = await client.rpc("fiscal_receipt_print_claim_jobs", {
            p_restaurant_id: this.authState.restaurant.id,
            p_consumer_id: this.config.consumerId,
            p_limit: this.config.claimLimit,
          });

          if (fiscalError) {
            if (isMissingRpcError(fiscalError, "fiscal_receipt_print_claim_jobs")) {
              this.fiscalReceiptRpcAvailable = false;
              this.pushLog("WARN", "RPC fiscal_receipt_print_claim_jobs non trovata: applica la migrazione stampa fiscale.");
            } else {
              throw fiscalError;
            }
          } else {
            const fiscalJobs = (Array.isArray(fiscalData) ? fiscalData : []) as FiscalReceiptPrintJobRow[];
            didWork ||= fiscalJobs.length > 0;
            this.service.stats.claimed += fiscalJobs.length;
            if (fiscalJobs.length > 0) {
              this.pushLog("INFO", `Claimati ${fiscalJobs.length} job scontrino fiscale`);
            }

            for (const job of fiscalJobs) {
              try {
                await this.deliverReceipt("fiscal", job, () => { assertCurrentRun(); return this.sendToFiscalReceiptPrinter(job); });
              } catch (jobError) {
                const message = normalizeError(jobError);
                this.service.stats.failed += 1;
                this.pushLog("ERROR", `Conferma fiscale sospesa ${String(job.id).slice(0, 8)}: ${message}; nessun reinvio`);
                throw jobError;
              }
            }
          }
        } catch (fiscalTickError) {
          tickFailed = true;
          this.recordDiagnostic("poll_error", { queue: "fiscal", phase: "poll", error_code: classifyDiagnosticError(fiscalTickError) }, "error", diagnosticScope);
          this.pushLog("ERROR", `Tick scontrino fiscale: ${normalizeError(fiscalTickError)}`);
        }
      }

      this.service.stats.lastRunAt = new Date().toISOString();
      tickFailed ||= this.service.stats.failed > failedAtStart;
      if (!tickFailed) {
        this.service.stats.lastError = null;
        this.lastSuccessAt = new Date(Date.now()).toISOString();
      }
    } catch (error) {
      tickFailed = true;
      this.recordDiagnostic("poll_error", { phase: "poll", error_code: classifyDiagnosticError(error) }, "error", diagnosticScope);
      const message = normalizeError(error);
      this.service.stats.lastError = message;
      this.pushLog("ERROR", `Tick error: ${message}`);
    } finally {
      this.service.processing = false;
      for (const ready of this.updateIdleWaiters) ready();
      this.broadcastState();
      if (this.service.running && !this.updatePaused) {
        const delay = tickFailed ? this.config.pollMs : didWork ? 0 : Math.max(0, this.config.pollMs - (Date.now() - tickStartedAt));
        this.service.timer = setTimeout(() => {
          void this.runTick();
        }, delay);
      }
    }
  }

  private async discoverNetworkPrinters(timeoutMs?: number) {
    const safeTimeout = Number.isFinite(Number(timeoutMs))
      ? Math.max(DISCOVERY_TIMEOUT_MIN, Math.min(DISCOVERY_TIMEOUT_MAX, Math.trunc(Number(timeoutMs))))
      : DISCOVERY_TIMEOUT_DEFAULT;
    const targets = collectLanTargets();
    const printers: DiscoverPrinter[] = [];

    await runWithConcurrency(targets, DISCOVERY_CONCURRENCY, async (target) => {
      let openPort: number | null = null;
      for (const port of DISCOVERY_PORTS) {
        const isOpen = await probeTcpPort(target.host, port, safeTimeout);
        if (isOpen) {
          openPort = port;
          break;
        }
      }
      if (openPort == null) return;
      printers.push({
        host: target.host,
        port: openPort,
        connection_type: target.connectionType,
        interface_name: target.interfaceName,
        interface_ip: target.interfaceIp,
        source: "lan_scan",
        label: `Network printer ${target.host}`,
      });
    });

    printers.sort((a, b) => a.host.localeCompare(b.host, "en", { numeric: true, sensitivity: "base" }));
    return {
      ok: true as const,
      generated_at: new Date().toISOString(),
      scanned_hosts: targets.length,
      timeout_ms: safeTimeout,
      scanned_ports: [...DISCOVERY_PORTS],
      printers,
    };
  }

  private async discoverNetworkRtDevices(timeoutMs?: number) {
    const safeTimeout = Number.isFinite(Number(timeoutMs))
      ? Math.max(DISCOVERY_TIMEOUT_MIN, Math.min(DISCOVERY_TIMEOUT_MAX, Math.trunc(Number(timeoutMs))))
      : DISCOVERY_TIMEOUT_DEFAULT;
    const targets = collectLanTargets();
    const devices: DiscoverRtDevice[] = [];

    await runWithConcurrency(targets, DISCOVERY_CONCURRENCY, async (target) => {
      const openPorts: number[] = [];
      for (const port of RT_DISCOVERY_PORTS) {
        const isOpen = await probeTcpPort(target.host, port, safeTimeout);
        if (isOpen) openPorts.push(port);
      }
      if (openPorts.length === 0) return;

      const preferredPort = openPorts.includes(8008) ? 8008 : openPorts.includes(80) ? 80 : openPorts[0];
      let brand = inferRtBrandByPort(preferredPort);

      // Lightweight fingerprint to improve brand inference where possible.
      const httpPort = openPorts.includes(80) ? 80 : openPorts.includes(8008) ? 8008 : openPorts.includes(443) ? 443 : null;
      if (httpPort != null) {
        const fingerprint = await fingerprintRtHttp(target.host, httpPort, safeTimeout);
        const inferred = inferRtBrandFromContent(fingerprint);
        if (inferred) {
          brand = inferred;
        }
      }

      devices.push({
        host: target.host,
        port: preferredPort,
        brand,
        api_path: defaultPhysicalPathByBrand(brand),
        connection_type: target.connectionType,
        interface_name: target.interfaceName,
        interface_ip: target.interfaceIp,
        source: "lan_scan",
        label: formatRtDeviceLabel(brand, target.host),
      });
    });

    devices.sort((a, b) => a.host.localeCompare(b.host, "en", { numeric: true, sensitivity: "base" }));
    return {
      ok: true as const,
      generated_at: new Date().toISOString(),
      scanned_hosts: targets.length,
      timeout_ms: safeTimeout,
      scanned_ports: [...RT_DISCOVERY_PORTS],
      devices,
    };
  }
}

// ---------------------------------------------------------------------------
// WiFi network scanning (standalone — no PrintWorkerService state needed)
// ---------------------------------------------------------------------------

export type WifiNetwork = {
  ssid: string;
  signal: number; // 0–100
  secured: boolean;
  connected: boolean;
};

const execAsync = promisify(exec);

async function scanWifiNetworksWindows(): Promise<WifiNetwork[]> {
  let connectedSsid: string | null = null;
  try {
    const { stdout } = await execAsync("netsh wlan show interfaces", { timeout: 5000 });
    // "SSID                   : Casarano Volley" — avoid matching "BSSID"
    const m = stdout.match(/^\s{1,20}SSID\s*:\s*(.+)$/m);
    if (m) connectedSsid = m[1].trim();
  } catch { /* no WiFi adapter or not connected */ }

  const networks: WifiNetwork[] = [];
  try {
    const { stdout } = await execAsync("netsh wlan show networks mode=Bssid", { timeout: 8000 });
    const blocks = stdout.split(/SSID \d+ :/);
    for (const block of blocks.slice(1)) {
      const lines = block.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
      const ssid = lines[0]?.trim();
      if (!ssid) continue;
      const signalLine = lines.find((l) => l.startsWith("Signal"));
      const signal = parseInt(signalLine?.match(/(\d+)%/)?.[1] ?? "0", 10);
      const authLine = lines.find((l) => l.startsWith("Authentication"));
      const secured = authLine ? !authLine.toLowerCase().includes("open") : true;
      networks.push({ ssid, signal, secured, connected: ssid === connectedSsid });
    }
  } catch { /* no-op */ }

  return networks.sort((a, b) => b.signal - a.signal);
}

async function scanWifiNetworksMac(): Promise<WifiNetwork[]> {
  let connectedSsid: string | null = null;
  try {
    const { stdout } = await execAsync("networksetup -getairportnetwork en0", { timeout: 5000 });
    const m = stdout.match(/Current Wi-Fi Network:\s*(.+)/);
    if (m) connectedSsid = m[1].trim();
  } catch { /* no-op */ }

  const networks: WifiNetwork[] = [];
  try {
    const airport =
      "/System/Library/PrivateFrameworks/Apple80211.framework/Versions/Current/Resources/airport";
    const { stdout } = await execAsync(`"${airport}" -s`, { timeout: 10000 });
    for (const line of stdout.split("\n").slice(1)) {
      const parts = line.trim().split(/\s+/);
      if (parts.length < 3) continue;
      const ssid = parts[0];
      const rssi = parseInt(parts[2], 10);
      const signal = Math.max(0, Math.min(100, (rssi + 100) * 2));
      const secured = line.includes("WPA") || line.includes("WEP");
      networks.push({ ssid, signal, secured, connected: ssid === connectedSsid });
    }
  } catch { /* no-op */ }

  return networks.sort((a, b) => b.signal - a.signal);
}

async function scanWifiNetworksLinux(): Promise<WifiNetwork[]> {
  let connectedSsid: string | null = null;
  const networks: WifiNetwork[] = [];
  try {
    const { stdout: activeOut } = await execAsync("nmcli -t -f active,ssid dev wifi list", { timeout: 5000 });
    const m = activeOut.match(/^yes:(.+)$/m);
    if (m) connectedSsid = m[1].trim();

    const { stdout } = await execAsync("nmcli -f SSID,SIGNAL,SECURITY dev wifi list", { timeout: 5000 });
    for (const line of stdout.split("\n").slice(1)) {
      const parts = line.trim().split(/\s{2,}/);
      if (parts.length < 2) continue;
      const ssid = parts[0].trim();
      if (!ssid || ssid === "--") continue;
      const signal = parseInt(parts[1], 10) || 0;
      const secured = !!parts[2] && parts[2] !== "--";
      if (!networks.find((n) => n.ssid === ssid)) {
        networks.push({ ssid, signal, secured, connected: ssid === connectedSsid });
      }
    }
  } catch { /* nmcli not available */ }

  return networks.sort((a, b) => b.signal - a.signal);
}

export async function scanWifiNetworks(): Promise<WifiNetwork[]> {
  try {
    if (process.platform === "win32") return await scanWifiNetworksWindows();
    if (process.platform === "darwin") return await scanWifiNetworksMac();
    return await scanWifiNetworksLinux();
  } catch {
    return [];
  }
}

