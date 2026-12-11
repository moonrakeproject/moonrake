import { ChevronDownIcon, ChevronRightIcon } from "lucide-react";
import type * as React from "react";
import { useCallback, useMemo, useRef, useState } from "react";
import { cn } from "../lib/utils";

export interface TreeNode<T = unknown> {
  id: string;
  label: React.ReactNode;
  description?: React.ReactNode;
  icon?: React.ReactNode;
  badge?: React.ReactNode;
  children?: readonly TreeNode<T>[];
  disabled?: boolean;
  data?: T;
}

export interface TreeNodeRenderState {
  depth: number;
  isExpanded: boolean;
  isSelected: boolean;
  hasChildren: boolean;
}

export interface TreeViewProps<T = unknown> {
  nodes: readonly TreeNode<T>[];
  expandedIds?: ReadonlySet<string>;
  defaultExpandedIds?: readonly string[];
  defaultExpandAll?: boolean;
  onExpandedChange?: (expanded: Set<string>) => void;
  selectedId?: string | null;
  onSelect?: (node: TreeNode<T>) => void;
  renderNode?: (
    node: TreeNode<T>,
    state: TreeNodeRenderState,
  ) => React.ReactNode;
  emptyMessage?: string;
  ariaLabel?: string;
  className?: string;
}

export interface CollectNodeIdsArgs<T = unknown> {
  nodes: readonly TreeNode<T>[];
}

function collectNodeIds<T = unknown>({
  nodes,
}: CollectNodeIdsArgs<T>): string[] {
  const ids: string[] = [];
  const visit = (list: readonly TreeNode<T>[]) => {
    for (const node of list) {
      if (node.children && node.children.length > 0) {
        ids.push(node.id);
        visit(node.children);
      }
    }
  };
  visit(nodes);
  return ids;
}

export interface FlatTreeEntry<T = unknown> {
  node: TreeNode<T>;
  depth: number;
  parentId: string | null;
  hasChildren: boolean;
  isExpanded: boolean;
}

export interface FlattenVisibleNodesArgs<T = unknown> {
  nodes: readonly TreeNode<T>[];
  expandedIds: ReadonlySet<string>;
}

function flattenVisibleNodes<T = unknown>({
  nodes,
  expandedIds,
}: FlattenVisibleNodesArgs<T>): FlatTreeEntry<T>[] {
  const result: FlatTreeEntry<T>[] = [];
  const visit = (
    list: readonly TreeNode<T>[],
    depth: number,
    parentId: string | null,
  ) => {
    for (const node of list) {
      const hasChildren = Boolean(node.children && node.children.length > 0);
      const isExpanded = hasChildren && expandedIds.has(node.id);
      result.push({ node, depth, parentId, hasChildren, isExpanded });
      if (isExpanded && node.children) {
        visit(node.children, depth + 1, node.id);
      }
    }
  };
  visit(nodes, 0, null);
  return result;
}

function TreeView<T = unknown>({
  nodes,
  expandedIds: controlledExpanded,
  defaultExpandedIds,
  defaultExpandAll = false,
  onExpandedChange,
  selectedId,
  onSelect,
  renderNode,
  emptyMessage = "No items",
  ariaLabel = "Tree view",
  className,
}: TreeViewProps<T>) {
  const [uncontrolledExpanded, setUncontrolledExpanded] = useState<Set<string>>(
    () => {
      if (defaultExpandedIds) return new Set(defaultExpandedIds);
      if (defaultExpandAll) return new Set(collectNodeIds({ nodes }));
      return new Set();
    },
  );
  const itemRefs = useRef<Map<string, HTMLDivElement>>(new Map());

  const expandedIds = controlledExpanded ?? uncontrolledExpanded;

  const setExpanded = useCallback(
    (next: Set<string>) => {
      if (controlledExpanded === undefined) {
        setUncontrolledExpanded(next);
      }
      onExpandedChange?.(next);
    },
    [controlledExpanded, onExpandedChange],
  );

  const toggleExpanded = useCallback(
    (id: string) => {
      const next = new Set(expandedIds);
      if (next.has(id)) {
        next.delete(id);
      } else {
        next.add(id);
      }
      setExpanded(next);
    },
    [expandedIds, setExpanded],
  );

  const flat = useMemo(
    () => flattenVisibleNodes({ nodes, expandedIds }),
    [nodes, expandedIds],
  );

  const focusNode = useCallback((id: string) => {
    itemRefs.current.get(id)?.focus();
  }, []);

  const handleKeyDown = useCallback(
    (e: React.KeyboardEvent<HTMLDivElement>, index: number) => {
      const current = flat[index];
      if (!current) return;

      if (e.key === "ArrowDown") {
        e.preventDefault();
        const next = flat[index + 1];
        if (next) focusNode(next.node.id);
      } else if (e.key === "ArrowUp") {
        e.preventDefault();
        const prev = flat[index - 1];
        if (prev) focusNode(prev.node.id);
      } else if (e.key === "ArrowRight") {
        e.preventDefault();
        if (current.hasChildren && !current.isExpanded) {
          toggleExpanded(current.node.id);
        } else if (current.hasChildren && current.isExpanded) {
          const child = flat[index + 1];
          if (child) focusNode(child.node.id);
        }
      } else if (e.key === "ArrowLeft") {
        e.preventDefault();
        if (current.hasChildren && current.isExpanded) {
          toggleExpanded(current.node.id);
        } else if (current.parentId) {
          focusNode(current.parentId);
        }
      } else if (e.key === "Enter" || e.key === " ") {
        e.preventDefault();
        if (!current.node.disabled) {
          if (onSelect) {
            onSelect(current.node);
          } else if (current.hasChildren) {
            toggleExpanded(current.node.id);
          }
        }
      }
    },
    [flat, focusNode, onSelect, toggleExpanded],
  );

  if (nodes.length === 0) {
    return (
      <div
        data-slot="tree-view"
        className={cn(
          "rounded-lg border border-border bg-surface px-4 py-8 text-center text-xs text-muted-foreground",
          className,
        )}
      >
        {emptyMessage}
      </div>
    );
  }

  return (
    <div
      role="tree"
      aria-label={ariaLabel}
      data-slot="tree-view"
      className={cn(
        "flex flex-col gap-0.5 rounded-lg border border-border bg-surface p-1.5 text-sm",
        className,
      )}
    >
      {flat.map((entry, index) => {
        const { node, depth, hasChildren, isExpanded } = entry;
        const isSelected = selectedId === node.id;

        return (
          <div
            key={node.id}
            ref={(el) => {
              if (el) {
                itemRefs.current.set(node.id, el);
              } else {
                itemRefs.current.delete(node.id);
              }
            }}
            role="treeitem"
            tabIndex={index === 0 || isSelected ? 0 : -1}
            aria-expanded={hasChildren ? isExpanded : undefined}
            aria-selected={isSelected}
            aria-disabled={node.disabled || undefined}
            aria-level={depth + 1}
            data-slot="tree-item"
            data-selected={isSelected || undefined}
            onKeyDown={(e) => handleKeyDown(e, index)}
            onClick={() => {
              if (node.disabled) return;
              if (onSelect) {
                onSelect(node);
              } else if (hasChildren) {
                toggleExpanded(node.id);
              }
            }}
            style={{ paddingLeft: `${depth * 18 + 6}px` }}
            className={cn(
              "group/tree-item relative flex min-h-7.5 cursor-pointer items-center gap-1.5 rounded-md pr-2 py-1 outline-none transition-colors select-none",
              "hover:bg-muted/70 focus-visible:ring-2 focus-visible:ring-ring/50",
              isSelected && "bg-accent text-accent-foreground font-medium",
              node.disabled && "pointer-events-none opacity-50",
            )}
          >
            {depth > 0 && (
              <span
                aria-hidden="true"
                style={{ left: `${depth * 18 - 4}px` }}
                className="pointer-events-none absolute inset-y-0 w-px bg-border"
              />
            )}

            {hasChildren ? (
              <button
                type="button"
                tabIndex={-1}
                aria-label={isExpanded ? "Collapse" : "Expand"}
                onClick={(e) => {
                  e.stopPropagation();
                  toggleExpanded(node.id);
                }}
                className="inline-flex size-5 shrink-0 cursor-pointer items-center justify-center rounded text-muted-foreground hover:bg-foreground/5 hover:text-foreground"
              >
                {isExpanded ? (
                  <ChevronDownIcon className="size-3.5" />
                ) : (
                  <ChevronRightIcon className="size-3.5" />
                )}
              </button>
            ) : (
              <span className="inline-block size-5 shrink-0" />
            )}

            {renderNode ? (
              <div className="flex min-w-0 flex-1 items-center gap-2">
                {renderNode(node, {
                  depth,
                  isExpanded,
                  isSelected,
                  hasChildren,
                })}
              </div>
            ) : (
              <>
                {node.icon && (
                  <span className="shrink-0 text-muted-foreground [&_svg]:size-3.5">
                    {node.icon}
                  </span>
                )}
                <div className="flex min-w-0 flex-1 items-baseline gap-2">
                  <span className="truncate text-foreground">{node.label}</span>
                  {node.description && (
                    <span className="truncate text-xs text-muted-foreground">
                      {node.description}
                    </span>
                  )}
                </div>
                {node.badge && <div className="shrink-0">{node.badge}</div>}
              </>
            )}
          </div>
        );
      })}
    </div>
  );
}

export const treeView = {
  collectNodeIds,
  flattenVisibleNodes,
};

export { TreeView };
