// SPDX-FileCopyrightText: Copyright (C) 2023-2026 Bayerische Motoren Werke Aktiengesellschaft (BMW AG)<lichtblick@bmwgroup.com>
// SPDX-License-Identifier: MPL-2.0

import * as _ from "lodash-es";
import memoizeWeak from "memoize-weak";

import { Subscription } from "@lichtblick/suite";
import { InternalSubscribePayload, Topic } from "@lichtblick/suite-base/players/types";
import { InstalledMessageConverter } from "@lichtblick/suite-base/types/messageConverters";
import { getConverterId } from "@lichtblick/suite-base/util/channelSettings";
import {
  channelCatalog,
  nativeChannelId,
  resolveChannelSubscription,
} from "@lichtblick/suite-base/util/channels";

export type ResolvedSubscription = {
  /** Effective public options, with a virtual selector resolved to its native input. */
  subscription: Subscription;
  input: { kind: "topic" } | { kind: "channel"; channelId: string };
  output:
    | { kind: "native" }
    | { kind: "converted"; schemaName: string; converterId?: string; channelId?: string };
  converters: { inputSchemaName: string; converter: InstalledMessageConverter }[];
  samplingAllowed: boolean;
};

/** Pure resolution shared by transport, live/history delivery and bounded range reads.
 * Only discovery/selection metadata is cached; conversion and settings remain panel-local.
 */
export const resolveSubscriptions = memoizeWeak(function resolveSubscriptionSelections(
  subscriptions: readonly Subscription[],
  topics: readonly Topic[],
  converters: undefined | readonly InstalledMessageConverter[],
): ResolvedSubscription[] {
  const channels = channelCatalog(topics, converters);
  const resolved: ResolvedSubscription[] = [];
  for (const requested of subscriptions) {
    const subscription = resolveChannelSubscription(requested, channels);
    if (subscription == undefined) {
      continue;
    }
    const input: ResolvedSubscription["input"] =
      subscription.channelId == undefined
        ? { kind: "topic" }
        : { kind: "channel", channelId: subscription.channelId };
    const inputs = topics.filter(
      (topic) =>
        topic.name === subscription.topic &&
        (input.kind === "topic" ||
          input.channelId === (topic.channelId ?? nativeChannelId(topic.name, topic.schemaName))),
    );
    // Preserve the legacy same-schema shortcut, but never bypass an exact converter request.
    const native =
      !subscription.convertTo ||
      (subscription.converterId == undefined &&
        inputs.some((topic) => topic.schemaName === subscription.convertTo));
    const selected: ResolvedSubscription["converters"] = [];
    if (!native) {
      for (const topic of inputs) {
        const candidates = (converters ?? []).filter(
          (converter) =>
            converter.fromSchemaName === topic.schemaName &&
            converter.toSchemaName === subscription.convertTo &&
            (subscription.converterId == undefined ||
              getConverterId(converter) === subscription.converterId),
        );
        const converter = _.minBy(candidates, (entry) => entry.extensionNamespace ?? "unknown");
        if (converter != undefined) {
          selected.push({ inputSchemaName: topic.schemaName ?? "<no-schema>", converter });
        }
      }
    }
    resolved.push({
      subscription,
      input,
      output: native
        ? { kind: "native" }
        : {
            kind: "converted",
            schemaName: subscription.convertTo!,
            converterId: subscription.converterId,
            channelId: requested.channelId,
          },
      converters: selected,
      // Keep conservative sampling for topics with multiple discovered inputs.
      samplingAllowed:
        !native &&
        topics.filter((topic) => topic.name === subscription.topic).length === 1 &&
        selected.length > 0 &&
        selected.every((entry) => entry.converter.supportsLatestPerRenderTick === true),
    });
  }
  return resolved;
});

export function subscriptionPayload(resolved: ResolvedSubscription): InternalSubscribePayload {
  const { subscription, input } = resolved;
  const payload: InternalSubscribePayload = {
    topic: subscription.topic,
    channelIds: input.kind === "topic" ? undefined : [input.channelId],
    preloadType: subscription.preload === true ? "full" : "partial",
  };
  if (subscription.preload !== true && subscription.sampling?.mode === "latest-per-render-tick") {
    payload.samplingRequest = resolved.samplingAllowed ? subscription.sampling : undefined;
    payload.samplingAuthorized = resolved.samplingAllowed ? true : undefined;
  }
  return payload;
}
