// The key a visitor's limits are counted under: an IPv4 address as it is, an IPv6 address as its /64, because one
// IPv6 subscriber holds a whole /64 and could otherwise count as 2^64 visitors.
export function visitorKey(address: string) {
  const a = address.trim().replace(/^\[|\](:\d+)?$/g, "");
  const v4 = a.match(/^(?:::ffff:)?(\d{1,3}(?:\.\d{1,3}){3})(?::\d+)?$/i);
  if (v4) return v4[1];
  if (!a.includes(":")) return a;
  const [head, tail] = a.split("::");
  const left = head ? head.split(":") : [];
  const right = tail === undefined ? [] : tail ? tail.split(":") : [];
  const groups = tail === undefined ? left : [...left, ...Array(Math.max(0, 8 - left.length - right.length)).fill("0"), ...right];
  return groups.slice(0, 4).map((g) => g.toLowerCase().replace(/^0+(?=.)/, "")).join(":") + "::/64";
}
