import type {GitCommitRow} from "./parse.js";

export type GraphCommit = GitCommitRow & {lane: number; parentLanes: number[]};

export {layoutCommitGraph} from "../../../../../shared/gitGraph.js";
