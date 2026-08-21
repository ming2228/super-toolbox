export interface TreeNode {
  key: string;
  title: string;
  type: "file" | "dir";
  size?: number;
  children?: TreeNode[];
  isVideo?: boolean;
  isImage?: boolean;
}
