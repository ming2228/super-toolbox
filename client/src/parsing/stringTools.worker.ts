import {convertText} from "./stringTools.ts";
self.onmessage = ({data: {id, payload}}) => {
	try {
		self.postMessage({id, result:convertText(payload)});
	} catch {
		self.postMessage({id, result:null});
	}
};
