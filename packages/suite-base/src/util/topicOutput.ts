// SPDX-FileCopyrightText: Copyright (C) 2023-2026 Bayerische Motoren Werke Aktiengesellschaft (BMW AG)<lichtblick@bmwgroup.com>
// SPDX-License-Identifier: MPL-2.0

import * as _ from "lodash-es";

import {
  Immutable,
  MessageEvent,
  SettingsTreeAction,
  TopicOutputDescriptor,
  TopicOutput,
} from "@lichtblick/suite";
import { InstalledMessageConverter } from "@lichtblick/suite-base/types/messageConverters";

export type TopicOutputConfig = {
  topics?: Readonly<Record<string, unknown>>;
  topicOutputs?: Readonly<Record<string, Readonly<Record<string, unknown>>>>;
};

export function getConverterId(converter: Immutable<InstalledMessageConverter>): string {
  return (
    converter.converterId ??
    JSON.stringify([
      converter.extensionId ?? "",
      converter.id ?? [converter.fromSchemaName, converter.toSchemaName],
    ])!
  );
}

export function topicOutputKey(topic: string, output: Immutable<TopicOutput>): string {
  return JSON.stringify([
    topic,
    output.sourceSchemaName,
    output.kind,
    output.kind === "converted" ? output.converterId : "",
    ...(output.sourceChannelId == undefined ? [] : [output.sourceChannelId]),
  ])!;
}

/** Preserve the action discriminator when adapting output paths for legacy handlers. */
export function withSettingsPath(
  action: SettingsTreeAction,
  path: readonly string[],
): SettingsTreeAction {
  switch (action.action) {
    case "update":
      return { ...action, payload: { ...action.payload, path } };
    case "perform-node-action":
      return { ...action, payload: { ...action.payload, path } };
    case "reorder-node":
      return { ...action, payload: { ...action.payload, path } };
  }
}

export function messageOutputKey(
  event: Pick<MessageEvent, "topic" | "schemaName" | "output">,
): string {
  return topicOutputKey(
    event.topic,
    event.output ?? { kind: "original", sourceSchemaName: event.schemaName },
  );
}

/** Preserve source channel identity when routing and sampling renderer messages. */
export function messageChannelOutputKey(
  event: Pick<
    MessageEvent,
    "topic" | "schemaName" | "output" | "channelId" | "originalMessageEvent"
  >,
): string {
  const sourceChannelId = event.originalMessageEvent?.channelId ?? event.channelId;
  return topicOutputKey(event.topic, {
    ...(event.output ?? { kind: "original", sourceSchemaName: event.schemaName }),
    ...(sourceChannelId == undefined ? {} : { sourceChannelId }),
  });
}

export function outputSettingsPath(descriptor: Immutable<TopicOutputDescriptor>): string[] {
  return [
    "topics",
    descriptor.topic,
    descriptor.channelId ?? topicOutputKey(descriptor.topic, descriptor.output),
  ];
}

/** Always return independent mutable settings; reading never writes to the layout. */
export function resolveOutputConfig(
  config: TopicOutputConfig | undefined,
  descriptor: Immutable<TopicOutputDescriptor>,
  defaults?: unknown,
  panelDefaults?: unknown,
): Record<string, unknown> {
  const override =
    config?.topicOutputs?.[descriptor.topic]?.[
      topicOutputKey(descriptor.topic, descriptor.output)
    ] ??
    config?.topicOutputs?.[descriptor.topic]?.[
      topicOutputKey(descriptor.topic, { ...descriptor.output, sourceChannelId: undefined })
    ];
  return _.merge(
    {},
    panelDefaults,
    defaults,
    override == undefined ? config?.topics?.[descriptor.topic] : undefined,
    override,
  );
}
