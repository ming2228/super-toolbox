import {attachAccountSession} from "./accountSession.ts";
import axios from "axios";

// Binary responses and multipart requests must retain the raw Axios response.
const raw = axios.create();
attachAccountSession(raw);
export default raw;
