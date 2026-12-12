import {
  useAction,
  useCanAction,
  useComponent,
  useStreamAction,
} from "@moonrake/plugin/react";
import {
  ActionButton,
  Button,
  CodeEditor,
  DataTable,
  type DataTableColumn,
  EmptyState,
  ErrorState,
  Input,
  JsonViewer,
  SplitPane,
  StatusBadge,
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
} from "@moonrake/ui";
import { useCallback, useEffect, useMemo, useState } from "react";

interface StreamSummary {
  readonly name: string;
  readonly subjects: readonly string[];
  readonly messages: number;
  readonly bytes: number;
  readonly consumers: number;
  readonly retention: string;
  readonly storage: string;
  readonly firstSeq: number;
  readonly lastSeq: number;
  readonly created: string;
}

interface ConsumerSummary {
  readonly name: string;
  readonly stream: string;
  readonly durableName: string;
  readonly filterSubject: string;
  readonly ackPolicy: string;
  readonly deliverPolicy: string;
  readonly numPending: number;
  readonly numAckPending: number;
  readonly numRedelivered: number;
  readonly created: string;
}

interface WatchedMessage {
  readonly subject: string;
  readonly payload: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly timestamp: string;
}

interface PublishResult {
  readonly subject: string;
  readonly bytes: number;
  readonly publishedAt: string;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readStr(obj: Record<string, unknown>, key: string): string {
  const val = obj[key];
  return typeof val === "string" ? val : "";
}

function readNum(obj: Record<string, unknown>, key: string): number {
  const val = obj[key];
  return typeof val === "number" && Number.isFinite(val) ? val : 0;
}

function parseStream(raw: unknown): StreamSummary | null {
  if (!isPlainRecord(raw)) return null;
  const name = readStr(raw, "name");
  if (!name) return null;
  const subjects: string[] = [];
  if (Array.isArray(raw["subjects"])) {
    for (const s of raw["subjects"]) {
      if (typeof s === "string") subjects.push(s);
    }
  }
  return {
    name,
    subjects,
    messages: readNum(raw, "messages"),
    bytes: readNum(raw, "bytes"),
    consumers: readNum(raw, "consumers"),
    retention: readStr(raw, "retention"),
    storage: readStr(raw, "storage"),
    firstSeq: readNum(raw, "firstSeq"),
    lastSeq: readNum(raw, "lastSeq"),
    created: readStr(raw, "created"),
  };
}

function parseListStreams(raw: unknown): {
  readonly streams: readonly StreamSummary[];
} {
  if (!isPlainRecord(raw) || !Array.isArray(raw["streams"])) {
    return { streams: [] };
  }
  const streams: StreamSummary[] = [];
  for (const item of raw["streams"]) {
    const parsed = parseStream(item);
    if (parsed) streams.push(parsed);
  }
  return { streams };
}

function parseListConsumers(raw: unknown): {
  readonly stream: string;
  readonly consumers: readonly ConsumerSummary[];
} {
  if (!isPlainRecord(raw)) {
    return { stream: "", consumers: [] };
  }
  const consumers: ConsumerSummary[] = [];
  if (Array.isArray(raw["consumers"])) {
    for (const item of raw["consumers"]) {
      if (!isPlainRecord(item)) continue;
      consumers.push({
        name: readStr(item, "name"),
        stream: readStr(item, "stream"),
        durableName: readStr(item, "durableName"),
        filterSubject: readStr(item, "filterSubject"),
        ackPolicy: readStr(item, "ackPolicy"),
        deliverPolicy: readStr(item, "deliverPolicy"),
        numPending: readNum(item, "numPending"),
        numAckPending: readNum(item, "numAckPending"),
        numRedelivered: readNum(item, "numRedelivered"),
        created: readStr(item, "created"),
      });
    }
  }
  return { stream: readStr(raw, "stream"), consumers };
}

function parsePublishResult(raw: unknown): PublishResult {
  if (!isPlainRecord(raw)) {
    return { subject: "", bytes: 0, publishedAt: "" };
  }
  return {
    subject: readStr(raw, "subject"),
    bytes: readNum(raw, "bytes"),
    publishedAt: readStr(raw, "publishedAt"),
  };
}

function parseWatchedMessage(raw: unknown): WatchedMessage {
  if (!isPlainRecord(raw)) {
    return { subject: "", payload: "", headers: {}, timestamp: "" };
  }
  const headers: Record<string, string> = {};
  if (isPlainRecord(raw["headers"])) {
    for (const [k, v] of Object.entries(raw["headers"])) {
      if (typeof v === "string") headers[k] = v;
    }
  }
  return {
    subject: readStr(raw, "subject"),
    payload: readStr(raw, "payload"),
    headers,
    timestamp: readStr(raw, "timestamp"),
  };
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) {
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  }
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

function tryParseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return { payload: text };
  }
}

const STREAM_COLUMNS: readonly DataTableColumn<StreamSummary>[] = [
  {
    id: "name",
    header: "Stream",
    sortable: true,
    accessor: (s) => s.name,
    cell: (s) => <span className="font-mono font-medium">{s.name}</span>,
  },
  {
    id: "subjects",
    header: "Subjects",
    accessor: (s) => s.subjects.join(", "),
    cell: (s) => (
      <span className="font-mono text-xs text-muted-foreground">
        {s.subjects.join(", ")}
      </span>
    ),
  },
  {
    id: "messages",
    header: "Messages",
    sortable: true,
    align: "right",
    accessor: (s) => s.messages,
  },
  {
    id: "bytes",
    header: "Size",
    sortable: true,
    align: "right",
    accessor: (s) => s.bytes,
    cell: (s) => <span className="tabular-nums">{formatBytes(s.bytes)}</span>,
  },
  {
    id: "consumers",
    header: "Consumers",
    sortable: true,
    align: "right",
    accessor: (s) => s.consumers,
  },
  {
    id: "storage",
    header: "Storage",
    accessor: (s) => s.storage,
    cell: (s) => (
      <StatusBadge tone="neutral" size="sm">
        {s.storage}
      </StatusBadge>
    ),
  },
];

const CONSUMER_COLUMNS: readonly DataTableColumn<ConsumerSummary>[] = [
  {
    id: "name",
    header: "Consumer",
    sortable: true,
    accessor: (c) => c.name,
    cell: (c) => <span className="font-mono font-medium">{c.name}</span>,
  },
  {
    id: "filterSubject",
    header: "Filter Subject",
    accessor: (c) => c.filterSubject || "*",
    cell: (c) => (
      <span className="font-mono text-muted-foreground">
        {c.filterSubject || "*"}
      </span>
    ),
  },
  {
    id: "ackPolicy",
    header: "Ack Policy",
    accessor: (c) => c.ackPolicy,
  },
  {
    id: "numPending",
    header: "Pending",
    sortable: true,
    align: "right",
    accessor: (c) => c.numPending,
  },
  {
    id: "numAckPending",
    header: "Ack Pending",
    sortable: true,
    align: "right",
    accessor: (c) => c.numAckPending,
  },
];

export default function StreamsPanel() {
  const { component } = useComponent();
  const canCreateStream = useCanAction("create-stream");
  const canPublish = useCanAction("publish");

  const listStreamsAction = useAction<
    Record<string, never>,
    { readonly streams: readonly StreamSummary[] }
  >("list-streams", { parse: parseListStreams });

  const listConsumersAction = useAction<
    { stream: string },
    { readonly stream: string; readonly consumers: readonly ConsumerSummary[] }
  >("list-consumers", { parse: parseListConsumers });

  const createStreamAction = useAction<
    {
      name: string;
      subjects: string[];
      retention: "limits" | "interest" | "workqueue";
      storage: "file" | "memory";
    },
    StreamSummary | null
  >("create-stream", { parse: parseStream });

  const publishAction = useAction<
    { subject: string; payload: string; headers?: Record<string, string> },
    PublishResult
  >("publish", { parse: parsePublishResult });

  const watchStream = useStreamAction<{ subject: string }, WatchedMessage>(
    "watch-subject",
    { parse: parseWatchedMessage },
  );

  const [selectedStreamName, setSelectedStreamName] = useState<string | null>(
    null,
  );
  const [newStreamName, setNewStreamName] = useState("");
  const [newStreamSubjects, setNewStreamSubjects] = useState("");

  const [publishSubject, setPublishSubject] = useState("orders.created");
  const [publishPayload, setPublishPayload] = useState(
    '{\n  "orderId": "ord_123",\n  "status": "created"\n}',
  );

  const [watchPattern, setWatchPattern] = useState("orders.>");
  const [selectedMsgIdx, setSelectedMsgIdx] = useState<number | null>(null);

  const runListStreams = listStreamsAction.run;
  const runListConsumers = listConsumersAction.run;

  const refreshStreams = useCallback(() => {
    void runListStreams({});
  }, [runListStreams]);

  useEffect(() => {
    refreshStreams();
  }, [refreshStreams]);

  useEffect(() => {
    if (!selectedStreamName) return;
    void runListConsumers({ stream: selectedStreamName });
  }, [runListConsumers, selectedStreamName]);

  const streams = listStreamsAction.data?.streams ?? [];

  const watchedMessages = useMemo(() => {
    const list: { readonly id: string; readonly message: WatchedMessage }[] =
      [];
    let seq = 0;
    for (const ev of watchStream.events) {
      if (ev.data) {
        seq += 1;
        list.push({
          id: `${ev.data.timestamp}-${ev.data.subject}-${seq}`,
          message: ev.data,
        });
      }
    }
    return list;
  }, [watchStream.events]);

  const selectedMessage =
    selectedMsgIdx !== null
      ? (watchedMessages[selectedMsgIdx]?.message ?? null)
      : (watchedMessages[watchedMessages.length - 1]?.message ?? null);

  const handleCreateStream = async () => {
    const name = newStreamName.trim();
    const subjects = newStreamSubjects
      .split(",")
      .map((s) => s.trim())
      .filter((s) => s.length > 0);
    if (!name || subjects.length === 0) return;

    await createStreamAction.run({
      name,
      subjects,
      retention: "limits",
      storage: "file",
    });
    setNewStreamName("");
    setNewStreamSubjects("");
    await listStreamsAction.run({});
  };

  const handlePublish = async () => {
    const subject = publishSubject.trim();
    if (!subject) return;
    await publishAction.run({
      subject,
      payload: publishPayload,
    });
  };

  return (
    <div className="flex h-full flex-col gap-3 p-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <h2 className="text-sm font-semibold text-foreground">
            Streams &amp; Subjects
          </h2>
          <StatusBadge tone="neutral" size="sm">
            {component.name}
          </StatusBadge>
          {watchStream.isStreaming && (
            <StatusBadge tone="success" size="sm" dot pulse>
              Watching {watchPattern}
            </StatusBadge>
          )}
        </div>

        <Button
          size="sm"
          variant="outline"
          isDisabled={listStreamsAction.isLoading}
          onPress={refreshStreams}
        >
          Refresh Streams
        </Button>
      </div>

      {listStreamsAction.error && (
        <ErrorState
          compact
          title="Failed to list JetStream streams"
          error={listStreamsAction.error}
          onRetry={refreshStreams}
        />
      )}

      <SplitPane
        direction="horizontal"
        defaultSize={52}
        minSize={30}
        maxSize={70}
        className="min-h-0 flex-1 rounded-lg border border-border"
        first={
          <div className="flex h-full flex-col gap-3 overflow-auto p-3">
            <DataTable
              data={streams}
              columns={STREAM_COLUMNS}
              isLoading={listStreamsAction.isLoading}
              searchable
              searchPlaceholder="Filter streams..."
              compact
              stickyHeader
              pageSize={20}
              onRowClick={(row) => setSelectedStreamName(row.name)}
              emptyTitle="No JetStream streams"
              emptyDescription="Create a JetStream stream below to start persisting messages."
            />

            {canCreateStream && (
              <div className="flex flex-wrap items-end gap-2 rounded-lg border border-border bg-surface/50 p-2.5">
                <div className="min-w-32 flex-1 space-y-1">
                  <label
                    htmlFor="nats-stream-name"
                    className="text-xs font-medium text-muted-foreground"
                  >
                    Stream Name
                  </label>
                  <Input
                    id="nats-stream-name"
                    value={newStreamName}
                    onChange={(e) => setNewStreamName(e.target.value)}
                    placeholder="ORDERS"
                  />
                </div>
                <div className="min-w-44 flex-[2] space-y-1">
                  <label
                    htmlFor="nats-stream-subjects"
                    className="text-xs font-medium text-muted-foreground"
                  >
                    Subjects (comma-separated)
                  </label>
                  <Input
                    id="nats-stream-subjects"
                    value={newStreamSubjects}
                    onChange={(e) => setNewStreamSubjects(e.target.value)}
                    placeholder="orders.>"
                  />
                </div>
                <ActionButton
                  size="sm"
                  isLoading={createStreamAction.isLoading}
                  isDisabled={
                    newStreamName.trim().length === 0 ||
                    newStreamSubjects.trim().length === 0
                  }
                  loadingLabel="Creating..."
                  onAction={handleCreateStream}
                >
                  Create Stream
                </ActionButton>
              </div>
            )}

            {createStreamAction.error && (
              <ErrorState
                compact
                title="Stream creation failed"
                error={createStreamAction.error}
              />
            )}

            <div className="space-y-1.5">
              <div className="flex items-center justify-between">
                <h3 className="text-xs font-semibold text-foreground">
                  {selectedStreamName
                    ? `Consumers for ${selectedStreamName}`
                    : "Consumers"}
                </h3>
              </div>
              {!selectedStreamName ? (
                <EmptyState
                  compact
                  title="Select a stream"
                  description="Click any stream above to view its JetStream consumers."
                />
              ) : listConsumersAction.error ? (
                <ErrorState
                  compact
                  title="Failed to list consumers"
                  error={listConsumersAction.error}
                  onRetry={() => {
                    void listConsumersAction.run({
                      stream: selectedStreamName,
                    });
                  }}
                />
              ) : (
                <DataTable
                  data={listConsumersAction.data?.consumers ?? []}
                  columns={CONSUMER_COLUMNS}
                  isLoading={listConsumersAction.isLoading}
                  compact
                  pageSize={10}
                  emptyTitle="No consumers"
                />
              )}
            </div>
          </div>
        }
        second={
          <div className="flex h-full flex-col overflow-hidden p-3">
            <Tabs
              defaultSelectedKey="watch"
              className="flex h-full flex-col gap-3"
            >
              <TabsList>
                <TabsTrigger id="watch">
                  Subject Watcher ({watchedMessages.length})
                </TabsTrigger>
                <TabsTrigger id="publish">Publish Message</TabsTrigger>
              </TabsList>

              <TabsContent
                id="watch"
                className="flex min-h-0 flex-1 flex-col gap-2.5"
              >
                <div className="flex flex-wrap items-center gap-2">
                  <Input
                    value={watchPattern}
                    onChange={(e) => setWatchPattern(e.target.value)}
                    placeholder="orders.>"
                    aria-label="Subject pattern"
                    className="flex-1 font-mono"
                    disabled={watchStream.isStreaming}
                  />
                  {watchStream.isStreaming ? (
                    <Button
                      size="sm"
                      variant="destructive"
                      onPress={() => watchStream.stop()}
                    >
                      Stop
                    </Button>
                  ) : (
                    <Button
                      size="sm"
                      isDisabled={watchPattern.trim().length === 0}
                      onPress={() => {
                        setSelectedMsgIdx(null);
                        void watchStream.start({
                          subject: watchPattern.trim(),
                        });
                      }}
                    >
                      Start Watching
                    </Button>
                  )}
                  <Button
                    size="sm"
                    variant="outline"
                    isDisabled={watchedMessages.length === 0}
                    onPress={() => {
                      setSelectedMsgIdx(null);
                      watchStream.clear();
                    }}
                  >
                    Clear
                  </Button>
                </div>

                {watchStream.error && (
                  <ErrorState
                    compact
                    title="Stream interrupted"
                    error={watchStream.error}
                  />
                )}

                {watchedMessages.length === 0 ? (
                  <EmptyState
                    compact
                    title={
                      watchStream.isStreaming
                        ? `Listening on ${watchPattern}...`
                        : "Not watching"
                    }
                    description="Enter a NATS subject or wildcard (e.g. orders.>) and click Start Watching to stream live messages."
                  />
                ) : (
                  <div className="flex min-h-0 flex-1 flex-col gap-2">
                    <div className="max-h-44 overflow-auto rounded-lg border border-border bg-surface/50 divide-y divide-border">
                      {watchedMessages.map((entry, idx) => (
                        <button
                          key={entry.id}
                          type="button"
                          onClick={() => setSelectedMsgIdx(idx)}
                          className="flex w-full cursor-pointer items-center justify-between gap-2 px-2.5 py-1.5 text-left text-xs hover:bg-muted/60"
                        >
                          <span className="truncate font-mono font-medium text-foreground">
                            {entry.message.subject}
                          </span>
                          <span className="shrink-0 font-mono text-[11px] text-muted-foreground tabular-nums">
                            {entry.message.timestamp}
                          </span>
                        </button>
                      ))}
                    </div>

                    {selectedMessage && (
                      <JsonViewer
                        value={{
                          subject: selectedMessage.subject,
                          timestamp: selectedMessage.timestamp,
                          headers: selectedMessage.headers,
                          data: tryParseJson(selectedMessage.payload),
                        }}
                        rootName={selectedMessage.subject}
                        searchable
                        copyable
                        className="min-h-0 flex-1"
                      />
                    )}
                  </div>
                )}
              </TabsContent>

              <TabsContent
                id="publish"
                className="flex min-h-0 flex-1 flex-col gap-2.5"
              >
                <div className="space-y-1">
                  <label
                    htmlFor="nats-publish-subject"
                    className="text-xs font-medium text-muted-foreground"
                  >
                    Subject
                  </label>
                  <Input
                    id="nats-publish-subject"
                    value={publishSubject}
                    onChange={(e) => setPublishSubject(e.target.value)}
                    placeholder="orders.created"
                    className="font-mono"
                  />
                </div>

                <div className="space-y-1">
                  <div className="text-xs font-medium text-muted-foreground">
                    Payload
                  </div>
                  <CodeEditor
                    value={publishPayload}
                    onChange={setPublishPayload}
                    language="json"
                    minHeight="160px"
                    ariaLabel="Message payload"
                  />
                </div>

                <div className="flex items-center justify-between gap-2">
                  <div>
                    {publishAction.data && (
                      <StatusBadge tone="success" size="sm" dot>
                        Published {publishAction.data.bytes} B to{" "}
                        {publishAction.data.subject}
                      </StatusBadge>
                    )}
                  </div>
                  <ActionButton
                    size="sm"
                    isLoading={publishAction.isLoading}
                    isDisabled={
                      !canPublish || publishSubject.trim().length === 0
                    }
                    loadingLabel="Publishing..."
                    onAction={handlePublish}
                  >
                    Publish Message
                  </ActionButton>
                </div>

                {publishAction.error && (
                  <ErrorState
                    compact
                    title="Publish failed"
                    error={publishAction.error}
                  />
                )}
              </TabsContent>
            </Tabs>
          </div>
        }
      />
    </div>
  );
}
