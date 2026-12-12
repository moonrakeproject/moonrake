import { useMutation, useQuery } from "@tanstack/react-query";
import { type FormEvent, useState } from "react";
import { Navigate, useSearchParams } from "react-router";
import { Button, Field, FieldLabel, Input, Spinner } from "@moonrake/ui";
import * as api from "@/lib/api";
import { safeRedirect } from "@/lib/auth";

const ssoErrors: Record<string, string> = {
  expired: "The sign-in took too long. Try again.",
  denied: "The identity provider did not sign you in.",
  state: "The sign-in could not be verified. Try again.",
  nonce: "The sign-in could not be verified. Try again.",
  exchange: "The identity provider rejected the sign-in.",
  token: "The identity provider returned an invalid token.",
  claims: "Your account is missing a verified email or username.",
  groups_too_large: "Your account is in too many groups to sign in. Ask an admin to filter groups.",
  provider_unavailable: "The identity provider cannot be reached.",
  internal: "Something went wrong. Try again.",
};

export default function Login() {
  const [params] = useSearchParams();
  const redirect = safeRedirect(params.get("redirect"));
  const ssoError = params.get("error");

  const me = useQuery(api.auth.me());
  const providers = useQuery(api.auth.providers());
  const login = useMutation(api.auth.login);
  const [username, setUsername] = useState("admin");
  const [password, setPassword] = useState("");

  if (me.isSuccess) {
    return <Navigate to={redirect} replace />;
  }

  const submit = (e: FormEvent) => {
    e.preventDefault();
    login.mutate(
      { username, password },
      { onSuccess: () => window.location.assign(redirect) },
    );
  };

  return (
    <div className="flex min-h-svh items-center justify-center bg-sidebar px-4">
      <div className="w-full max-w-sm rounded-xl border border-border bg-card p-6 shadow-sm">
        <div className="mb-6 flex items-center gap-2">
          <div
            className="h-5 bg-foreground"
            style={{
              aspectRatio: "1/1",
              maskImage: "url(/logo.svg)",
              maskSize: "contain",
              maskRepeat: "no-repeat",
              WebkitMaskImage: "url(/logo.svg)",
              WebkitMaskSize: "contain",
              WebkitMaskRepeat: "no-repeat",
            }}
          />
          <h1 className="text-lg font-semibold tracking-tight">Sign in to Moonrake</h1>
        </div>

        {ssoError && (
          <p className="mb-4 rounded-md bg-destructive/10 px-3 py-2 text-sm text-destructive" data-testid="login-error">
            {ssoErrors[ssoError] ?? ssoErrors.internal}
          </p>
        )}

        {providers.isPending ? (
          <div className="flex justify-center py-6">
            <Spinner />
          </div>
        ) : (
          <div className="space-y-4">
            {providers.data?.oidc && (
              <Button
                className="w-full"
                variant="outline"
                data-testid="login-sso"
                onPress={() => {
                  const oidc = providers.data?.oidc;
                  if (oidc) window.location.assign(api.auth.oidcLoginURL(oidc.loginUrl, redirect));
                }}
              >
                Sign in with {providers.data.oidc.name}
              </Button>
            )}
            {providers.data?.oidc && providers.data.admin && (
              <div className="flex items-center gap-3 text-xs text-muted-foreground">
                <span className="h-px flex-1 bg-border" />
                or
                <span className="h-px flex-1 bg-border" />
              </div>
            )}
            {providers.data?.admin && (
              <form onSubmit={submit} className="space-y-3">
                <Field>
                  <FieldLabel htmlFor="login-username">Username</FieldLabel>
                  <Input
                    id="login-username"
                    autoComplete="username"
                    value={username}
                    onChange={(e) => setUsername(e.target.value)}
                    data-testid="login-username"
                  />
                </Field>
                <Field>
                  <FieldLabel htmlFor="login-password">Password</FieldLabel>
                  <Input
                    id="login-password"
                    type="password"
                    autoComplete="current-password"
                    autoFocus
                    value={password}
                    onChange={(e) => setPassword(e.target.value)}
                    data-testid="login-password"
                  />
                </Field>
                {login.isError && (
                  <p className="text-sm text-destructive" data-testid="login-error">
                    {login.error.message}
                  </p>
                )}
                <Button type="submit" className="w-full" isDisabled={login.isPending || !password} data-testid="login-submit">
                  {login.isPending ? <Spinner /> : "Sign in"}
                </Button>
                <p className="pt-1 text-center text-xs text-muted-foreground">
                  Need the admin password?{" "}
                  <a
                    href="https://moonrake.io/docs/getting-started/installation/#open-the-ui"
                    target="_blank"
                    rel="noreferrer"
                    className="underline underline-offset-4 transition-colors hover:text-foreground"
                  >
                    Read the docs
                  </a>
                </p>
              </form>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
