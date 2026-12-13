import * as React from "react";
import { Link, Outlet, useParams } from "react-router";
import { ChangesetBar } from "@/components/changeset";
import {
  LayoutBannerProvider,
  LayoutBannerSlot,
} from "@/components/layout-banner";
import {
  EnvironmentSwitcher,
  useActiveEnvironment,
} from "@/components/project/env-switcher";
import { ProjectSwitcher } from "@/components/project/switcher";
import { AppSidebar } from "@/components/sidebar/app";
import { UserMenu } from "@/components/user-menu";
import {
  SidebarInset,
  SidebarProvider,
  SidebarTrigger,
  useSidebar,
} from "@moonrake/ui";

const HeaderActionsContext = React.createContext<HTMLElement | null>(null);

export function useHeaderActions() {
  return React.useContext(HeaderActionsContext);
}

function LayoutHeader({
  actionsRef,
}: {
  actionsRef: (el: HTMLElement | null) => void;
}) {
  const { project } = useParams();
  const { open, isMobile } = useSidebar();

  return (
    <header className="relative z-20 flex h-12 shrink-0 items-center bg-sidebar">
      <SidebarTrigger className="ml-2 shrink-0 md:hidden" />
      <Link
        to="/"
        aria-label="Moonrake"
        className="flex items-center shrink-0 overflow-hidden pl-2 pr-2 md:pl-0 md:pr-0 md:transition-[width] md:duration-200 md:ease-linear"
        style={
          isMobile
            ? undefined
            : {
                width: open
                  ? "var(--sidebar-width)"
                  : "var(--sidebar-width-icon)",
              }
        }
      >
        <div className="flex items-center justify-center shrink-0 md:w-[var(--sidebar-width-icon)] w-auto">
          <div
            className="h-5 bg-foreground shrink-0"
            style={{
              aspectRatio: "1/1",
              maskImage: "url(/logo.svg)",
              maskSize: "contain",
              maskRepeat: "no-repeat",
              maskPosition: "center",
              WebkitMaskImage: "url(/logo.svg)",
              WebkitMaskSize: "contain",
              WebkitMaskRepeat: "no-repeat",
              WebkitMaskPosition: "center",
            }}
          />
        </div>
        <span
          className="ml-2 md:-ml-1.5 text-[17.5px] font-medium whitespace-nowrap md:transition-opacity md:duration-200"
          style={{
            fontFamily: "'Newsreader', Georgia, serif",
            letterSpacing: "-0.025em",
            lineHeight: 1,
            transform: "translateY(0.5px)",
            ...(isMobile ? {} : { opacity: open ? 1 : 0 }),
          }}
        >
          Moonrake
        </span>
      </Link>
      <div className="flex flex-1 min-w-0 items-center gap-1.5 pl-0.5">
        {project && <ProjectSwitcher />}
        {project && <EnvironmentSwitcher />}
      </div>
      <div ref={actionsRef} className="flex items-center gap-1 shrink-0" />
      <div className="flex items-center pl-1 pr-3 shrink-0">
        <UserMenu />
      </div>
    </header>
  );
}

function readProjectSidebarOpen() {
  const saved = localStorage.getItem("moonrake-sidebar-open");
  return saved !== null ? saved === "true" : false;
}

function LayoutSidebarProvider({
  children,
  inProject,
}: {
  children: React.ReactNode;
  inProject: boolean;
}) {
  const [open, setOpen] = React.useState(() =>
    inProject ? readProjectSidebarOpen() : true,
  );

  const prevInProject = React.useRef(inProject);
  React.useEffect(() => {
    if (prevInProject.current === inProject) return;
    prevInProject.current = inProject;
    setOpen(inProject ? readProjectSidebarOpen() : true);
  }, [inProject]);

  const handleOpenChange = React.useCallback(
    (value: boolean) => {
      setOpen(value);
      if (inProject) localStorage.setItem("moonrake-sidebar-open", String(value));
    },
    [inProject],
  );

  return (
    <SidebarProvider
      open={open}
      onOpenChange={handleOpenChange}
      className="h-svh !min-h-0 flex-col bg-sidebar"
    >
      {children}
    </SidebarProvider>
  );
}

export default function Layout() {
  const { project, env: envParam } = useParams();
  const inProject = !!project;
  const { environments } = useActiveEnvironment(project ?? "");
  const activeEnv = envParam ?? environments[0]?.name;
  const [headerActions, setHeaderActions] = React.useState<HTMLElement | null>(
    null,
  );

  return (
    <HeaderActionsContext.Provider value={headerActions}>
      <LayoutBannerProvider>
        <LayoutSidebarProvider inProject={inProject}>
          <LayoutHeader actionsRef={setHeaderActions} />
          <div className="flex flex-1 min-h-0 bg-sidebar">
            <AppSidebar />
            <SidebarInset className="relative overflow-hidden bg-background shadow-[inset_1px_1px_4px_rgba(14,22,23,0.03)] dark:shadow-[inset_1px_1px_6px_rgba(0,0,0,0.35)] md:rounded-tl-[10px] md:border-t md:border-l md:border-border">
              <LayoutBannerSlot />
              {project && activeEnv && (
                <ChangesetBar project={project} env={activeEnv} />
              )}
              <div className="flex-1 min-h-0">
                <Outlet />
              </div>
            </SidebarInset>
          </div>
        </LayoutSidebarProvider>
      </LayoutBannerProvider>
    </HeaderActionsContext.Provider>
  );
}
