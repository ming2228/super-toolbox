export interface TreeNode {
  key: string;
  title: string;
  type: "file" | "dir";
  size?: number;
  children?: TreeNode[];
  isVideo?: boolean;
  isImage?: boolean;
  /** Lazy-load hint: when true, the frontend should request children on expand */
  hasChildren?: boolean;
}
