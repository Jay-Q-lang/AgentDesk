import os from "node:os";

export interface NetworkDiscovery {
  localUrl: string;
  tailscaleUrls: string[];
  lanUrls: string[];
}

function isTailscaleIpv4(ip: string): boolean {
  const parts = ip.split(".").map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return false;
  // CGNAT 100.64.0.0/10 used by Tailscale
  return parts[0] === 100 && parts[1] >= 64 && parts[1] <= 127;
}

function isPrivateLanIpv4(ip: string): boolean {
  const parts = ip.split(".").map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return false;
  if (parts[0] === 192 && parts[1] === 168) return true;
  if (parts[0] === 10) return true;
  if (parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31) return true;
  return false;
}

export function discoverNetworkUrls(
  port: number,
  interfaces: NodeJS.Dict<os.NetworkInterfaceInfo[]> = os.networkInterfaces()
): NetworkDiscovery {
  const tailscale = new Set<string>();
  const lan = new Set<string>();

  for (const entries of Object.values(interfaces)) {
    if (!entries) continue;
    for (const info of entries) {
      if (info.internal) continue;
      if (info.family !== "IPv4") continue;
      if (isTailscaleIpv4(info.address)) {
        tailscale.add(`http://${info.address}:${port}`);
      } else if (isPrivateLanIpv4(info.address)) {
        lan.add(`http://${info.address}:${port}`);
      }
    }
  }

  return {
    localUrl: `http://127.0.0.1:${port}`,
    tailscaleUrls: [...tailscale],
    lanUrls: [...lan],
  };
}
