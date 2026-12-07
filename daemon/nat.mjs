// NAT traversal (UPnP IGD, NAT-PMP) and outside-facing IP discovery
// (STUN RFC 5389 + HTTPS IP echo fallback) with zero external dependencies.

import dgram from "node:dgram";
import http from "node:http";
import https from "node:https";
import { randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import { isIP } from "node:net";
import { networkInterfaces } from "node:os";

export const DEFAULT_STUN_SERVERS = [
  "stun.l.google.com:19302",
  "stun.cloudflare.com:3478",
];

export const DEFAULT_IP_ECHO_URLS = [
  "https://api.ipify.org",
  "https://ifconfig.me/ip",
  "https://icanhazip.com",
];

const STUN_MAGIC_COOKIE = 0x2112a442;
const SSDP_ADDR = "239.255.255.250";
const SSDP_PORT = 1900;

export function isPrivateOrReservedIp(ip) {
  if (!ip || isIP(ip) === 0) return true;
  if (ip === "::1" || ip.startsWith("fe80:") || ip.startsWith("fc") || ip.startsWith("fd")) return true;
  const parts = ip.split(".").map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return false;
  const [a, b] = parts;
  if (a === 10 || a === 127 || a === 0) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT
  return false;
}

export function localLanIp() {
  const ifaces = networkInterfaces();
  for (const entries of Object.values(ifaces)) {
    for (const entry of entries || []) {
      if (entry && entry.family === "IPv4" && !entry.internal && entry.address) {
        return entry.address;
      }
    }
  }
  return "";
}

/** Read default IPv4 gateway on Linux from /proc/net/route. */
export async function defaultGatewayIp() {
  try {
    const raw = await readFile("/proc/net/route", "utf8");
    for (const line of raw.split("\n").slice(1)) {
      const cols = line.trim().split(/\s+/);
      if (cols.length < 3 || cols[1] !== "00000000") continue;
      const hex = cols[2];
      if (!/^[0-9a-fA-F]{8}$/.test(hex)) continue;
      const bytes = [
        parseInt(hex.slice(6, 8), 16),
        parseInt(hex.slice(4, 6), 16),
        parseInt(hex.slice(2, 4), 16),
        parseInt(hex.slice(0, 2), 16),
      ];
      return bytes.join(".");
    }
  } catch {
    // non-Linux or unreadable
  }
  return "";
}

// ---------------------------------------------------------------- STUN (RFC 5389)

export function parseHostPort(spec, defaultPort = 3478) {
  const text = String(spec || "").trim();
  if (!text) return null;
  const idx = text.lastIndexOf(":");
  if (idx > 0 && !text.includes("]")) {
    const host = text.slice(0, idx).trim();
    const port = Number(text.slice(idx + 1));
    if (host && Number.isInteger(port) && port > 0 && port <= 65535) return { host, port };
  }
  return { host: text, port: defaultPort };
}

export function buildStunBindingRequest(txId = randomBytes(12)) {
  const buf = Buffer.alloc(20);
  buf.writeUInt16BE(0x0001, 0); // Binding Request
  buf.writeUInt16BE(0x0000, 2); // Message Length
  buf.writeUInt32BE(STUN_MAGIC_COOKIE, 4);
  txId.copy(buf, 8, 0, 12);
  return buf;
}

export function parseStunBindingResponse(buf, expectedTxId) {
  if (!Buffer.isBuffer(buf) || buf.length < 20) return null;
  const msgType = buf.readUInt16BE(0);
  if (msgType !== 0x0101) return null; // Binding Success Response
  if (buf.readUInt32BE(4) !== STUN_MAGIC_COOKIE) return null;
  if (expectedTxId && !buf.subarray(8, 20).equals(expectedTxId)) return null;

  const msgLen = buf.readUInt16BE(2);
  const end = Math.min(buf.length, 20 + msgLen);
  let offset = 20;
  let mapped = null;

  while (offset + 4 <= end) {
    const attrType = buf.readUInt16BE(offset);
    const attrLen = buf.readUInt16BE(offset + 2);
    const valStart = offset + 4;
    const valEnd = valStart + attrLen;
    if (valEnd > end) break;

    if (attrType === 0x0020 && attrLen >= 8) {
      // XOR-MAPPED-ADDRESS
      const family = buf[valStart + 1];
      const port = buf.readUInt16BE(valStart + 2) ^ (STUN_MAGIC_COOKIE >>> 16);
      if (family === 0x01 && attrLen >= 8) {
        const cookieBuf = buf.subarray(4, 8);
        const ipBytes = [
          buf[valStart + 4] ^ cookieBuf[0],
          buf[valStart + 5] ^ cookieBuf[1],
          buf[valStart + 6] ^ cookieBuf[2],
          buf[valStart + 7] ^ cookieBuf[3],
        ];
        return { ip: ipBytes.join("."), port, attr: "XOR-MAPPED-ADDRESS" };
      }
      if (family === 0x02 && attrLen >= 20) {
        const mask = buf.subarray(4, 20);
        const groups = [];
        for (let i = 0; i < 16; i += 2) {
          const b0 = buf[valStart + 4 + i] ^ mask[i];
          const b1 = buf[valStart + 4 + i + 1] ^ mask[i + 1];
          groups.push(((b0 << 8) | b1).toString(16));
        }
        return { ip: groups.join(":"), port, attr: "XOR-MAPPED-ADDRESS" };
      }
    } else if (attrType === 0x0001 && attrLen >= 8 && !mapped) {
      // MAPPED-ADDRESS fallback
      const family = buf[valStart + 1];
      const port = buf.readUInt16BE(valStart + 2);
      if (family === 0x01) {
        const ip = `${buf[valStart + 4]}.${buf[valStart + 5]}.${buf[valStart + 6]}.${buf[valStart + 7]}`;
        mapped = { ip, port, attr: "MAPPED-ADDRESS" };
      }
    }
    offset = valStart + ((attrLen + 3) & ~3);
  }
  return mapped;
}

export function stunQueryExternalIp(serverSpec, timeoutMs = 2500) {
  const target = typeof serverSpec === "string" ? parseHostPort(serverSpec) : serverSpec;
  if (!target || !target.host) return Promise.reject(new Error("invalid STUN server"));
  return new Promise((resolve, reject) => {
    const socket = dgram.createSocket("udp4");
    const txId = randomBytes(12);
    const req = buildStunBindingRequest(txId);
    let done = false;
    const finish = (err, res) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      try { socket.close(); } catch { /* closed */ }
      if (err) reject(err);
      else resolve(res);
    };
    const timer = setTimeout(() => finish(new Error(`STUN timeout: ${target.host}:${target.port}`)), timeoutMs);
    timer.unref?.();
    socket.on("error", (err) => finish(err));
    socket.on("message", (msg) => {
      const parsed = parseStunBindingResponse(msg, txId);
      if (parsed && isIP(parsed.ip) !== 0) finish(null, { ...parsed, server: `${target.host}:${target.port}` });
    });
    socket.send(req, target.port, target.host, (err) => {
      if (err) finish(err);
    });
  });
}

// ---------------------------------------------------------------- HTTP(S) IP Echo

export function httpQueryExternalIp(url, timeoutMs = 3000) {
  return new Promise((resolve, reject) => {
    let parsed;
    try {
      parsed = new URL(url);
    } catch {
      reject(new Error("invalid IP echo URL"));
      return;
    }
    const client = parsed.protocol === "https:" ? https : parsed.protocol === "http:" ? http : null;
    if (!client) {
      reject(new Error("unsupported protocol"));
      return;
    }
    const req = client.get(parsed, { timeout: timeoutMs, headers: { "User-Agent": "omarchy-nostr-sync" } }, (res) => {
      if (res.statusCode && res.statusCode >= 400) {
        res.resume();
        reject(new Error(`HTTP ${res.statusCode}`));
        return;
      }
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (chunk) => {
        body += chunk;
        if (body.length > 256) res.destroy();
      });
      res.on("end", () => {
        const ip = body.trim();
        if (isIP(ip) !== 0) resolve({ ip, url });
        else reject(new Error("invalid IP in response"));
      });
    });
    req.on("timeout", () => { req.destroy(new Error("IP echo timeout")); });
    req.on("error", reject);
  });
}

// ---------------------------------------------------------------- NAT-PMP (RFC 6886)

export function natPmpRequest(gateway, packet, timeoutMs = 1500) {
  return new Promise((resolve, reject) => {
    if (!gateway) { reject(new Error("no gateway")); return; }
    const socket = dgram.createSocket("udp4");
    let done = false;
    const finish = (err, res) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      try { socket.close(); } catch { /* closed */ }
      if (err) reject(err);
      else resolve(res);
    };
    const timer = setTimeout(() => finish(new Error("NAT-PMP timeout")), timeoutMs);
    timer.unref?.();
    socket.on("error", (err) => finish(err));
    socket.on("message", (msg) => finish(null, msg));
    socket.send(packet, 5351, gateway, (err) => { if (err) finish(err); });
  });
}

export async function tryNatPmp(port, gatewayOverride = "") {
  const gateway = gatewayOverride || await defaultGatewayIp();
  if (!gateway) return null;
  try {
    // Opcode 0: External Address Request
    const extRes = await natPmpRequest(gateway, Buffer.from([0, 0]));
    if (!extRes || extRes.length < 12 || extRes.readUInt16BE(2) !== 0) return null;
    const externalIp = `${extRes[8]}.${extRes[9]}.${extRes[10]}.${extRes[11]}`;

    // Opcode 2: Map TCP Port
    const mapReq = Buffer.alloc(12);
    mapReq[0] = 0; // version
    mapReq[1] = 2; // TCP
    mapReq.writeUInt16BE(0, 2);
    mapReq.writeUInt16BE(port, 4);
    mapReq.writeUInt16BE(port, 6);
    mapReq.writeUInt32BE(3600, 8);
    const mapRes = await natPmpRequest(gateway, mapReq);
    if (!mapRes || mapRes.length < 16 || mapRes.readUInt16BE(2) !== 0) {
      return { method: "nat-pmp", externalIp, externalPort: 0, mapped: false };
    }
    const externalPort = mapRes.readUInt16BE(10);
    return { method: "nat-pmp", externalIp, externalPort, mapped: externalPort > 0 };
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------- UPnP IGD

function ssdpDiscoverIgd(timeoutMs = 2000) {
  return new Promise((resolve) => {
    const socket = dgram.createSocket({ type: "udp4", reuseAddr: true });
    const locations = new Set();
    const targets = [
      "urn:schemas-upnp-org:device:InternetGatewayDevice:1",
      "urn:schemas-upnp-org:device:InternetGatewayDevice:2",
    ];
    const finish = () => {
      try { socket.close(); } catch { /* closed */ }
      resolve([...locations]);
    };
    const timer = setTimeout(finish, timeoutMs);
    timer.unref?.();
    socket.on("error", finish);
    socket.on("message", (msg) => {
      const text = msg.toString("utf8");
      const m = /^location:\s*(.+)$/im.exec(text);
      if (m && m[1]) locations.add(m[1].trim());
    });
    socket.bind(0, () => {
      for (const st of targets) {
        const req = Buffer.from(
          `M-SEARCH * HTTP/1.1\r\nHOST: ${SSDP_ADDR}:${SSDP_PORT}\r\nMAN: "ssdp:discover"\r\nMX: 2\r\nST: ${st}\r\n\r\n`,
          "utf8",
        );
        socket.send(req, SSDP_PORT, SSDP_ADDR, () => {});
      }
    });
  });
}

function fetchText(url, timeoutMs = 2500) {
  return new Promise((resolve, reject) => {
    const parsed = new URL(url);
    const client = parsed.protocol === "https:" ? https : http;
    const req = client.get(parsed, { timeout: timeoutMs }, (res) => {
      if (res.statusCode && res.statusCode >= 400) { res.resume(); reject(new Error(`HTTP ${res.statusCode}`)); return; }
      let data = "";
      res.setEncoding("utf8");
      res.on("data", (chunk) => { data += chunk; if (data.length > 256_000) res.destroy(); });
      res.on("end", () => resolve(data));
    });
    req.on("timeout", () => req.destroy(new Error("timeout")));
    req.on("error", reject);
  });
}

function soapCall(controlUrl, serviceType, action, bodyXml, timeoutMs = 3000) {
  return new Promise((resolve, reject) => {
    const parsed = new URL(controlUrl);
    const client = parsed.protocol === "https:" ? https : http;
    const envelope = `<?xml version="1.0"?>
<s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/" s:encodingStyle="http://schemas.xmlsoap.org/soap/encoding/">
<s:Body><u:${action} xmlns:u="${serviceType}">${bodyXml}</u:${action}></s:Body>
</s:Envelope>`;
    const req = client.request(
      parsed,
      {
        method: "POST",
        timeout: timeoutMs,
        headers: {
          "Content-Type": 'text/xml; charset="utf-8"',
          "Content-Length": Buffer.byteLength(envelope),
          SOAPAction: `"${serviceType}#${action}"`,
        },
      },
      (res) => {
        let data = "";
        res.setEncoding("utf8");
        res.on("data", (chunk) => { data += chunk; if (data.length > 64_000) res.destroy(); });
        res.on("end", () => {
          if (res.statusCode && res.statusCode >= 400) reject(new Error(`SOAP ${res.statusCode}`));
          else resolve(data);
        });
      },
    );
    req.on("timeout", () => req.destroy(new Error("SOAP timeout")));
    req.on("error", reject);
    req.end(envelope);
  });
}

function parseUpnpControl(xml, baseUrl) {
  const serviceRegex = /<service>[\s\S]*?<serviceType>(urn:schemas-upnp-org:service:WAN(?:IP|PPP)Connection:\d+)<\/serviceType>[\s\S]*?<controlURL>([^<]+)<\/controlURL>[\s\S]*?<\/service>/gi;
  const match = serviceRegex.exec(xml);
  if (!match) return null;
  const serviceType = match[1].trim();
  const controlUrl = new URL(match[2].trim(), baseUrl).toString();
  return { serviceType, controlUrl };
}

export async function tryUpnpMap(port, localIp) {
  if (!localIp) return null;
  const locations = await ssdpDiscoverIgd();
  for (const loc of locations) {
    try {
      const xml = await fetchText(loc);
      const ctrl = parseUpnpControl(xml, loc);
      if (!ctrl) continue;
      let externalIp = "";
      try {
        const ipRes = await soapCall(ctrl.controlUrl, ctrl.serviceType, "GetExternalIPAddress", "");
        const m = /<NewExternalIPAddress>([^<]+)<\/NewExternalIPAddress>/i.exec(ipRes);
        if (m && isIP(m[1].trim()) !== 0) externalIp = m[1].trim();
      } catch {
        // Router may not report external IP; still attempt port mapping.
      }
      let mapped = false;
      try {
        await soapCall(
          ctrl.controlUrl,
          ctrl.serviceType,
          "AddPortMapping",
          `<NewRemoteHost></NewRemoteHost><NewExternalPort>${port}</NewExternalPort><NewProtocol>TCP</NewProtocol><NewInternalPort>${port}</NewInternalPort><NewInternalClient>${localIp}</NewInternalClient><NewEnabled>1</NewEnabled><NewPortMappingDescription>omarchy-nostr-sync</NewPortMappingDescription><NewLeaseDuration>3600</NewLeaseDuration>`,
        );
        mapped = true;
      } catch {
        mapped = false;
      }
      if (mapped || externalIp) {
        return {
          method: "upnp",
          externalIp,
          externalPort: mapped ? port : 0,
          mapped,
          control: ctrl,
        };
      }
    } catch {
      // try next IGD location
    }
  }
  return null;
}

// ---------------------------------------------------------------- NatManager

export class NatManager {
  constructor({
    port = 7777,
    stunServers = DEFAULT_STUN_SERVERS,
    ipEchoUrls = DEFAULT_IP_ECHO_URLS,
    publicEndpoint = "",
    enableUpnp = true,
    enableNatPmp = true,
    log = () => {},
    onChange = () => {},
    upnpMapper = tryUpnpMap,
    natPmpMapper = tryNatPmp,
    stunClient = stunQueryExternalIp,
    httpClient = httpQueryExternalIp,
  } = {}) {
    this.port = port;
    this.stunServers = stunServers;
    this.ipEchoUrls = ipEchoUrls;
    this.publicEndpoint = publicEndpoint;
    this.enableUpnp = enableUpnp;
    this.enableNatPmp = enableNatPmp;
    this.log = log;
    this.onChange = onChange;
    this.upnpMapper = upnpMapper;
    this.natPmpMapper = natPmpMapper;
    this.stunClient = stunClient;
    this.httpClient = httpClient;

    this.timer = null;
    this.running = false;
    this.lastControl = null;
    this.state = {
      externalIp: "",
      externalPort: 0,
      localIp: "",
      method: "none",
      mapped: false,
      reachableUrl: "",
      error: "",
      updatedAt: 0,
    };
  }

  configure({ port, stunServers, ipEchoUrls, publicEndpoint, enableUpnp, enableNatPmp } = {}) {
    if (port !== undefined) this.port = port;
    if (Array.isArray(stunServers) && stunServers.length) this.stunServers = stunServers;
    if (Array.isArray(ipEchoUrls) && ipEchoUrls.length) this.ipEchoUrls = ipEchoUrls;
    if (typeof publicEndpoint === "string") this.publicEndpoint = publicEndpoint.trim();
    if (typeof enableUpnp === "boolean") this.enableUpnp = enableUpnp;
    if (typeof enableNatPmp === "boolean") this.enableNatPmp = enableNatPmp;
  }

  start(intervalMs = 25 * 60 * 1000) {
    if (this.running) return;
    this.running = true;
    this.refresh().catch((err) => this.log(`nat refresh: ${err.message}`));
    this.timer = setInterval(() => {
      if (this.running) this.refresh().catch((err) => this.log(`nat refresh: ${err.message}`));
    }, intervalMs);
    this.timer.unref?.();
  }

  async stop() {
    this.running = false;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    if (this.lastControl && this.state.mapped && this.state.externalPort) {
      try {
        await soapCall(
          this.lastControl.controlUrl,
          this.lastControl.serviceType,
          "DeletePortMapping",
          `<NewRemoteHost></NewRemoteHost><NewExternalPort>${this.state.externalPort}</NewExternalPort><NewProtocol>TCP</NewProtocol>`,
          1500,
        );
      } catch {
        // best-effort cleanup
      }
    }
    this.lastControl = null;
  }

  async discoverExternalIpFromServices() {
    for (const server of this.stunServers) {
      try {
        const res = await this.stunClient(server);
        if (res && isIP(res.ip) !== 0) return { ip: res.ip, method: "stun", detail: res.server || server };
      } catch {
        // try next STUN server
      }
    }
    for (const url of this.ipEchoUrls) {
      try {
        const res = await this.httpClient(url);
        if (res && isIP(res.ip) !== 0) return { ip: res.ip, method: "http-ip", detail: url };
      } catch {
        // try next IP echo URL
      }
    }
    return null;
  }

  async refresh() {
    const localIp = localLanIp();
    let externalIp = "";
    let externalPort = 0;
    let mapped = false;
    let method = "relay-only";
    let error = "";
    this.lastControl = null;

    if (this.enableUpnp) {
      const upnp = await this.upnpMapper(this.port, localIp).catch(() => null);
      if (upnp) {
        mapped = !!upnp.mapped;
        externalPort = upnp.externalPort || (mapped ? this.port : 0);
        if (upnp.control) this.lastControl = upnp.control;
        if (upnp.externalIp && !isPrivateOrReservedIp(upnp.externalIp)) {
          externalIp = upnp.externalIp;
          method = "upnp";
        } else if (mapped) {
          method = "upnp";
        }
      }
    }

    if (!mapped && this.enableNatPmp) {
      const pmp = await this.natPmpMapper(this.port).catch(() => null);
      if (pmp) {
        mapped = !!pmp.mapped;
        externalPort = pmp.externalPort || (mapped ? this.port : 0);
        if (!externalIp && pmp.externalIp && !isPrivateOrReservedIp(pmp.externalIp)) {
          externalIp = pmp.externalIp;
          method = "nat-pmp";
        } else if (mapped && method === "relay-only") {
          method = "nat-pmp";
        }
      }
    }

    // Router did not provide a usable outside-facing IP -> query STUN / HTTPS IP service.
    if (!externalIp) {
      const svc = await this.discoverExternalIpFromServices();
      if (svc) {
        externalIp = svc.ip;
        method = mapped ? `${method}+${svc.method}` : svc.method;
      } else if (!mapped) {
        error = "Could not determine outside-facing IP; using public relays only.";
      }
    }

    let reachableUrl = "";
    if (this.publicEndpoint) {
      reachableUrl = this.publicEndpoint.replace(/\/+$/, "");
      method = "manual";
    } else if (externalIp && mapped && externalPort) {
      const host = externalIp.includes(":") ? `[${externalIp}]` : externalIp;
      reachableUrl = `ws://${host}:${externalPort}`;
    }

    const next = {
      externalIp,
      externalPort,
      localIp,
      method,
      mapped,
      reachableUrl,
      error,
      updatedAt: Date.now(),
    };
    const changed = JSON.stringify({ ...next, updatedAt: 0 }) !== JSON.stringify({ ...this.state, updatedAt: 0 });
    this.state = next;
    if (changed) this.onChange(this.status());
    return this.status();
  }

  status() {
    return { ...this.state };
  }
}
