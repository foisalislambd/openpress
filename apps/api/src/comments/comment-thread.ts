export const MAX_COMMENT_DEPTH = 5;

export interface ThreadRow {
  id: string;
  parentId: string | null;
}

export function commentDepth(rows: readonly ThreadRow[], parentId: string | null) {
  if (!parentId) return 1;
  const parents = new Map(rows.map((row) => [row.id, row.parentId]));
  let depth = 2;
  let current = parents.get(parentId) ?? null;
  const seen = new Set<string>([parentId]);
  while (current) {
    if (seen.has(current)) return MAX_COMMENT_DEPTH + 1;
    seen.add(current);
    depth += 1;
    current = parents.get(current) ?? null;
  }
  return depth;
}

export function threadComments<T extends ThreadRow>(rows: readonly T[], maxDepth = MAX_COMMENT_DEPTH) {
  const ids = new Set(rows.map((row) => row.id));
  const children = new Map<string | null, T[]>();
  for (const row of rows) {
    const parent = row.parentId && ids.has(row.parentId) ? row.parentId : null;
    const list = children.get(parent) ?? [];
    list.push(row);
    children.set(parent, list);
  }
  // Replies deeper than maxDepth are flattened under their deepest shown
  // ancestor instead of being dropped (imported threads can exceed the cap).
  type Node = T & { replies: Node[] };
  const build = (row: T, depth: number): Node => {
    const node: Node = { ...row, replies: [] };
    const queue: Array<{ row: T; depth: number }> = (children.get(row.id) ?? []).map((child) => ({
      row: child,
      depth: depth + 1,
    }));
    const seen = new Set<string>([row.id]);
    while (queue.length) {
      const next = queue.shift()!;
      if (seen.has(next.row.id)) continue;
      seen.add(next.row.id);
      if (next.depth <= maxDepth) node.replies.push(build(next.row, next.depth));
      else {
        node.replies.push({ ...next.row, replies: [] });
        for (const child of children.get(next.row.id) ?? []) queue.push({ row: child, depth: next.depth + 1 });
      }
    }
    return node;
  };
  return (children.get(null) ?? []).map((row) => build(row, 1));
}
