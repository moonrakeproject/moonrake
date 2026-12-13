import { useQuery } from "@tanstack/react-query";
import { type ReactNode, useEffect } from "react";
import { Navigate, useLocation, useNavigate } from "react-router";
import { Spinner } from "@moonrake/ui";
import * as api from "@/lib/api";
import { setUnauthorizedHandler } from "@/lib/api/client";
import { queryClient } from "@/lib/reactquery";

/** A path on this site to return to after login, else "/". */
export function safeRedirect(target: string | null): string {
  if (!target || !target.startsWith("/") || target.startsWith("//") || target.startsWith("/\\")) {
    return "/";
  }
  return target;
}

function loginPath(pathname: string, search: string): string {
  return `/login?redirect=${encodeURIComponent(pathname + search)}`;
}

/**
 * Renders children only with a valid session. Without one, or once any API
 * call reports the session expired, it goes to the login page and comes back
 * afterwards.
 */
export function RequireAuth({ children }: { children: ReactNode }) {
  const navigate = useNavigate();
  const location = useLocation();
  const me = useQuery(api.auth.me());

  useEffect(() => {
    setUnauthorizedHandler(() => {
      queryClient.clear();
      navigate(loginPath(window.location.pathname, window.location.search), { replace: true });
    });
  }, [navigate]);

  if (me.isPending) {
    return (
      <div className="flex h-svh items-center justify-center">
        <Spinner />
      </div>
    );
  }
  if (me.isError) {
    return <Navigate to={loginPath(location.pathname, location.search)} replace />;
  }
  return children;
}

export function useMe() {
  return useQuery(api.auth.me()).data;
}

const EMPTY_FEATURES: Readonly<Record<string, boolean>> = {};

/** Server-advertised extension feature flags returned on GET /api/auth/me. */
export function useFeatures(): Readonly<Record<string, boolean>> {
  return useMe()?.features ?? EMPTY_FEATURES;
}

/** Whether a named server extension feature flag is currently active. */
export function useFeature(name: string): boolean {
  return useFeatures()[name] === true;
}

/** Whether the current user may do a global action, such as creating projects. */
export function useGlobalCan(): (capability: api.GlobalCapability) => boolean {
  const me = useMe();
  return (capability) => me?.capabilities[capability] === true;
}

export interface CanChecker {
  (capability: api.ProjectCapability): boolean;
  canAction: (plugin: string, action: string) => boolean;
  actions: Readonly<Record<string, boolean>>;
}

/**
 * Whether the current user may do an action in a project, and in env when
 * given. False while loading, so actions appear once allowed.
 */
export function useCan(project: string, env?: string): CanChecker {
  const { data } = useQuery({
    ...api.capabilities.project(project, env),
    enabled: !!project,
  });
  const check = (capability: api.ProjectCapability) =>
    data?.[capability] === true;
  const actions: Readonly<Record<string, boolean>> = data?.actions ?? {};
  const canAction = (plugin: string, action: string) =>
    actions[`${plugin}.${action}`] === true;
  return Object.assign(check, { canAction, actions });
}
