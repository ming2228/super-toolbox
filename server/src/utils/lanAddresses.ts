import os from "os";

export type LanIpv4Iface = {name: string; address: string};

const WLAN_RE = /wlan|wi-?fi|无线/;
const ETHERNET_RE = /以太网|ethernet/;
const VIRTUAL_RE =
	/meta|vethernet|wsl|hyper-v|virtualbox|vmware|docker|vpn|tap-windows|bluetooth|loopback/;

function isRfc1918(address: string): boolean {
	const [a, b] = address.split(".").map((n) => Number(n));
	if (a === 10) return true;
	if (a === 192 && b === 168) return true;
	if (a === 172 && b >= 16 && b <= 31) return true;
	return false;
}

/** 198.18.0.0/15：基准测试网段，Meta 虚拟网卡常用 */
function isBenchmarkNet(address: string): boolean {
	const [a, b] = address.split(".").map((n) => Number(n));
	return a === 198 && (b === 18 || b === 19);
}

function scoreLanIface(iface: LanIpv4Iface): number {
	const name = iface.name.toLowerCase();
	if (VIRTUAL_RE.test(name) || isBenchmarkNet(iface.address)) {
		return isRfc1918(iface.address) ? 10 : 1;
	}
	if (WLAN_RE.test(name)) return 300;
	if (ETHERNET_RE.test(name)) return 200;
	if (isRfc1918(iface.address)) return 100;
	return 50;
}

export function sortLanIpv4Addresses(ifaces: LanIpv4Iface[]): string[] {
	return [...ifaces]
		.sort((a, b) => {
			const diff = scoreLanIface(b) - scoreLanIface(a);
			if (diff !== 0) return diff;
			return a.address.localeCompare(b.address);
		})
		.map((iface) => iface.address)
		.filter((address, index, all) => all.indexOf(address) === index);
}

export function listLanIpv4Addresses(): string[] {
	const ifaces: LanIpv4Iface[] = [];
	for (const [name, entries] of Object.entries(os.networkInterfaces())) {
		if (!entries) continue;
		for (const ent of entries) {
			const family = ent.family as string | number;
			const isV4 = family === "IPv4" || family === 4;
			if (!isV4 || ent.internal) continue;
			ifaces.push({name, address: ent.address});
		}
	}
	return sortLanIpv4Addresses(ifaces);
}
