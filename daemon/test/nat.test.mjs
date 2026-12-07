import test from "node:test";
import assert from "node:assert/strict";
import dgram from "node:dgram";
import http from "node:http";
import {
  NatManager,
  buildStunBindingRequest,
  parseStunBindingResponse,
  stunQueryExternalIp,
  httpQueryExternalIp,
} from "../nat.mjs";

test("STUN response parser decodes XOR-MAPPED-ADDRESS (IPv4) and MAPPED-ADDRESS", () => {
  const req = buildStunBindingRequest();
  const txId = req.subarray(8, 20);
  const cookie = 0x2112a442;
  const ipBytes = [203, 0, 113, 42];
  const port = 7777;

  const res = Buffer.alloc(32);
  res.writeUInt16BE(0x0101, 0); // Binding Success Response
  res.writeUInt16BE(12, 2); // body length
  res.writeUInt32BE(cookie, 4);
  txId.copy(res, 8);
  res.writeUInt16BE(0x0020, 20); // XOR-MAPPED-ADDRESS
  res.writeUInt16BE(8, 22);
  res[24] = 0;
  res[25] = 0x01; // IPv4
  res.writeUInt16BE(port ^ (cookie >>> 16), 26);
  const cookieBuf = res.subarray(4, 8);
  for (let i = 0; i < 4; i++) res[28 + i] = ipBytes[i] ^ cookieBuf[i];

  const parsed = parseStunBindingResponse(res, txId);
  assert.deepEqual(parsed, { ip: "203.0.113.42", port: 7777, attr: "XOR-MAPPED-ADDRESS" });
});

test("stunQueryExternalIp queries a UDP STUN server and parses response", async () => {
  const srv = dgram.createSocket("udp4");
  await new Promise((resolve) => srv.bind(0, "127.0.0.1", resolve));
  const addr = srv.address();
  srv.on("message", (msg, rinfo) => {
    const txId = msg.subarray(8, 20);
    const cookie = 0x2112a442;
    const res = Buffer.alloc(32);
    res.writeUInt16BE(0x0101, 0);
    res.writeUInt16BE(12, 2);
    res.writeUInt32BE(cookie, 4);
    txId.copy(res, 8);
    res.writeUInt16BE(0x0020, 20);
    res.writeUInt16BE(8, 22);
    res[25] = 0x01;
    res.writeUInt16BE(41234 ^ (cookie >>> 16), 26);
    const cookieBuf = res.subarray(4, 8);
    const ip = [198, 51, 100, 9];
    for (let i = 0; i < 4; i++) res[28 + i] = ip[i] ^ cookieBuf[i];
    srv.send(res, rinfo.port, rinfo.address);
  });

  try {
    const got = await stunQueryExternalIp(`127.0.0.1:${addr.port}`, 1500);
    assert.equal(got.ip, "198.51.100.9");
    assert.equal(got.port, 41234);
  } finally {
    srv.close();
  }
});

test("NatManager falls back from router (UPnP/NAT-PMP) -> STUN -> HTTP IP echo", async () => {
  const httpSrv = http.createServer((req, res) => {
    res.writeHead(200, { "Content-Type": "text/plain" });
    res.end("203.0.113.99\n");
  });
  await new Promise((resolve) => httpSrv.listen(0, "127.0.0.1", resolve));
  const httpPort = httpSrv.address().port;

  try {
    // 1. Router provides nothing, STUN fails -> HTTP echo succeeds
    const mgr1 = new NatManager({
      port: 7777,
      stunServers: ["127.0.0.1:1"],
      ipEchoUrls: [`http://127.0.0.1:${httpPort}`],
      upnpMapper: async () => null,
      natPmpMapper: async () => null,
      stunClient: async () => { throw new Error("udp blocked"); },
    });
    const st1 = await mgr1.refresh();
    assert.equal(st1.externalIp, "203.0.113.99");
    assert.equal(st1.method, "http-ip");
    assert.equal(st1.mapped, false);

    // 2. Router maps port via UPnP without external IP -> STUN provides external IP
    const mgr2 = new NatManager({
      port: 7777,
      stunServers: ["mock-stun:3478"],
      ipEchoUrls: [],
      upnpMapper: async () => ({ method: "upnp", externalIp: "", externalPort: 7777, mapped: true }),
      natPmpMapper: async () => null,
      stunClient: async () => ({ ip: "198.51.100.77", port: 7777, server: "mock-stun:3478" }),
    });
    const st2 = await mgr2.refresh();
    assert.equal(st2.externalIp, "198.51.100.77");
    assert.equal(st2.method, "upnp+stun");
    assert.equal(st2.mapped, true);
    assert.equal(st2.reachableUrl, "ws://198.51.100.77:7777");
  } finally {
    httpSrv.close();
  }
});

test("httpQueryExternalIp rejects non-IP responses", async () => {
  const badSrv = http.createServer((req, res) => {
    res.writeHead(200);
    res.end("<html>not an ip</html>");
  });
  await new Promise((resolve) => badSrv.listen(0, "127.0.0.1", resolve));
  try {
    await assert.rejects(() => httpQueryExternalIp(`http://127.0.0.1:${badSrv.address().port}`, 1000));
  } finally {
    badSrv.close();
  }
});
