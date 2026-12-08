// SPDX-FileCopyrightText: Copyright (C) 2023-2026 Bayerische Motoren Werke Aktiengesellschaft (BMW AG)<lichtblick@bmwgroup.com>
// SPDX-License-Identifier: MPL-2.0

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/

import Logger from "@lichtblick/log";
import { MessageEvent } from "@lichtblick/suite";
import { CreateMessageRangeIteratorParams } from "@lichtblick/suite-base/components/PanelExtensionAdapter";
import { BATCH_INTERVAL_MS } from "@lichtblick/suite-base/components/PanelExtensionAdapter/contants";

import { matchesResolvedSubscription, resolveSubscriptions } from "./subscriptionResolution";

const log = Logger.getLogger(__filename);

/**
 * Creates an async iterable that processes messages from a raw batch iterator,
 * selecting channel events and batching as needed.
 */
export function createMessageRangeIterator(params: CreateMessageRangeIteratorParams): {
  iterable: AsyncIterable<MessageEvent[]>;
  cancel: () => void;
} {
  const { topic, convertTo, rawBatchIterator, sortedTopics, messageConverters } = params;

  // Create a cancellation token
  let cancelled = false;

  // Create a wrapper async iterable that converts IteratorResult to MessageEvent
  const messageEventIterable = {
    async *[Symbol.asyncIterator]() {
      try {
        const selections =
          params.resolvedSubscriptions ??
          resolveSubscriptions(
            [
              {
                topic,
                convertTo,
                converterId: params.converterId,
                channelId: params.channelId,
              },
            ],
            sortedTopics,
            messageConverters,
          );

        let batchMessages: MessageEvent[] = [];
        let lastBatchTime = performance.now();

        for await (const iterResult of rawBatchIterator) {
          // Check if cancelled before processing each iteration
          if (cancelled) {
            break;
          }

          // Only process "message-event" type results
          if (iterResult.type !== "message-event") {
            continue;
          }

          const msgEvent = iterResult.msgEvent;

          if (selections.some((selection) => matchesResolvedSubscription(msgEvent, selection))) {
            batchMessages.push(msgEvent);
          }

          if (performance.now() - lastBatchTime > BATCH_INTERVAL_MS) {
            // Yield the batch if it has been more than 16ms since the last yield
            if (batchMessages.length > 0) {
              yield batchMessages;
              // New array so consumers can keep references to yielded batches.
              batchMessages = [];
              lastBatchTime = performance.now();
            }
          }
        }

        // Yield any remaining messages if not cancelled
        if (!cancelled && batchMessages.length > 0) {
          yield batchMessages; // No copy needed - array will be garbage collected
        }
      } catch (err: unknown) {
        if (!cancelled) {
          log.error("Error in createMessageRangeIterator:", err);
        }
      }
    },
  };

  // Return the iterable and a cancel function
  return {
    iterable: messageEventIterable,
    cancel: () => {
      cancelled = true;
    },
  };
}
