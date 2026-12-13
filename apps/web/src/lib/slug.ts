export const SLUG_PATTERN = /^[a-z]([-a-z0-9]*[a-z0-9])?$/;

const RESERVED_PROJECT_SLUGS = new Set(["default", "kube", "moonrake"]);

export type SlugKind = "project" | "environment" | "component";

export interface DeriveSlugArgs {
  name: string;
  maxLength?: number;
  kind?: SlugKind;
  projectSlug?: string;
}

export interface MaxSlugLengthArgs {
  maxLength?: number;
  kind?: SlugKind;
  projectSlug?: string;
}

export interface ValidateSlugArgs {
  value: string;
  maxLength?: number;
  kind?: SlugKind;
  projectSlug?: string;
  existing?: Iterable<string>;
}

function maxLength(args: MaxSlugLengthArgs = {}): number {
  if (args.maxLength !== undefined) return args.maxLength;
  if (args.kind === "project") return 61;
  if (args.kind === "environment") {
    return args.projectSlug
      ? Math.max(1, Math.min(61, 62 - args.projectSlug.length))
      : 61;
  }
  return 63;
}

function derive(args: DeriveSlugArgs): string {
  const limit = maxLength(args);
  return args.name
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^[^a-z]+/, "")
    .slice(0, limit)
    .replace(/-+$/, "");
}

function validate(args: ValidateSlugArgs): string | null {
  const value = args.value.trim();
  if (!value) {
    return "Slug is required";
  }
  const limit = maxLength(args);
  if (value.length > limit) {
    if (args.kind === "environment" && args.projectSlug && limit < 61) {
      return `At most ${limit} characters so ${args.projectSlug}-<slug> fits in 63`;
    }
    return `At most ${limit} characters`;
  }
  if (!SLUG_PATTERN.test(value)) {
    return "Must start with a lowercase letter, end with a letter or digit, and use only lowercase letters, digits, and '-'";
  }
  if (
    args.kind === "project" &&
    (RESERVED_PROJECT_SLUGS.has(value) ||
      value.startsWith("kube-") ||
      value.startsWith("moonrake-plugin-"))
  ) {
    return "This slug is reserved — choose a different slug";
  }
  if (args.existing) {
    for (const item of args.existing) {
      if (item.toLowerCase() === value) {
        return `Slug "${value}" is already in use — modify the slug to continue`;
      }
    }
  }
  return null;
}

function isConflictError(err: unknown): boolean {
  if (typeof err !== "object" || err === null) return false;
  if ("status" in err && err.status === 409) return true;
  if ("code" in err && err.code === "CONFLICT") return true;
  return false;
}

export const slug = { derive, validate, maxLength, isConflictError };
