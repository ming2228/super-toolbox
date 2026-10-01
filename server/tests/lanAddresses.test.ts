import {describe, it} from "node:test";
import assert from "node:assert/strict";
import {sortLanIpv4Addresses} from "../src/utils/lanAddresses.ts";

const screenshotIfaces = [
	{name: "Meta", address: "198.18.0.1"},
	{name: "以太网", address: "192.168.1.191"},
	{name: "WLAN", address: "192.168.1.190"},
	{name: "vEthernet (WSL (Hyper-V firewall))", address: "172.25.160.1"}
];

describe("sortLanIpv4Addresses", () => {
	it("prefers WLAN over Meta, Ethernet, and WSL", () => {
		assert.deepEqual(sortLanIpv4Addresses(screenshotIfaces), [
			"192.168.1.190",
			"192.168.1.191",
			"172.25.160.1",
			"198.18.0.1"
		]);
	});

	it("treats Wi-Fi as WLAN", () => {
		assert.equal(
			sortLanIpv4Addresses([
				{name: "Ethernet", address: "192.168.0.2"},
				{name: "Wi-Fi", address: "192.168.0.8"}
			])[0],
			"192.168.0.8"
		);
	});

	it("falls back to Ethernet when there is no WLAN", () => {
		assert.equal(
			sortLanIpv4Addresses([
				{name: "Meta", address: "198.18.0.1"},
				{name: "以太网", address: "192.168.1.191"},
				{name: "vEthernet (WSL)", address: "172.25.160.1"}
			])[0],
			"192.168.1.191"
		);
	});
});
