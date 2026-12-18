import type { MrFileDiff } from "../../../types";
import type {
  FileTreeDirNode,
  FileTreeFileComparator,
  FileTreeFileNode,
  FileTreeNode,
} from "./types";

interface MutableDirNode {
  name: string;
  path: string;
  dirs: Map<string, MutableDirNode>;
  files: FileTreeFileNode[];
}

function finalizeDirNode(
  dir: MutableDirNode,
  fileComparator?: FileTreeFileComparator,
): FileTreeDirNode {
  const dirChildren = Array.from(dir.dirs.values())
    .sort((a, b) => a.name.localeCompare(b.name))
    .map((child) => finalizeDirNode(child, fileComparator));
  const fileChildren = [...dir.files].sort(
    fileComparator
      ? (a, b) => fileComparator(a.file, b.file)
      : (a, b) => a.name.localeCompare(b.name),
  );
  let children: FileTreeNode[] = [...dirChildren, ...fileChildren];

  // Fold single-child directory chains (no direct files, exactly 1 sub-directory)
  let foldedName = dir.name;
  let foldedPath = dir.path;
  while (children.length === 1 && children[0].type === "dir") {
    const onlyChild = children[0];
    foldedName = `${foldedName}/${onlyChild.name}`;
    foldedPath = onlyChild.path;
    children = onlyChild.children;
  }

  return {
    type: "dir",
    name: foldedName,
    path: foldedPath,
    children,
  };
}

export function buildCompressedFileTree(
  files: readonly MrFileDiff[],
  fileComparator?: FileTreeFileComparator,
): FileTreeNode[] {
  const root: MutableDirNode = {
    name: "",
    path: "",
    dirs: new Map(),
    files: [],
  };

  for (const file of files) {
    const segments = file.path.split("/").filter(Boolean);
    if (segments.length <= 1) {
      root.files.push({
        type: "file",
        name: segments[0] ?? file.path,
        path: file.path,
        file,
      });
      continue;
    }

    let cursor = root;
    let currentPath = "";
    for (let i = 0; i < segments.length - 1; i += 1) {
      const seg = segments[i];
      currentPath = currentPath ? `${currentPath}/${seg}` : seg;
      let next = cursor.dirs.get(seg);
      if (!next) {
        next = {
          name: seg,
          path: currentPath,
          dirs: new Map(),
          files: [],
        };
        cursor.dirs.set(seg, next);
      }
      cursor = next;
    }
    const fileName = segments[segments.length - 1];
    cursor.files.push({
      type: "file",
      name: fileName,
      path: file.path,
      file,
    });
  }

  const dirs = Array.from(root.dirs.values())
    .sort((a, b) => a.name.localeCompare(b.name))
    .map((child) => finalizeDirNode(child, fileComparator));
  const topFiles = [...root.files].sort(
    fileComparator
      ? (a, b) => fileComparator(a.file, b.file)
      : (a, b) => a.name.localeCompare(b.name),
  );
  return [...dirs, ...topFiles];
}

export function collectAllDirPaths(nodes: readonly FileTreeNode[]): string[] {
  const out: string[] = [];
  const walk = (list: readonly FileTreeNode[]) => {
    for (const node of list) {
      if (node.type === "dir") {
        out.push(node.path);
        walk(node.children);
      }
    }
  };
  walk(nodes);
  return out;
}
