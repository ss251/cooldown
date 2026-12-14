import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { visitorKey } from "../src/visitor.ts";

describe("visitorKey", () => {
  it("keeps an IPv4 address and drops a port or the IPv4-in-IPv6 prefix", () => {
    assert.equal(visitorKey("203.0.113.7"), "203.0.113.7");
    assert.equal(visitorKey("203.0.113.7:4433"), "203.0.113.7");
    assert.equal(visitorKey("::ffff:203.0.113.7"), "203.0.113.7");
  });

  it("counts every address of one IPv6 /64 as one visitor (W-4)", () => {
    const a = visitorKey("2001:db8:abcd:12:1111:2222:3333:4444");
    assert.equal(a, "2001:db8:abcd:12::/64");
    assert.equal(visitorKey("2001:DB8:abcd:0012:ffff::1"), a);
    assert.equal(visitorKey("[2001:db8:abcd:12::9]:443"), a);
    assert.notEqual(visitorKey("2001:db8:abcd:13::1"), a);
    assert.equal(visitorKey("::1"), "0:0:0:0::/64");
  });
});
