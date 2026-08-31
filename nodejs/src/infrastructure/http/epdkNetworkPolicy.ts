import { lookup as dnsLookup } from "node:dns";
import type { LookupFunction } from "node:net";
import { isIP } from "node:net";

function isPublicIpv4(address: string): boolean {
  const octets = address.split(".").map(Number);
  if (octets.length !== 4 || octets.some((value) => !Number.isInteger(value) || value < 0 || value > 255)) return false;
  const [a, b, c] = octets;
  if (a === 0 || a === 10 || a === 127 || a >= 224) return false;
  if (a === 100 && b >= 64 && b <= 127) return false;
  if (a === 169 && b === 254) return false;
  if (a === 172 && b >= 16 && b <= 31) return false;
  if (a === 192 && (b === 168 || b === 0 || (b === 88 && c === 99))) return false;
  if (a === 198 && (b === 18 || b === 19 || (b === 51 && c === 100))) return false;
  if (a === 203 && b === 0 && c === 113) return false;
  return true;
}

function isPublicIpv6(address: string): boolean {
  const normalized = address.toLowerCase().split("%", 1)[0];
  if (normalized === "::" || normalized === "::1") return false;
  if (/^f[cd]/.test(normalized) || /^fe[89ab]/.test(normalized) || normalized.startsWith("ff")) return false;
  if (normalized.startsWith("2001:db8:")) return false;
  const mappedIpv4 = normalized.match(/::ffff:(\d+\.\d+\.\d+\.\d+)$/)?.[1];
  return mappedIpv4 ? isPublicIpv4(mappedIpv4) : true;
}

export function isPublicIpAddress(address: string): boolean {
  const family = isIP(address.split("%", 1)[0]);
  if (family === 4) return isPublicIpv4(address);
  if (family === 6) return isPublicIpv6(address);
  return false;
}

/**
 * Resolves the allow-listed production host inside the TLS socket creation path,
 * so a poisoned/private DNS answer cannot turn an EPDK request into SSRF.
 */
export const publicOnlyLookup: LookupFunction = (hostname, options, callback) => {
  dnsLookup(hostname, {
    family: options.family,
    hints: options.hints,
    all: true,
    order: options.order,
  }, (error, addresses) => {
    if (error) {
      callback(error, "", 0);
      return;
    }
    const publicAddresses = addresses.filter(({ address }) => isPublicIpAddress(address));
    if (publicAddresses.length === 0) {
      const policyError = Object.assign(new Error("EPDK DNS resolution returned no public address"), {
        code: "EPDK_DNS_ADDRESS_BLOCKED",
      });
      callback(policyError, "", 0);
      return;
    }
    if (options.all) {
      callback(null, publicAddresses);
      return;
    }
    const first = publicAddresses[0];
    callback(null, first.address, first.family);
  });
};
