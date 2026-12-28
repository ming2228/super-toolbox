import {createContext, useEffect, useRef, useState, type ReactNode} from "react";
import {useNavigate} from "react-router-dom";
import {isDesktopApp} from "../../http/apiBase";
import {imageBlob} from "../capture/api";

const discovery = "toolbox-ai-capture";
type Inbox = {file?: File; clear: () => void};
export const AiCaptureContext = createContext<Inbox>({clear: () => {}});

// The main window keeps the image in memory. Each desktop login gets a fresh
// channel, so an old pin cannot deliver a capture after an account switch.
export function AiCaptureInbox({enabled, children}: {enabled: boolean; children: ReactNode}) {
	const [file, setFile] = useState<File>();
	const navigate = useNavigate();
	const open = useRef(navigate);
	open.current = navigate;
	useEffect(() => {
		if (!enabled || !isDesktopApp() || !window.toolboxCapture || !window.BroadcastChannel || !window.isSecureContext) return;
		const probe = new BroadcastChannel(discovery);
		const inbox = new BroadcastChannel(crypto.randomUUID());
		probe.onmessage = ({data}) => {
			if (data?.query) probe.postMessage({reply: data.query, name: inbox.name});
		};
		inbox.onmessage = ({data}) => {
			if (!(data?.image instanceof Blob) || data.image.type !== "image/png") return;
			setFile(new File([data.image], "截图.png", {type: "image/png"}));
			inbox.postMessage({received: data.id});
			open.current("/ai");
		};
		return () => { probe.close(); inbox.close(); };
	}, [enabled]);
	return <AiCaptureContext.Provider value={{file, clear: () => setFile(undefined)}}>{children}</AiCaptureContext.Provider>;
}

export function useAiRecipient() {
	const [recipient, setRecipient] = useState("");
	useEffect(() => {
		if (!window.toolboxCapture?.ticket || !window.BroadcastChannel || !window.isSecureContext) return;
		const probe = new BroadcastChannel(discovery);
		const query = crypto.randomUUID();
		probe.onmessage = ({data}) => {
			if (data?.reply === query) setRecipient(data.name);
		};
		probe.postMessage({query});
		return () => probe.close();
	}, []);
	return recipient;
}

export async function sendToAi(recipient: string, canvas: HTMLCanvasElement) {
	const image = await imageBlob(canvas, "png");
	const channel = new BroadcastChannel(recipient);
	const id = crypto.randomUUID();
	let timer: number | undefined;
	try {
		await new Promise<void>((resolve, reject) => {
			timer = window.setTimeout(() => reject(new Error("AI 页面未接收截图，请检查登录状态或复制后粘贴")), 5000);
			channel.onmessage = ({data}) => { if (data?.received === id) resolve(); };
			channel.postMessage({id, image});
		});
	} finally {
		window.clearTimeout(timer);
		channel.close();
	}
}
