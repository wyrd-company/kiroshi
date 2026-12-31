// Only the Agent, running as the local T3 Code service account, can issue these sessions.
// Tokens stay in memory. Even the connection that only edits settings checks the server identity.
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const run = promisify(execFile);

export async function openLocalSession(connector, serverUrl, purpose, log) {
  const manage = purpose === "tools";
  const { stdout } = await run("t3", [
    "auth", "session", "issue", "--json", "--label", `Kiroshi Agent (${purpose})`,
    "--ttl", manage ? "5m" : "24h", "--scope", "orchestration:read",
    "--scope", manage ? "providers:manage" : "orchestration:operate",
  ], { timeout: 15_000 });
  const { token, sessionId, expiresAt } = JSON.parse(stdout);
  if (!token || !sessionId || !Number.isFinite(Date.parse(expiresAt))) throw new Error("Invalid T3 Code session.");
  const revoke = () => run("t3", ["auth", "session", "revoke", sessionId], { timeout: 15_000 })
    .catch(() => log("agent-session-revoke-failed", { sessionId, expiresAt }));
  try {
    const connection = connector.open({ serverUrl, accessToken: token, label: "Kiroshi Agent" });
    return {
      ...connection,
      expiresAt,
      async close() {
        try { await connection.close(); } finally { await revoke(); }
      },
    };
  } catch (error) {
    await revoke();
    throw error;
  }
}
