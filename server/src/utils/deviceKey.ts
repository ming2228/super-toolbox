import machineId from "node-machine-id";

/** Default key material from OS machine id. Do not log return value. */
export function getDeviceKeyMaterial(): string {
	return machineId.machineIdSync(true);
}
