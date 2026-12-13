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
import { useMutation, useQuery } from "@tanstack/react-query";
import { useEffect, useMemo, useRef } from "react";
import { useForm, useWatch } from "react-hook-form";
import { useNavigate } from "react-router";
import { toast } from "sonner";
import * as api from "@/lib/api";
import { slug } from "@/lib/slug";

interface FormValues {
  displayName: string;
  name: string;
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
  const { data: projects = [] } = useQuery({
    ...api.projects.list(),
    enabled: open,
  });
  const existingSlugs = useMemo(
    () => projects.map((p) => p.name),
    [projects],
  );
  const slugEditedRef = useRef(false);

  const {
    register,
    control,
    handleSubmit,
    reset,
    setValue,
    setError,
    clearErrors,
    setFocus,
    formState: { errors, isSubmitted },
  } = useForm<FormValues>({
    defaultValues: { displayName: "", name: "" },
    mode: "onSubmit",
    reValidateMode: "onChange",
  });

  const displayName = useWatch({ control, name: "displayName" });
  const currentSlug = useWatch({ control, name: "name" });

  const liveConflictError = useMemo(() => {
    const trimmed = currentSlug.trim().toLowerCase();
    if (!trimmed) return null;
    if (existingSlugs.some((s) => s.toLowerCase() === trimmed)) {
      return `Slug "${trimmed}" is already in use — modify the slug to continue`;
    }
    return null;
  }, [currentSlug, existingSlugs]);

  const slugErrorMessage =
    errors.name?.message ?? (liveConflictError || undefined);
  const showNameError = isSubmitted && !!errors.displayName;
  const showSlugError = Boolean(
    liveConflictError || errors.name?.type === "manual" || (isSubmitted && errors.name),
  );

  useEffect(() => {
    if (open) {
      slugEditedRef.current = false;
      reset();
    }
  }, [open, reset]);

  useEffect(() => {
    if (slugEditedRef.current) return;
    setValue("name", slug.derive({ name: displayName, kind: "project" }), {
      shouldValidate: isSubmitted,
    });
    clearErrors("name");
  }, [displayName, setValue, clearErrors, isSubmitted]);

  const slugField = register("name", {
    validate: (value) =>
      slug.validate({
        value: value.trim().toLowerCase(),
        kind: "project",
        existing: existingSlugs,
      }) ?? true,
  });

  const onSubmit = async (data: FormValues) => {
    const cleanSlug = data.name.trim().toLowerCase();
    try {
      const project = await createProject.mutateAsync({
        name: cleanSlug,
        displayName: data.displayName.trim(),
      });
      onOpenChange(false);
      navigate(`/projects/${project.name}`);
    } catch (err) {
      if (slug.isConflictError(err)) {
        slugEditedRef.current = true;
        setError("name", {
          type: "manual",
          message: `Slug "${cleanSlug}" is already in use — modify the slug to continue`,
        });
        setFocus("name");
        return;
      }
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
          <Field data-invalid={showNameError}>
            <FieldLabel htmlFor="displayName">Name</FieldLabel>
            <Input
              {...register("displayName", {
                required: "Name is required",
                maxLength: { value: 63, message: "At most 63 characters" },
              })}
              id="displayName"
              inputSize="sm"
              placeholder="My Project"
              autoFocus
              data-testid="project-name-input"
              aria-invalid={showNameError}
            />
            {showNameError && <FieldError errors={[errors.displayName]} />}
          </Field>
          <Field data-invalid={showSlugError}>
            <FieldLabel htmlFor="name">Slug</FieldLabel>
            <Input
              {...slugField}
              onChange={(e) => {
                slugEditedRef.current = e.target.value.trim().length > 0;
                slugField.onChange(e);
              }}
              id="name"
              inputSize="sm"
              className="font-mono"
              placeholder="my-project"
              data-testid="project-slug-input"
              aria-invalid={showSlugError}
            />
            {showSlugError && slugErrorMessage && (
              <FieldError>{slugErrorMessage}</FieldError>
            )}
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
            isDisabled={createProject.isPending || Boolean(liveConflictError)}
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
