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
import {
  envLabel,
  useActiveEnvironment,
} from "@/components/project/env-switcher";
import {
  phaseToState,
  ServiceNode,
  type ServiceNodeData,
} from "@/components/service/node";
import { useHeaderActions } from "@/components/layout";
import { Button, Spinner, Tooltip, TooltipTrigger } from "@moonrake/ui";
import * as api from "@/lib/api";
import { useCan } from "@/lib/auth";
import { useEnvStatusStream } from "@/lib/api/status-stream";

const ServiceDrawer = lazy(() =>
  import("@/components/service/drawer").then((m) => ({
    default: m.ServiceDrawer,
  })),
);
const NodeContextMenu = lazy(() =>
  import("@/components/service/node-menu").then((m) => ({
    default: m.NodeContextMenu,
  })),
);

const nodeTypes = { service: ServiceNode };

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

export default function Services() {
  return (
    <ReactFlowProvider>
      <ServicesCanvas />
    </ReactFlowProvider>
  );
}

function ServicesCanvas() {
  const { project = "" } = useParams();
  const { active: activeEnv, environments } = useActiveEnvironment(project);
  const envName = activeEnv?.name ?? "";
  const promoteSource = environments.find((e) => e.name !== envName) ?? null;
  const can = useCan(project, envName);

  const [selectedService, setSelectedService] = useState<string | null>(null);
  const [creatingService, setCreatingService] = useState(false);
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

  const servicesQuery = useQuery({
    ...api.services.list(project),
    enabled: !!project,
  });
  const instancesQuery = useQuery({
    ...api.instances.list(project, envName),
    enabled: !!project && !!envName,
  });

  useEnvStatusStream(project, envName);

  const services = useMemo(
    () => servicesQuery.data ?? [],
    [servicesQuery.data],
  );
  const instancesByName = useMemo(() => {
    const map = new Map<string, api.ServiceInstance>();
    for (const si of instancesQuery.data ?? []) {
      map.set(si.name, si);
    }
    return map;
  }, [instancesQuery.data]);

  const { edges, connectedSources, connectedTargets } = useMemo(() => {
    const seen = new Set<string>();
    const out: Edge[] = [];
    const sources = new Set<string>();
    const targets = new Set<string>();
    for (const svc of services) {
      const si = instancesByName.get(svc.name);
      const envList = [...(svc.spec.env ?? []), ...(si?.spec.env ?? [])];
      for (const item of envList) {
        const target = item.valueFrom?.serviceRef?.name;
        if (!target || target === svc.name) continue;
        const key = `${svc.name}->${target}`;
        if (seen.has(key)) continue;
        seen.add(key);
        sources.add(svc.name);
        targets.add(target);
        out.push({
          id: key,
          source: svc.name,
          target,
          type: "default",
          style: {
            stroke: "color-mix(in oklch, var(--foreground), transparent 78%)",
            strokeWidth: 1.4,
          },
        });
      }
    }
    return { edges: out, connectedSources: sources, connectedTargets: targets };
  }, [services, instancesByName]);

  const updateService = useMutation(api.services.update);
  const removeService = useMutation(api.services.remove);
  const redeployInstance = useMutation(api.instances.redeploy);
  const promoteInstance = useMutation(api.instances.promote);
  const [deployingAll, setDeployingAll] = useState(false);
  const [promotingAll, setPromotingAll] = useState(false);

  const handlePromoteAll = useCallback(async () => {
    if (!project || !envName || !promoteSource || services.length === 0 || promotingAll) return;
    setPromotingAll(true);
    try {
      await Promise.all(
        services.map((svc) =>
          promoteInstance.mutateAsync({
            project,
            env: envName,
            service: svc.name,
            fromEnvironment: promoteSource.name,
          }),
        ),
      );
      toast.success(
        `Promoted ${services.length} ${services.length === 1 ? "service" : "services"} from ${envLabel(promoteSource)}`,
      );
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Promote failed");
    } finally {
      setPromotingAll(false);
    }
  }, [project, envName, promoteSource, services, promotingAll, promoteInstance]);

  const handleDeployAll = useCallback(async () => {
    if (!project || !envName || services.length === 0 || deployingAll) return;
    setDeployingAll(true);
    try {
      await Promise.all(
        services.map((svc) =>
          redeployInstance.mutateAsync({
            project,
            env: envName,
            service: svc.name,
          }),
        ),
      );
      toast.success(
        `Deploy requested for ${services.length} ${services.length === 1 ? "service" : "services"}`,
      );
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Deploy failed");
    } finally {
      setDeployingAll(false);
    }
  }, [project, envName, services, deployingAll, redeployInstance]);

  const [nodes, setNodes, onNodesChange] = useNodesState<Node>([]);

  const openService = useCallback((serviceId: string, tab?: string) => {
    setNodeMenu(null);
    setCreatingService(false);
    setDrawerTab(tab);
    setSelectedService(serviceId);
    setDrawerKey((k) => k + 1);
  }, []);

  useEffect(() => {
    setNodes((current) => {
      const byId = new Map(current.map((n) => [n.id, n] as const));
      return services.map((svc, idx) => {
        const si = instancesByName.get(svc.name);
        const readyCond = si?.status.conditions?.find((c) => c.type === "Ready");
        const message =
          readyCond && readyCond.status !== "True" ? readyCond.message : undefined;
        const data: ServiceNodeData = {
          label: svc.spec.displayName || svc.name,
          image:
            si?.status.image ||
            `${svc.spec.source.config.image}:${svc.spec.source.config.tag || "latest"}`,
          repo: svc.spec.source.config.repo,
          status: {
            state: phaseToState(si?.status.phase),
            message,
          },
          deployedAt: si?.status.lastDeployedAt,
          readyReplicas: si?.status.readyReplicas,
          replicas: si?.spec.replicas ?? svc.spec.replicas,
          publicUrl: si?.status.url,
          selected: selectedService === svc.name,
          hasTarget: connectedTargets.has(svc.name),
          hasSource: connectedSources.has(svc.name),
          onActivate: () => openService(svc.name),
        };
        const existing = byId.get(svc.name);
        return {
          id: svc.name,
          position: existing?.position ??
            svc.position ?? { x: (idx % 3) * 280, y: Math.floor(idx / 3) * 140 },
          type: "service",
          data,
        };
      });
    });
  }, [
    services,
    instancesByName,
    selectedService,
    connectedSources,
    connectedTargets,
    setNodes,
    openService,
  ]);

  const { fitView, zoomIn, zoomOut } = useReactFlow();

  const canUpdateService = can("services.update");

  const onAutoLayout = useCallback(async () => {
    const laid = await autoLayout(nodes, edges);
    setNodes(laid);
    if (canUpdateService) {
      for (const node of laid) {
        updateService.mutate({
          project,
          service: node.id,
          position: { x: node.position.x, y: node.position.y },
        });
      }
    }
    requestAnimationFrame(() =>
      fitView({ padding: 0.3, maxZoom: 1, duration: 300 }),
    );
  }, [nodes, edges, setNodes, canUpdateService, updateService, fitView, project]);

  const onNodeDragStop = useCallback(
    (_: MouseEvent | TouchEvent, node: Node) => {
      if (!canUpdateService) return;
      updateService.mutate({
        project,
        service: node.id,
        position: { x: node.position.x, y: node.position.y },
      });
    },
    [canUpdateService, updateService, project],
  );

  const openCreate = () => {
    setSelectedService(null);
    setCreatingService(true);
    setCreatePosition(null);
    setDrawerKey((k) => k + 1);
  };

  const isEmpty = servicesQuery.isSuccess && services.length === 0;
  const headerActionsEl = useHeaderActions();

  return (
    <div
      className="relative h-full w-full bg-background"
      data-testid="service.canvas"
    >
      <ReactFlow
        nodes={nodes}
        edges={edges}
        nodeTypes={nodeTypes}
        onNodesChange={onNodesChange}
        onNodeDragStart={() => setNodeMenu(null)}
        onNodeDragStop={onNodeDragStop}
        onPaneClick={() => setNodeMenu(null)}
        onNodeClick={(_, node) => openService(node.id)}
        onNodeContextMenu={(e, node) => {
          e.preventDefault();
          setNodeMenu({ x: e.clientX, y: e.clientY, nodeId: node.id });
        }}
        fitView
        fitViewOptions={{ padding: 0.24, maxZoom: 1 }}
        zoomOnScroll
        panOnScroll
        nodesDraggable={canUpdateService}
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

      {servicesQuery.isLoading && (
        <div className="pointer-events-none absolute inset-0 flex items-center justify-center gap-2 text-xs text-muted-foreground">
          <Spinner className="size-3.5" />
          <span>Loading services...</span>
        </div>
      )}

      {isEmpty && !creatingService && (
        <div className="pointer-events-none absolute inset-0 flex flex-col items-center justify-center gap-3 px-4">
          <div className="flex size-11 items-center justify-center rounded-xl border bg-background/80 shadow-xs backdrop-blur-xs">
            <Graph className="size-5 text-muted-foreground" weight="regular" />
          </div>
          <div className="text-center space-y-1">
            <p className="text-sm font-medium">No services yet</p>
            <p className="text-xs text-muted-foreground">
              {can("services.create")
                ? "Deploy a container service to get started in this project."
                : "Nothing is deployed in this project yet."}
            </p>
          </div>
          {can("services.create") && (
            <Button
              size="sm"
              className="pointer-events-auto gap-1.5"
              onPress={openCreate}
              data-testid="service.canvas.add"
            >
              <Plus className="size-3.5" weight="regular" />
              Add service
            </Button>
          )}
        </div>
      )}

      {servicesQuery.isSuccess && !isEmpty && (
        <>
          {headerActionsEl &&
            createPortal(
              <>
                {can("services.create") && (
                <button
                  type="button"
                  onClick={openCreate}
                  aria-label="Add service"
                  data-testid="service.canvas.add"
                  className="inline-flex h-7 cursor-pointer items-center gap-1 rounded-[5px] px-2 text-[12px] font-medium text-muted-foreground hover:bg-black/[0.045] hover:text-foreground transition-colors dark:hover:bg-white/[0.06]"
                >
                  <Plus className="size-3.5" weight="regular" />
                  <span>New</span>
                </button>
                )}
                {promoteSource && can("instances.deploy") && (
                  <button
                    type="button"
                    disabled={promotingAll}
                    onClick={handlePromoteAll}
                    data-testid="service.canvas.promote"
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
                {can("instances.deploy") && (
                <button
                  type="button"
                  disabled={deployingAll}
                  onClick={handleDeployAll}
                  data-testid="service.canvas.deploy"
                  className="ml-1 inline-flex h-7 cursor-pointer items-center gap-1.5 rounded-[6px] bg-primary px-3 text-[12px] font-medium text-primary-foreground shadow-[0_1px_2px_rgba(18,107,110,0.2)] hover:bg-primary/90 transition-colors disabled:opacity-50"
                >
                  {deployingAll && <CircleNotch className="size-3 animate-spin" />}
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
                onClick={() => fitView({ padding: 0.24, maxZoom: 1, duration: 220 })}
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
                data-testid="service.canvas.layout"
              >
                <SquaresFour className="size-3" weight="regular" />
              </button>
              <Tooltip placement="top">Auto layout</Tooltip>
            </TooltipTrigger>
          </div>
        </>
      )}

      <AnimatePresence>
        {(selectedService || creatingService) && (
          <Suspense fallback={null}>
            <ServiceDrawer
              key={drawerKey}
              project={project}
              env={envName}
              serviceName={selectedService}
              creating={creatingService}
              createPosition={createPosition ?? undefined}
              initialTab={drawerTab}
              onClose={() => {
                setSelectedService(null);
                setCreatingService(false);
                setCreatePosition(null);
                setDrawerTab(undefined);
              }}
              onCreated={() => {
                setSelectedService(null);
                setCreatingService(false);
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
              setCreatingService(false);
              setDrawerTab(undefined);
              setSelectedService(nodeMenu.nodeId);
              setDrawerKey((k) => k + 1);
              setNodeMenu(null);
            }}
            onOpenTab={(tab) => {
              setCreatingService(false);
              setDrawerTab(tab);
              setSelectedService(nodeMenu.nodeId);
              setDrawerKey((k) => k + 1);
              setNodeMenu(null);
            }}
            onDelete={
              can("services.delete")
                ? () => {
                    removeService.mutate({ project, service: nodeMenu.nodeId });
                    if (selectedService === nodeMenu.nodeId) setSelectedService(null);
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
