import { lookup } from "node:dns";
import { BlockList, isIP } from "node:net";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { Readable } from "node:stream";
import type { KernelTool } from "./runtime";

const privateAddresses = new BlockList();
for (const [address, prefix] of [["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10],
  ["127.0.0.0", 8], ["169.254.0.0", 16], ["172.16.0.0", 12], ["192.168.0.0", 16],
  ["192.0.0.0", 24], ["192.0.2.0", 24], ["198.18.0.0", 15], ["198.51.100.0", 24],
  ["203.0.113.0", 24], ["224.0.0.0", 3]] as const) privateAddresses.addSubnet(address, prefix, "ipv4");
const publicV6 = new BlockList();
publicV6.addSubnet("2000::", 3, "ipv6");
for (const [address, prefix] of [["2001::", 23], ["2001:db8::", 32], ["2002::", 16], ["3fff::", 20]] as const)
  privateAddresses.addSubnet(address, prefix, "ipv6");

function assertPublicAddress(address: string) {
  const family = isIP(address);
  if (!family || privateAddresses.check(address, family === 4 ? "ipv4" : "ipv6") ||
      (family === 6 && !publicV6.check(address, "ipv6")))
    throw new Error("Web network policy denies non-public address: " + address);
}

/** Validate the address in the socket lookup itself so DNS cannot rebind between validation and connection. */
function fetchText(url: URL, signal: AbortSignal, allowPrivateNetwork: boolean): Promise<Response> {
  const hostname = url.hostname.replace(/^\[|\]$/g, "");
  if (!allowPrivateNetwork && isIP(hostname)) assertPublicAddress(hostname);
  return new Promise((resolve, reject) => {
    const request = (url.protocol === "https:" ? httpsRequest : httpRequest)(url, {
      signal, agent: false,
      headers: { accept: "text/*, application/json", "user-agent": "harness-web-fetch/1.0" },
      lookup(host, options, callback) {
        lookup(host, { ...options, all: true }, (error, addresses) => {
          if (error) return callback(error, "", 4);
          try {
            if (!addresses.length) throw new Error("Web hostname has no addresses");
            if (!allowPrivateNetwork) for (const entry of addresses) assertPublicAddress(entry.address);
          } catch (error) { callback(error as Error, "", 4); return; }
          if (options.all) callback(null, addresses);
          else callback(null, addresses[0].address, addresses[0].family);
        });
      },
    }, response => {
      if (response.statusCode && response.statusCode >= 300 && response.statusCode < 400) {
        response.destroy(); reject(new Error("Web redirects are not permitted")); return;
      }
      const headers = new Headers();
      for (const [key, value] of Object.entries(response.headers))
        if (value !== undefined) headers.set(key, Array.isArray(value) ? value.join(", ") : value);
      const empty = response.statusCode === 204 || response.statusCode === 205;
      if (empty) response.resume();
      resolve(new Response(empty ? null : Readable.toWeb(response) as ReadableStream<Uint8Array>, {
        status: response.statusCode, headers,
      }));
    });
    request.on("error", reject);
    request.end();
  });
}

export function webTools(options: { allowPrivateNetwork?: boolean } = {}): KernelTool[] {
  return [{ name: "web_fetch", description: "Fetch a URL after explicit approval. Returns untrusted raw text. Redirects are not followed. " +
      (options.allowPrivateNetwork ? "Private-network access is enabled by service configuration." : "Only public network addresses are allowed."), approval: true,
    parameters: { type: "object", properties: { url: { type: "string", maxLength: 8192 } }, required: ["url"], additionalProperties: false },
    async execute(input, signal) {
      const url = new URL(String(input.url));
      if (!["https:", "http:"].includes(url.protocol) || url.username || url.password || url.hash)
        throw new Error("Fetch requires HTTP(S) URL without credentials or fragment");
      const response = await fetchText(url, AbortSignal.any([signal, AbortSignal.timeout(30000)]), options.allowPrivateNetwork === true);
      const type = response.headers.get("content-type") ?? "";
      if (!/^(text\/|application\/(json|xml|xhtml\+xml))/i.test(type)) {
        await response.body?.cancel();
        throw new Error("Unsupported web response content type");
      }
      const decoder = new TextDecoder();
      let text = "", bytes = 0, truncated = false;
      const reader = response.body?.getReader();
      if (reader) try {
        while (true) {
          const { value, done } = await reader.read();
          if (done) break;
          const remaining = 1024 * 1024 - bytes;
          text += decoder.decode(value.subarray(0, remaining), { stream: true });
          bytes += Math.min(value.length, remaining);
          if (value.length > remaining) { truncated = true; break; }
        }
        text += decoder.decode();
      } finally { await reader.cancel().catch(() => {}); reader.releaseLock(); }
      return JSON.stringify({ url: url.toString(), status: response.status, contentType: type, bytes, truncated, text });
    } }];
}
