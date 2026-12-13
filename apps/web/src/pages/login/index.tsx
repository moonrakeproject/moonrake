import {
  Button,
  Field,
  FieldLabel,
  Input,
  Notice,
  SectionCard,
  SectionCardContent,
  Spinner,
} from "@moonrake/ui";
import { WarningCircle } from "@phosphor-icons/react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { type FormEvent, useState } from "react";
import { Navigate, useSearchParams } from "react-router";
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
  groups_too_large:
    "Your account is in too many groups to sign in. Ask an admin to filter groups.",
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

  const activeError = ssoError
    ? (ssoErrors[ssoError] ?? ssoErrors.internal)
    : login.isError
      ? login.error.message
      : null;

  return (
    <div className="flex min-h-svh flex-col items-center justify-center bg-background px-4 py-10">
      <div className="w-full max-w-[360px] space-y-6">
        <div className="flex flex-col items-center gap-2 text-center">
          <div className="flex items-center gap-2.5">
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
            <span
              className="text-[22px] font-medium tracking-[-0.025em] text-foreground"
              style={{ fontFamily: "'Newsreader', Georgia, serif" }}
            >
              Moonrake
            </span>
          </div>
          <p className="text-xs text-muted-foreground">
            Sign in to your workspace
          </p>
        </div>

        <SectionCard>
          <SectionCardContent className="space-y-4 p-6">
            {activeError && (
              <Notice
                tone="critical"
                icon={<WarningCircle weight="regular" />}
                data-testid="login-error"
              >
                {activeError}
              </Notice>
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
                      if (oidc) {
                        window.location.assign(
                          api.auth.oidcLoginURL(oidc.loginUrl, redirect),
                        );
                      }
                    }}
                  >
                    Sign in with {providers.data.oidc.name}
                  </Button>
                )}

                {providers.data?.oidc && providers.data.admin && (
                  <div className="flex items-center gap-3 font-mono text-[10.5px] uppercase tracking-[0.08em] text-muted-foreground/75">
                    <span className="h-px flex-1 bg-border" />
                    or
                    <span className="h-px flex-1 bg-border" />
                  </div>
                )}

                {providers.data?.admin && (
                  <form onSubmit={submit} className="space-y-3.5">
                    <Field>
                      <FieldLabel htmlFor="login-username" className="text-xs">
                        Username
                      </FieldLabel>
                      <Input
                        id="login-username"
                        inputSize="sm"
                        autoComplete="username"
                        value={username}
                        onChange={(e) => setUsername(e.target.value)}
                        data-testid="login-username"
                      />
                    </Field>
                    <Field>
                      <FieldLabel htmlFor="login-password" className="text-xs">
                        Password
                      </FieldLabel>
                      <Input
                        id="login-password"
                        inputSize="sm"
                        type="password"
                        autoComplete="current-password"
                        autoFocus
                        value={password}
                        onChange={(e) => setPassword(e.target.value)}
                        data-testid="login-password"
                      />
                    </Field>
                    <Button
                      type="submit"
                      size="sm"
                      className="w-full"
                      isDisabled={login.isPending || !password}
                      data-testid="login-submit"
                    >
                      {login.isPending ? (
                        <Spinner className="size-3.5" />
                      ) : null}
                      {login.isPending ? "Signing in..." : "Sign in"}
                    </Button>
                  </form>
                )}
              </div>
            )}
          </SectionCardContent>
        </SectionCard>

        {providers.data?.admin && (
          <p className="text-center text-xs text-muted-foreground">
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
        )}
      </div>
    </div>
  );
}
