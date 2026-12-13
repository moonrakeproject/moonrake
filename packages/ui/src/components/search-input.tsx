import { SearchIcon, XIcon } from "lucide-react";
import type * as React from "react";
import { cn } from "../lib/utils";
import { Input } from "./input";

export interface SearchInputProps
  extends Omit<
    React.ComponentProps<typeof Input>,
    "type" | "value" | "onChange"
  > {
  value: string;
  onValueChange: (value: string) => void;
  wrapperClassName?: string;
}

function SearchInput({
  value,
  onValueChange,
  placeholder = "Search...",
  inputSize = "sm",
  wrapperClassName,
  className,
  ...props
}: SearchInputProps) {
  return (
    <div
      data-slot="search-input"
      className={cn("relative w-full max-w-xs", wrapperClassName)}
    >
      <SearchIcon
        aria-hidden="true"
        className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted-foreground"
      />
      <Input
        type="search"
        inputSize={inputSize}
        value={value}
        onChange={(e) => onValueChange(e.target.value)}
        placeholder={placeholder}
        className={cn("pl-8 pr-7", className)}
        {...props}
      />
      {value && (
        <button
          type="button"
          onClick={() => onValueChange("")}
          aria-label="Clear search"
          className="absolute top-1/2 right-1.5 flex size-5 -translate-y-1/2 cursor-pointer items-center justify-center rounded text-muted-foreground transition-colors hover:text-foreground"
        >
          <XIcon className="size-3" />
        </button>
      )}
    </div>
  );
}

export { SearchInput };
