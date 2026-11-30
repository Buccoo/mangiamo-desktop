import { execFile } from "node:child_process";
import net from "node:net";
import os from "node:os";
import { promisify } from "node:util";
import type { SupabaseClient } from "@supabase/supabase-js";

const runFile = promisify(execFile);
const STATUS_TIMEOUT_MS = 3000;

type PosResult = "not_configured" | "not_found" | "seen" | "outside_lan" | "no_response" | "invalid_response" | "responded" | "error";
type RtResult = "candidate" | "not_found" | "error";
type Check = {
  request_id: string;
  pos_ip: string | null;
  pos_mac: string | null;
  pos_port: number | null;
  terminal_id: string | null;
};

function ipv4Value(ip: string) {
  return ip.split(".").reduce((value, octet) => (value << 8) | Number(octet), 0);
}

export function isLocalDevice(ip: string, ifaces = os.networkInterfaces()) {
  if (net.isIP(ip) !== 4 || !/^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(ip)) return false;
  const address = ipv4Value(ip);
  return Object.values(ifaces).flat().some((row) => {
    if (!row || row.internal || row.family !== "IPv4" || !net.isIPv4(row.netmask) || row.address === ip) return false;
    const mask = ipv4Value(row.netmask);
    const network = ipv4Value(row.address) & mask;
    return mask !== 0 && (address & mask) === network && address !== network && address !== (network | ~mask);
  });
}

function lrc(bytes: Buffer) {
  return bytes.reduce((sum, octet) => sum ^ octet, 0x7f);
}

function frame(data: Buffer) {
  const body = Buffer.concat([data, Buffer.from([0x03])]);
  return Buffer.concat([body, Buffer.from([lrc(body)])]);
}

export function askTerminalStatus(host: string, port: number, terminalId: string, signal: AbortSignal): Promise<PosResult> {
  return new Promise((resolve) => {
    if (signal.aborted || !/^\d{8}$/.test(terminalId)) return resolve("no_response");
    let incoming = Buffer.alloc(0);
    let complete = false;
    const socket = net.createConnection({ host, port });
    const abort = () => settle("no_response");
    const timer = setTimeout(abort, STATUS_TIMEOUT_MS);
    function settle(result: PosResult) {
      if (complete) return;
      complete = true;
      signal.removeEventListener("abort", abort);
      clearTimeout(timer);
      if (result === "responded") socket.end(frame(Buffer.from([0x06])), () => socket.destroy());
      else socket.destroy();
      resolve(result);
    }
    signal.addEventListener("abort", abort, { once: true });
    socket.once("error", () => settle("no_response"));
    socket.once("end", () => settle("no_response"));
    socket.once("connect", () => {
      socket.write(frame(Buffer.concat([Buffer.from([0x02]), Buffer.from(`${terminalId}0s`, "ascii")])));
    });
    socket.on("data", (chunk) => {
      if (complete) return;
      incoming = Buffer.concat([incoming, chunk]);
      if (incoming.length > 512) return settle("invalid_response");
      if (incoming[0] === 0x06) {
        if (incoming.length < 3) return;
        if (incoming[1] !== 0x03 || lrc(incoming.subarray(0, 2)) !== incoming[2]) return settle("invalid_response");
        incoming = incoming.subarray(3);
      }
      if (!incoming.length) return;
      if (incoming[0] !== 0x02) return settle("invalid_response");
      const end = incoming.indexOf(0x03, 1);
      if (end < 0 || end + 1 >= incoming.length) return;
      const payload = incoming.subarray(1, end).toString("latin1");
      if (lrc(incoming.subarray(0, end + 1)) !== incoming[end + 1]
        || !new RegExp(`^${terminalId}0s0{10}\\d{11}[ -~]*$`).test(payload)) return settle("invalid_response");
      settle("responded");
    });
  });
}

export function findArpAddress(output: string, mac: string) {
  const target = mac.toLowerCase();
  for (const line of output.split(/\r?\n/)) {
    const row = line.match(/(?:^|[\s(])(\d+\.\d+\.\d+\.\d+)\)?\s+(?:at\s+)?((?:[a-fA-F0-9]{2}[:-]){5}[a-fA-F0-9]{2})(?:\s|$)/);
    if (row?.[2].toLowerCase().replaceAll("-", ":") === target && net.isIPv4(row[1])) return row[1];
  }
  return null;
}

async function findCustom(hosts: string[], signal: AbortSignal): Promise<RtResult> {
  const candidates = hosts.filter((host) => isLocalDevice(host)).slice(0, 512);
  let index = 0;
  let found = false;
  await Promise.all(Array.from({ length: Math.min(candidates.length, 24) }, async () => {
    while (!found && !signal.aborted && index < candidates.length) {
      const host = candidates[index++];
      try {
        const response = await fetch(`http://${host}/`, { redirect: "error", signal: AbortSignal.any([signal, AbortSignal.timeout(400)]) });
        const reader = response.body?.getReader();
        try {
          const prefix = reader && (await reader.read()).value;
          const hint = `${response.headers.get("server") || ""}\n${prefix ? Buffer.from(prefix.subarray(0, 4096)).toString() : ""}`;
          if (response.ok && /\bCUSTOM(?:\s+ENGINEERING)?\b/i.test(hint) && /\b(?:X?KUBE\s*II|KUBE\s*2)\b/i.test(hint)) found = true;
        } finally {
          if (reader) void reader.cancel().catch(() => {});
        }
      } catch {
        // Hosts that are offline or lack a device web page are not candidates.
      }
    }
  }));
  return found ? "candidate" : "not_found";
}

async function checkPos(check: Check, signal: AbortSignal): Promise<PosResult> {
  let ip = check.pos_ip;
  if (check.pos_mac) {
    if (process.platform !== "win32" && process.platform !== "darwin") return "not_found";
    const program = process.platform === "win32" ? `${process.env.SystemRoot || "C:\\Windows"}\\System32\\arp.exe` : "/usr/sbin/arp";
    const result = await runFile(program, ["-a"], { signal, timeout: 2000, maxBuffer: 128 * 1024 });
    const knownIp = findArpAddress(result.stdout, check.pos_mac);
    // A supplied MAC is an identity check, including when a fixed IP was entered.
    if (!knownIp || (ip && ip !== knownIp)) return "not_found";
    ip = knownIp;
  }
  if (!ip) return "not_configured";
  if (!isLocalDevice(ip)) return "outside_lan";
  if (check.pos_port === null) return check.pos_mac ? "seen" : "not_configured";
  if (!Number.isInteger(check.pos_port) || check.pos_port < 1024 || check.pos_port > 65535
    || !check.terminal_id || !/^\d{8}$/.test(check.terminal_id)) return "not_configured";
  return askTerminalStatus(ip, check.pos_port, check.terminal_id, signal);
}

export async function pollRemoteDeviceCheck(
  client: SupabaseClient, restaurantId: string, agentId: string, lanHosts: () => string[], isCurrent: () => boolean,
) {
  const scope = { p_restaurant_id: restaurantId, p_agent_id: agentId };
  const claim = await client.rpc("printing_claim_device_check", scope).abortSignal(AbortSignal.timeout(4000));
  if (claim.error || !claim.data || !isCurrent()) return;
  const check = claim.data as Check;
  const guard = new AbortController();
  const expiry = setTimeout(() => guard.abort(), 28000);
  const scopeMonitor = setInterval(() => { if (!isCurrent()) guard.abort(); }, 250);
  try {
    const rt = await findCustom(lanHosts(), guard.signal).catch((): RtResult => "error");
    const pos = guard.signal.aborted ? "error" : await checkPos(check, guard.signal).catch((): PosResult => "error");
    if (isCurrent()) {
      await client.rpc("printing_complete_device_check", {
        ...scope, p_request_id: check.request_id, p_pos_result: pos, p_rt_result: guard.signal.aborted ? "error" : rt,
      }).abortSignal(AbortSignal.timeout(4000));
    }
  } finally {
    clearTimeout(expiry);
    clearInterval(scopeMonitor);
  }
}
