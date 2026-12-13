import { QueryClient } from "@tanstack/react-query";
import { toast } from "sonner";

import { ApiError } from "./api/errors";

export const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      // Missing access, unsupported runtime features, and sessions do not fix themselves on retry.
      retry: (count, err) =>
        !(
          err instanceof ApiError && [401, 403, 404, 501].includes(err.status)
        ) && count < 3,
    },
    mutations: {
      onError: (err: Error) => {
        if (err instanceof ApiError && err.code === "UNAUTHORIZED") return;
        if (err instanceof ApiError && err.code === "FORBIDDEN") {
          toast.error("You don't have permission to do this", {
            description: err.message,
          });
          return;
        }
        toast.error(err.message);
      },
    },
  },
});
