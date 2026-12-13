import {
  ActionButton,
  Button,
  EmptyState,
  ErrorState,
  Notice,
  PageHeader,
  PageSection,
  PropertyList,
  PropertyRow,
  SectionCard,
  SectionCardContent,
  SectionCardFooter,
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
  const testPassed = Boolean(
    testResult?.ok && testResult.prefixMatch && testResult.isAdmin,
  );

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
    <div className="space-y-6" data-testid="admin-settings-page">
      <PageHeader
        title="Settings"
        description="Cluster API authentication and OIDC verification."
      />

      {settingsQuery.isLoading ? (
        <div className="space-y-8" role="status" aria-busy="true">
          {[0, 1, 2].map((idx) => (
            <div
              key={idx}
              className={cn(
                "grid grid-cols-1 gap-6 lg:grid-cols-[240px_minmax(0,1fr)] lg:gap-12",
                idx > 0 && "border-t border-border pt-8",
              )}
            >
              <div className="space-y-2">
                <Skeleton className="h-3 w-24 rounded" />
                <Skeleton className="h-5 w-40 rounded" />
                <Skeleton className="h-8 w-full rounded" />
              </div>
              <Skeleton className="h-36 w-full rounded-[10px]" />
            </div>
          ))}
        </div>
      ) : settingsQuery.error instanceof api.ApiError &&
        settingsQuery.error.status === 501 ? (
        <EmptyState
          framed
          icon={<ShieldCheck weight="regular" />}
          title="Not supported by this runtime"
          description="Cluster authentication settings apply only to runtimes with user auth configuration."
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
          <PageSection
            bordered={false}
            title="Cluster auth mode"
            badge={
              <StatusBadge
                variant="plain"
                tone="neutral"
                size="sm"
                dot
                data-testid="kube-auth-current-mode"
              >
                {modeLabel(settings.kubeAuthMode)}
              </StatusBadge>
            }
            description="How the backend authenticates signed-in users against the cluster API."
          >
            <SectionCard>
              <div className="divide-y divide-border">
                <div className="flex flex-col gap-3 px-4 py-3 sm:flex-row sm:items-center sm:justify-between">
                  <div className="min-w-0 space-y-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <ShieldCheck
                        weight="regular"
                        className="size-4 shrink-0 text-muted-foreground"
                      />
                      <span className="text-[13.5px] font-medium text-foreground">
                        Impersonation
                      </span>
                      {settings.kubeAuthMode === "impersonation" && (
                        <StatusBadge
                          variant="plain"
                          tone="success"
                          size="sm"
                          dot
                        >
                          Active
                        </StatusBadge>
                      )}
                    </div>
                    <p className="text-xs leading-relaxed text-muted-foreground">
                      Authenticates via ServiceAccount and impersonates each
                      user and their groups.
                    </p>
                  </div>
                  <StatusBadge
                    variant="plain"
                    tone={
                      settings.impersonationAvailable ? "success" : "warning"
                    }
                    size="sm"
                    dot
                    data-testid="impersonation-availability"
                  >
                    {settings.impersonationAvailable
                      ? "Available"
                      : "Unavailable"}
                  </StatusBadge>
                </div>

                <div className="flex flex-col gap-3 px-4 py-3 sm:flex-row sm:items-center sm:justify-between">
                  <div className="min-w-0 space-y-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <Key
                        weight="regular"
                        className="size-4 shrink-0 text-muted-foreground"
                      />
                      <span className="text-[13.5px] font-medium text-foreground">
                        OIDC Token Forwarding
                      </span>
                      {settings.kubeAuthMode === "tokenForwarding" && (
                        <StatusBadge
                          variant="plain"
                          tone="success"
                          size="sm"
                          dot
                        >
                          Active
                        </StatusBadge>
                      )}
                    </div>
                    <p className="text-xs leading-relaxed text-muted-foreground">
                      Forwards each user&apos;s OIDC Bearer token directly to
                      the cluster API.
                    </p>
                  </div>
                  <StatusBadge
                    variant="plain"
                    tone={settings.oidcConfigured ? "success" : "neutral"}
                    size="sm"
                    dot={settings.oidcConfigured}
                  >
                    {settings.oidcConfigured ? "Configured" : "Not configured"}
                  </StatusBadge>
                </div>
              </div>
            </SectionCard>
          </PageSection>

          <PageSection
            title="OIDC configuration"
            description="Claim prefixes must match the cluster API's OIDC settings."
          >
            <PropertyList className="border-t border-border">
              <PropertyRow label="Status">
                <StatusBadge
                  variant="plain"
                  tone={settings.oidcConfigured ? "success" : "neutral"}
                  size="sm"
                  dot={settings.oidcConfigured}
                  data-testid="oidc-configured-status"
                >
                  {settings.oidcConfigured ? "Configured" : "Not configured"}
                </StatusBadge>
              </PropertyRow>

              <PropertyRow
                label="Username prefix"
                mono
                muted={!settings.oidcUsernamePrefix}
                copyValue={settings.oidcUsernamePrefix || undefined}
                copyTitle="Copy username prefix"
              >
                <span data-testid="oidc-username-prefix">
                  {settings.oidcUsernamePrefix || "(none)"}
                </span>
              </PropertyRow>

              <PropertyRow
                label="Groups prefix"
                mono
                muted={!settings.oidcGroupsPrefix}
                copyValue={settings.oidcGroupsPrefix || undefined}
                copyTitle="Copy groups prefix"
              >
                <span data-testid="oidc-groups-prefix">
                  {settings.oidcGroupsPrefix || "(none)"}
                </span>
              </PropertyRow>
            </PropertyList>
          </PageSection>

          <PageSection
            title="Token forwarding check"
            description="Verify your OIDC Bearer token before switching modes."
            action={
              canManage ? (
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
              ) : undefined
            }
          >
            {!canManage ? (
              <SectionCard>
                <SectionCardContent className="text-xs text-muted-foreground">
                  Admin access is required to run token checks and switch auth
                  modes.
                </SectionCardContent>
              </SectionCard>
            ) : (
              <SectionCard>
                {testResult ? (
                  <div data-testid="kube-auth-test-results">
                    <div className="p-4 pb-3">
                      <Notice
                        tone={testResult.ok ? "success" : "critical"}
                        icon={
                          testResult.ok ? (
                            <CheckCircle weight="regular" />
                          ) : (
                            <WarningCircle weight="regular" />
                          )
                        }
                        title={
                          testResult.ok
                            ? "Verification passed"
                            : "Verification failed"
                        }
                        data-testid="kube-auth-test-banner"
                      >
                        {testResult.error}
                      </Notice>
                    </div>

                    <PropertyList
                      framed
                      className="rounded-none border-x-0 border-b-0"
                    >
                      <PropertyRow label="Cluster username" mono>
                        <span data-testid="kube-auth-test-username">
                          {testResult.clusterUsername || "—"}
                        </span>
                      </PropertyRow>

                      <PropertyRow label="Cluster groups" mono>
                        <span
                          className="break-all"
                          data-testid="kube-auth-test-groups"
                        >
                          {testResult.clusterGroups &&
                          testResult.clusterGroups.length > 0
                            ? testResult.clusterGroups.join(", ")
                            : "—"}
                        </span>
                      </PropertyRow>

                      <PropertyRow label="Prefix match">
                        <StatusBadge
                          variant={testResult.prefixMatch ? "plain" : "pill"}
                          tone={testResult.prefixMatch ? "success" : "critical"}
                          size="sm"
                          dot={testResult.prefixMatch}
                          data-testid="kube-auth-test-prefix-match"
                        >
                          {testResult.prefixMatch ? "Pass" : "Fail"}
                        </StatusBadge>
                      </PropertyRow>

                      <PropertyRow label="Admin permission">
                        <StatusBadge
                          variant={testResult.isAdmin ? "plain" : "pill"}
                          tone={testResult.isAdmin ? "success" : "critical"}
                          size="sm"
                          dot={testResult.isAdmin}
                          data-testid="kube-auth-test-is-admin"
                        >
                          {testResult.isAdmin ? "Pass" : "Fail"}
                        </StatusBadge>
                      </PropertyRow>
                    </PropertyList>
                  </div>
                ) : (
                  <SectionCardContent className="text-xs text-muted-foreground">
                    {!settings.oidcConfigured
                      ? "Configure OIDC before running the token check."
                      : "Run the check to verify token acceptance, prefix match, and admin access."}
                  </SectionCardContent>
                )}

                <SectionCardFooter>
                  <p className="text-xs text-muted-foreground">
                    {settings.kubeAuthMode === "impersonation"
                      ? !settings.oidcConfigured
                        ? "OIDC not configured."
                        : !testPassed
                          ? "Pass the check above to switch."
                          : "Ready to switch to Token Forwarding."
                      : "Switch back to Impersonation anytime."}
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
                          ? "Moonrake will resume using its ServiceAccount to impersonate users and groups."
                          : "ServiceAccount impersonation currently reports as unavailable. Switching may break cluster API requests until RBAC is restored.",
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
                </SectionCardFooter>
              </SectionCard>
            )}
          </PageSection>
        </div>
      )}
    </div>
  );
}
