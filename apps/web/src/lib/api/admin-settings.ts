import { mutationOptions, queryOptions } from "@tanstack/react-query";
import { queryClient } from "../reactquery";
import { requestJSON } from "./client";
import type { AdminSettings, KubeAuthMode, KubeAuthTestResult } from "./types";

export interface UpdateKubeAuthArgs {
  mode: KubeAuthMode;
}

export const get = () =>
  queryOptions({
    queryKey: ["admin", "settings"] as const,
    queryFn: () => requestJSON<AdminSettings>("/admin/settings"),
  });

export const testKubeAuth = mutationOptions({
  mutationFn: () =>
    requestJSON<KubeAuthTestResult>("/admin/settings/kube-auth/test", {
      method: "POST",
    }),
});

export const updateKubeAuth = mutationOptions({
  mutationFn: (args: UpdateKubeAuthArgs) =>
    requestJSON<AdminSettings>("/admin/settings/kube-auth", {
      method: "PUT",
      body: JSON.stringify(args),
    }),
  onSuccess: (data) => {
    queryClient.setQueryData(["admin", "settings"], data);
    queryClient.invalidateQueries({ queryKey: ["admin", "settings"] });
  },
});
