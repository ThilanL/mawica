import { isIP } from "node:net";

/**
 * Network prefix for coarse rate limits: IPv4 /24, IPv6 /48. One abuser rotating addresses inside a small block shares one bucket.
 * Anything that is not a valid address maps to itself (the per-IP limit already covers it).
 */
export function ipPrefix(ip: string): string {
  const v = isIP(ip);
  if (v === 4) return `${ip.split(".").slice(0, 3).join(".")}.0/24`;
  if (v === 6) {
    const lower = ip.toLowerCase();
    if (lower.startsWith("::ffff:") && isIP(lower.slice(7)) === 4) return ipPrefix(lower.slice(7));
    const [head, tail = ""] = lower.split("::");
    const h = head ? head.split(":") : [];
    const t = tail ? tail.split(":") : [];
    const full = lower.includes("::") ? [...h, ...Array(8 - h.length - t.length).fill("0"), ...t] : h;
    return `${full.slice(0, 3).map((g) => g.replace(/^0+(?=.)/, "")).join(":")}::/48`;
  }
  return ip;
}
