import { UploadCloudIcon } from "lucide-react";
import type * as React from "react";
import { useCallback, useRef, useState } from "react";
import { cn } from "../lib/utils";
import { fileBrowser } from "./file-browser";
import { Spinner } from "./spinner";

export interface UploadDropzoneProps {
  onFiles: (files: File[]) => void | Promise<void>;
  accept?: string;
  multiple?: boolean;
  maxSizeBytes?: number;
  disabled?: boolean;
  isUploading?: boolean;
  progress?: number;
  title?: string;
  description?: string;
  className?: string;
}

function UploadDropzone({
  onFiles,
  accept,
  multiple = true,
  maxSizeBytes,
  disabled = false,
  isUploading = false,
  progress,
  title = "Drop files here or click to upload",
  description,
  className,
}: UploadDropzoneProps) {
  const inputRef = useRef<HTMLInputElement>(null);
  const [dragActive, setDragActive] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const isDisabled = disabled || isUploading;

  const processFiles = useCallback(
    (fileList: FileList | null) => {
      if (!fileList || fileList.length === 0 || isDisabled) return;
      const files = Array.from(fileList);
      if (maxSizeBytes !== undefined) {
        const oversized = files.find((f) => f.size > maxSizeBytes);
        if (oversized) {
          setError(
            `"${oversized.name}" exceeds the ${fileBrowser.formatBytes({ bytes: maxSizeBytes })} limit.`,
          );
          return;
        }
      }
      setError(null);
      void onFiles(multiple ? files : files.slice(0, 1));
    },
    [isDisabled, maxSizeBytes, multiple, onFiles],
  );

  const handleDragOver = useCallback(
    (e: React.DragEvent<HTMLDivElement>) => {
      e.preventDefault();
      if (!isDisabled) setDragActive(true);
    },
    [isDisabled],
  );

  const handleDragLeave = useCallback((e: React.DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    setDragActive(false);
  }, []);

  const handleDrop = useCallback(
    (e: React.DragEvent<HTMLDivElement>) => {
      e.preventDefault();
      setDragActive(false);
      processFiles(e.dataTransfer.files);
    },
    [processFiles],
  );

  const clampedProgress =
    progress !== undefined ? Math.min(100, Math.max(0, progress)) : undefined;

  return (
    <div
      role="button"
      tabIndex={isDisabled ? -1 : 0}
      aria-disabled={isDisabled || undefined}
      data-slot="upload-dropzone"
      data-drag-active={dragActive || undefined}
      onClick={() => {
        if (!isDisabled) inputRef.current?.click();
      }}
      onKeyDown={(e) => {
        if (!isDisabled && (e.key === "Enter" || e.key === " ")) {
          e.preventDefault();
          inputRef.current?.click();
        }
      }}
      onDragOver={handleDragOver}
      onDragLeave={handleDragLeave}
      onDrop={handleDrop}
      className={cn(
        "flex cursor-pointer flex-col items-center justify-center gap-2 rounded-lg border border-dashed border-border-strong bg-surface/60 px-6 py-8 text-center transition-colors outline-none",
        "hover:border-primary/50 hover:bg-muted/40 focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/40",
        dragActive && "border-primary bg-primary/5",
        isDisabled && "pointer-events-none opacity-60",
        className,
      )}
    >
      <input
        ref={inputRef}
        type="file"
        accept={accept}
        multiple={multiple}
        disabled={isDisabled}
        onChange={(e) => {
          processFiles(e.target.files);
          e.target.value = "";
        }}
        className="sr-only"
      />

      <div className="flex size-9 items-center justify-center rounded-lg border border-border bg-card text-muted-foreground">
        {isUploading ? (
          <Spinner className="size-4 text-primary" />
        ) : (
          <UploadCloudIcon className="size-4" />
        )}
      </div>

      <div className="space-y-0.5">
        <p className="text-xs font-medium text-foreground">
          {isUploading ? "Uploading..." : title}
        </p>
        {(description || maxSizeBytes !== undefined) && (
          <p className="text-[11px] text-muted-foreground">
            {description ??
              (maxSizeBytes !== undefined
                ? `Maximum file size ${fileBrowser.formatBytes({ bytes: maxSizeBytes })}`
                : undefined)}
          </p>
        )}
      </div>

      {clampedProgress !== undefined && isUploading && (
        <div className="mt-1 w-full max-w-xs overflow-hidden rounded-full bg-muted">
          <div
            className="h-1.5 rounded-full bg-primary transition-[width] duration-150"
            style={{ width: `${clampedProgress}%` }}
          />
        </div>
      )}

      {error && (
        <p role="alert" className="text-[11px] text-severity-critical-text">
          {error}
        </p>
      )}
    </div>
  );
}

export { UploadDropzone };
