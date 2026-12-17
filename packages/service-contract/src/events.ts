// Event delivery. A thread event reaches only the subscriptions of the user whose pairing
// observed it, for that server and, when the subscription names one, that thread. Each
// subscription numbers its events from 1 without gaps, and ends with an error when its access
// or its source is lost, so a subscriber never mistakes silence for an idle thread.
import type { ApiError, EventMessage, Identifier, InterruptionReason, NamedTarget, SubscriptionEnded, ThreadEvent } from "./schema.generated.ts";
import type { PairingModel } from "./model.ts";

/** An open thread subscription. */
export interface ThreadSubscription {
  readonly subscriptionId: Identifier;
  readonly userId: Identifier;
  readonly environmentId: Identifier;
  readonly threadId?: Identifier;
  /** The last sequence number sent. */
  readonly seq: number;
}

export interface Delivery {
  readonly messages: readonly EventMessage[];
  readonly subscriptions: readonly ThreadSubscription[];
}

/** Delivers an event observed through `pairing` and advances each recipient's sequence. */
export function deliverThreadEvent(subscriptions: readonly ThreadSubscription[], pairing: PairingModel, event: ThreadEvent): Delivery {
  const messages: EventMessage[] = [];
  const next = subscriptions.map((subscription) => {
    const recipient =
      subscription.userId === pairing.userId &&
      subscription.environmentId === pairing.environmentId &&
      event.environmentId === pairing.environmentId &&
      (subscription.threadId === undefined || subscription.threadId === event.threadId);
    if (!recipient) return subscription;
    const seq = subscription.seq + 1;
    messages.push({ type: "event", subscriptionId: subscription.subscriptionId, seq, event });
    return { ...subscription, seq };
  });
  return { messages, subscriptions: next };
}

/** Why the events a subscription depends on stopped. */
export type SourceLoss =
  /** The user's pairing with the server ended, or their access was revoked. */
  | { readonly kind: "pairing_ended"; readonly pairingId: Identifier }
  /** The pairing's holder lost its Controller connection, or its server stopped or changed identity. */
  | { readonly kind: "holder_lost"; readonly environmentId: Identifier; readonly reason: Extract<InterruptionReason, "connection_lost" | "server_lost" | "agent_revoked"> };

/** Ends every subscription that depends on a lost source, with the error that says why. */
export function endSubscriptions(subscriptions: readonly ThreadSubscription[], pairings: readonly PairingModel[], loss: SourceLoss): { readonly ended: readonly SubscriptionEnded[]; readonly subscriptions: readonly ThreadSubscription[] } {
  const ended: SubscriptionEnded[] = [];
  const kept = subscriptions.filter((subscription) => {
    let error: ApiError | undefined;
    const target: NamedTarget = { kind: "server", environmentId: subscription.environmentId };
    if (loss.kind === "pairing_ended") {
      const pairing = pairings.find((candidate) => candidate.pairingId === loss.pairingId);
      if (pairing !== undefined && pairing.userId === subscription.userId && pairing.environmentId === subscription.environmentId) {
        error = { code: "interrupted", message: "Your access to this server's events ended.", reason: "access_revoked", target };
      }
    } else if (loss.environmentId === subscription.environmentId) {
      error = { code: "interrupted", message: "The server's events stopped.", reason: loss.reason, target };
    }
    if (error === undefined) return true;
    ended.push({ type: "subscription_ended", subscriptionId: subscription.subscriptionId, error });
    return false;
  });
  return { ended, subscriptions: kept };
}

/** Whether a subscriber has received every event: each `seq` is one more than the last. */
export function nextInSequence(previous: number, message: EventMessage): boolean {
  return message.seq === previous + 1;
}
