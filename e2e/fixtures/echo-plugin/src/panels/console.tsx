import { Button } from "@moonrake/ui";
import { api } from "../api.ts";

export default function EchoConsolePanel() {
  const info = api.info.useQuery();
  const canPing = api.ping.useCan();
  const ping = api.ping.useMutation();
  const events = api.events.useStream({ prefix: "ui" });

  return (
    <div className="space-y-4" data-testid="echo-console-panel">
      <div className="flex flex-wrap items-center gap-2">
        <Button
          type="button"
          size="sm"
          onPress={() => {
            void info.refetch();
          }}
          isDisabled={info.isFetching}
        >
          Refresh Info
        </Button>
        {canPing ? (
          <Button
            type="button"
            size="sm"
            variant="secondary"
            onPress={() => {
              ping.mutate({ note: "ui-ping" });
            }}
            isDisabled={ping.isPending}
          >
            Send Ping
          </Button>
        ) : null}
        <Button
          type="button"
          size="sm"
          variant="outline"
          onPress={() => {
            void events.start({ prefix: "ui" });
          }}
          isDisabled={events.isStreaming}
        >
          Stream Events
        </Button>
      </div>

      {info.error ? (
        <div role="alert" data-testid="echo-info-error">
          {info.error.message}
        </div>
      ) : null}

      {info.data ? (
        <pre data-testid="echo-info-output">
          {JSON.stringify(
            {
              component: info.data.component,
              actor: info.data.actor.user,
              greeting: info.data.settings["greeting"],
              message: info.data.settings["message"],
              upstreamUrl: info.data.settings["upstreamUrl"],
              echoUrl: info.data.outputs["ECHO_URL"],
            },
            null,
            2,
          )}
        </pre>
      ) : null}

      {ping.data ? (
        <div data-testid="echo-ping-output">
          pong:{ping.data.note}:{ping.data.actor}
        </div>
      ) : null}

      {events.events.length > 0 ? (
        <ul data-testid="echo-events-list">
          {events.events.map((ev) => {
            const payload = JSON.stringify(ev.data);
            return <li key={`${ev.event}:${payload}`}>{payload}</li>;
          })}
        </ul>
      ) : null}
    </div>
  );
}
