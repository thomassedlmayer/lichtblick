# Message pipeline: changes from `main`

This document compares local `main` with the current working tree. It includes
tracked edits and new channel-related files, not just committed changes.

All comparisons use `main` as the baseline. The working tree adds independent
converter outputs, output settings, native and virtual channel discovery,
selection, playback, historical reads, and inspection UI. Intermediate branch
implementations are outside this comparison.

Interface excerpts below omit unchanged members. They describe the implementation
in the working tree, rather than a proposed API.

## Architectural summary

On `main`, a topic name often serves three purposes: transport selection, stream
identity, and the key for rendering state and saved settings. That assumes one
native schema and one independently configurable output per topic.

The new implementation separates these responsibilities:

| Concept | Responsibility |
| --- | --- |
| Topic | Source name and grouping for streams; still used to aggregate transport subscriptions. |
| Native channel | One source stream, with its own identity and decoding information. |
| Virtual channel | One converter registration applied to one native input channel. |
| Schema | Describes message structure and selects compatible converters/render handlers. It does not uniquely identify a producer. |
| Render stream | Advertised channel ID, real topic, schema, label, canonical settings path and conversion metadata for renderer state. |
| Output settings key | Addresses per-output overrides in saved configuration; separate from runtime channel identity. |
| Serialized selection alias | A render stream's `legacyKey`, used to read and save Image/camera selections. |

For example, `/data` can contain native channels A and B, plus converter X and
converter Y applied to A. Even when X and Y produce the same schema, they have
different virtual channel IDs and can have separate visibility and settings.
All four streams retain `/data` as their message topic.

```mermaid
flowchart LR
    S[Source channels] --> D[Decode by native channel]
    D --> P[Pipeline: aggregate by topic, filter by channel]
    P --> A[Panel adapter]
    A --> N[Selected native events]
    A --> C[Selected converters with panel-specific settings]
    C --> V[Virtual-channel events]
    N --> R[Panel / renderer]
    V --> R
    R --> O[State and settings per output]
```

Conversions remain local to each consuming panel adapter. Virtual channel
discovery does not create a global conversion stage or share conversion results
between panels.

## Public extension interfaces

Source: [packages/suite/src/index.ts](packages/suite/src/index.ts).

### New `Channel` type and `RenderState.channels`

There is no equivalent channel catalog on `main`. Previously, panels discovered
topics and optional destination schema names through `RenderState.topics`.

```ts
// Added
export type Channel = {
  id: string;
  topic: string;
  schemaName: string;
  source:
    | { kind: "native" }
    | { kind: "converted"; inputChannelId: string; converterId: string };
};

export type RenderState = {
  // Existing
  topics?: Topic[];
  // Added
  channels?: Channel[];
};
```

IDs are opaque identities within the current data source. Consumers should use
the advertised ID rather than reconstructing one from labels.

### `Topic`: source identity and exact conversion discovery

```ts
// main
export type Topic = {
  name: string;
  schemaName: string;
  convertibleTo?: readonly string[];
};

// Current: all previous members remain; these are added
export type Topic = {
  channelId?: string;
  conversionOutputs?: readonly {
    converterId: string;
    schemaName: string;
    displayName?: string;
    defaultConfig?: unknown;
  }[];
  // ...unchanged members
};
```

`convertibleTo` remains available for legacy consumers. Unlike destination schema
names, `conversionOutputs` can distinguish two registrations with the same schema
pair. Multiple advertised topic entries can now share `name`.

### `Subscription`: exact channel and converter selection

```ts
// main: relevant selection members
export type Subscription = {
  topic: string;
  convertTo?: string;
  // ...preload, sampling, etc.
};

// Current: added members
export type Subscription = {
  channelId?: string;
  converterId?: string;
  // ...unchanged members
};
```

| Selection | Behavior |
| --- | --- |
| `{ topic }` | Retains topic-wide native delivery. |
| `{ topic, convertTo }` | Retains legacy schema-based converter selection. |
| `{ topic, convertTo, converterId }` | Requests an exact converter registration. An unavailable registration does not fall back. |
| `{ topic, channelId }` with a native ID | Selects exactly that native stream. |
| `{ topic, channelId }` with a virtual ID | Resolves to its native input plus its exact converter and destination schema. |
| Unknown explicit channel ID | Delivers no messages. |

An explicit native channel selection clears conversion selectors during channel
resolution. An explicit virtual selection supplies them from the channel catalog.

### `MessageEvent`: stream identity and output provenance

On `main`, an event already carries `topic`, `schemaName`, timestamps, payload,
optional `topicConfig`, and optional `originalMessageEvent`. Those members remain.

```ts
// Added types
export type TopicOutput =
  | {
      kind: "original";
      sourceSchemaName: string;
      sourceChannelId?: string;
    }
  | {
      kind: "converted";
      sourceSchemaName: string;
      converterId: string;
      sourceChannelId?: string;
    };

export type TopicOutputDescriptor = {
  channelId?: string;
  topic: string;
  schemaName: string;
  output: TopicOutput;
};

// Added MessageEvent members
export type MessageEvent<T = unknown> = {
  channelId?: string;
  output?: TopicOutput;
  // ...unchanged members
};
```

A converted event carries the virtual channel ID, destination `schemaName`, and
converter output metadata. Its `topic` remains the source topic, and its input
remains accessible through `originalMessageEvent`. Missing `output` metadata
denotes original data. Renderer routing uses the event's channel ID, with a logical
topic/schema and converter fallback for events without IDs.

### `SubscribeMessageRangeArgs`: matching historical selection

```ts
// main: relevant members
export type SubscribeMessageRangeArgs = {
  topic: string;
  convertTo?: string;
  onNewRangeIterator: (
    batchIterator: AsyncIterable<Immutable<MessageEvent[]>>,
  ) => Promise<void>;
};

// Current: added members
export type SubscribeMessageRangeArgs = {
  channelId?: string;
  converterId?: string;
  // ...unchanged members
};
```

The panel adapter resolves virtual selection to a native range read and then
applies the selected conversion. Current-frame and range delivery use the same
channel catalog and original-message selection rules.

### Converter registration and settings contracts

```ts
// Added to RegisterMessageConverterArgs<Src>
id?: string;
displayName?: string;

// Added to SettingsTree
topicOutputs?: readonly TopicOutputDescriptor[];

// Added to SettingsTreeNode
labelBadge?: { text: string; tooltip?: string };
```

Previously, registration identity was effectively based on extension and schema
pair. Registration now derives a converter ID from the extension's qualified
name and explicit `id`, falling back to the schema pair when `id` is omitted.
Duplicate registration identities are rejected. Two registrations for the same
pair therefore need distinct explicit IDs.

The signatures of `PanelSettings.settings` and `PanelSettings.handler` do not
change. Their behavior gains an output-aware path: opted-in panels supply an
isolated output config, and handler action paths are translated to the existing
`["topics", topicName, ...]` convention.

## Internal player and pipeline interfaces

Sources: [players/types.ts](packages/suite-base/src/players/types.ts) and
[MessagePipeline/types.ts](packages/suite-base/src/components/MessagePipeline/types.ts).

### Shared subscription resolution

On `main`, transport subscriptions select topics and conversion dispatch uses
topic/schema collation. The working tree adds a shared internal
[`ResolvedSubscription`](packages/suite-base/src/components/PanelExtensionAdapter/subscriptionResolution.ts)
representation for channel-aware selections. It separates a topic-wide or exact
native input from the requested native or converted output, retains delivery
options, and records the selected converters and sampling eligibility.

Resolution is memoized by the subscription-list, discovered-topic and installed-
converter array references. Transport payloads and live delivery reuse the resolved
selections when those inputs match. `subscriptionPayload()` derives native player
requests; `collateResolvedSubscriptions()` derives native-delivery subscriptions
and converter dispatch maps. Preloaded history filters the resolved selections
before deriving its dispatch map. Range reads pass their resolution snapshot to
the iterator so the native read and conversion dispatch agree. Raw Messages also
uses the shared resolution for transport selection and conversion.

Topic-wide requests stay topic-wide; unavailable explicit channel IDs produce no
resolved selection. Legacy conversion requests retain namespace preference and
the same-schema native shortcut, while exact converter requests retain their
registration identity. Updated topic or converter array references produce a new
resolution for subsequent calls; an already-open range iterator keeps its supplied
snapshot. Sampling authorization remains conservative, and preload reads retain full history.
Only selection metadata is shared: conversion execution, effective settings and
stateful converter configuration caches remain local to each consumer.

### Native discovery and subscriptions

```ts
// Added to internal Topic; existing name/schema/decoding members remain
channelId?: string;

// Added to SubscribePayload; existing topic/preload/sampling members remain
channelIds?: string[];
```

The internal selector is plural because requests from several consumers are
merged for transport:

- Omitted `channelIds` means every native channel on the topic.
- An empty array means no channels.
- Two explicit selections merge by union.
- Any topic-wide request makes the merged selection topic-wide.

`TopicSelection` remains a map keyed by topic name. Its existing subscription
values now carry channel selections; the map itself is not replaced by a map
keyed by channel.

### Batch iteration and point-in-time reads

```ts
// main: Player and MessagePipelineContext
getBatchIterator: (
  topic: string,
  options?: { start?: Time; end?: Time },
) => AsyncIterableIterator<Readonly<IteratorResult>> | undefined;

// Current: Player and MessagePipelineContext
getBatchIterator: (
  topic: string,
  options?: { start?: Time; end?: Time; channelId?: string },
) => AsyncIterableIterator<Readonly<IteratorResult>> | undefined;

// main: MessagePipelineContext
getMessageAtTime: (topic: string, time: Time) => Promise<MessageEvent | undefined>;

// Current: MessagePipelineContext
getMessageAtTime: (
  topic: string,
  time: Time,
  channelId?: string,
) => Promise<MessageEvent | undefined>;
```

These internal channel arguments select native inputs. Virtual selections are
resolved in the panel adapter, where converter settings belong.

`Player.getBackfillMessages` retains its signature. Its existing topic selection
argument gains channel filtering through `SubscribePayload.channelIds`. MCAP
backfill now returns the latest message per selected channel, rather than stopping
after the first message for a topic.

### Adapter support interfaces

Source: [PanelExtensionAdapter/types.ts](packages/suite-base/src/components/PanelExtensionAdapter/types.ts).

```ts
// Added to DraggedMessagePath
channelId?: string;

// Added to CreateMessageRangeIteratorParams
channelId?: string;
converterId?: string;
resolvedConversions?: TopicSchemaConversions;
config?: TopicOutputConfig;
panelType?: string;

// BuiltinPanelExtensionContext extends the settings editor internally
updatePanelSettingsEditor: (
  settings: SettingsTree,
  options?: { handlesTopicOutputSettings: boolean },
) => void;
```

`InstalledMessageConverter` also gains optional `converterId` and `extensionName`.
The ID is assigned during registration; optionality supports legacy in-process
fixtures.

## Rendering and saved settings

Sources: [IRenderer.ts](packages/suite-base/src/panels/ThreeDeeRender/IRenderer.ts),
[renderStreams.ts](packages/suite-base/src/util/renderStreams.ts),
and [topicOutput.ts](packages/suite-base/src/util/topicOutput.ts).

### Configuration storage

```ts
// main: RendererConfig
topics: Record<string, Partial<BaseSettings> | undefined>;

// Current: topics remains; this is added
topicOutputs?: Record<string, Record<string, Partial<BaseSettings>>>;
```

The new storage is `topicOutputs[topicName][outputKey]`. An output key encodes
topic, source schema, original/converted kind, converter ID for converted outputs,
and optional source channel identity. Source channel identity is included in
render descriptors when native channels share both topic and schema name.

Output-specific settings nodes generally use paths shaped as
`["topics", topicName, channelId, ...]`. The advertised channel ID addresses the
node; persistence maps it back to the existing serialized `topicOutputs` key.
Editing a grouped native output creates its own override instead of changing the
legacy topic defaults inherited by sibling outputs. A topic with
one native stream and no converter outputs also retains the original
`["topics", topicName, ...]` settings path.

Effective settings merge panel defaults and converter defaults with the saved
output override. If no output override exists, legacy `topics[topicName]` settings
are used as fallback. Channel-specific lookup can also fall back to an existing
output override without the channel qualifier. Reads do not write a migration
into the layout.

### Added renderer boundary methods

These methods have no equivalent output-aware contract on `main`:

```ts
readonly renderStreams: readonly RenderStream[];
getTopicSettings(): Readonly<Record<string, Partial<BaseSettings> | undefined>>;
getRenderStreamId(event: Pick<MessageEvent, "topic" | "schemaName" | "output" | "channelId">): string;
getStreamTopic(channelId: string): string;
resolveTopicOutput(key: string | undefined, schemas: ReadonlySet<string>): string | undefined;
getTopicLabel(key: string): string;
getTopicSettingsPath(channelId: string): string[];
topicSettingsPathInfo(path: readonly string[]): { key: string; fields: string[] };
saveTopicSetting(path: readonly string[], value: unknown): void;
setTopicSettings(draft: RendererConfig, key: string, settings: Partial<BaseSettings>): void;
```

The topic-named settings methods currently retain compatibility behavior.
`getTopicSettings()` includes saved topic-name entries plus effective settings
indexed by channel ID. `getTopicLabel()` resolves a channel ID, while
`setTopicSettings()` and `saveTopicSetting()` map runtime selections back to saved
topic/output keys. These methods do not yet form a channel-only settings API.

On `main`, the renderer consumes `Topic` entries and indexes them by real topic
name in `topicsByName`. Renderables use `MessageEvent.topic` to identify their
state and look up topic settings. There is no `RenderStream` descriptor or public
`Channel` catalog.

The working tree adds the internal `RenderStream` descriptor: `channelId`
identifies one native channel or converter output at runtime, while `topic`
contains the real topic name. It also carries the schema, display labels and
conversion metadata. Renderer state can therefore distinguish streams sharing
the same topic and schema. The public `Channel` type is also added relative to
`main`; it advertises stream identity, while `RenderStream` provides the
renderer-specific view and settings compatibility metadata.

Descriptors consume `RenderState.channels` and the advertised
converter metadata; the shared discovery helper supports hosts without a catalog.
Panels use the catalog's opaque virtual IDs directly in subscriptions.
`Renderer` indexes streams by channel ID. ID-free events use logical topic/schema
and converter identity; ambiguous logical matches do not choose a native channel.
Schema handlers remain schema-based, while renderable state uses channel IDs.
Renderable user data gains `streamId` for state and settings lookup. Its existing
`topic` field continues to hold the real topic name for picking and Object Details.

Layouts from `main` retain their topic settings and real-topic Image/camera
selections. The working tree adds per-output storage and serialized output-selection
aliases, exposed by a descriptor's `legacyKey`. Runtime settings lookup uses
channel IDs; saved settings use the topic/output keys described above and inherit
topic settings when no output override exists. Reads do not migrate layouts. Missing explicit
selections remain unavailable, overrides survive channel removal, and ambiguous
unqualified output selections do not pick one of several channels. Legacy real-topic
selections retain their first supported output behavior.

Settings match topic, source schema, conversion kind and converter; duplicate
inputs additionally use source channel IDs. File replacement retains matching
logical settings, while a changed source schema or converter identity does not reuse an output
override. Reordering catalog entries does not change settings. Reordering sources
can reassign `source:<index>:` IDs to otherwise indistinguishable streams; the
existing layout format cannot detect that reassignment. Neither channel IDs nor
legacy output keys guarantee persistence across recordings. No extra durable
identity is provided.

### Settings tree addressing and errors

On `main`, scene extensions construct settings nodes and renderable error paths
under `["topics", realTopic]`; handlers use the topic segment to identify the
renderable and save settings directly into `config.topics[realTopic]`.

The current implementation constructs settings nodes, renderable paths and errors
at each render stream's canonical `settingsPath`. Output groups use
`["topics", realTopic, channelId]`, while a lone native stream retains
`["topics", realTopic]`. `topicSettingsEntry()` supplies the path, display label
and converter badge. Handlers receive actions at those paths and use
`topicSettingsPathInfo()` to identify the stream and relative field path.
`SettingsManager` registers the supplied paths directly and dispatches actions
without changing their discriminators or paths.

Explicit topic group nodes expose aggregate visibility and fan out group toggles
to their output nodes. Errors are registered at the same paths as their controls.
When catalog changes move a lone native node into or out of a group, retained
renderables and errors move to that stream's new path without layout writes.
In Image-only mode, the calibration validator matches nodes by their canonical
paths, exempting supported image outputs while warning about visible 3D outputs.

### Converter settings and configuration propagation

On `main`, converter settings are merged into the real-topic node and custom
handlers receive that topic's configuration. The current implementation instead
resolves output descriptors to the exact converter registration and supplies
isolated effective output settings. `TopicOutputDescriptor.channelId` is optional:
descriptors with an ID address channel-based output nodes; descriptors without one
address serialized output-key nodes. Converter handlers retain their existing
`["topics", realTopic, ...fields]` action paths.

Default handling still precedes custom handling. Built-in 3D and Image panels
resolve the exact converter and run its handler against isolated effective output
settings after the renderer's default settings handler. The adapter passes the
existing extension catalog store across the panel's separate React root; the
panel subscribes directly to converter registrations without depending on an
inherited React provider or recreating the panel when converters change.
They write the final
settings through `renderer.updateConfig`, refresh the settings nodes, and use
`configChange`, React panel state, and the existing debounced save lifecycle.
The adapter is told that these panels handle output settings, so it does not
apply or save the action again. Other panels retain adapter-side handling.
There is no separate output-configuration callback. Saved configuration changes
trigger current-frame and preloaded-history reconversion through the existing
render-state builder; unchanged effective settings retain their cached identity.

## Behavior changes at each pipeline boundary

| Boundary | `main` | Current working tree |
| --- | --- | --- |
| MCAP discovery | Indexed discovery collapses channels by topic name. | Indexed and unindexed readers advertise individual native channels. Topic statistics aggregate counts. |
| WebSocket discovery | Rejects distinct advertised channels sharing a topic. | Retains and subscribes to matching channel IDs independently. |
| Multiple recordings | Topic-oriented merging. | Qualifies explicit IDs with `source:<index>:` and translates selectors back to source-local IDs. |
| Deserialization | Decoder lookup by topic. | Decoder lookup by channel, or logical topic/schema identity for legacy sources. |
| Sampling | Pending latest message keyed by topic. | Pending latest message keyed by channel; adapter sampling is conservatively disabled for multi-entry topics. |
| Subscription dispatch | Topic membership determines delivery. | Topic lookup narrows candidates, then channel matching determines delivery. |
| Last-message replay | One last message per topic; subscription changes compared by topic. | Separate explicit channel messages; switching channels on the same topic can replay the newly selected stream. |
| Seek/backfill | Topic is generally the unit of latest-message coverage. | Selected channels are backfilled independently; pipeline replay cache clears on seek or player changes. |
| Converter selection | Destination schema selects a matching registration. | Optional exact converter/channel selection; conversion uses the actual event schema. |
| 3D latest-message reduction | Groups messages by topic. | Groups by channel/output identity so native and converted producers do not displace each other. |
| 3D configuration | One visibility/settings block per topic. | Independent output settings and rendering keys, with legacy fallback. |
| Inspection UI | Primarily topic/message-path selection. | Channels inspector and Raw Messages can select native or converted streams; channel IDs are saved separately from message-path syntax. |

## Compatibility and remaining limits

- Existing optional-field-free subscriptions remain usable. Sources without
  explicit channel IDs get logical native identities derived from topic/schema.
- Topic names on events are unchanged. Renderer state uses advertised channel IDs;
  saved per-output settings use serialized topic/output keys, while Image/camera
  selections use the descriptor's serialized selection alias.
- Channel IDs are source-local, not durable across reordered recordings or live
  reconnects that assign different numbers. Saved selections depending on those
  IDs have the same limitation.
- Per-channel decoding does not resolve the global datatype registry's schema-name
  collisions. Conflicting same-name schema definitions still need a channel-scoped
  metadata registry for accurate field discovery.
- Channel-aware backfill currently bypasses the caching source's backfill cache:
  topic-level cache completeness cannot establish per-channel coverage.
- Raw Messages exposes channel-aware selection, including independent comparison
  selections. Other panels still need channel-aware pickers.
- This is an incremental extension of the topic-based pipeline. Topic-keyed
  structures and legacy schema lookup paths still exist; the implementation does
  not replace every topic-based interface with a channel-based one.

## Relevant verification coverage

The working tree contains tests for exact native/virtual selection, unavailable
IDs, producer-specific converter settings, range delivery, same-name schema
decoding, per-channel sampling and backfill, combined-recording namespaces, and
seeking with synchronized channels. Useful entry points:

- [Adapter channel access](packages/suite-base/src/components/PanelExtensionAdapter/channelAccess.test.ts)
- [Subscription resolution](packages/suite-base/src/components/PanelExtensionAdapter/subscriptionResolution.test.ts)
- [Range subscription](packages/suite-base/src/components/PanelExtensionAdapter/useSubscribeMessageRange.test.ts)
- [MCAP channel access](packages/suite-base/src/players/IterablePlayer/Mcap/channelAccess.test.ts)
- [Seek channels](packages/suite-base/src/players/IterablePlayer/seekChannels.test.ts)
- [Pipeline subscriptions](packages/suite-base/src/components/MessagePipeline/subscriptions.test.ts)
- [Pipeline store](packages/suite-base/src/components/MessagePipeline/store.test.ts)

These references describe test coverage present in source, not a test pass result.
