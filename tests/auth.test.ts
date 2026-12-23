import test from "node:test";
import assert from "node:assert/strict";
import { defaultConfig } from "../server/config.ts";
import { AuthManager, isDirectLoopback } from "../server/auth.ts";
import { discoverNetworkUrls } from "../server/network.ts";

test("isDirectLoopback returns true for direct 127.0.0.1 with localhost Host and no proxy headers", () => {
  assert.equal(
    isDirectLoopback({
      socket: { remoteAddress: "127.0.0.1" },
      headers: { host: "127.0.0.1:3220" },
    }),
    true
  );
  assert.equal(
    isDirectLoopback({
      socket: { remoteAddress: "::ffff:127.0.0.1" },
      headers: { host: "localhost:3220" },
    }),
    true
  );
});

test("isDirectLoopback returns false when proxied via tailscale serve from 127.0.0.1", () => {
  assert.equal(
    isDirectLoopback({
      socket: { remoteAddress: "127.0.0.1" },
      headers: { host: "127.0.0.1:3220", "x-forwarded-for": "100.88.1.2" },
    }),
    false
  );
  assert.equal(
    isDirectLoopback({
      socket: { remoteAddress: "127.0.0.1" },
      headers: { host: "my-pc.tail1234.ts.net", "tailscale-user-login": "jay@example.com" },
    }),
    false
  );
  assert.equal(
    isDirectLoopback({
      socket: { remoteAddress: "127.0.0.1" },
      headers: { host: "100.88.1.2:3220" },
    }),
    false
  );
});

test("isDirectLoopback returns false for Tailscale IP or LAN IP", () => {
  assert.equal(
    isDirectLoopback({
      socket: { remoteAddress: "100.88.1.2" },
      headers: { host: "100.88.1.2:3220" },
    }),
    false
  );
});

test("AuthManager issues signed HttpOnly cookie on valid PIN and rejects tampered cookies", () => {
  const cfg = defaultConfig();
  const auth = new AuthManager(() => cfg);

  assert.equal(auth.loginWithPin("wrong-pin", false), null);
  const cookie = auth.loginWithPin(cfg.accessPin, true);
  assert.ok(cookie);
  assert.match(cookie, /HttpOnly/);
  assert.match(cookie, /SameSite=Lax/);
  assert.match(cookie, /Secure/);

  const rawPair = cookie.split(";")[0];
  assert.equal(
    auth.isAuthenticated({
      socket: { remoteAddress: "100.88.1.2" },
      headers: { host: "100.88.1.2:3220", cookie: rawPair },
    }),
    true
  );
  assert.equal(
    auth.isAuthenticated({
      socket: { remoteAddress: "100.88.1.2" },
      headers: { host: "100.88.1.2:3220", cookie: `${rawPair}tampered` },
    }),
    false
  );
});

test("discoverNetworkUrls separates 100.64.0.0/10 Tailscale IPs from LAN IPs", () => {
  const res = discoverNetworkUrls(3220, {
    Tailscale: [{ address: "100.91.42.10", family: "IPv4", internal: false, netmask: "255.255.255.255", mac: "", cidr: null }],
    WiFi: [{ address: "192.168.1.55", family: "IPv4", internal: false, netmask: "255.255.255.0", mac: "", cidr: null }],
    Loopback: [{ address: "127.0.0.1", family: "IPv4", internal: true, netmask: "255.0.0.0", mac: "", cidr: null }],
  });
  assert.equal(res.localUrl, "http://127.0.0.1:3220");
  assert.deepEqual(res.tailscaleUrls, ["http://100.91.42.10:3220"]);
  assert.deepEqual(res.lanUrls, ["http://192.168.1.55:3220"]);
});
