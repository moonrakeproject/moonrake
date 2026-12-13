import type {
  StagedChange,
  StagedChangeKind,
  StagedChangeOp,
} from "../../lib/api/types.ts";
import type { DiffRow } from "./utils.ts";

export type DiffRowKind = "added" | "removed" | "modified";

export interface ReviewItem {
  key: string;
  change: StagedChange;
  rows: DiffRow[];
  counts: {
    added: number;
    modified: number;
    removed: number;
  };
}

export interface ReviewSummary {
  total: number;
  byOp: Record<StagedChangeOp, number>;
  byKind: Record<StagedChangeKind, number>;
  totalRows: number;
}

export interface FilterReviewItemsArgs {
  items: readonly ReviewItem[];
  kind: "all" | StagedChangeKind;
  query: string;
}

const REMOVAL_MARKERS = new Set([
  "(removed)",
  "(deleted)",
  "(cleared)",
  "(reverted to project)",
]);

function classifyDiffRow(row: DiffRow): DiffRowKind {
  if (
    row.before !== undefined &&
    (row.after === undefined || REMOVAL_MARKERS.has(row.after))
  ) {
    return "removed";
  }
  if (row.before === undefined && row.after !== undefined) {
    return "added";
  }
  return "modified";
}

function countDiffRows(rows: readonly DiffRow[]): ReviewItem["counts"] {
  let added = 0;
  let modified = 0;
  let removed = 0;
  for (const row of rows) {
    const kind = classifyDiffRow(row);
    if (kind === "added") added += 1;
    else if (kind === "removed") removed += 1;
    else modified += 1;
  }
  return { added, modified, removed };
}

function summarizeItems(items: readonly ReviewItem[]): ReviewSummary {
  const byOp: Record<StagedChangeOp, number> = {
    create: 0,
    update: 0,
    delete: 0,
  };
  const byKind: Record<StagedChangeKind, number> = {
    component: 0,
    instance: 0,
    environment: 0,
    secret: 0,
    instanceSecret: 0,
  };
  let totalRows = 0;

  for (const item of items) {
    byOp[item.change.operation] += 1;
    byKind[item.change.kind] += 1;
    totalRows += item.rows.length;
  }

  return {
    total: items.length,
    byOp,
    byKind,
    totalRows,
  };
}

function filterItems({
  items,
  kind,
  query,
}: FilterReviewItemsArgs): ReviewItem[] {
  const q = query.trim().toLowerCase();
  const out: ReviewItem[] = [];

  for (const item of items) {
    if (kind !== "all" && item.change.kind !== kind) continue;
    if (!q) {
      out.push(item);
      continue;
    }

    const headerMatch =
      item.change.name.toLowerCase().includes(q) ||
      item.change.kind.toLowerCase().includes(q) ||
      item.change.operation.toLowerCase().includes(q) ||
      (item.change.actor?.toLowerCase().includes(q) ?? false);

    if (headerMatch) {
      out.push(item);
      continue;
    }

    const matchingRows = item.rows.filter(
      (row) =>
        row.field.toLowerCase().includes(q) ||
        (row.before?.toLowerCase().includes(q) ?? false) ||
        (!row.masked && (row.after?.toLowerCase().includes(q) ?? false)),
    );

    if (matchingRows.length > 0) {
      out.push({
        ...item,
        rows: matchingRows,
      });
    }
  }

  return out;
}

function isInlineScalarDiff(row: DiffRow): boolean {
  if (row.masked) return false;
  if (classifyDiffRow(row) !== "modified") return false;
  if (row.before === undefined || row.after === undefined) return false;
  if (row.before.includes("\n") || row.after.includes("\n")) return false;
  return row.before.length <= 42 && row.after.length <= 42;
}

export const changesetReview = {
  classifyDiffRow,
  countDiffRows,
  summarizeItems,
  filterItems,
  isInlineScalarDiff,
};
