// Global offline guard: any real outbound network access during `pnpm test` fails loudly.
// Tests must inject mock transports (e.g. a fake `fetch`) instead.
import dgram from "node:dgram";
import dns from "node:dns";
import http from "node:http";
import https from "node:https";
import { syncBuiltinESMExports } from "node:module";
import net from "node:net";

const blocked = (via: string) => () => {
  throw new Error(
    `[offline-guard] Real network access via ${via} is blocked in tests; inject a mock transport.`,
  );
};

globalThis.fetch = blocked("fetch") as typeof fetch;
for (const [name, mod] of [
  ["http", http],
  ["https", https],
] as const) {
  mod.request = blocked(`${name}.request`) as typeof mod.request;
  mod.get = blocked(`${name}.get`) as typeof mod.get;
}

// Block UDP sockets (factory, direct constructor, and prototype network/multicast methods) + DNS.
const dgramProto = dgram.Socket.prototype as unknown as Record<string, unknown>;
for (const method of [
  "bind",
  "connect",
  "send",
  "addMembership",
  "addSourceSpecificMembership",
] as const) {
  dgramProto[method] = blocked(`dgram.Socket.${method}`);
}
dgram.createSocket = blocked("dgram.createSocket") as typeof dgram.createSocket;
(dgram as unknown as Record<string, unknown>).Socket = function BlockedDgramSocket() {
  blocked("dgram.Socket")();
};
const DNS_METHODS = [
  "lookup",
  "lookupService",
  "resolve",
  "resolve4",
  "resolve6",
  "resolveAny",
  "resolveCaa",
  "resolveCname",
  "resolveMx",
  "resolveNaptr",
  "resolveNs",
  "resolvePtr",
  "resolveSoa",
  "resolveSrv",
  "resolveTxt",
  "reverse",
] as const;
for (const method of DNS_METHODS) {
  (dns as unknown as Record<string, unknown>)[method] = blocked(`dns.${method}`);
  (dns.promises as unknown as Record<string, unknown>)[method] = blocked(`dns.promises.${method}`);
}
for (const method of DNS_METHODS) {
  if (method in dns.Resolver.prototype) {
    (dns.Resolver.prototype as unknown as Record<string, unknown>)[method] = blocked(
      `dns.Resolver.${method}`,
    );
  }
  if (method in dns.promises.Resolver.prototype) {
    (dns.promises.Resolver.prototype as unknown as Record<string, unknown>)[method] = blocked(
      `dns.promises.Resolver.${method}`,
    );
  }
}

// Catch-all for raw TCP/TLS sockets (net.connect, tls.connect, undici, SDK agents). Unix-domain
// paths (local IPC) stay allowed.
const connect = net.Socket.prototype.connect;
net.Socket.prototype.connect = function (this: net.Socket, ...args: unknown[]) {
  const [first] = args;
  const isIpc =
    typeof first === "string" ||
    (Array.isArray(first) && typeof (first[0] as { path?: unknown })?.path === "string") ||
    (typeof first === "object" && first !== null && "path" in first && !("port" in first));
  if (!isIpc) blocked("net.Socket.connect")();
  return connect.apply(this, args as Parameters<typeof connect>);
} as typeof connect;

syncBuiltinESMExports();
