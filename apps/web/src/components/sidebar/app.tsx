import {
  Cube,
  GearSix,
  Graph,
  Key,
  Package,
  PuzzlePiece,
  ShieldCheck,
} from "@phosphor-icons/react";
import { useEffect } from "react";
import type * as React from "react";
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

export function AppSidebar({
  className,
  ...props
}: React.ComponentProps<typeof Sidebar>) {
  const { project, env } = useParams();
  const { pathname } = useLocation();
  const { setOpenMobile } = useSidebar();
  const canGlobal = useGlobalCan();

  useEffect(() => {
    setOpenMobile(false);
  }, [pathname, setOpenMobile]);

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
      <SidebarContent className="pt-0">
        {project && projectNavItems.length > 0 && (
          <SidebarGroup className="px-2 py-0">
            <SidebarMenu className="gap-1">
              {projectNavItems.map((item) => (
                <SidebarMenuItem key={item.title}>
                  <SidebarMenuButton
                    tooltip={item.title}
                    href={item.url}
                    isActive={item.active}
                    className={
                      item.active
                        ? "shadow-[0_1px_2px_rgba(18,19,22,0.07),0_0_0_1px_rgba(18,19,22,0.05)] dark:shadow-[0_0_0_1px_rgba(255,255,255,0.08)]"
                        : "text-muted-foreground hover:text-foreground"
                    }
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
          <SidebarGroup className="px-1.5 py-1">
            <SidebarMenu>
              <SidebarMenuItem>
                <SidebarMenuButton
                  tooltip="Projects"
                  href="/projects"
                  isActive={pathname === "/" || pathname === "/projects"}
                >
                  <Cube weight="regular" />
                  <span>Projects</span>
                </SidebarMenuButton>
              </SidebarMenuItem>
            </SidebarMenu>
          </SidebarGroup>
        )}
        {!project && manageNavItems.length > 0 && (
          <SidebarGroup className="px-1.5 py-1">
            <SidebarGroupLabel>Manage</SidebarGroupLabel>
            <SidebarMenu>
              {manageNavItems.map((item) => (
                <SidebarMenuItem key={item.title}>
                  <SidebarMenuButton
                    tooltip={item.title}
                    href={item.url}
                    isActive={item.active}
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
      {project && (
        <SidebarFooter className="px-2 pb-2">
          <SidebarMenu>
            <SidebarMenuItem>
              <SidebarMenuButton
                tooltip="Settings"
                href={`${base}/settings`}
                isActive={pathname === `${base}/settings`}
              >
                <GearSix weight="regular" />
                <span>Settings</span>
              </SidebarMenuButton>
            </SidebarMenuItem>
          </SidebarMenu>
        </SidebarFooter>
      )}
      <SidebarRail />
    </Sidebar>
  );
}
