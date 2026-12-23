// Controller web UI module for installed plugins, policies, Agent tags, bindings,
// effective assignments (with stale disconnected Agent state clearly separated from live
// assignments), ended stock sessions, and placement change history.
// Strictly uses safe DOM creation APIs (no innerHTML) and same-origin bearer requests.

const API_VERSION = "1.0";

export function createPolicyUi({ $, api, showToast, getUser }) {
  const pState = {
    plugins: [],
    targetReach: [],
    policies: [],
    bindings: [],
    agents: [],
    assignment: { revision: 0, targets: [] },
    sessions: [],
    history: [],
    staged: null,
    pendingChange: null,
  };

  const targetKey = (target) => (target.kind === "controller" ? "controller" : target.agentId);
  const canonicalTarget = (target) =>
    target?.kind === "agent"
      ? { kind: "agent", agentId: target.agentId, environmentId: target.environmentId }
      : { kind: "controller" };

  const contractApi = (path, opts = {}) =>
    api(path, {
      ...opts,
      headers: { "Kiroshi-Api-Version": API_VERSION, ...(opts.headers ?? {}) },
    });

  const targetLabel = (target) =>
    target.kind === "controller" ? "Controller" : `${target.agentId} (${target.environmentId})`;

  const selectorLabel = (selector) => {
    if (selector.kind === "controller") return "controller";
    if (selector.kind === "agent") return `agent:${selector.agentId}`;
    return `tag:${selector.tag}`;
  };

  const formatExposure = (item) => {
    const reachDesc =
      item.reach?.kind === "host-operations"
        ? "WebAssembly (host operations only)"
        : `JavaScript (target OS account; stores: ${(item.reach?.stores ?? []).join(", ") || "none"})`;
    return `${item.pluginId}@${item.version} on ${targetLabel(item.target)} — ${reachDesc}`;
  };

  function showSectionError(prefix, title, message) {
    const box = $(`${prefix}-error-box`);
    if (!box) return;
    $(`${prefix}-error-title`).textContent = title;
    $(`${prefix}-error-message`).textContent = message;
    box.hidden = false;
  }

  function clearSectionError(prefix) {
    const box = $(`${prefix}-error-box`);
    if (box) box.hidden = true;
  }

  function showExposureConfirmation(change, exposure, errorPrefix = "policies") {
    pState.pendingChange = { change, exposure, errorPrefix };
    const box = $("exposure-confirm-box");
    const list = $("exposure-confirm-list");
    list.replaceChildren();
    for (const item of exposure) {
      const li = document.createElement("li");
      li.textContent = formatExposure(item);
      list.append(li);
    }
    box.hidden = false;
    $("exposure-confirm-btn").focus();
  }

  function clearExposureConfirmation() {
    pState.pendingChange = null;
    $("exposure-confirm-box").hidden = true;
    $("exposure-confirm-list").replaceChildren();
  }

  /** Says what an owner's decision about an Agent did, or null for any other change. Read before the page reloads. */
  function describeAgentDecision(change) {
    const agent = pState.agents.find((candidate) => candidate.agentId === change.agentId);
    if (!agent) return null;
    const name = `${agent.name} (${agent.agentId})`;
    if (change.kind === "agent.approve") return `Approved ${name}. It connects within about 10 seconds.`;
    if (change.kind === "agent.revoke") return agent.state === "pending" ? `Rejected ${name}.` : `Revoked ${name}.`;
    return null;
  }

  async function submitChange(change, confirm, errorPrefix = "policies") {
    clearSectionError(errorPrefix);
    const body = confirm === undefined ? { change } : { change, confirm };
    const res = await contractApi("v1/changes", { method: "POST", body });
    if (!res.ok) {
      const err = res.body?.error ?? {};
      const names = Array.isArray(err.names) && err.names.length > 0 ? ` (${err.names.join(", ")})` : "";
      showSectionError(errorPrefix, "Placement change refused", `${err.message || "Change failed."}${names}`);
      showToast("Placement change was refused.", true);
      return false;
    }
    if (res.body.outcome === "confirmation_required") {
      showExposureConfirmation(change, res.body.exposure, errorPrefix);
      showToast("Review and confirm exposure before committing this placement change.");
      return false;
    }
    clearExposureConfirmation();
    const decision = describeAgentDecision(change);
    await loadAll();
    if (res.body.outcome === "unchanged") {
      showToast("No placement change was needed (already at that state).");
    } else {
      showToast(decision ?? `Applied placement change (rev ${res.body.revision}).`);
    }
    return true;
  }

  function renderPlugins() {
    const user = getUser();
    const isOwner = Boolean(user?.owner);
    const badge = $("plugins-owner-badge");
    badge.className = isOwner ? "badge badge-info" : "badge badge-neutral";
    badge.textContent = isOwner ? "Service owner controls" : "Read-only (Member)";
    $("plugins-readonly-notice").hidden = isOwner;
    $("plugin-stage-form").hidden = !isOwner;
    if (!isOwner) $("plugin-staged-card").hidden = true;

    const list = pState.plugins;
    $("plugins-empty").hidden = list.length > 0;
    $("plugins-table-wrap").hidden = list.length === 0;
    const tbody = $("plugins-tbody");
    tbody.replaceChildren();

    for (const plugin of list) {
      const tr = document.createElement("tr");

      const idTh = document.createElement("th");
      idTh.scope = "row";
      const idStack = document.createElement("div");
      idStack.className = "stack-sm";
      const idCode = document.createElement("code");
      idCode.textContent = `${plugin.pluginId}@${plugin.version}`;
      const trustBadge = document.createElement("span");
      trustBadge.className = plugin.trust?.revokedAt ? "badge badge-error" : "badge badge-success";
      trustBadge.textContent = plugin.trust?.revokedAt ? "Trust revoked" : `Trusted (${plugin.retainedVersions.length} retained)`;
      idStack.append(idCode, trustBadge);
      idTh.append(idStack);
      tr.append(idTh);

      const rtTd = document.createElement("td");
      rtTd.dataset.label = "Runtime & Requirements";
      const rtStack = document.createElement("div");
      rtStack.className = "stack-sm";
      const rtBadge = document.createElement("span");
      rtBadge.className = "badge badge-neutral";
      rtBadge.textContent = plugin.runtime ? `Runtime: ${plugin.runtime}` : "Frontend only";
      const reqText = document.createElement("span");
      reqText.className = "muted";
      const caps = plugin.requirements?.requires?.length ? `; requires: ${plugin.requirements.requires.join(", ")}` : "";
      reqText.textContent = `hostApi ${plugin.hostApi}${caps}`;
      rtStack.append(rtBadge, reqText);
      rtTd.append(rtStack);
      tr.append(rtTd);

      const grantTd = document.createElement("td");
      grantTd.dataset.label = "Your Grants";
      const grantStack = document.createElement("div");
      grantStack.className = "stack-sm";
      const declared = [...(plugin.access?.required ?? []), ...(plugin.access?.optional ?? [])];
      const grantedText = document.createElement("span");
      grantedText.className = "muted";
      grantedText.textContent =
        plugin.userGrants.length > 0
          ? `Granted: ${plugin.userGrants.join(", ")}`
          : "No user grants approved yet (bindings grant none)";
      grantStack.append(grantedText);
      if (declared.length > 0) {
        const grantActions = document.createElement("div");
        grantActions.className = "action-row";
        const approveBtn = document.createElement("button");
        approveBtn.type = "button";
        approveBtn.className = "btn btn-secondary";
        approveBtn.textContent = "Approve grants";
        approveBtn.addEventListener("click", async () => {
          clearSectionError("plugins");
          const res = await api(`plugins/${encodeURIComponent(plugin.pluginId)}/grants`, {
            method: "POST",
            body: { access: declared },
          });
          if (!res.ok) {
            showSectionError("plugins", "Grant update failed", res.body?.error?.message || "Failed to grant access.");
            return;
          }
          await loadAll();
          showToast(`Approved your permission grants for ${plugin.pluginId}.`);
        });
        const revokeBtn = document.createElement("button");
        revokeBtn.type = "button";
        revokeBtn.className = "btn btn-danger";
        revokeBtn.textContent = "Revoke my grants";
        revokeBtn.disabled = plugin.userGrants.length === 0;
        revokeBtn.addEventListener("click", async () => {
          clearSectionError("plugins");
          const res = await api(`plugins/${encodeURIComponent(plugin.pluginId)}/grants`, {
            method: "DELETE",
            body: {},
          });
          if (!res.ok) {
            showSectionError("plugins", "Grant revocation failed", res.body?.error?.message || "Failed to revoke access.");
            return;
          }
          await loadAll();
          showToast(`Revoked your permission grants for ${plugin.pluginId}.`);
        });
        grantActions.append(approveBtn, revokeBtn);
        grantStack.append(grantActions);
      }
      grantTd.append(grantStack);
      tr.append(grantTd);

      const targetTd = document.createElement("td");
      targetTd.dataset.label = "Assigned Targets";
      if (!plugin.assignedTargets || plugin.assignedTargets.length === 0) {
        const none = document.createElement("span");
        none.className = "muted";
        none.textContent = "Not assigned (runs nowhere)";
        targetTd.append(none);
      } else {
        const tStack = document.createElement("div");
        tStack.className = "stack-sm";
        for (const item of plugin.assignedTargets) {
          const chip = document.createElement("span");
          chip.className = item.status === "active" ? "badge badge-success" : "badge badge-warning";
          chip.textContent = `${targetLabel(item.target)}: ${item.status === "active" ? "active" : item.reason}`;
          tStack.append(chip);
        }
        targetTd.append(tStack);
      }
      tr.append(targetTd);

      const actTd = document.createElement("td");
      actTd.dataset.label = "Actions";
      if (isOwner) {
        const actions = document.createElement("div");
        actions.className = "action-row";
        if (plugin.retainedVersions.length > 1) {
          const otherVersions = plugin.retainedVersions.filter((v) => v !== plugin.version);
          for (const ver of otherVersions) {
            const pinBtn = document.createElement("button");
            pinBtn.type = "button";
            pinBtn.className = "btn btn-secondary";
            pinBtn.textContent = `Pin ${ver}`;
            pinBtn.addEventListener("click", () => {
              void submitChange({ kind: "plugin.pin", pluginId: plugin.pluginId, version: ver }, undefined, "plugins");
            });
            actions.append(pinBtn);
          }
        }
        const removeBtn = document.createElement("button");
        removeBtn.type = "button";
        removeBtn.className = "btn btn-danger";
        removeBtn.textContent = "Remove";
        removeBtn.addEventListener("click", async () => {
          clearSectionError("plugins");
          const res = await api(`plugins/${encodeURIComponent(plugin.pluginId)}`, { method: "DELETE" });
          if (!res.ok) {
            const err = res.body?.error ?? {};
            const names = Array.isArray(err.names) && err.names.length > 0 ? ` (${err.names.join(", ")})` : "";
            showSectionError("plugins", "Plugin removal refused", `${err.message || "Removal failed."}${names}`);
            return;
          }
          await loadAll();
          showToast(`Removed plugin ${plugin.pluginId}.`);
        });
        actions.append(removeBtn);
        actTd.append(actions);
      } else {
        const dash = document.createElement("span");
        dash.className = "muted";
        dash.textContent = "Owner only";
        actTd.append(dash);
      }
      tr.append(actTd);

      tbody.append(tr);
    }
  }

  function renderPoliciesAndBindings() {
    const user = getUser();
    const isOwner = Boolean(user?.owner);
    const badge = $("policies-owner-badge");
    badge.className = isOwner ? "badge badge-info" : "badge badge-neutral";
    badge.textContent = isOwner ? "Service owner controls" : "Owner only";
    $("policies-readonly-notice").hidden = isOwner;
    $("policies-owner-area").hidden = !isOwner;
    if (!isOwner) return;

    const polBody = $("policies-tbody");
    polBody.replaceChildren();
    for (const policy of pState.policies) {
      const tr = document.createElement("tr");
      const nameTh = document.createElement("th");
      nameTh.scope = "row";
      const code = document.createElement("code");
      code.textContent = policy.name;
      nameTh.append(code);
      tr.append(nameTh);

      const plugTd = document.createElement("td");
      plugTd.dataset.label = "Plugins";
      plugTd.textContent = policy.plugins.length > 0 ? policy.plugins.join(", ") : "(empty)";
      tr.append(plugTd);

      const actTd = document.createElement("td");
      actTd.dataset.label = "Actions";
      const delBtn = document.createElement("button");
      delBtn.type = "button";
      delBtn.className = "btn btn-danger";
      delBtn.textContent = "Delete policy";
      delBtn.addEventListener("click", () => {
        void submitChange({ kind: "policy.delete", policy: policy.name }, undefined, "policies");
      });
      actTd.append(delBtn);
      tr.append(actTd);
      polBody.append(tr);
    }

    const bindBody = $("bindings-tbody");
    bindBody.replaceChildren();
    for (const binding of pState.bindings) {
      const tr = document.createElement("tr");
      const idTh = document.createElement("th");
      idTh.scope = "row";
      const code = document.createElement("code");
      code.textContent = binding.id;
      idTh.append(code);
      tr.append(idTh);

      const polTd = document.createElement("td");
      polTd.dataset.label = "Policy";
      polTd.textContent = binding.policy;
      tr.append(polTd);

      const selTd = document.createElement("td");
      selTd.dataset.label = "Selector";
      selTd.textContent = selectorLabel(binding.selector);
      tr.append(selTd);

      const actTd = document.createElement("td");
      actTd.dataset.label = "Actions";
      const rmBtn = document.createElement("button");
      rmBtn.type = "button";
      rmBtn.className = "btn btn-danger";
      rmBtn.textContent = "Remove binding";
      rmBtn.addEventListener("click", () => {
        void submitChange({ kind: "binding.remove", id: binding.id }, undefined, "policies");
      });
      actTd.append(rmBtn);
      tr.append(actTd);
      bindBody.append(tr);
    }
  }

  /** Lists the Agents that asked to enroll, for the owner to compare fingerprints and approve or reject. */
  function renderPendingAgents(isOwner) {
    const pending = pState.agents.filter((agent) => agent.state === "pending");
    $("pending-agents").hidden = !isOwner;
    $("pending-agents-empty").hidden = pending.length > 0;
    $("pending-agents-help").hidden = pending.length === 0;
    const list = $("pending-agents-list");
    list.replaceChildren();
    for (const agent of pending) {
      const li = document.createElement("li");
      li.dataset.agentId = agent.agentId;
      const line = (tag, text, className = "") => {
        const el = document.createElement(tag);
        el.textContent = text;
        el.className = className;
        li.append(el);
      };
      line("strong", `${agent.name} (${agent.agentId})`);
      line("code", agent.fingerprint, "pending-agent-fingerprint");
      const runtime = agent.runtime ? ` · ${agent.runtime.platform}/${agent.runtime.arch} · Kiroshi ${agent.runtime.kiroshi}` : "";
      line("span", `Server ${agent.server.environmentId}${runtime}`, "muted");
      const current = pState.agents.find((other) => other.state === "approved" && other.server.environmentId === agent.server.environmentId);
      if (current) line("span", `Approving this Agent revokes ${current.name} (${current.agentId}), which runs beside the same server.`, "badge badge-warning");
      const actions = document.createElement("div");
      actions.className = "action-row";
      for (const [label, className, kind] of [
        ["Approve", "btn btn-primary", "agent.approve"],
        ["Reject", "btn btn-danger", "agent.revoke"],
      ]) {
        const button = document.createElement("button");
        button.type = "button";
        button.className = className;
        button.textContent = label;
        button.setAttribute("aria-label", `${label} ${agent.name} (${agent.agentId})`);
        button.addEventListener("click", () => void submitChange({ kind, agentId: agent.agentId }, undefined, "agents"));
        actions.append(button);
      }
      li.append(actions);
      list.append(li);
    }
  }

  /** Reads the Agents again after an event, leaving the page alone while the owner is editing on it. */
  async function refreshAgents() {
    if (!getUser()) return;
    const res = await contractApi("v1/agents");
    if (!res.ok) return;
    pState.agents = res.body.agents ?? [];
    if ($("agents-tbody").contains(document.activeElement)) renderPendingAgents(Boolean(getUser()?.owner));
    else renderAgentsAndSessions();
  }

  function renderAgentsAndSessions() {
    const user = getUser();
    const isOwner = Boolean(user?.owner);
    renderPendingAgents(isOwner);
    const listed = pState.agents.filter((agent) => agent.state !== "pending");

    const currentRev = pState.assignment?.revision ?? 0;
    const targetMap = new Map(
      (pState.assignment?.targets ?? [])
        .filter((t) => t.target.kind === "agent")
        .map((t) => [t.target.agentId, t.plugins]),
    );

    $("agents-empty").hidden = listed.length > 0;
    $("agents-table-wrap").hidden = listed.length === 0;
    const tbody = $("agents-tbody");
    tbody.replaceChildren();

    for (const agent of listed) {
      const tr = document.createElement("tr");
      tr.dataset.agentId = agent.agentId;

      const idTh = document.createElement("th");
      idTh.scope = "row";
      const idStack = document.createElement("div");
      idStack.className = "stack-sm";
      const nameEl = document.createElement("strong");
      nameEl.textContent = `${agent.name} (${agent.agentId})`;
      const serverEl = document.createElement("code");
      serverEl.textContent = `${agent.server.environmentId} · ${agent.server.platform}`;
      const fpEl = document.createElement("span");
      fpEl.className = "muted";
      fpEl.textContent = agent.fingerprint;
      idStack.append(nameEl, serverEl, fpEl);
      idTh.append(idStack);
      tr.append(idTh);

      const connTd = document.createElement("td");
      connTd.dataset.label = "Connection & Readiness";
      const connStack = document.createElement("div");
      connStack.className = "stack-sm";
      const stateBadge = document.createElement("span");
      stateBadge.className =
        agent.state === "revoked"
          ? "badge badge-error"
          : agent.ready
            ? "badge badge-success"
            : "badge badge-warning";
      stateBadge.textContent = agent.ready ? "Connected & Ready" : `${agent.state} · ${agent.reason ?? "not ready"}`;
      connStack.append(stateBadge);
      if (agent.runtime) {
        const rtInfo = document.createElement("span");
        rtInfo.className = "muted";
        rtInfo.textContent = `Runtime: ${agent.runtime.platform}/${agent.runtime.arch} Node ${agent.runtime.node}`;
        connStack.append(rtInfo);
      }
      connTd.append(connStack);
      tr.append(connTd);

      const tagsTd = document.createElement("td");
      tagsTd.dataset.label = "Tags";
      if (isOwner && agent.state !== "revoked") {
        const tagWrap = document.createElement("div");
        tagWrap.className = "tag-editor-inline";
        const tagInput = document.createElement("input");
        tagInput.type = "text";
        tagInput.value = agent.tags.join(", ");
        tagInput.setAttribute("aria-label", `Tags for ${agent.agentId}`);
        const saveTagsBtn = document.createElement("button");
        saveTagsBtn.type = "button";
        saveTagsBtn.className = "btn btn-secondary";
        saveTagsBtn.textContent = "Save tags";
        saveTagsBtn.addEventListener("click", () => {
          const tags = tagInput.value
            .split(",")
            .map((t) => t.trim())
            .filter(Boolean);
          void submitChange({ kind: "agent.tags", agentId: agent.agentId, tags }, undefined, "agents");
        });
        tagWrap.append(tagInput, saveTagsBtn);
        tagsTd.append(tagWrap);
      } else {
        tagsTd.textContent = agent.tags.length > 0 ? agent.tags.join(", ") : "—";
      }
      tr.append(tagsTd);

      // Current assignment at the Controller's current revision.
      const currentTd = document.createElement("td");
      currentTd.dataset.label = "Current Assignment (Controller)";
      const assignedList = targetMap.get(agent.agentId) ?? [];
      const curStack = document.createElement("div");
      curStack.className = "stack-sm";
      const curRevLabel = document.createElement("span");
      curRevLabel.className = "provenance-chip";
      curRevLabel.textContent = `Current rev ${currentRev}`;
      curStack.append(curRevLabel);
      if (assignedList.length === 0) {
        const none = document.createElement("span");
        none.className = "muted";
        none.textContent = "None assigned";
        curStack.append(none);
      } else {
        for (const p of assignedList) {
          const line = document.createElement("span");
          line.className = p.status === "active" ? "badge badge-success" : "badge badge-warning";
          line.textContent = `${p.pluginId}@${p.version} (${p.status === "active" ? "active" : p.reason})`;
          curStack.append(line);
        }
      }
      currentTd.append(curStack);
      tr.append(currentTd);

      // Last confirmed Agent state: stale ONLY when disconnected or when this Agent still owes
      // an acknowledgement for its own assignment (unrelated global revisions never make an
      // unaffected connected Agent stale).
      const ackTd = document.createElement("td");
      ackTd.dataset.label = "Last Confirmed Agent State";
      const ackStack = document.createElement("div");
      ackStack.className = "stack-sm";
      if (!agent.acknowledged) {
        const never = document.createElement("span");
        never.className = "muted";
        never.textContent = "Never reconciled";
        ackStack.append(never);
      } else {
        const isDisconnected = !agent.connected;
        const owesAck =
          agent.reason === "reconciling" ||
          assignedList.some((p) => p.status === "inactive" && p.reason === "reconciling") ||
          agent.acknowledged.active.some(
            (ackPlugin) =>
              !assignedList.some(
                (assigned) =>
                  assigned.pluginId === ackPlugin.pluginId &&
                  assigned.version === ackPlugin.version &&
                  assigned.reason !== "incompatible" &&
                  assigned.reason !== "exposure_unconfirmed",
              ),
          );
        const isStale = isDisconnected || owesAck;
        const ackBadge = document.createElement("span");
        ackBadge.className = isStale ? "badge badge-warning" : "badge badge-success";
        ackBadge.textContent = isDisconnected
          ? `Stale report · rev ${agent.acknowledged.revision} (last confirmed before disconnect)`
          : owesAck
            ? `Pending acknowledgement · rev ${agent.acknowledged.revision} (awaiting this Agent's update)`
            : `Confirmed · rev ${agent.acknowledged.revision}`;
        ackStack.append(ackBadge);
        const activeText = document.createElement("span");
        activeText.className = "muted";
        activeText.textContent =
          agent.acknowledged.active.length > 0
            ? `Last reported active: ${agent.acknowledged.active.map((p) => `${p.pluginId}@${p.version}`).join(", ")}`
            : "Last reported active: none";
        ackStack.append(activeText);
      }
      ackTd.append(ackStack);
      tr.append(ackTd);

      const ctrlTd = document.createElement("td");
      ctrlTd.dataset.label = "Owner Controls";
      if (isOwner) {
        const actions = document.createElement("div");
        actions.className = "action-row";
        if (agent.state !== "revoked") {
          const revokeBtn = document.createElement("button");
          revokeBtn.type = "button";
          revokeBtn.className = "btn btn-danger";
          revokeBtn.textContent = "Revoke";
          revokeBtn.addEventListener("click", () => {
            void submitChange({ kind: "agent.revoke", agentId: agent.agentId }, undefined, "agents");
          });
          actions.append(revokeBtn);
        }
        ctrlTd.append(actions);
      } else {
        const ro = document.createElement("span");
        ro.className = "muted";
        ro.textContent = "Owner only";
        ctrlTd.append(ro);
      }
      tr.append(ctrlTd);

      tbody.append(tr);
    }

    // Ended pairing sessions table
    $("sessions-empty").hidden = pState.sessions.length > 0;
    $("sessions-table-wrap").hidden = pState.sessions.length === 0;
    const sessBody = $("sessions-tbody");
    sessBody.replaceChildren();
    for (const session of pState.sessions) {
      const tr = document.createElement("tr");
      const envTh = document.createElement("th");
      envTh.scope = "row";
      envTh.textContent = session.environmentId;
      tr.append(envTh);

      const sidTd = document.createElement("td");
      sidTd.dataset.label = "Session ID";
      const sidCode = document.createElement("code");
      sidCode.textContent = session.sessionId;
      sidTd.append(sidCode);
      tr.append(sidTd);

      const delTd = document.createElement("td");
      delTd.dataset.label = "Local Deletion State";
      const delBadge = document.createElement("span");
      delBadge.className = session.state === "deleted" ? "badge badge-success" : "badge badge-warning";
      delBadge.textContent = session.state === "deleted" ? "Local credential deleted" : "Local deletion unconfirmed";
      delTd.append(delBadge);
      tr.append(delTd);

      const expTd = document.createElement("td");
      expTd.dataset.label = "Last Known Token Expiry";
      expTd.textContent = session.tokenExpiry ? `${session.tokenExpiry} (not server deadline)` : "—";
      tr.append(expTd);

      const revTd = document.createElement("td");
      revTd.dataset.label = "Stock Revocation";
      const markBtn = document.createElement("button");
      markBtn.type = "button";
      markBtn.className = "btn btn-secondary";
      markBtn.textContent = "Mark revoked on server";
      markBtn.addEventListener("click", async () => {
        const res = await contractApi("v1/sessions/mark-revoked", {
          method: "POST",
          body: { environmentId: session.environmentId, sessionId: session.sessionId },
        });
        if (!res.ok) {
          showToast(res.body?.error?.message || "Failed to mark session revoked.", true);
          return;
        }
        await loadAll();
        showToast(`Recorded stock revocation for session ${session.sessionId}.`);
      });
      revTd.append(markBtn);
      tr.append(revTd);
      sessBody.append(tr);
    }
  }

  function renderAssignmentAndHistory() {
    const view = pState.assignment;
    const user = getUser();
    const isOwner = Boolean(user?.owner);
    const reachByKey = new Map((pState.targetReach ?? []).map((item) => [item.key, item]));
    $("assignment-rev-badge").textContent = `rev ${view.revision}`;
    const tbody = $("assignment-tbody");
    tbody.replaceChildren();

    for (const entry of view.targets) {
      const tr = document.createElement("tr");
      const tKey = targetKey(entry.target);
      tr.dataset.targetKey = tKey;
      const targetTh = document.createElement("th");
      targetTh.scope = "row";
      targetTh.textContent = targetLabel(entry.target);
      tr.append(targetTh);

      const pluginsTd = document.createElement("td");
      pluginsTd.dataset.label = "Effective Plugins, Status & Explaining Bindings";
      if (entry.plugins.length === 0) {
        const empty = document.createElement("span");
        empty.className = "muted";
        empty.textContent = "No plugins assigned";
        pluginsTd.append(empty);
      } else {
        const stack = document.createElement("div");
        stack.className = "stack-sm";
        for (const placement of entry.plugins) {
          const row = document.createElement("div");
          row.className = "setting-row";
          const code = document.createElement("code");
          code.textContent = `${placement.pluginId}@${placement.version}`;
          const status = document.createElement("span");
          status.className = placement.status === "active" ? "badge badge-success" : "badge badge-warning";
          const reqNote = placement.requirement ? ` (${placement.requirement.kind}: ${placement.requirement.required})` : "";
          status.textContent = placement.status === "active" ? "active" : `inactive: ${placement.reason}${reqNote}`;
          const bindingsChip = document.createElement("span");
          bindingsChip.className = "provenance-chip";
          bindingsChip.textContent = `Bindings: ${placement.bindings.join("; ")}`;
          row.append(code, status, bindingsChip);
          stack.append(row);
        }
        const hasUnconfirmedExposure = entry.plugins.some((p) => p.status === "inactive" && p.reason === "exposure_unconfirmed");
        if (hasUnconfirmedExposure) {
          const reachInfo = reachByKey.get(tKey);
          const additional = reachInfo?.additionalStores ?? [];
          const fullReach = reachInfo?.reach ?? [];
          const reachRow = document.createElement("div");
          reachRow.className = "setting-row";
          const reachNote = document.createElement("span");
          reachNote.className = "muted";
          reachNote.textContent =
            additional.length > 0
              ? `Additional stores reachable on this target: ${additional.join(", ")} (full reach: ${fullReach.join(", ")})`
              : "Additional target store exposure requires owner confirmation.";
          reachRow.append(reachNote);
          if (isOwner && fullReach.length > 0) {
            const confirmReachBtn = document.createElement("button");
            confirmReachBtn.type = "button";
            confirmReachBtn.className = "btn btn-primary";
            confirmReachBtn.dataset.action = "confirm-reach";
            confirmReachBtn.dataset.targetKey = tKey;
            confirmReachBtn.textContent = `Confirm reach (${fullReach.join(", ")})`;
            confirmReachBtn.addEventListener("click", () => {
              void submitChange(
                { kind: "reach.confirm", target: canonicalTarget(entry.target), stores: fullReach },
                undefined,
                "assignment",
              );
            });
            reachRow.append(confirmReachBtn);
          } else {
            const ownerOnlyNote = document.createElement("span");
            ownerOnlyNote.className = "badge badge-neutral";
            ownerOnlyNote.textContent = "Owner confirmation required";
            reachRow.append(ownerOnlyNote);
          }
          stack.append(reachRow);
        }
        pluginsTd.append(stack);
      }
      tr.append(pluginsTd);
      tbody.append(tr);
    }

    $("placement-history-section").hidden = !isOwner;
    if (isOwner) {
      const hBody = $("placement-history-tbody");
      hBody.replaceChildren();
      for (const item of pState.history) {
        const tr = document.createElement("tr");
        const revTh = document.createElement("th");
        revTh.scope = "row";
        revTh.textContent = `rev ${item.revision}`;
        tr.append(revTh);

        const kindTd = document.createElement("td");
        kindTd.dataset.label = "Change";
        kindTd.textContent = item.kind;
        tr.append(kindTd);

        const ownerTd = document.createElement("td");
        ownerTd.dataset.label = "Owner";
        ownerTd.textContent = item.owner ? item.owner.name || item.owner.email || item.owner.subject : "—";
        tr.append(ownerTd);

        const expTd = document.createElement("td");
        expTd.dataset.label = "Confirmed Exposure";
        expTd.textContent = item.exposure?.length ? item.exposure.map(formatExposure).join("; ") : "None";
        tr.append(expTd);

        const atTd = document.createElement("td");
        atTd.dataset.label = "At (UTC)";
        atTd.textContent = item.at ?? "—";
        tr.append(atTd);

        hBody.append(tr);
      }
    }
  }

  async function loadAll() {
    const user = getUser();
    if (!user) return;
    const [pluginsRes, agentsRes, assignRes, sessionsRes, policiesRes, historyRes] = await Promise.all([
      api("plugins"),
      contractApi("v1/agents"),
      contractApi("v1/assignment"),
      contractApi("v1/sessions"),
      user.owner ? contractApi("v1/policies") : Promise.resolve({ ok: false }),
      user.owner ? api("controller/history") : Promise.resolve({ ok: false }),
    ]);

    if (pluginsRes.ok) {
      pState.plugins = pluginsRes.body.plugins ?? [];
      pState.targetReach = pluginsRes.body.targetReach ?? [];
    }
    if (agentsRes.ok) pState.agents = agentsRes.body.agents ?? [];
    if (assignRes.ok) pState.assignment = assignRes.body ?? { revision: 0, targets: [] };
    if (sessionsRes.ok) pState.sessions = sessionsRes.body.sessions ?? [];
    if (policiesRes.ok) {
      pState.policies = policiesRes.body.policies ?? [];
      pState.bindings = policiesRes.body.bindings ?? [];
    } else {
      pState.policies = [];
      pState.bindings = [];
    }
    if (historyRes.ok) pState.history = historyRes.body.history ?? [];
    else pState.history = [];

    renderPlugins();
    renderPoliciesAndBindings();
    renderAgentsAndSessions();
    renderAssignmentAndHistory();
  }

  function wire() {
    $("agent-start-command").textContent =
      `kiroshi agent --agent-controller ${location.origin} --agent-server http://127.0.0.1:3773`;

    $("plugin-source-kind").addEventListener("change", () => {
      const isReg = $("plugin-source-kind").value === "registry";
      $("plugin-local-path-field").hidden = isReg;
      $("plugin-reg-name-field").hidden = !isReg;
      $("plugin-reg-version-field").hidden = !isReg;
      $("plugin-reg-url-field").hidden = !isReg;
    });

    $("plugin-stage-form").addEventListener("submit", async (event) => {
      event.preventDefault();
      clearSectionError("plugins");
      const kind = $("plugin-source-kind").value;
      const body =
        kind === "registry"
          ? {
              kind: "public-registry",
              packageName: $("plugin-reg-name").value.trim(),
              version: $("plugin-reg-version").value.trim(),
              registryUrl: $("plugin-reg-url").value.trim(),
            }
          : { kind: "local", directory: $("plugin-local-path").value.trim() };
      const res = await api("plugins/stage", { method: "POST", body });
      if (!res.ok) {
        showSectionError("plugins", "Staging failed", res.body?.error?.message || "Could not stage package.");
        return;
      }
      pState.staged = res.body;
      $("plugin-staged-summary").textContent = `${res.body.pluginId}@${res.body.version} (${res.body.integrity}) — lifecycle scripts permanently disabled.`;
      $("plugin-staged-exposure").textContent = res.body.exposure?.summary ?? "";
      const targetExposure = Array.isArray(res.body.targetExposure) ? res.body.targetExposure : [];
      const targetsList = $("plugin-staged-targets");
      targetsList.replaceChildren();
      for (const item of targetExposure) {
        const li = document.createElement("li");
        li.textContent = formatExposure(item);
        targetsList.append(li);
      }
      targetsList.hidden = targetExposure.length === 0;
      $("plugin-exposure-confirm-wrap").hidden = targetExposure.length === 0;
      $("plugin-exposure-confirm").checked = false;
      const needsRtConfirm = Boolean(res.body.trustChange?.runtimeChanged);
      $("plugin-runtime-confirm-wrap").hidden = !needsRtConfirm;
      $("plugin-runtime-confirm").checked = false;
      $("plugin-staged-card").hidden = false;
      showToast(`Staged ${res.body.pluginId}@${res.body.version}. Review and trust to pin.`);
    });

    $("plugin-trust-btn").addEventListener("click", async () => {
      if (!pState.staged) return;
      clearSectionError("plugins");
      const stagedExposure = Array.isArray(pState.staged.targetExposure) ? pState.staged.targetExposure : [];
      if (stagedExposure.length > 0 && !$("plugin-exposure-confirm").checked) {
        showSectionError("plugins", "Exposure confirmation required", "Review and check the target exposure confirmation box before activating this upgrade on bound targets.");
        return;
      }
      const res = await api("plugins/trust", {
        method: "POST",
        body: {
          stagedId: pState.staged.stagedId,
          confirmRuntimeChange: $("plugin-runtime-confirm").checked,
          ...(stagedExposure.length > 0 ? { confirm: stagedExposure } : {}),
        },
      });
      if (!res.ok) {
        const err = res.body?.error ?? {};
        if (Array.isArray(err.exposure) && err.exposure.length > 0) {
          pState.staged = { ...pState.staged, targetExposure: err.exposure };
          const targetsList = $("plugin-staged-targets");
          targetsList.replaceChildren();
          for (const item of err.exposure) {
            const li = document.createElement("li");
            li.textContent = formatExposure(item);
            targetsList.append(li);
          }
          targetsList.hidden = false;
          $("plugin-exposure-confirm-wrap").hidden = false;
          $("plugin-exposure-confirm").checked = false;
        }
        showSectionError("plugins", "Trust & pin refused", err.message || "Could not trust package.");
        return;
      }
      const pinned = res.body;
      pState.staged = null;
      $("plugin-staged-card").hidden = true;
      await loadAll();
      showToast(
        pinned.activatedTargets?.length > 0
          ? `Trusted and pinned ${pinned.pluginId}@${pinned.version} across ${pinned.activatedTargets.length} bound target(s).`
          : `Trusted and pinned ${pinned.pluginId}@${pinned.version}. Bind it in a policy to run it.`,
      );
    });

    $("plugin-discard-btn").addEventListener("click", () => {
      pState.staged = null;
      $("plugin-staged-card").hidden = true;
    });

    $("policy-form").addEventListener("submit", async (event) => {
      event.preventDefault();
      const policy = $("policy-name").value.trim();
      const plugins = $("policy-plugins")
        .value.split(",")
        .map((s) => s.trim())
        .filter(Boolean);
      await submitChange({ kind: "policy.put", policy, plugins }, undefined, "policies");
    });

    $("binding-selector-kind").addEventListener("change", () => {
      const kind = $("binding-selector-kind").value;
      const field = $("binding-selector-value-field");
      field.hidden = kind === "controller";
      $("binding-selector-value-label").textContent = kind === "agent" ? "Agent ID (required)" : "Tag name (required)";
      $("binding-selector-value").placeholder = kind === "agent" ? "agent-1" : "build";
    });

    $("binding-form").addEventListener("submit", async (event) => {
      event.preventDefault();
      const policy = $("binding-policy").value.trim();
      const kind = $("binding-selector-kind").value;
      const val = $("binding-selector-value").value.trim();
      const selector = kind === "controller" ? { kind: "controller" } : kind === "agent" ? { kind: "agent", agentId: val } : { kind: "tag", tag: val };
      await submitChange({ kind: "binding.create", policy, selector }, undefined, "policies");
    });

    $("exposure-confirm-btn").addEventListener("click", async () => {
      if (!pState.pendingChange) return;
      const { change, exposure, errorPrefix } = pState.pendingChange;
      await submitChange(change, exposure, errorPrefix ?? "policies");
    });

    $("exposure-cancel-btn").addEventListener("click", clearExposureConfirmation);

    $("enroll-code-form").addEventListener("submit", async (event) => {
      event.preventDefault();
      clearSectionError("agents");
      const name = $("enroll-name").value.trim();
      const ttlSeconds = Number($("enroll-ttl").value) || 600;
      const res = await api("agents/enrollment-codes", {
        method: "POST",
        body: { ttlSeconds, ...(name ? { name } : {}) },
      });
      if (!res.ok) {
        showSectionError("agents", "Could not create enrollment code", res.body?.error?.message || "Failed.");
        return;
      }
      $("enroll-code-value").textContent = res.body.code;
      $("enroll-code-expiry").textContent = `Expires ${res.body.expiresAt}`;
      $("enroll-code-output").hidden = false;
      showToast("Generated single-use Agent enrollment code.");
    });
  }

  return {
    wire,
    loadAll,
    refreshAgents,
    reset() {
      pState.plugins = [];
      pState.targetReach = [];
      pState.policies = [];
      pState.bindings = [];
      pState.agents = [];
      pState.assignment = { revision: 0, targets: [] };
      pState.sessions = [];
      pState.history = [];
      pState.staged = null;
      clearExposureConfirmation();
    },
  };
}
