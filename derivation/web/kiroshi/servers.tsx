// Tells the runtime which T3 Code servers this window has, and makes the pairing link that lets Kiroshi reach
// one of them. This is the only place where Kiroshi uses the person's own access to T3 Code. It draws nothing.
import { resolveDirectPairingUrl } from "@t3tools/client-runtime/environment-access";
import { runAtomCommand, squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { AuthOrchestrationOperateScope, AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { useEffect } from "react";

import { appAtomRegistry } from "../../rpc/atomRegistry";
import { authEnvironment } from "../../state/auth";
import { useConnectedEnvironmentIds, useEnvironmentIdentities } from "../../state/environments";
import { readPreparedConnection } from "../../state/session";
import { getKiroshiActivation, LinkRefused } from "./activation.ts";

/** Makes a link that works once and allows what Kiroshi does at a server: read threads and act in them. The server lists the connection under the label, beside those of other people. */
async function makeLink(id: string): Promise<string> {
  const environmentId = EnvironmentId.make(id);
  const address = readPreparedConnection(environmentId)?.httpBaseUrl;
  if (address === undefined) throw new LinkRefused("T3 Code lost its connection to the server.", false);
  const { user } = getKiroshiActivation().getState();
  const input = { label: `Kiroshi (${user?.name || user?.email || user?.userId})`, scopes: [AuthOrchestrationReadScope, AuthOrchestrationOperateScope] };
  const result = await runAtomCommand(appAtomRegistry, authEnvironment.createPairingCredential, { environmentId, input }, { reportFailure: false });
  if (result._tag !== "Success") {
    const error = squashAtomCommandFailure(result);
    const noAccess = (error as { readonly _tag?: string } | null)?._tag === "EnvironmentScopeRequiredError";
    throw new LinkRefused(error instanceof Error ? error.message : "T3 Code could not make a pairing link.", noAccess);
  }
  return resolveDirectPairingUrl(address, result.value.credential);
}

/** Tells the runtime which servers this window has and which of them it is connected to. */
export function KiroshiServers() {
  const identities = useEnvironmentIdentities();
  const connected = useConnectedEnvironmentIds();
  useEffect(() => {
    getKiroshiActivation().setServers(
      identities.map(({ environmentId, label }) => ({ environmentId, label, connected: connected.includes(environmentId) })),
      makeLink,
    );
  }, [identities, connected]);
  return null;
}
