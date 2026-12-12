import { Outlet } from "react-router";
import { ScrollArea } from "@moonrake/ui";
import { cn } from "@/lib/utils";

export default function PageContainer({ wide }: { wide?: boolean }) {
  if (wide) {
    return (
      <div className="h-full">
        <Outlet />
      </div>
    );
  }

  return (
    <ScrollArea className="h-full">
      <div className={cn("mx-auto max-w-6xl px-8 py-8")}>
        <Outlet />
      </div>
    </ScrollArea>
  );
}
