import {
  ActionButton,
  Button,
  CopyButton,
  EmptyState,
  ErrorState,
  PageHeader,
  Skeleton,
  Spinner,
  StatusBadge,
} from "@moonrake/ui";
import {
  CheckCircle,
  Flask,
  Key,
  ShieldCheck,
  WarningCircle,
} from "@phosphor-icons/react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { toast } from "sonner";
import * as api from "@/lib/api";
import { useGlobalCan } from "@/lib/auth";
import { cn } from "@/lib/utils";

const SURFACE_CLASS =
  "overflow-hidden rounded-[10px] border border-border bg-card shadow-[0_1px_2px_rgba(14,22,23,0.03)] dark:shadow-[0_2px_10px_-4px_rgba(0,0,0,0.45),inset_0_1px_0_rgba(255,255,255,0.04)]";

function modeLabel(mode: api.KubeAuthMode) {
  return mode === "tokenForwarding" ? "Token Forwarding" : "Impersonation";
}

export default function AdminSettings() {
  const canGlobal = useGlobalCan();
  const canRead = canGlobal("admin.settings.read");
  const canManage = canGlobal("admin.settings.manage");

  const settingsQuery = useQuery({
    ...api.adminSettings.get(),
    enabled: canRead,
  });

  const testMutation = useMutation(api.adminSettings.testKubeAuth);
  const updateMutation = useMutation(api.adminSettings.updateKubeAuth);
  const [testResult, setTestResult] = useState<api.KubeAuthTestResult | null>(
    null,
  );

  if (!canRead) {
    return (
      <ErrorState
        tone="neutral"
        title="Access denied"
        message="You need permission to view cluster settings."
      />
    );
  }

  const settings = settingsQuery.data;
  const testPassed =
    testResult !== null &&
    testResult.ok &&
    testResult.prefixMatch &&
    testResult.isAdmin;

  const runTest = async () => {
    try {
      const result = await testMutation.mutateAsync();
      setTestResult(result);
    } catch (err) {
      const message =
        err instanceof Error ? err.message : "Failed to test OIDC token";
      toast.error(message);
    }
  };

  const switchMode = async (mode: api.KubeAuthMode) => {
    await updateMutation.mutateAsync({ mode });
    setTestResult(null);
    toast.success(`Switched cluster authentication to ${modeLabel(mode)}`);
  };

  return (
    <div className="space-y-8" data-testid="admin-settings-page">
      <PageHeader
        eyebrow="Admin"
        title="Settings"
        description="Configure how Moonrake authenticates requests to the cluster API."
      />

      {settingsQuery.isLoading ? (
        <div className="space-y-8">
          {[0, 1, 2].map((idx) => (
            <div
              key={idx}
              className={cn(
                "grid grid-cols-1 gap-6 lg:grid-cols-[260px_minmax(0,1fr)] lg:gap-12",
                idx > 0 && "border-t border-border pt-8",
              )}
            >
              <div className="space-y-2">
                <Skeleton className="h-3 w-24 rounded" />
                <Skeleton className="h-5 w-44 rounded" />
                <Skeleton className="h-9 w-full rounded" />
              </div>
              <Skeleton className="h-40 w-full rounded-[10px]" />
            </div>
          ))}
        </div>
      ) : settingsQuery.error instanceof api.ApiError &&
        settingsQuery.error.status === 501 ? (
        <EmptyState
          framed
          icon={<ShieldCheck weight="regular" />}
          title="Not supported by this runtime"
          description="Cluster authentication settings apply only to runtimes that support user authentication configuration."
          data-testid="admin-settings-unsupported"
        />
      ) : settingsQuery.isError || !settings ? (
        <ErrorState
          title="Unable to load settings"
          error={settingsQuery.error}
          onRetry={() => {
            void settingsQuery.refetch();
          }}
        />
      ) : (
        <div className="space-y-8">
          {/* Section 1 — Authentication mode */}
          <section className="grid grid-cols-1 gap-6 lg:grid-cols-[260px_minmax(0,1fr)] lg:gap-12">
            <div className="space-y-3">
              <div className="space-y-1.5">
                <div className="font-mono text-[10.5px] font-medium uppercase tracking-[0.09em] text-muted-foreground/80">
                  AUTHENTICATION
                </div>
                <h2 className="text-[15px] font-medium tracking-[-0.015em] text-foreground">
                  Cluster auth mode
                </h2>
                <p className="text-xs leading-relaxed text-muted-foreground">
                  Controls how the Moonrake backend authenticates signed-in
                  users against the cluster API.
                </p>
              </div>
              <div>
                <StatusBadge
                  tone="neutral"
                  dot
                  data-testid="kube-auth-current-mode"
                >
                  {modeLabel(settings.kubeAuthMode)}
                </StatusBadge>
              </div>
            </div>

            <div className="min-w-0 space-y-3">
              <div className={cn(SURFACE_CLASS, "divide-y divide-border")}>
                <div className="flex flex-col gap-3 px-5 py-4 sm:flex-row sm:items-start sm:justify-between">
                  <div className="min-w-0 space-y-1.5">
                    <div className="flex flex-wrap items-center gap-2">
                      <ShieldCheck
                        weight="regular"
                        className="size-4 shrink-0 text-muted-foreground"
                      />
                      <span className="text-[13.5px] font-medium text-foreground">
                        Impersonation
                      </span>
                      {settings.kubeAuthMode === "impersonation" && (
                        <StatusBadge tone="success" size="sm" dot>
                          Active
                        </StatusBadge>
                      )}
                    </div>
                    <p className="text-xs leading-relaxed text-muted-foreground">
                      Moonrake authenticates with its ServiceAccount and
                      impersonates each signed-in user and their groups on
                      cluster API requests.
                    </p>
                  </div>
                  <div className="flex shrink-0 items-center gap-2 sm:flex-col sm:items-end sm:gap-1">
                    <span className="font-mono text-[10.5px] uppercase tracking-[0.06em] text-muted-foreground/75">
                      ServiceAccount
                    </span>
                    <StatusBadge
                      tone={
                        settings.impersonationAvailable ? "success" : "warning"
                      }
                      size="sm"
                      data-testid="impersonation-availability"
                    >
                      {settings.impersonationAvailable
                        ? "Available"
                        : "Unavailable"}
                    </StatusBadge>
                  </div>
                </div>

                <div className="flex flex-col gap-3 px-5 py-4 sm:flex-row sm:items-start sm:justify-between">
                  <div className="min-w-0 space-y-1.5">
                    <div className="flex flex-wrap items-center gap-2">
                      <Key
                        weight="regular"
                        className="size-4 shrink-0 text-muted-foreground"
                      />
                      <span className="text-[13.5px] font-medium text-foreground">
                        OIDC Token Forwarding
                      </span>
                      {settings.kubeAuthMode === "tokenForwarding" && (
                        <StatusBadge tone="success" size="sm" dot>
                          Active
                        </StatusBadge>
                      )}
                    </div>
                    <p className="text-xs leading-relaxed text-muted-foreground">
                      Moonrake forwards the signed-in user&apos;s OIDC Bearer
                      token directly to the cluster API without ServiceAccount
                      impersonation.
                    </p>
                  </div>
                  <div className="flex shrink-0 items-center gap-2 sm:flex-col sm:items-end sm:gap-1">
                    <span className="font-mono text-[10.5px] uppercase tracking-[0.06em] text-muted-foreground/75">
                      OIDC provider
                    </span>
                    <StatusBadge
                      tone={settings.oidcConfigured ? "success" : "neutral"}
                      size="sm"
                    >
                      {settings.oidcConfigured
                        ? "Configured"
                        : "Not configured"}
                    </StatusBadge>
                  </div>
                </div>
              </div>

              <p className="text-xs leading-relaxed text-muted-foreground">
                ServiceAccount impersonation RBAC and OIDC flags are configured
                through your Moonrake Helm values. Run the token check below
                before switching modes.
              </p>
            </div>
          </section>

          {/* Section 2 — OIDC Configuration */}
          <section className="grid grid-cols-1 gap-6 border-t border-border pt-8 lg:grid-cols-[260px_minmax(0,1fr)] lg:gap-12">
            <div className="space-y-1.5">
              <div className="font-mono text-[10.5px] font-medium uppercase tracking-[0.09em] text-muted-foreground/80">
                IDENTITY PROVIDER
              </div>
              <h2 className="text-[15px] font-medium tracking-[-0.015em] text-foreground">
                OIDC configuration
              </h2>
              <p className="text-xs leading-relaxed text-muted-foreground">
                OIDC sign-in claim prefixes configured on Moonrake must match
                the cluster API&apos;s OIDC authentication settings.
              </p>
            </div>

            <div className="min-w-0">
              <dl className={cn(SURFACE_CLASS, "divide-y divide-border")}>
                <div className="flex items-center justify-between gap-4 px-5 py-3.5">
                  <dt className="text-xs text-muted-foreground">Status</dt>
                  <dd>
                    <StatusBadge
                      tone={settings.oidcConfigured ? "success" : "neutral"}
                      size="sm"
                      dot={settings.oidcConfigured}
                      data-testid="oidc-configured-status"
                    >
                      {settings.oidcConfigured
                        ? "Configured"
                        : "Not configured"}
                    </StatusBadge>
                  </dd>
                </div>

                <div className="flex items-center justify-between gap-4 px-5 py-3.5">
                  <dt className="text-xs text-muted-foreground">
                    Username prefix
                  </dt>
                  <dd className="flex min-w-0 items-center gap-1.5">
                    <span
                      className={cn(
                        "truncate font-mono text-[12.5px]",
                        settings.oidcUsernamePrefix
                          ? "text-foreground"
                          : "text-muted-foreground",
                      )}
                      data-testid="oidc-username-prefix"
                    >
                      {settings.oidcUsernamePrefix || "(none)"}
                    </span>
                    {settings.oidcUsernamePrefix && (
                      <CopyButton
                        value={settings.oidcUsernamePrefix}
                        title="Copy username prefix"
                      />
                    )}
                  </dd>
                </div>

                <div className="flex items-center justify-between gap-4 px-5 py-3.5">
                  <dt className="text-xs text-muted-foreground">
                    Groups prefix
                  </dt>
                  <dd className="flex min-w-0 items-center gap-1.5">
                    <span
                      className={cn(
                        "truncate font-mono text-[12.5px]",
                        settings.oidcGroupsPrefix
                          ? "text-foreground"
                          : "text-muted-foreground",
                      )}
                      data-testid="oidc-groups-prefix"
                    >
                      {settings.oidcGroupsPrefix || "(none)"}
                    </span>
                    {settings.oidcGroupsPrefix && (
                      <CopyButton
                        value={settings.oidcGroupsPrefix}
                        title="Copy groups prefix"
                      />
                    )}
                  </dd>
                </div>
              </dl>
            </div>
          </section>

          {/* Section 3 — Diagnostics & Mode Switching */}
          <section className="grid grid-cols-1 gap-6 border-t border-border pt-8 lg:grid-cols-[260px_minmax(0,1fr)] lg:gap-12">
            <div className="space-y-3">
              <div className="space-y-1.5">
                <div className="font-mono text-[10.5px] font-medium uppercase tracking-[0.09em] text-muted-foreground/80">
                  DIAGNOSTICS
                </div>
                <h2 className="text-[15px] font-medium tracking-[-0.015em] text-foreground">
                  Token forwarding check
                </h2>
                <p className="text-xs leading-relaxed text-muted-foreground">
                  Test your current OIDC Bearer token against the cluster API
                  before enabling Token Forwarding to prevent admin lockout.
                </p>
              </div>

              {canManage && (
                <div className="pt-0.5">
                  <Button
                    size="sm"
                    variant="outline"
                    isDisabled={
                      testMutation.isPending || !settings.oidcConfigured
                    }
                    onPress={runTest}
                    data-testid="kube-auth-test-button"
                  >
                    {testMutation.isPending ? (
                      <Spinner className="size-3.5" />
                    ) : (
                      <Flask weight="regular" className="size-3.5" />
                    )}
                    Run check
                  </Button>
                </div>
              )}
            </div>

            <div className="min-w-0">
              {!canManage ? (
                <div className={SURFACE_CLASS}>
                  <p className="px-5 py-4 text-xs leading-relaxed text-muted-foreground">
                    You have read-only access to cluster settings. An
                    administrator can run the OIDC token check and switch
                    authentication modes.
                  </p>
                </div>
              ) : (
                <div className={cn(SURFACE_CLASS, "divide-y divide-border")}>
                  {testResult ? (
                    <div
                      className="divide-y divide-border"
                      data-testid="kube-auth-test-results"
                    >
                      <div
                        role={testResult.ok ? "status" : "alert"}
                        className={cn(
                          "flex items-start gap-2.5 px-5 py-3.5 text-xs",
                          testResult.ok
                            ? "bg-severity-success/10 text-severity-success-text"
                            : "bg-severity-critical/10 text-severity-critical-text",
                        )}
                        data-testid="kube-auth-test-banner"
                      >
                        {testResult.ok ? (
                          <CheckCircle
                            weight="regular"
                            className="mt-0.5 size-4 shrink-0"
                          />
                        ) : (
                          <WarningCircle
                            weight="regular"
                            className="mt-0.5 size-4 shrink-0"
                          />
                        )}
                        <div className="min-w-0 space-y-0.5">
                          <p className="font-medium">
                            {testResult.ok
                              ? "OIDC token verification passed"
                              : "OIDC token verification failed"}
                          </p>
                          {testResult.error && (
                            <p className="leading-relaxed opacity-90 break-words">
                              {testResult.error}
                            </p>
                          )}
                        </div>
                      </div>

                      <dl className="divide-y divide-border text-xs">
                        <div className="flex items-center justify-between gap-4 px-5 py-3">
                          <dt className="text-muted-foreground">
                            Cluster username
                          </dt>
                          <dd
                            className="font-mono text-foreground"
                            data-testid="kube-auth-test-username"
                          >
                            {testResult.clusterUsername || "—"}
                          </dd>
                        </div>
                        <div className="flex items-start justify-between gap-4 px-5 py-3">
                          <dt className="shrink-0 text-muted-foreground">
                            Cluster groups
                          </dt>
                          <dd
                            className="text-right font-mono text-foreground break-all"
                            data-testid="kube-auth-test-groups"
                          >
                            {testResult.clusterGroups &&
                            testResult.clusterGroups.length > 0
                              ? testResult.clusterGroups.join(", ")
                              : "—"}
                          </dd>
                        </div>
                        <div className="flex items-center justify-between gap-4 px-5 py-3">
                          <dt className="text-muted-foreground">
                            Prefix match
                          </dt>
                          <dd>
                            <StatusBadge
                              tone={
                                testResult.prefixMatch ? "success" : "critical"
                              }
                              size="sm"
                              data-testid="kube-auth-test-prefix-match"
                            >
                              {testResult.prefixMatch ? "Pass" : "Fail"}
                            </StatusBadge>
                          </dd>
                        </div>
                        <div className="flex items-center justify-between gap-4 px-5 py-3">
                          <dt className="text-muted-foreground">
                            Admin permission
                          </dt>
                          <dd>
                            <StatusBadge
                              tone={testResult.isAdmin ? "success" : "critical"}
                              size="sm"
                              data-testid="kube-auth-test-is-admin"
                            >
                              {testResult.isAdmin ? "Pass" : "Fail"}
                            </StatusBadge>
                          </dd>
                        </div>
                      </dl>
                    </div>
                  ) : (
                    <div className="px-5 py-4 text-xs leading-relaxed text-muted-foreground">
                      {!settings.oidcConfigured
                        ? "Configure an OIDC provider before running the token check or enabling Token Forwarding."
                        : "No check run yet. Run the check to confirm the cluster API accepts your OIDC token, matches the configured prefixes, and recognizes your admin permissions."}
                    </div>
                  )}

                  <div className="flex flex-wrap items-center justify-between gap-3 bg-muted/20 px-5 py-3.5">
                    <p className="text-xs text-muted-foreground">
                      {settings.kubeAuthMode === "impersonation"
                        ? !settings.oidcConfigured
                          ? "OIDC must be configured before switching to Token Forwarding."
                          : !testPassed
                            ? "Pass the token check above to enable switching to Token Forwarding."
                            : "Token verified. Ready to switch to Token Forwarding."
                        : "Switch back to ServiceAccount impersonation at any time."}
                    </p>

                    {settings.kubeAuthMode === "impersonation" ? (
                      <ActionButton
                        size="sm"
                        isDisabled={!testPassed || updateMutation.isPending}
                        data-testid="kube-auth-switch-token-forwarding"
                        confirm={{
                          title: "Switch to Token Forwarding?",
                          description:
                            "Moonrake will forward each user's OIDC Bearer token directly to the cluster API instead of using ServiceAccount impersonation.",
                          confirmLabel: "Switch to Token Forwarding",
                        }}
                        onAction={() => switchMode("tokenForwarding")}
                        onError={(err) =>
                          toast.error(
                            err instanceof Error
                              ? err.message
                              : "Failed to switch authentication mode",
                          )
                        }
                      >
                        Switch to Token Forwarding
                      </ActionButton>
                    ) : (
                      <ActionButton
                        size="sm"
                        variant="outline"
                        isDisabled={updateMutation.isPending}
                        data-testid="kube-auth-switch-impersonation"
                        confirm={{
                          title: "Switch to Impersonation?",
                          description: settings.impersonationAvailable
                            ? "Moonrake will resume using its ServiceAccount to impersonate users and groups on cluster API requests."
                            : "Warning: ServiceAccount impersonation currently reports as unavailable in this cluster. Switching may break cluster API requests until impersonation permissions are restored.",
                          confirmLabel: "Switch to Impersonation",
                        }}
                        onAction={() => switchMode("impersonation")}
                        onError={(err) =>
                          toast.error(
                            err instanceof Error
                              ? err.message
                              : "Failed to switch authentication mode",
                          )
                        }
                      >
                        Switch to Impersonation
                      </ActionButton>
                    )}
                  </div>
                </div>
              )}
            </div>
          </section>
        </div>
      )}
    </div>
  );
}
