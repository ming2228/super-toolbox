declare namespace AppClient {
  export type Result<T = any> = {
    code: number;
    message: string;
    success: true;
    result: T;
  } | {
    code: number;
    message: string;
    success: false;
    result?: T;
    vaultLocked?: boolean;
  }

  export interface TreeNode {
    key: string;
    title: string;
    type: "file" | "dir";
    size?: number;
    children?: TreeNode[];
    isVideo?: boolean;
    isImage?: boolean;
    /** Lazy-load hint */
    hasChildren?: boolean;
  }
}