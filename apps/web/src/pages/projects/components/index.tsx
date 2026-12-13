import {
  Background,
  BackgroundVariant,
  type Edge,
  type Node,
  ReactFlow,
  ReactFlowProvider,
  useNodesState,
  useReactFlow,
} from "@xyflow/react";
import {
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useMemo,
  useState,
} from "react";
import { createPortal } from "react-dom";
import { useParams } from "react-router";
import "@xyflow/react/dist/style.css";
import { useMutation, useQuery } from "@tanstack/react-query";
import {
  ArrowUpRight,
  CircleNotch,
  CornersOut,
  Graph,
  Minus,
  Plus,
  SquaresFour,
} from "@phosphor-icons/react";
import { AnimatePresence } from "motion/react";
import { toast } from "sonner";
import { ChangesetBar, changesetUtils } from "@/components/changeset";
import {
  envLabel,
  useActiveEnvironment,
} from "@/components/project/env-switcher";
import {
  ComponentNode,
  type ComponentNodeData,
  phaseToState,
} from "@/components/component/node";
import { useHeaderActions } from "@/components/layout";
import { Button, Spinner, Tooltip, TooltipTrigger } from "@moonrake/ui";
import * as api from "@/lib/api";
import { useCan } from "@/lib/auth";
import { useChangesetStream } from "@/lib/api/changeset-stream";
import { useEnvStatusStream } from "@/lib/api/status-stream";
import { canvasEdges } from "@/lib/canvas/edges";

const ComponentDrawer = lazy(() =>
  import("@/components/component/drawer").then((m) => ({
    default: m.ComponentDrawer,
  })),
);
const NodeContextMenu = lazy(() =>
  import("@/components/component/node-menu").then((m) => ({
    default: m.NodeContextMenu,
  })),
);

const nodeTypes = { component: ComponentNode };

const NODE_WIDTH = 180;
const NODE_HEIGHT = 54;

async function autoLayout(nodes: Node[], edges: Edge[]): Promise<Node[]> {
  const { default: dagre } = await import("dagre");
  const g = new dagre.graphlib.Graph();
  g.setDefaultEdgeLabel(() => ({}));
  g.setGraph({ rankdir: "LR", nodesep: 60, ranksep: 120 });

  for (const node of nodes) {
    g.setNode(node.id, { width: NODE_WIDTH, height: NODE_HEIGHT });
  }
  for (const edge of edges) {
    g.setEdge(edge.source, edge.target);
  }

  dagre.layout(g);

  return nodes.map((node) => {
    const pos = g.node(node.id);
    return {
      ...node,
      position: { x: pos.x - NODE_WIDTH / 2, y: pos.y - NODE_HEIGHT / 2 },
    };
  });
}

export default function Components() {
  return (
    <ReactFlowProvider>
      <ComponentsCanvas />
    </ReactFlowProvider>
  );
}

function ComponentsCanvas() {
  const { project = "" } = useParams();
  const { active: activeEnv, environments } = useActiveEnvironment(project);
  const envName = activeEnv?.name ?? "";
  const promoteSource = environments.find((e) => e.name !== envName) ?? null;
  const can = useCan(project, envName);

  const [selectedComponent, setSelectedComponent] = useState<string | null>(
    null,
  );
  const [creatingComponent, setCreatingComponent] = useState(false);
  const [drawerKey, setDrawerKey] = useState(0);
  const [drawerTab, setDrawerTab] = useState<string | undefined>(undefined);
  const [createPosition, setCreatePosition] = useState<api.Position | null>(
    null,
  );
  const [nodeMenu, setNodeMenu] = useState<{
    x: number;
    y: number;
    nodeId: string;
  } | null>(null);

  const canReadChangesets = can("changesets.read");
  const canWriteChangesets = can("changesets.write");

  const componentsQuery = useQuery({
    ...api.components.list(project),
    enabled: !!project,
  });
  const instancesQuery = useQuery({
    ...api.instances.list(project, envName),
    enabled: !!project && !!envName,
  });
  const changesetQuery = useQuery({
    ...api.changesets.get(project, envName),
    enabled: !!project && !!envName && canReadChangesets,
  });

  useEnvStatusStream(project, envName);
  useChangesetStream(project, envName, canReadChangesets);

  const liveComponents = useMemo(
    () => componentsQuery.data ?? [],
    [componentsQuery.data],
  );
  const liveComponentNames = useMemo(
    () => new Set(liveComponents.map((c) => c.name)),
    [liveComponents],
  );
  const stagedChanges = useMemo(
    () => changesetQuery.data?.changes ?? [],
    [changesetQuery.data?.changes],
  );
  const components = useMemo(
    () =>
      changesetUtils.mergeComponents({
        live: liveComponents,
        changes: stagedChanges,
      }),
    [liveComponents, stagedChanges],
  );
  const instancesByName = useMemo(
    () =>
      changesetUtils.mergeInstances({
        live: instancesQuery.data ?? [],
        changes: stagedChanges,
      }),
    [instancesQuery.data, stagedChanges],
  );

  const { edges, connectedSources, connectedTargets } = useMemo(() => {
    const derived = canvasEdges.deriveComponentEdges({
      components,
      instancesByName,
    });
    const out: Edge[] = derived.links.map((link) => ({
      id: link.id,
      source: link.source,
      target: link.target,
      type: "default",
      style: {
        stroke: "color-mix(in oklch, var(--foreground), transparent 64%)",
        strokeWidth: 1.5,
      },
    }));
    return {
      edges: out,
      connectedSources: derived.connectedSources,
      connectedTargets: derived.connectedTargets,
    };
  }, [components, instancesByName]);

  const updateComponent = useMutation(api.components.update);
  const removeComponent = useMutation(api.components.remove);
  const redeployInstance = useMutation(api.instances.redeploy);
  const promoteInstance = useMutation(api.instances.promote);
  const stageChange = useMutation(api.changesets.stage);
  const deployChangeset = useMutation(api.changesets.deploy);
  const [deployingAll, setDeployingAll] = useState(false);
  const [promotingAll, setPromotingAll] = useState(false);

  const handlePromoteAll = useCallback(async () => {
    if (
      !project ||
      !envName ||
      !promoteSource ||
      liveComponents.length === 0 ||
      promotingAll
    )
      return;
    setPromotingAll(true);
    try {
      await Promise.all(
        liveComponents.map((comp) =>
          promoteInstance.mutateAsync({
            project,
            env: envName,
            component: comp.name,
            fromEnvironment: promoteSource.name,
          }),
        ),
      );
      toast.success(
        `Promoted ${liveComponents.length} ${liveComponents.length === 1 ? "component" : "components"} from ${envLabel(promoteSource)}`,
      );
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Promote failed");
    } finally {
      setPromotingAll(false);
    }
  }, [
    project,
    envName,
    promoteSource,
    liveComponents,
    promotingAll,
    promoteInstance,
  ]);

  const handleDeployAll = useCallback(async () => {
    if (!project || !envName || deployingAll) return;
    if (stagedChanges.length > 0 && canWriteChangesets) {
      setDeployingAll(true);
      try {
        const res = await deployChangeset.mutateAsync({
          project,
          env: envName,
        });
        toast.success(
          `Deployed ${res.applied} ${res.applied === 1 ? "change" : "changes"}`,
        );
      } catch (err) {
        toast.error(err instanceof Error ? err.message : "Deploy failed");
      } finally {
        setDeployingAll(false);
      }
      return;
    }
    if (liveComponents.length === 0) return;
    setDeployingAll(true);
    try {
      await Promise.all(
        liveComponents.map((comp) =>
          redeployInstance.mutateAsync({
            project,
            env: envName,
            component: comp.name,
          }),
        ),
      );
      toast.success(
        `Deploy requested for ${liveComponents.length} ${liveComponents.length === 1 ? "component" : "components"}`,
      );
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Deploy failed");
    } finally {
      setDeployingAll(false);
    }
  }, [
    project,
    envName,
    deployingAll,
    stagedChanges.length,
    canWriteChangesets,
    deployChangeset,
    liveComponents,
    redeployInstance,
  ]);

  const [nodes, setNodes, onNodesChange] = useNodesState<Node>([]);

  const openComponent = useCallback((componentId: string, tab?: string) => {
    setNodeMenu(null);
    setCreatingComponent(false);
    setDrawerTab(tab);
    setSelectedComponent(componentId);
    setDrawerKey((k) => k + 1);
  }, []);

  useEffect(() => {
    setNodes((current) => {
      const byId = new Map(current.map((n) => [n.id, n]));
      return components.map((comp, idx) => {
        const inst = instancesByName.get(comp.name);
        const stagedOp = changesetUtils.getComponentStagedOp({
          name: comp.name,
          changes: stagedChanges,
        });
        const isStagedNew =
          !liveComponentNames.has(comp.name) && stagedOp === "create";
        const readyCond = inst?.status.conditions?.find(
          (c) => c.type === "Ready",
        );
        const message =
          !isStagedNew && readyCond && readyCond.status !== "True"
            ? readyCond.message
            : undefined;
        const sourceConfig = comp.spec.source?.config;
        const data: ComponentNodeData = {
          label: comp.spec.displayName || comp.name,
          image:
            inst?.status.image ||
            (sourceConfig
              ? `${sourceConfig.image}:${sourceConfig.tag || "latest"}`
              : comp.spec.componentType),
          repo:
            sourceConfig?.repo ??
            (comp.spec.plugin && comp.spec.componentType
              ? `${comp.spec.plugin}/${comp.spec.componentType}`
              : undefined),
          status: {
            state: isStagedNew ? "unknown" : phaseToState(inst?.status.phase),
            message,
          },
          deployedAt: inst?.status.lastDeployedAt,
          readyReplicas: inst?.status.readyReplicas,
          replicas: inst?.spec.replicas ?? comp.spec.replicas,
          publicUrl: inst?.status.url,
          selected: selectedComponent === comp.name,
          stagedOp,
          hasTarget: connectedTargets.has(comp.name),
          hasSource: connectedSources.has(comp.name),
          onActivate: () => openComponent(comp.name),
        };
        const existing = byId.get(comp.name);
        return {
          id: comp.name,
          position: existing?.position ??
            comp.position ?? { x: (idx % 3) * 280, y: Math.floor(idx / 3) * 140 },
          type: "component",
          data,
        };
      });
    });
  }, [
    components,
    instancesByName,
    stagedChanges,
    liveComponentNames,
    selectedComponent,
    connectedSources,
    connectedTargets,
    setNodes,
    openComponent,
  ]);

  const { fitView, zoomIn, zoomOut } = useReactFlow();

  const canUpdateComponent = can("components.update");

  const onAutoLayout = useCallback(async () => {
    const laid = await autoLayout(nodes, edges);
    setNodes(laid);
    if (canUpdateComponent) {
      for (const node of laid) {
        const position = { x: node.position.x, y: node.position.y };
        if (liveComponentNames.has(node.id)) {
          updateComponent.mutate({
            project,
            component: node.id,
            position,
          });
        } else if (canWriteChangesets && envName) {
          stageChange.mutate({
            project,
            env: envName,
            kind: "component",
            name: node.id,
            operation: "update",
            patch: { position },
          });
        }
      }
    }
    requestAnimationFrame(() =>
      fitView({ padding: 0.3, maxZoom: 1, duration: 300 }),
    );
  }, [
    nodes,
    edges,
    setNodes,
    canUpdateComponent,
    liveComponentNames,
    updateComponent,
    canWriteChangesets,
    envName,
    stageChange,
    fitView,
    project,
  ]);

  const onNodeDragStop = useCallback(
    (_: MouseEvent | TouchEvent, node: Node) => {
      if (!canUpdateComponent) return;
      const position = { x: node.position.x, y: node.position.y };
      if (liveComponentNames.has(node.id)) {
        updateComponent.mutate({
          project,
          component: node.id,
          position,
        });
      } else if (canWriteChangesets && envName) {
        stageChange.mutate({
          project,
          env: envName,
          kind: "component",
          name: node.id,
          operation: "update",
          patch: { position },
        });
      }
    },
    [
      canUpdateComponent,
      liveComponentNames,
      updateComponent,
      canWriteChangesets,
      envName,
      stageChange,
      project,
    ],
  );

  const openCreate = () => {
    setSelectedComponent(null);
    setCreatingComponent(true);
    setCreatePosition(null);
    setDrawerKey((k) => k + 1);
  };

  const isEmpty = componentsQuery.isSuccess && components.length === 0;
  const headerActionsEl = useHeaderActions();

  return (
    <div
      className="relative h-full w-full bg-background"
      data-testid="component.canvas"
    >
      <ReactFlow
        nodes={nodes}
        edges={edges}
        nodeTypes={nodeTypes}
        onNodesChange={onNodesChange}
        onNodeDragStart={() => setNodeMenu(null)}
        onNodeDragStop={onNodeDragStop}
        onPaneClick={() => setNodeMenu(null)}
        onNodeClick={(_, node) => openComponent(node.id)}
        onNodeContextMenu={(e, node) => {
          e.preventDefault();
          setNodeMenu({ x: e.clientX, y: e.clientY, nodeId: node.id });
        }}
        fitView
        fitViewOptions={{ padding: 0.24, maxZoom: 1 }}
        zoomOnScroll
        panOnScroll
        nodesDraggable={canUpdateComponent}
        nodesConnectable={false}
        proOptions={{ hideAttribution: true }}
      >
        <Background
          variant={BackgroundVariant.Dots}
          gap={20}
          size={1.15}
          color="color-mix(in oklch, var(--foreground), transparent 85%)"
        />
      </ReactFlow>

      {componentsQuery.isLoading && (
        <div className="pointer-events-none absolute inset-0 flex items-center justify-center gap-2 text-xs text-muted-foreground">
          <Spinner className="size-3.5" />
          <span>Loading components...</span>
        </div>
      )}

      {isEmpty && !creatingComponent && (
        <div className="pointer-events-none absolute inset-0 flex flex-col items-center justify-center gap-3 px-4">
          <div className="flex size-11 items-center justify-center rounded-xl border bg-background/80 shadow-xs backdrop-blur-xs">
            <Graph className="size-5 text-muted-foreground" weight="regular" />
          </div>
          <div className="text-center space-y-1">
            <p className="text-sm font-medium">No components yet</p>
            <p className="text-xs text-muted-foreground">
              {can("components.create")
                ? "Deploy a container component to get started in this project."
                : "Nothing is deployed in this project yet."}
            </p>
          </div>
          {can("components.create") && (
            <Button
              size="sm"
              className="pointer-events-auto gap-1.5"
              onPress={openCreate}
              data-testid="component.canvas.add"
            >
              <Plus className="size-3.5" weight="regular" />
              Add component
            </Button>
          )}
        </div>
      )}

      {componentsQuery.isSuccess && !isEmpty && (
        <>
          {headerActionsEl &&
            createPortal(
              <>
                {can("components.create") && (
                  <button
                    type="button"
                    onClick={openCreate}
                    aria-label="Add component"
                    data-testid="component.canvas.add"
                    className="inline-flex h-7 cursor-pointer items-center gap-1 rounded-[5px] px-2 text-[12px] font-medium text-muted-foreground hover:bg-black/[0.045] hover:text-foreground transition-colors dark:hover:bg-white/[0.06]"
                  >
                    <Plus className="size-3.5" weight="regular" />
                    <span>New</span>
                  </button>
                )}
                {promoteSource &&
                  can("instances.deploy") &&
                  liveComponents.length > 0 && (
                    <button
                      type="button"
                      disabled={promotingAll}
                      onClick={handlePromoteAll}
                      data-testid="component.canvas.promote"
                      className="inline-flex h-7 cursor-pointer items-center gap-1 rounded-[5px] px-2 text-[12px] font-medium text-muted-foreground hover:bg-black/[0.045] hover:text-foreground transition-colors disabled:opacity-50 dark:hover:bg-white/[0.06]"
                    >
                      {promotingAll ? (
                        <CircleNotch className="size-3 animate-spin" />
                      ) : (
                        <ArrowUpRight className="size-3.5" weight="regular" />
                      )}
                      <span>Promote</span>
                    </button>
                  )}
                {(can("instances.deploy") ||
                  (stagedChanges.length > 0 && canWriteChangesets)) && (
                  <button
                    type="button"
                    disabled={deployingAll}
                    onClick={handleDeployAll}
                    data-testid="component.canvas.deploy"
                    className="ml-1 inline-flex h-7 cursor-pointer items-center gap-1.5 rounded-[6px] bg-primary px-3 text-[12px] font-medium text-primary-foreground shadow-[inset_0_1px_0_rgba(255,255,255,0.18),0_1px_2px_rgba(0,0,0,0.35)] hover:bg-primary/90 transition-colors disabled:opacity-50"
                  >
                    {deployingAll && (
                      <CircleNotch className="size-3 animate-spin" />
                    )}
                    <span>Deploy</span>
                  </button>
                )}
              </>,
              headerActionsEl,
            )}

          <div className="absolute bottom-3.5 left-3.5 flex items-center divide-x divide-border/70 rounded-[6px] border border-border bg-card/90 shadow-[0_1px_2px_rgba(17,18,21,0.05)] backdrop-blur-xs dark:border-white/[0.09]">
            <TooltipTrigger delay={250}>
              <button
                type="button"
                className="flex size-7 cursor-pointer items-center justify-center rounded-l-[6px] text-muted-foreground hover:bg-muted/60 hover:text-foreground transition-colors"
                onClick={() => zoomOut({ duration: 180 })}
                aria-label="Zoom out"
              >
                <Minus className="size-3" weight="regular" />
              </button>
              <Tooltip placement="top">Zoom out</Tooltip>
            </TooltipTrigger>
            <TooltipTrigger delay={250}>
              <button
                type="button"
                className="flex size-7 cursor-pointer items-center justify-center text-muted-foreground hover:bg-muted/60 hover:text-foreground transition-colors"
                onClick={() => zoomIn({ duration: 180 })}
                aria-label="Zoom in"
              >
                <Plus className="size-3" weight="regular" />
              </button>
              <Tooltip placement="top">Zoom in</Tooltip>
            </TooltipTrigger>
            <TooltipTrigger delay={250}>
              <button
                type="button"
                className="flex size-7 cursor-pointer items-center justify-center text-muted-foreground hover:bg-muted/60 hover:text-foreground transition-colors"
                onClick={() =>
                  fitView({ padding: 0.24, maxZoom: 1, duration: 220 })
                }
                aria-label="Fit view"
              >
                <CornersOut className="size-3" weight="regular" />
              </button>
              <Tooltip placement="top">Fit view</Tooltip>
            </TooltipTrigger>
            <TooltipTrigger delay={250}>
              <button
                type="button"
                className="flex size-7 cursor-pointer items-center justify-center rounded-r-[6px] text-muted-foreground hover:bg-muted/60 hover:text-foreground transition-colors"
                onClick={onAutoLayout}
                aria-label="Auto layout"
                data-testid="component.canvas.layout"
              >
                <SquaresFour className="size-3" weight="regular" />
              </button>
              <Tooltip placement="top">Auto layout</Tooltip>
            </TooltipTrigger>
          </div>
        </>
      )}

      {envName && (
        <ChangesetBar
          project={project}
          env={envName}
          className="absolute bottom-3.5 left-1/2 z-30 -translate-x-1/2"
        />
      )}

      <AnimatePresence>
        {(selectedComponent || creatingComponent) && (
          <Suspense fallback={null}>
            <ComponentDrawer
              key={drawerKey}
              project={project}
              env={envName}
              componentName={selectedComponent}
              creating={creatingComponent}
              createPosition={createPosition ?? undefined}
              initialTab={drawerTab}
              onClose={() => {
                setSelectedComponent(null);
                setCreatingComponent(false);
                setCreatePosition(null);
                setDrawerTab(undefined);
              }}
              onCreated={() => {
                setSelectedComponent(null);
                setCreatingComponent(false);
                setCreatePosition(null);
              }}
            />
          </Suspense>
        )}
      </AnimatePresence>

      {nodeMenu && (
        <Suspense fallback={null}>
          <NodeContextMenu
            x={nodeMenu.x}
            y={nodeMenu.y}
            onClose={() => setNodeMenu(null)}
            onOpen={() => {
              setCreatingComponent(false);
              setDrawerTab(undefined);
              setSelectedComponent(nodeMenu.nodeId);
              setDrawerKey((k) => k + 1);
              setNodeMenu(null);
            }}
            onOpenTab={(tab) => {
              setCreatingComponent(false);
              setDrawerTab(tab);
              setSelectedComponent(nodeMenu.nodeId);
              setDrawerKey((k) => k + 1);
              setNodeMenu(null);
            }}
            onDelete={
              can("components.delete")
                ? () => {
                    const targetId = nodeMenu.nodeId;
                    const isStagedNew = !liveComponentNames.has(targetId);
                    if (canWriteChangesets && envName) {
                      stageChange.mutate(
                        {
                          project,
                          env: envName,
                          kind: "component",
                          name: targetId,
                          operation: "delete",
                        },
                        {
                          onSuccess: () =>
                            toast.success(
                              isStagedNew
                                ? `Discarded ${targetId}`
                                : `Staged deletion of ${targetId}`,
                            ),
                          onError: (err) =>
                            toast.error(
                              err instanceof Error
                                ? err.message
                                : "Failed to stage deletion",
                            ),
                        },
                      );
                      if (selectedComponent === targetId && isStagedNew) {
                        setSelectedComponent(null);
                      }
                    } else {
                      removeComponent.mutate({
                        project,
                        component: targetId,
                      });
                      if (selectedComponent === targetId)
                        setSelectedComponent(null);
                    }
                    setNodeMenu(null);
                  }
                : undefined
            }
          />
        </Suspense>
      )}
    </div>
  );
}
