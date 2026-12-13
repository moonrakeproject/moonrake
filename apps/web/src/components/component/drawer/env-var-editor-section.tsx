import { Button, Input, MonoChip, Select } from "@moonrake/ui";
import { Plus, Trash } from "@phosphor-icons/react";
import { useRef, useState } from "react";
import type * as api from "@/lib/api";
import { envVarEditor } from "./env-var-editor";

export interface EnvVarEditorProps {
  vars: api.EnvVar[];
  onChange: (next: api.EnvVar[]) => void;
  otherComponents: api.Component[];
  availableSecretKeys?: readonly {
    id: string;
    key: string;
    scope: "env" | "project" | "store";
    store?: string;
    pinStore?: boolean;
  }[];
  readOnly?: boolean;
}

export function EnvVarEditor({
  vars,
  onChange,
  otherComponents,
  availableSecretKeys = [],
  readOnly = false,
}: EnvVarEditorProps) {
  const keyInputRef = useRef<HTMLInputElement>(null);
  const [newName, setNewName] = useState("");
  const [kind, setKind] = useState<"value" | "componentRef" | "secretRef">(
    "value",
  );
  const [newValue, setNewValue] = useState("");
  const [refComponent, setRefComponent] = useState(
    otherComponents[0]?.name ?? "",
  );
  const effectiveRefComponent = envVarEditor.resolveEffectiveRefComponent({
    refComponent,
    otherComponents,
  });
  const [refOutput, setRefOutput] =
    useState<api.ComponentOutput>("internalUrl");
  const [secretChoiceId, setSecretChoiceId] = useState("");

  const addVar = () => {
    const cleanName = newName.trim();
    if (!cleanName) return;
    let entry: api.EnvVar;
    if (kind === "componentRef") {
      if (!effectiveRefComponent) return;
      entry = {
        name: cleanName,
        valueFrom: {
          componentRef: { name: effectiveRefComponent, output: refOutput },
        },
      };
    } else if (kind === "secretRef") {
      const picked = availableSecretKeys.find((s) => s.id === secretChoiceId);
      const cleanKey = picked ? picked.key : secretChoiceId.trim();
      if (!cleanKey) return;
      entry = {
        name: cleanName,
        valueFrom: {
          secretRef:
            picked?.pinStore && picked.store
              ? { key: cleanKey, scope: "store", store: picked.store }
              : { key: cleanKey },
        },
      };
    } else {
      entry = { name: cleanName, value: newValue };
    }
    const filtered = vars.filter((v) => v.name !== cleanName);
    onChange([...filtered, entry]);
    setNewName("");
    setNewValue("");
    setSecretChoiceId("");
    keyInputRef.current?.focus();
  };

  const handleEnter = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === "Enter") {
      e.preventDefault();
      addVar();
    }
  };

  return (
    <div className="space-y-2.5">
      <p className="font-mono text-[10.5px] font-medium uppercase tracking-[0.09em] text-muted-foreground/80">
        Environment variables
      </p>
      {vars.length > 0 && (
        <div className="divide-y divide-border/70 rounded-md border border-border text-xs">
          {vars.map((v) => (
            <div
              key={v.name}
              className="flex items-center justify-between gap-2 px-3 py-1.5 hover:bg-muted/40 transition-colors"
            >
              <span className="font-mono font-medium text-foreground">
                {v.name}
              </span>
              <span className="font-mono truncate flex-1 text-right">
                {v.value !== undefined ? (
                  <span className="text-muted-foreground">{v.value}</span>
                ) : v.valueFrom?.componentRef ? (
                  <MonoChip>
                    {v.valueFrom.componentRef.name}.
                    {v.valueFrom.componentRef.output}
                  </MonoChip>
                ) : v.valueFrom?.secretRef ? (
                  <MonoChip tone="muted">
                    {v.valueFrom.secretRef.name
                      ? `secret:${v.valueFrom.secretRef.name}/${v.valueFrom.secretRef.key}`
                      : v.valueFrom.secretRef.store
                        ? `secret:${v.valueFrom.secretRef.store}/${v.valueFrom.secretRef.key}`
                        : `secret:${v.valueFrom.secretRef.key}`}
                  </MonoChip>
                ) : (
                  ""
                )}
              </span>
              {!readOnly && (
                <button
                  type="button"
                  aria-label={`Remove ${v.name}`}
                  className="cursor-pointer rounded p-0.5 text-muted-foreground hover:text-destructive transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/45"
                  onClick={() =>
                    onChange(vars.filter((x) => x.name !== v.name))
                  }
                >
                  <Trash className="size-3.5" weight="regular" />
                </button>
              )}
            </div>
          ))}
        </div>
      )}

      {!readOnly && (
        <div className="grid grid-cols-12 gap-2">
          <Input
            ref={keyInputRef}
            inputSize="sm"
            className="col-span-4 font-mono"
            placeholder="KEY"
            value={newName}
            onChange={(e) => setNewName(e.target.value)}
            onKeyDown={handleEnter}
          />
          <Select
            selectSize="sm"
            wrapperClassName="col-span-3"
            value={kind}
            onChange={(e) => {
              const v = e.target.value;
              if (v === "value" || v === "componentRef" || v === "secretRef") {
                setKind(v);
              }
            }}
          >
            <option value="value">Value</option>
            {otherComponents.length > 0 && (
              <option value="componentRef">Component ref</option>
            )}
            <option value="secretRef">Secret ref</option>
          </Select>

          {kind === "value" && (
            <Input
              inputSize="sm"
              className="col-span-4 font-mono"
              placeholder="value"
              value={newValue}
              onChange={(e) => setNewValue(e.target.value)}
              onKeyDown={handleEnter}
            />
          )}
          {kind === "componentRef" && (
            <div className="col-span-4 flex gap-1">
              <Select
                selectSize="sm"
                wrapperClassName="flex-1"
                value={effectiveRefComponent}
                onChange={(e) => setRefComponent(e.target.value)}
              >
                {otherComponents.map((c) => (
                  <option key={c.name} value={c.name}>
                    {c.name}
                  </option>
                ))}
              </Select>
              <Select
                selectSize="sm"
                wrapperClassName="w-auto min-w-24"
                value={refOutput}
                onChange={(e) => {
                  const v = e.target.value;
                  if (
                    v === "host" ||
                    v === "port" ||
                    v === "internalUrl" ||
                    v === "url"
                  ) {
                    setRefOutput(v);
                  }
                }}
              >
                <option value="internalUrl">internalUrl</option>
                <option value="host">host</option>
                <option value="port">port</option>
                <option value="url">url</option>
              </Select>
            </div>
          )}
          {kind === "secretRef" && (
            <div className="col-span-4 flex gap-1">
              {availableSecretKeys.length > 0 ? (
                <Select
                  selectSize="sm"
                  wrapperClassName="flex-1"
                  value={secretChoiceId}
                  onChange={(e) => {
                    const pickedId = e.target.value;
                    setSecretChoiceId(pickedId);
                    const picked = availableSecretKeys.find(
                      (s) => s.id === pickedId,
                    );
                    if (!newName.trim() && picked) {
                      setNewName(picked.key);
                    }
                  }}
                >
                  <option value="">Select secret key...</option>
                  {availableSecretKeys.map((s) => (
                    <option key={s.id} value={s.id}>
                      {s.key} (
                      {s.scope === "store" ? `shared: ${s.store}` : s.scope})
                    </option>
                  ))}
                </Select>
              ) : (
                <Input
                  inputSize="sm"
                  className="font-mono"
                  placeholder="SECRET_KEY"
                  value={secretChoiceId}
                  onChange={(e) => setSecretChoiceId(e.target.value)}
                  onKeyDown={handleEnter}
                />
              )}
            </div>
          )}
          <Button
            type="button"
            size="icon-sm"
            variant="outline"
            aria-label="Add environment variable"
            className="col-span-1 w-full"
            onPress={addVar}
          >
            <Plus className="size-3.5" weight="regular" />
          </Button>
        </div>
      )}
    </div>
  );
}
