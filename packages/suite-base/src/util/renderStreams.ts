// SPDX-FileCopyrightText: Copyright (C) 2023-2026 Bayerische Motoren Werke Aktiengesellschaft (BMW AG)<lichtblick@bmwgroup.com>
// SPDX-License-Identifier: MPL-2.0

// SPDX-FileCopyrightText: Copyright (C) 2026 Bayerische Motoren Werke Aktiengesellschaft (BMW AG)<lichtblick@bmwgroup.com>
// SPDX-License-Identifier: MPL-2.0

import * as _ from "lodash-es";

import { Channel, Topic, TopicOutput, TopicOutputDescriptor } from "@lichtblick/suite";

import { advertisedChannels } from "./channels";
import { outputSettingsPath, topicOutputKey } from "./topicOutput";

export type RenderStream = TopicOutputDescriptor & {
  channelId: string;
  /** Canonical runtime settings address; saved layout keys remain a separate boundary. */
  settingsPath: readonly string[];
  /** Serialized selection alias only; never used as runtime identity. */
  legacyKey: string;
  label: string;
  convertibleTo?: readonly string[];
  converterLabel?: string;
  defaultConfig?: unknown;
};

/** Runtime identity comes from shared channel discovery; serialized aliases stay at the boundary. */
export function renderStreams(
  topics: readonly Topic[] | undefined,
  catalog?: readonly Channel[],
): RenderStream[] {
  const outputs: Omit<RenderStream, "settingsPath">[] = [];
  const channels = catalog ?? advertisedChannels(topics ?? []);
  for (const topic of topics ?? []) {
    const native = channels.find(
      (channel) =>
        channel.source.kind === "native" &&
        channel.topic === topic.name &&
        channel.schemaName === topic.schemaName &&
        (topic.channelId == undefined || channel.id === topic.channelId),
    );
    if (native == undefined) {
      continue;
    }
    const sameSchema = topics?.filter(
      (entry) => entry.name === topic.name && entry.schemaName === topic.schemaName,
    );
    const sourceChannelId = (sameSchema?.length ?? 0) > 1 ? topic.channelId : undefined;
    const channelIdentity = sourceChannelId == undefined ? {} : { sourceChannelId };
    const original: TopicOutput = {
      kind: "original",
      sourceSchemaName: topic.schemaName,
      ...channelIdentity,
    };
    const multipleSchemas =
      new Set(topics?.filter((entry) => entry.name === topic.name).map((entry) => entry.schemaName))
        .size > 1;
    outputs.push({
      legacyKey:
        multipleSchemas || sourceChannelId != undefined
          ? topicOutputKey(topic.name, original)
          : topic.name,
      channelId: native.id,
      topic: topic.name,
      schemaName: topic.schemaName,
      output: original,
      convertibleTo: topic.conversionOutputs == undefined ? topic.convertibleTo : undefined,
      label:
        sourceChannelId == undefined
          ? topic.schemaName
          : `${topic.schemaName} · channel ${sourceChannelId}`,
    });
    for (const conversion of topic.conversionOutputs ?? []) {
      const converted = channels.find(
        (channel) =>
          channel.topic === topic.name &&
          channel.source.kind === "converted" &&
          channel.source.inputChannelId === native.id &&
          channel.source.converterId === conversion.converterId,
      );
      if (converted == undefined) {
        continue;
      }
      const output: TopicOutput = {
        kind: "converted",
        sourceSchemaName: topic.schemaName,
        converterId: conversion.converterId,
        ...channelIdentity,
      };
      const converterName = conversion.displayName ?? conversion.converterId;
      const matchingConverters = new Set(
        topics
          ?.filter((entry) => entry.name === topic.name)
          .flatMap((entry) => entry.conversionOutputs ?? [])
          .filter((entry) => entry.schemaName === conversion.schemaName)
          .map((entry) => entry.converterId),
      );
      const converterSuffix = matchingConverters.size > 1 ? ` · ${converterName}` : "";
      const channelSuffix = sourceChannelId == undefined ? "" : ` · channel ${sourceChannelId}`;
      outputs.push({
        legacyKey: topicOutputKey(topic.name, output),
        channelId: converted.id,
        topic: topic.name,
        schemaName: conversion.schemaName,
        output,
        label: `${conversion.schemaName}${converterSuffix}${channelSuffix}`,
        converterLabel: `${converterName}${channelSuffix}`,
        defaultConfig: conversion.defaultConfig,
      });
    }
  }
  const unique = _.uniqBy(outputs, (output) => output.channelId);
  const counts = _.countBy(unique, (output) => output.topic);
  return unique.map((output) => ({
    ...output,
    settingsPath:
      output.output.kind === "original" && counts[output.topic] === 1
        ? ["topics", output.topic]
        : outputSettingsPath(output),
  }));
}
