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
import {
  BookOpen,
  Cube,
  GearSix,
  Graph,
  Key,
  LockKey,
  Package,
  PuzzlePiece,
  ShieldCheck,
  SidebarSimple,
} from "@phosphor-icons/react";
import type * as React from "react";
import { useEffect } from "react";
import { useLocation, useParams } from "react-router";
import { extensionHelpers, useExtensions } from "@/extensions";
import { useFeatures, useGlobalCan } from "@/lib/auth";
import { cn } from "@/lib/utils";

function navButtonClass(active: boolean): string {
  const base =
    "relative h-8 gap-2.5 rounded-[3px] px-1.5 text-[13px] tracking-[-0.005em] transition-colors duration-150";
  if (!active) {
    return cn(
      base,
      "font-normal text-muted-foreground hover:bg-black/[0.035] hover:text-foreground dark:hover:bg-white/[0.045]",
      "[&_svg]:text-muted-foreground/70 hover:[&_svg]:text-foreground",
    );
  }
  return cn(
    base,
    "rounded-l-none rounded-r-[3px] group-data-[collapsible=icon]:rounded-[4px]",
    "data-active:bg-black/[0.035] font-medium text-foreground hover:bg-black/[0.05]",
    "dark:data-active:bg-white/[0.045] dark:hover:bg-white/[0.06]",
    "before:absolute before:inset-y-1.5 before:left-0 before:w-[2px] before:bg-[#c4411e] dark:before:bg-[#e5623e] group-data-[collapsible=icon]:before:hidden",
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
  const features = useFeatures();
  const extensions = useExtensions();

  useEffect(() => {
    if (pathname) {
      setOpenMobile(false);
    }
  }, [pathname, setOpenMobile]);

  const base = `/projects/${project}`;
  const envBase = env ? `${base}/environments/${env}` : base;

  const sidebarCtx = { pathname, project, env, canGlobal, features };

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
        ...extensionHelpers
          .collectSidebarItems(extensions, "project", sidebarCtx)
          .map((item) => ({
            title: item.title,
            url: item.url,
            active: item.isActive
              ? item.isActive(pathname)
              : pathname === item.url,
            icon: item.icon,
          })),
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
    ...(canGlobal("secretStores.list")
      ? [
          {
            title: "Secrets",
            url: "/secrets",
            active: pathname === "/secrets",
            icon: <LockKey weight="regular" />,
          },
        ]
      : []),
    ...(canGlobal("plugins.list")
      ? [
          {
            title: "Plugins",
            url: "/plugins",
            active: pathname === "/plugins" || pathname.startsWith("/plugins/"),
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
    ...extensionHelpers
      .collectSidebarItems(extensions, "manage", sidebarCtx)
      .map((item) => ({
        title: item.title,
        url: item.url,
        active: item.isActive ? item.isActive(pathname) : pathname === item.url,
        icon: item.icon,
      })),
  ];

  const projectsActive = pathname === "/" || pathname === "/projects";
  const projectSettingsActive = pathname === `${base}/settings`;

  return (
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
                    className={navButtonClass(item.active)}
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
                  className={navButtonClass(projectsActive)}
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
                    className={navButtonClass(item.active)}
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
                className={navButtonClass(projectSettingsActive)}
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
                className={navButtonClass(false)}
              >
                <BookOpen weight="regular" />
                <span>Docs</span>
              </SidebarMenuButton>
            </SidebarMenuItem>
            <SidebarMenuItem className="hidden md:block">
              <SidebarMenuButton
                tooltip={
                  open ? "Collapse sidebar (Ctrl+B)" : "Expand sidebar (Ctrl+B)"
                }
                onPress={toggleSidebar}
                className={navButtonClass(false)}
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
  );
}
