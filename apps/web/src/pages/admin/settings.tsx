import {
  ActionButton,
  Button,
  ErrorState,
  Separator,
  Skeleton,
  Spinner,
  StatusBadge,
} from "@moonrake/ui";
import { useMutation, useQuery } from "@tanstack/react-query";
import {
  AlertCircleIcon,
  CheckCircle2Icon,
  FlaskConicalIcon,
  KeyRoundIcon,
  ShieldCheckIcon,
} from "lucide-react";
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
    toast.success(`Switched Kubernetes authentication to ${modeLabel(mode)}`);
  };

  return (
    <div className="space-y-8" data-testid="admin-settings-page">
      <div>
        <h1 className="text-2xl font-semibold">Settings</h1>
        <p className="mt-1 text-sm text-muted-foreground">
          Configure how Moonrake authenticates requests to the Kubernetes API
          server.
        </p>
      </div>

      {settingsQuery.isLoading ? (
        <div className="space-y-4">
          <Skeleton className="h-32 w-full rounded-lg" />
          <Skeleton className="h-28 w-full rounded-lg" />
        </div>
      ) : settingsQuery.isError || !settings ? (
        <ErrorState
          title="Unable to load settings"
          error={settingsQuery.error}
          onRetry={() => {
            void settingsQuery.refetch();
          }}
        />
      ) : (
        <>
          {/* Kubernetes Authentication Mode */}
          <section className="space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <h2 className="text-base font-semibold">
                  Kubernetes authentication mode
                </h2>
                <p className="mt-0.5 text-xs text-muted-foreground">
                  Controls whether Moonrake impersonates users via its
                  ServiceAccount or forwards OIDC Bearer tokens directly.
                </p>
              </div>
              <StatusBadge
                tone={
                  settings.kubeAuthMode === "tokenForwarding"
                    ? "success"
                    : "info"
                }
                dot
                data-testid="kube-auth-current-mode"
              >
                {modeLabel(settings.kubeAuthMode)}
              </StatusBadge>
            </div>

            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div
                className={cn(
                  "rounded-lg border p-4 space-y-2 transition-colors",
                  settings.kubeAuthMode === "impersonation"
                    ? "border-primary/50 bg-primary/[0.03]"
                    : "border-border bg-card",
                )}
              >
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <ShieldCheckIcon className="size-4 text-muted-foreground" />
                    <span className="text-sm font-medium">Impersonation</span>
                  </div>
                  {settings.kubeAuthMode === "impersonation" && (
                    <StatusBadge tone="info" size="sm">
                      Active
                    </StatusBadge>
                  )}
                </div>
                <p className="text-xs leading-relaxed text-muted-foreground">
                  Moonrake authenticates with its ServiceAccount and impersonates
                  each signed-in user and their groups on Kubernetes requests.
                </p>
                <div className="pt-1 flex items-center gap-2 text-xs">
                  <span className="text-muted-foreground">
                    ServiceAccount impersonation:
                  </span>
                  <StatusBadge
                    tone={settings.impersonationAvailable ? "success" : "warning"}
                    size="sm"
                    data-testid="impersonation-availability"
                  >
                    {settings.impersonationAvailable
                      ? "Available"
                      : "Unavailable"}
                  </StatusBadge>
                </div>
              </div>

              <div
                className={cn(
                  "rounded-lg border p-4 space-y-2 transition-colors",
                  settings.kubeAuthMode === "tokenForwarding"
                    ? "border-primary/50 bg-primary/[0.03]"
                    : "border-border bg-card",
                )}
              >
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <KeyRoundIcon className="size-4 text-muted-foreground" />
                    <span className="text-sm font-medium">
                      Token Forwarding
                    </span>
                  </div>
                  {settings.kubeAuthMode === "tokenForwarding" && (
                    <StatusBadge tone="success" size="sm">
                      Active
                    </StatusBadge>
                  )}
                </div>
                <p className="text-xs leading-relaxed text-muted-foreground">
                  Moonrake forwards the signed-in user&apos;s OIDC Bearer token
                  directly to the Kubernetes API server without ServiceAccount
                  impersonation.
                </p>
                <div className="pt-1 flex items-center gap-2 text-xs">
                  <span className="text-muted-foreground">OIDC provider:</span>
                  <StatusBadge
                    tone={settings.oidcConfigured ? "success" : "neutral"}
                    size="sm"
                  >
                    {settings.oidcConfigured ? "Configured" : "Not configured"}
                  </StatusBadge>
                </div>
              </div>
            </div>
          </section>

          <Separator />

          {/* OIDC Configuration */}
          <section className="space-y-3">
            <div>
              <h2 className="text-base font-semibold">OIDC configuration</h2>
              <p className="mt-0.5 text-xs text-muted-foreground">
                Prefixes configured on Moonrake must match the cluster API
                server&apos;s OIDC authentication configuration.
              </p>
            </div>

            <div className="divide-y rounded-lg border border-border bg-card text-sm">
              <div className="flex items-center justify-between gap-4 px-4 py-2.5">
                <span className="text-xs text-muted-foreground">Status</span>
                <StatusBadge
                  tone={settings.oidcConfigured ? "success" : "neutral"}
                  size="sm"
                  data-testid="oidc-configured-status"
                >
                  {settings.oidcConfigured ? "Configured" : "Not configured"}
                </StatusBadge>
              </div>
              <div className="flex items-center justify-between gap-4 px-4 py-2.5">
                <span className="text-xs text-muted-foreground">
                  Username prefix
                </span>
                <span
                  className="font-mono text-xs text-foreground"
                  data-testid="oidc-username-prefix"
                >
                  {settings.oidcUsernamePrefix || "(none)"}
                </span>
              </div>
              <div className="flex items-center justify-between gap-4 px-4 py-2.5">
                <span className="text-xs text-muted-foreground">
                  Groups prefix
                </span>
                <span
                  className="font-mono text-xs text-foreground"
                  data-testid="oidc-groups-prefix"
                >
                  {settings.oidcGroupsPrefix || "(none)"}
                </span>
              </div>
            </div>
          </section>

          <Separator />

          {/* Verification & Mode Switching */}
          <section className="space-y-4">
            <div>
              <h2 className="text-base font-semibold">
                Verify &amp; switch authentication mode
              </h2>
              <p className="mt-0.5 text-xs text-muted-foreground">
                Test your current OIDC token against Kubernetes before enabling
                Token Forwarding to prevent admin lockout.
              </p>
            </div>

            {!canManage ? (
              <p className="text-xs text-muted-foreground">
                You have read-only access to cluster settings. An administrator
                can test OIDC tokens and switch authentication modes.
              </p>
            ) : (
              <div className="space-y-4">
                <div className="flex flex-wrap items-center gap-2">
                  <Button
                    size="sm"
                    variant="outline"
                    isDisabled={testMutation.isPending || !settings.oidcConfigured}
                    onPress={runTest}
                    data-testid="kube-auth-test-button"
                  >
                    {testMutation.isPending ? (
                      <Spinner className="size-3.5" />
                    ) : (
                      <FlaskConicalIcon className="size-3.5" />
                    )}
                    Test OIDC token
                  </Button>

                  {settings.kubeAuthMode === "impersonation" ? (
                    <ActionButton
                      size="sm"
                      isDisabled={!testPassed || updateMutation.isPending}
                      data-testid="kube-auth-switch-token-forwarding"
                      confirm={{
                        title: "Switch to Token Forwarding?",
                        description:
                          "Moonrake will forward each user's OIDC Bearer token directly to the Kubernetes API server instead of using ServiceAccount impersonation.",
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
                          ? "Moonrake will resume using its ServiceAccount to impersonate users and groups on Kubernetes API requests."
                          : "Warning: ServiceAccount impersonation currently reports as unavailable in this cluster. Switching may break Kubernetes API requests until impersonation permissions are restored.",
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

                {!settings.oidcConfigured && (
                  <p className="text-xs text-muted-foreground">
                    Configure an OIDC provider before testing or enabling Token
                    Forwarding.
                  </p>
                )}

                {settings.oidcConfigured &&
                  settings.kubeAuthMode === "impersonation" &&
                  !testPassed && (
                    <p className="text-xs text-muted-foreground">
                      Run and pass the OIDC token check to enable switching to
                      Token Forwarding.
                    </p>
                  )}

                {testResult && (
                  <div
                    className="space-y-3 rounded-lg border border-border bg-card p-4"
                    data-testid="kube-auth-test-results"
                  >
                    <div
                      role={testResult.ok ? "status" : "alert"}
                      className={cn(
                        "flex items-start gap-2.5 rounded-md border px-3 py-2.5 text-xs",
                        testResult.ok
                          ? "border-severity-success/25 bg-severity-success/10 text-severity-success-text"
                          : "border-severity-critical/25 bg-severity-critical/10 text-severity-critical-text",
                      )}
                      data-testid="kube-auth-test-banner"
                    >
                      {testResult.ok ? (
                        <CheckCircle2Icon className="mt-0.5 size-4 shrink-0" />
                      ) : (
                        <AlertCircleIcon className="mt-0.5 size-4 shrink-0" />
                      )}
                      <div className="space-y-0.5">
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

                    <div className="divide-y rounded-md border border-border text-xs">
                      <div className="flex items-center justify-between gap-4 px-3 py-2">
                        <span className="text-muted-foreground">
                          Cluster username
                        </span>
                        <span
                          className="font-mono text-foreground"
                          data-testid="kube-auth-test-username"
                        >
                          {testResult.clusterUsername || "—"}
                        </span>
                      </div>
                      <div className="flex items-start justify-between gap-4 px-3 py-2">
                        <span className="shrink-0 text-muted-foreground">
                          Cluster groups
                        </span>
                        <span
                          className="text-right font-mono text-foreground break-all"
                          data-testid="kube-auth-test-groups"
                        >
                          {testResult.clusterGroups &&
                          testResult.clusterGroups.length > 0
                            ? testResult.clusterGroups.join(", ")
                            : "—"}
                        </span>
                      </div>
                      <div className="flex items-center justify-between gap-4 px-3 py-2">
                        <span className="text-muted-foreground">
                          Prefix match
                        </span>
                        <StatusBadge
                          tone={testResult.prefixMatch ? "success" : "critical"}
                          size="sm"
                          data-testid="kube-auth-test-prefix-match"
                        >
                          {testResult.prefixMatch ? "Pass" : "Fail"}
                        </StatusBadge>
                      </div>
                      <div className="flex items-center justify-between gap-4 px-3 py-2">
                        <span className="text-muted-foreground">
                          Admin permission
                        </span>
                        <StatusBadge
                          tone={testResult.isAdmin ? "success" : "critical"}
                          size="sm"
                          data-testid="kube-auth-test-is-admin"
                        >
                          {testResult.isAdmin ? "Pass" : "Fail"}
                        </StatusBadge>
                      </div>
                    </div>
                  </div>
                )}
              </div>
            )}
          </section>
        </>
      )}
    </div>
  );
}
