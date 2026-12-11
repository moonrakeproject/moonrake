import { type ClassValue, clsx } from "clsx";
import type * as React from "react";
import { twMerge } from "tailwind-merge";

export function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs));
}

export interface CSSPropertiesWithVars extends React.CSSProperties {
  [key: `--${string}`]: string | number | undefined;
}

export function styleWithVars(
  vars: Record<`--${string}`, string | number>,
  base?: React.CSSProperties,
): React.CSSProperties {
  const merged: CSSPropertiesWithVars = { ...base, ...vars };
  return merged;
}
