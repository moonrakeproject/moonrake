import {
  BookOpen,
  Cube,
  GearSix,
  Graph,
  Key,
  Package,
  PuzzlePiece,
  ShieldCheck,
  SidebarSimple,
} from "@phosphor-icons/react";
import { useEffect, useState } from "react";
import type * as React from "react";
import { createPortal } from "react-dom";
import { useLocation, useParams } from "react-router";
import {
  Sidebar,
  SidebarContent,
  SidebarFooter,
  SidebarGroup,
  SidebarGroupLabel,
  SidebarMenu,
  SidebarMenuButton,
  SidebarMenuItem,
  SidebarRail,
  useSidebar,
} from "@moonrake/ui";
import { useGlobalCan } from "@/lib/auth";
import { cn } from "@/lib/utils";

type SidebarActiveVariant = "pure" | "tick" | "quiet";

const ACTIVE_VARIANTS: readonly { id: SidebarActiveVariant; label: string }[] = [
  { id: "pure", label: "1 · Pure" },
  { id: "tick", label: "2 · Tick" },
  { id: "quiet", label: "3 · Quiet" },
];

const VARIANT_STORAGE_KEY = "moonrake-sidebar-variant-preview";

function readInitialVariant(): SidebarActiveVariant {
  const saved = localStorage.getItem(VARIANT_STORAGE_KEY);
  if (saved === "pure" || saved === "tick" || saved === "quiet") {
    return saved;
  }
  return "pure";
}

function navButtonClass(active: boolean, variant: SidebarActiveVariant): string {
  const radius = variant === "tick" ? "rounded-[3px]" : "rounded-[4px]";
  const base = cn(
    "relative h-8 gap-2.5 px-1.5 text-[13px] tracking-[-0.005em] transition-colors duration-150",
    radius,
  );
  if (!active) {
    return cn(
      base,
      "font-normal text-muted-foreground hover:bg-black/[0.035] hover:text-foreground dark:hover:bg-white/[0.045]",
      "[&_svg]:text-muted-foreground/70 hover:[&_svg]:text-foreground",
    );
  }
  if (variant === "pure") {
    return cn(
      base,
      "data-active:bg-transparent font-medium text-foreground hover:bg-black/[0.035] dark:hover:bg-white/[0.045]",
      "[&_svg]:text-[#c4411e] dark:[&_svg]:text-[#e5623e]",
    );
  }
  if (variant === "tick") {
    return cn(
      base,
      "rounded-l-none rounded-r-[3px] group-data-[collapsible=icon]:rounded-[4px]",
      "data-active:bg-black/[0.035] font-medium text-foreground hover:bg-black/[0.05]",
      "dark:data-active:bg-white/[0.045] dark:hover:bg-white/[0.06]",
      "before:absolute before:inset-y-1.5 before:left-0 before:w-[2px] before:bg-[#c4411e] dark:before:bg-[#e5623e] group-data-[collapsible=icon]:before:hidden",
      "[&_svg]:text-[#c4411e] dark:[&_svg]:text-[#e5623e]",
    );
  }
  return cn(
    base,
    "data-active:bg-black/[0.04] font-medium text-foreground hover:bg-black/[0.055]",
    "dark:data-active:bg-white/[0.055] dark:hover:bg-white/[0.07]",
    "[&_svg]:text-[#c4411e] dark:[&_svg]:text-[#e5623e]",
  );
}

export function AppSidebar({
  className,
  ...props
}: React.ComponentProps<typeof Sidebar>) {
  const { project, env } = useParams();
  const { pathname } = useLocation();
  const { setOpenMobile, open, toggleSidebar } = useSidebar();
  const canGlobal = useGlobalCan();
  const [variant, setVariant] = useState<SidebarActiveVariant>(readInitialVariant);

  useEffect(() => {
    setOpenMobile(false);
  }, [pathname, setOpenMobile]);

  const selectVariant = (next: SidebarActiveVariant) => {
    setVariant(next);
    localStorage.setItem(VARIANT_STORAGE_KEY, next);
  };

  const base = `/projects/${project}`;
  const envBase = env ? `${base}/environments/${env}` : base;

  const projectNavItems = project
    ? [
        {
          title: "Components",
          url: `${envBase}/components`,
          active: pathname === `${envBase}/components`,
          icon: <Graph weight="regular" />,
        },
        {
          title: "Variables",
          url: `${envBase}/variables`,
          active: pathname === `${envBase}/variables`,
          icon: <Key weight="regular" />,
        },
      ]
    : [];

  const manageNavItems = [
    ...(canGlobal("registries.manage")
      ? [
          {
            title: "Registries",
            url: "/registries",
            active: pathname === "/registries",
            icon: <Package weight="regular" />,
          },
        ]
      : []),
    ...(canGlobal("plugins.list")
      ? [
          {
            title: "Plugins",
            url: "/plugins",
            active: pathname === "/plugins",
            icon: <PuzzlePiece weight="regular" />,
          },
        ]
      : []),
    ...(canGlobal("admin.access.read")
      ? [
          {
            title: "Access",
            url: "/admin/access",
            active: pathname === "/admin/access",
            icon: <ShieldCheck weight="regular" />,
          },
        ]
      : []),
    ...(canGlobal("admin.settings.read")
      ? [
          {
            title: "Settings",
            url: "/admin/settings",
            active: pathname === "/admin/settings",
            icon: <GearSix weight="regular" />,
          },
        ]
      : []),
  ];

  const projectsActive = pathname === "/" || pathname === "/projects";
  const projectSettingsActive = pathname === `${base}/settings`;

  return (
    <>
      <Sidebar
        variant="sidebar"
        collapsible="icon"
        className={cn(
          "top-12 h-[calc(100svh-3rem)] border-r-0! [&_[data-sidebar=sidebar]]:bg-sidebar",
          className,
        )}
        {...props}
      >
        <SidebarContent className="pt-2">
          {project && projectNavItems.length > 0 && (
            <SidebarGroup className="px-2.5 py-0 group-data-[collapsible=icon]:px-2">
              <SidebarMenu className="gap-0.5">
                {projectNavItems.map((item) => (
                  <SidebarMenuItem key={item.title}>
                    <SidebarMenuButton
                      tooltip={item.title}
                      href={item.url}
                      isActive={item.active}
                      className={navButtonClass(item.active, variant)}
                    >
                      {item.icon}
                      <span>{item.title}</span>
                    </SidebarMenuButton>
                  </SidebarMenuItem>
                ))}
              </SidebarMenu>
            </SidebarGroup>
          )}

          {!project && (
            <SidebarGroup className="px-2.5 py-0 group-data-[collapsible=icon]:px-2">
              <SidebarMenu className="gap-0.5">
                <SidebarMenuItem>
                  <SidebarMenuButton
                    tooltip="Projects"
                    href="/projects"
                    isActive={projectsActive}
                    className={navButtonClass(projectsActive, variant)}
                  >
                    <Cube weight="regular" />
                    <span>Projects</span>
                  </SidebarMenuButton>
                </SidebarMenuItem>
              </SidebarMenu>
            </SidebarGroup>
          )}
          {!project && manageNavItems.length > 0 && (
            <SidebarGroup className="mt-3 px-2.5 py-0 group-data-[collapsible=icon]:mt-2 group-data-[collapsible=icon]:px-2">
              <SidebarGroupLabel className="mb-1 h-6 px-1.5 font-mono text-[10.5px] font-medium uppercase tracking-[0.08em] text-muted-foreground/65 group-data-[collapsible=icon]:-mt-6 group-data-[collapsible=icon]:mb-0">
                Manage
              </SidebarGroupLabel>
              <SidebarMenu className="gap-0.5">
                {manageNavItems.map((item) => (
                  <SidebarMenuItem key={item.title}>
                    <SidebarMenuButton
                      tooltip={item.title}
                      href={item.url}
                      isActive={item.active}
                      className={navButtonClass(item.active, variant)}
                    >
                      {item.icon}
                      <span>{item.title}</span>
                    </SidebarMenuButton>
                  </SidebarMenuItem>
                ))}
              </SidebarMenu>
            </SidebarGroup>
          )}
        </SidebarContent>

        <SidebarFooter className="gap-0.5 px-2.5 pb-2.5 pt-2 group-data-[collapsible=icon]:px-2">
          {project && (
            <SidebarMenu className="gap-0.5">
              <SidebarMenuItem>
                <SidebarMenuButton
                  tooltip="Settings"
                  href={`${base}/settings`}
                  isActive={projectSettingsActive}
                  className={navButtonClass(projectSettingsActive, variant)}
                >
                  <GearSix weight="regular" />
                  <span>Settings</span>
                </SidebarMenuButton>
              </SidebarMenuItem>
            </SidebarMenu>
          )}
          <div className="mt-1 border-t border-sidebar-border/80 pt-2">
            <SidebarMenu className="gap-0.5">
              <SidebarMenuItem>
                <SidebarMenuButton
                  tooltip="Documentation"
                  href="https://moonrake.io/docs/"
                  target="_blank"
                  rel="noreferrer"
                  className={navButtonClass(false, variant)}
                >
                  <BookOpen weight="regular" />
                  <span>Docs</span>
                </SidebarMenuButton>
              </SidebarMenuItem>
              <SidebarMenuItem className="hidden md:block">
                <SidebarMenuButton
                  tooltip={open ? "Collapse sidebar (Ctrl+B)" : "Expand sidebar (Ctrl+B)"}
                  onPress={toggleSidebar}
                  className={navButtonClass(false, variant)}
                >
                  <SidebarSimple weight="regular" />
                  <span>Collapse</span>
                </SidebarMenuButton>
              </SidebarMenuItem>
            </SidebarMenu>
          </div>
        </SidebarFooter>
        <SidebarRail />
      </Sidebar>

      {typeof document !== "undefined" &&
        createPortal(
          <div
            className="fixed right-4 bottom-4 z-50 flex items-center gap-1 rounded-lg border border-border bg-popover/95 p-1 shadow-lg backdrop-blur-md"
            role="group"
            aria-label="Sidebar active style preview"
          >
            <span className="px-2 font-mono text-[10px] uppercase tracking-[0.08em] text-muted-foreground">
              Sidebar
            </span>
            {ACTIVE_VARIANTS.map((opt) => (
              <button
                key={opt.id}
                type="button"
                onClick={() => selectVariant(opt.id)}
                className={cn(
                  "cursor-pointer rounded-md px-2.5 py-1 text-[11.5px] font-medium transition-colors",
                  variant === opt.id
                    ? "bg-[#c4411e] text-white"
                    : "text-muted-foreground hover:bg-accent hover:text-foreground",
                )}
              >
                {opt.label}
              </button>
            ))}
          </div>,
          document.body,
        )}
    </>
  );
}
