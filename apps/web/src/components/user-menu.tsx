import { SignOut, UserCircle } from "@phosphor-icons/react";
import { useMutation } from "@tanstack/react-query";
import {
  Button,
  DropdownMenu,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@moonrake/ui";
import * as api from "@/lib/api";
import { useMe } from "@/lib/auth";

export function UserMenu() {
  const me = useMe();
  const logout = useMutation(api.auth.logout);
  if (!me) return null;

  const label = me.name || me.email || me.user;
  return (
    <DropdownMenuTrigger>
      <Button
        variant="ghost"
        size="sm"
        aria-label="Account"
        className="h-7 gap-1.5 px-1.5 text-[12.5px] font-normal text-muted-foreground hover:text-foreground"
        data-testid="user-menu"
      >
        <UserCircle className="size-4" />
        <span className="hidden max-w-40 truncate sm:inline">{label}</span>
      </Button>
      <DropdownMenu className="min-w-56 rounded-lg" placement="bottom end" offset={4}>
        <DropdownMenuGroup>
          <DropdownMenuLabel className="text-xs text-muted-foreground">
            Signed in {me.method === "oidc" ? "with SSO" : "as the built-in admin"}
          </DropdownMenuLabel>
          <DropdownMenuItem textValue={me.user} className="p-2" isDisabled>
            <span className="truncate font-mono text-xs" data-testid="user-menu-identity">
              {me.user}
            </span>
          </DropdownMenuItem>
        </DropdownMenuGroup>
        <DropdownMenuSeparator />
        <DropdownMenuItem
          textValue="Sign out"
          className="gap-2 p-2"
          data-testid="user-menu-logout"
          onAction={() =>
            logout.mutate(undefined, {
              onSettled: () => window.location.assign("/login"),
            })
          }
        >
          <SignOut className="size-3.5" />
          Sign out
        </DropdownMenuItem>
      </DropdownMenu>
    </DropdownMenuTrigger>
  );
}
