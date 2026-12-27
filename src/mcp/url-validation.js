function blockedIpv4(host) {
  const parts = host.split(".");
  if (parts.length !== 4 || parts.some((part) => !/^\d{1,3}$/.test(part))) return false;
  const octets = parts.map(Number);
  if (octets.some((n) => n < 0 || n > 255)) return false;
  const [a, b, c] = octets;
  return a === 0 || a === 10 || a === 127 || a >= 224
    || (a === 100 && b >= 64 && b <= 127)
    || (a === 169 && b === 254)
    || (a === 172 && b >= 16 && b <= 31)
    || (a === 192 && (b === 168 || (b === 0 && (c === 0 || c === 2)) || (b === 88 && c === 99) || (b === 175 && c === 48)))
    || (a === 192 && b === 31 && c === 196)
    || (a === 192 && b === 52 && c === 193)
    || (a === 198 && (b === 18 || b === 19 || (b === 51 && c === 100)))
    || (a === 203 && b === 0 && c === 113);
}

function ipv6Words(host) {
  let value = host.toLowerCase();
  const dotted = value.match(/(?:^|:)(\d{1,3}(?:\.\d{1,3}){3})$/);
  if (dotted) {
    const parts = dotted[1].split(".").map(Number);
    if (parts.some((n) => n < 0 || n > 255)) return null;
    const packed = `${((parts[0] << 8) | parts[1]).toString(16)}:${((parts[2] << 8) | parts[3]).toString(16)}`;
    value = value.slice(0, -dotted[1].length) + packed;
  }
  const sections = value.split("::");
  if (sections.length > 2) return null;
  const left = sections[0] ? sections[0].split(":") : [];
  const right = sections.length === 2 && sections[1] ? sections[1].split(":") : [];
  if (left.concat(right).some((part) => !/^[0-9a-f]{1,4}$/.test(part))) return null;
  const missing = sections.length === 2 ? 8 - left.length - right.length : 0;
  if (missing < 0 || (sections.length === 1 && left.length !== 8)) return null;
  return [...left.map((part) => parseInt(part, 16)), ...Array(missing).fill(0), ...right.map((part) => parseInt(part, 16))];
}

function blockedIpv6(host) {
  const words = ipv6Words(host);
  if (!words || words.length !== 8) return false;
  const [a, b, c, d, e, f, g, h] = words;
  const allZero = words.every((word) => word === 0);
  const loopback = words.slice(0, 7).every((word) => word === 0) && h === 1;
  const mappedOrCompatible = words.slice(0, 5).every((word) => word === 0) && (f === 0xffff || f === 0);
  const translatedIpv4 = mappedOrCompatible && blockedIpv4(`${g >> 8}.${g & 255}.${h >> 8}.${h & 255}`);
  return allZero || loopback
    || (a & 0xfe00) === 0xfc00 // unique local
    || (a & 0xffc0) === 0xfe80 // link local
    || (a & 0xff00) === 0xff00 // multicast
    || (a === 0x0064 && b === 0xff9b) // NAT64 well-known prefix
    || (a === 0x2002) // 6to4 can embed a private IPv4 target
    || (a === 0x2001 && b <= 0x01ff) // special-purpose 2001::/23
    || (a === 0x3fff && b <= 0x0fff) // documentation prefix
    || translatedIpv4;
}

/** Accept only credential-free HTTPS URLs whose literal host is globally routable. */
export function validatePublicHttpsUrl(raw) {
  let url;
  try { url = new URL(String(raw || "").trim()); }
  catch { return { ok: false, error: "Invalid URL" }; }
  if (url.protocol !== "https:") return { ok: false, error: "Only HTTPS URLs are allowed" };
  if (url.username || url.password) return { ok: false, error: "URL must not contain credentials" };
  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
  if (!host || host === "localhost" || [".localhost", ".local", ".internal", ".lan", ".home"].some((suffix) => host.endsWith(suffix)) || host === "home.arpa" || host.endsWith(".home.arpa")) {
    return { ok: false, error: "Localhost endpoints are blocked" };
  }
  if (blockedIpv4(host) || (host.includes(":") && blockedIpv6(host))) {
    return { ok: false, error: "Private or reserved network endpoints are blocked" };
  }
  return { ok: true, url: url.toString(), hostname: host };
}
