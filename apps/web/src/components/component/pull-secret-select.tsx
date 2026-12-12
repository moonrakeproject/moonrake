import { useQuery } from "@tanstack/react-query";
import { Field, FieldLabel } from "@moonrake/ui";
import * as api from "@/lib/api";
import { cn } from "@/lib/utils";

const encode = (ref?: api.PullSecretRef) =>
  ref ? `${ref.scope ?? "Project"}/${ref.name}` : "";

const decode = (value: string): api.PullSecretRef | undefined => {
  if (!value) return undefined;
  const [scope, ...name] = value.split("/");
  return { name: name.join("/"), scope: scope === "Cluster" ? "Cluster" : "Project" };
};

/**
 * Picks the registry credential a Component pulls with: one of the project's
 * own registries or a shared one the project may use.
 */
export function PullSecretSelect({
  project,
  value,
  onChange,
  compact,
  disabled,
  className,
}: {
  project: string;
  value?: api.PullSecretRef;
  onChange: (value: api.PullSecretRef | undefined) => void;
  compact?: boolean;
  disabled?: boolean;
  className?: string;
}) {
  const { data: registries = [] } = useQuery(api.registries.available(project));
  if (registries.length === 0 && !value) return null;

  const own = registries.filter((r) => r.scope === "Project");
  const shared = registries.filter((r) => r.scope === "Cluster");
  return (
    <Field className={className}>
      <FieldLabel className={cn("text-xs", compact && "text-muted-foreground")}>
        Pull secret{compact ? "" : " (optional)"}
      </FieldLabel>
      <select
        value={encode(value)}
        onChange={(e) => onChange(decode(e.target.value))}
        disabled={disabled}
        className={cn(
          "w-full rounded-md border bg-background disabled:opacity-50",
          compact ? "h-8 px-2.5 text-xs" : "h-9 px-3 text-sm",
        )}
        data-testid="component-pull-secret"
      >
        <option value="">None (public image)</option>
        {own.length > 0 && (
          <optgroup label="This project">
            {own.map((r) => (
              <option key={r.name} value={encode({ name: r.name, scope: "Project" })}>
                {r.name} ({r.server})
              </option>
            ))}
          </optgroup>
        )}
        {shared.length > 0 && (
          <optgroup label="Shared">
            {shared.map((r) => (
              <option key={r.name} value={encode({ name: r.name, scope: "Cluster" })}>
                {r.name} ({r.server})
              </option>
            ))}
          </optgroup>
        )}
      </select>
    </Field>
  );
}
