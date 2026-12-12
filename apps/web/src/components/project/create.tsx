import {
  Button,
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Field,
  FieldError,
  FieldLabel,
  Input,
  Spinner,
} from "@moonrake/ui";
import { useMutation } from "@tanstack/react-query";
import { useEffect } from "react";
import { useForm, useWatch } from "react-hook-form";
import { useNavigate } from "react-router";
import { toast } from "sonner";
import * as api from "@/lib/api";

interface FormValues {
  displayName: string;
  name: string;
}

function toKubeName(raw: string) {
  return raw
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^[^a-z]+/, "")
    .replace(/-+$/, "")
    .slice(0, 61);
}

export function CreateProjectDialog({
  open,
  onOpenChange,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const navigate = useNavigate();
  const createProject = useMutation(api.projects.create);

  const {
    register,
    control,
    handleSubmit,
    reset,
    setValue,
    formState: { errors, isSubmitted },
  } = useForm<FormValues>({
    defaultValues: { displayName: "", name: "" },
    mode: "onSubmit",
    reValidateMode: "onChange",
  });
  const showError = (field: keyof FormValues): boolean =>
    isSubmitted && !!errors[field];

  const displayName = useWatch({ control, name: "displayName" });

  useEffect(() => {
    if (open) reset();
  }, [open, reset]);

  useEffect(() => {
    setValue("name", toKubeName(displayName));
  }, [displayName, setValue]);

  const onSubmit = async (data: FormValues) => {
    try {
      const project = await createProject.mutateAsync({
        name: data.name.trim(),
        displayName: data.displayName.trim(),
      });
      onOpenChange(false);
      navigate(`/projects/${project.name}`);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Something went wrong");
    }
  };

  return (
    <Dialog isOpen={open} onOpenChange={onOpenChange} className="sm:max-w-md">
      <form onSubmit={handleSubmit(onSubmit)} className="grid gap-4">
        <DialogHeader>
          <DialogTitle>Create a project</DialogTitle>
          <DialogDescription>
            Projects group your environments, components, and configuration.
          </DialogDescription>
        </DialogHeader>
        <div className="space-y-4">
          <Field data-invalid={showError("displayName")}>
            <FieldLabel htmlFor="displayName">Project name</FieldLabel>
            <Input
              {...register("displayName", {
                required: "Project name is required",
                maxLength: { value: 63, message: "At most 63 characters" },
              })}
              id="displayName"
              inputSize="sm"
              placeholder="My Project"
              autoFocus
              data-testid="project-name-input"
              aria-invalid={showError("displayName")}
            />
            {showError("displayName") && (
              <FieldError errors={[errors.displayName]} />
            )}
          </Field>
          <Field data-invalid={showError("name")}>
            <FieldLabel htmlFor="name">Slug</FieldLabel>
            <Input
              {...register("name", {
                required: "Slug is required",
                maxLength: { value: 61, message: "At most 61 characters" },
                pattern: {
                  value: /^[a-z]([-a-z0-9]*[a-z0-9])?$/,
                  message:
                    "Must start with a lowercase letter and use only lowercase letters, digits, and '-'",
                },
              })}
              id="name"
              inputSize="sm"
              className="font-mono"
              placeholder="my-project"
              data-testid="project-slug-input"
              aria-invalid={showError("name")}
            />
            {showError("name") && <FieldError errors={[errors.name]} />}
          </Field>
        </div>
        <DialogFooter>
          <Button
            type="button"
            variant="outline"
            size="sm"
            onPress={() => onOpenChange(false)}
            isDisabled={createProject.isPending}
          >
            Cancel
          </Button>
          <Button
            type="submit"
            size="sm"
            isDisabled={createProject.isPending}
            data-testid="project-create-submit"
          >
            {createProject.isPending ? (
              <>
                <Spinner className="size-3.5" />
                Creating...
              </>
            ) : (
              "Create project"
            )}
          </Button>
        </DialogFooter>
      </form>
    </Dialog>
  );
}
