// Event delivery. A thread event reaches only the subscriptions of the user whose pairing
// observed it, for that server and, when the subscription names one, that thread. Each
// subscription numbers its events from 1 without gaps, and ends with an error when its access
// or its source is lost, so a subscriber never mistakes silence for an idle thread.
import type { ApiError, EventMessage, EnvironmentId, Identifier, InterruptionReason, NamedTarget, PluginsEvent, SubscriptionEnded, ThreadEvent, ThreadId, ThreadRef } from "./schema.generated.ts";
import type { ControllerModel, PairingModel } from "./model.ts";
import { availability } from "./assignment.ts";

/** An open thread subscription. */
export interface ThreadSubscription {
  readonly subscriptionId: Identifier;
  readonly userId: Identifier;
  readonly environmentId: EnvironmentId;
  readonly threadId?: ThreadId;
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
  | { readonly kind: "holder_lost"; readonly environmentId: EnvironmentId; readonly reason: Extract<InterruptionReason, "connection_lost" | "server_lost" | "agent_revoked"> };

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

/** An open availability subscription, with the caller's own view of where its plugins are active as last sent. */
export interface AvailabilitySubscription {
  readonly subscriptionId: Identifier;
  readonly enabled: readonly string[];
  readonly pairings: readonly PairingModel[];
  readonly seq: number;
  /** The plugins and targets last sent, or current when the subscription opened. */
  readonly last: string;
}

/** Opens an availability subscription at the caller's current view, so its first event is the first change to it. */
export function openAvailability(state: ControllerModel, subscriptionId: Identifier, enabled: readonly string[], pairings: readonly PairingModel[]): AvailabilitySubscription {
  return { subscriptionId, enabled, pairings, seq: 0, last: JSON.stringify(availability(state, enabled, pairings).plugins) };
}

/**
 * Sends each availability subscriber its own view after a change, computed from its own enabled
 * plugins and pairings, and only when that view changed. Callers with different visible targets
 * receive different views, each numbered in its own sequence.
 */
export function deliverAvailability(state: ControllerModel, subscriptions: readonly AvailabilitySubscription[]): { readonly messages: readonly EventMessage[]; readonly subscriptions: readonly AvailabilitySubscription[] } {
  const messages: EventMessage[] = [];
  const next = subscriptions.map((subscription) => {
    const view = availability(state, subscription.enabled, subscription.pairings);
    const last = JSON.stringify(view.plugins);
    if (last === subscription.last) return subscription;
    const seq = subscription.seq + 1;
    messages.push({ type: "event", subscriptionId: subscription.subscriptionId, seq, event: { topic: "availability", revision: view.revision, plugins: view.plugins } });
    return { ...subscription, seq, last };
  });
  return { messages, subscriptions: next };
}

/** An open subscription to changes of the installed plugins. */
export interface PluginsSubscription {
  readonly subscriptionId: Identifier;
  /** Whether the subscriber is a service owner. */
  readonly owner: boolean;
  readonly seq: number;
}

/** Tells each subscriber that a plugin changed. A newer version and what is left to do on a target concern service owners alone. */
export function deliverPluginsEvent(subscriptions: readonly PluginsSubscription[], event: PluginsEvent): { readonly messages: readonly EventMessage[]; readonly subscriptions: readonly PluginsSubscription[] } {
  const forOwners = event.change === "update_changed" || event.change === "check_changed";
  const messages: EventMessage[] = [];
  const next = subscriptions.map((subscription) => {
    if (forOwners && !subscription.owner) return subscription;
    const seq = subscription.seq + 1;
    messages.push({ type: "event", subscriptionId: subscription.subscriptionId, seq, event });
    return { ...subscription, seq };
  });
  return { messages, subscriptions: next };
}

/** Whose data a plugin wrote, as the host resolved the owner that the plugin named. */
export type DataScope = { readonly thread: ThreadRef } | { readonly team: true } | { readonly userId: Identifier };

/** An open subscription to the changes of plugin data, with what decides which of them its caller may read. */
export interface DataSubscription {
  readonly subscriptionId: Identifier;
  readonly userId: Identifier;
  /** Whether the caller has a plugin on. Asked only about data that the caller could otherwise read. */
  readonly isOn: (pluginId: string) => boolean;
  readonly pairings: readonly PairingModel[];
  readonly seq: number;
}

/**
 * Tells whoever may read the written data that it changed, and never what it is now. As for a call, that
 * takes the plugin switched on, and a pairing with the thread's server for a thread's data. What belongs
 * to a person reaches that person's windows alone.
 */
export function deliverDataEvent(subscriptions: readonly DataSubscription[], pluginId: string, scope: DataScope): { readonly messages: readonly EventMessage[]; readonly subscriptions: readonly DataSubscription[] } {
  const event: EventMessage["event"] = { topic: "data", pluginId, ...("thread" in scope ? { owner: "thread", thread: scope.thread } : { owner: "team" in scope ? "team" : "person" }) };
  const messages: EventMessage[] = [];
  const next = subscriptions.map((subscription) => {
    const { subscriptionId, userId, isOn, pairings } = subscription;
    const reads = "thread" in scope ? pairings.some(({ environmentId }) => environmentId === scope.thread.environmentId) : "team" in scope || scope.userId === userId;
    if (!reads || !isOn(pluginId)) return subscription;
    const seq = subscription.seq + 1;
    messages.push({ type: "event", subscriptionId, seq, event });
    return { ...subscription, seq };
  });
  return { messages, subscriptions: next };
}

/** Whether a subscriber has received every event: each `seq` is one more than the last. */
export function nextInSequence(previous: number, message: EventMessage): boolean {
  return message.seq === previous + 1;
}
