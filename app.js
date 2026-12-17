(() => {
  "use strict";

  const CONFIG_KEY = "appleinstance.admin-config.v1";
  const API_ROOT = "https://api.github.com";
  const POLL_INTERVAL_MS = 15000;
  const defaults = {
    owner: "OpenUnlock",
    repo: "appleinstance",
    workflow: "macos-session.yml",
    ref: "main",
    persistenceBranch: "session-state",
    persistencePath: "session-data",
    workspacePath: "session-workspace",
    remoteWebsocketUrl: "",
    persistenceMode: "both",
    restore: true,
    notes: ""
  };

  let pat = null;
  let config = readConfig();
  let activeRun = null;
  let pollTimer = null;
  let dispatchStartedAt = null;
  let rfb = null;
  let fitToScreen = true;

  const $ = (id) => document.getElementById(id);
  const fields = Object.fromEntries(Object.keys(defaults).map((name) => [name, $(name)]));

  function readConfig() {
    try {
      const saved = JSON.parse(localStorage.getItem(CONFIG_KEY) || "{}");
      return { ...defaults, ...Object.fromEntries(Object.keys(defaults).filter((key) => key in saved).map((key) => [key, saved[key]])) };
    } catch {
      return { ...defaults };
    }
  }

  function collectConfig() {
    return Object.fromEntries(Object.entries(fields).map(([name, field]) => [
      name,
      field.type === "checkbox" ? field.checked : field.value.trim()
    ]));
  }

  function saveConfig(showMessage = true) {
    const next = collectConfig();
    next.ref = next.ref || defaults.ref;
    next.persistenceBranch = next.persistenceBranch || defaults.persistenceBranch;
    next.persistencePath = sanitizePath(next.persistencePath || defaults.persistencePath);
    next.workspacePath = sanitizePath(next.workspacePath || defaults.workspacePath);
    config = { ...next };
    const persisted = { ...config };
    delete persisted.pat;
    delete persisted.remoteWebsocketUrl;
    localStorage.setItem(CONFIG_KEY, JSON.stringify(persisted));
    populateFields();
    if (showMessage) toast("Configuration saved. The PAT was not stored.", "success");
  }

  function sanitizePath(value) {
    return value.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "").replace(/\/+/g, "/");
  }

  function populateFields() {
    Object.entries(fields).forEach(([name, field]) => {
      if (field.type === "checkbox") field.checked = Boolean(config[name]);
      else field.value = config[name] ?? "";
    });
  }

  function openAdmin() {
    $("admin-overlay").hidden = false;
    $("close-admin").focus();
  }

  function closeAdmin() {
    $("admin-overlay").hidden = true;
    $("open-admin").focus();
  }

  function updatePatStatus() {
    const hasPat = Boolean(pat);
    $("pat-status").textContent = hasPat ? "PAT held in memory" : "No PAT in memory";
    $("pat-status").className = `badge ${hasPat ? "badge-good" : "badge-muted"}`;
    $("panel-pat-status").textContent = hasPat ? "Held in memory" : "Not loaded";
    $("panel-pat-status").className = `badge ${hasPat ? "badge-good" : "badge-muted"}`;
  }

  function savePatInMemory() {
    const value = $("pat").value.trim();
    if (!value) {
      toast("Enter a GitHub PAT before choosing Save in Memory.", "error");
      return;
    }
    pat = value;
    $("pat").value = "";
    updatePatStatus();
    toast("PAT held in volatile memory for this page only.", "success");
  }

  function forgetPat() {
    pat = "";
    pat = null;
    $("pat").value = "";
    activeRun = null;
    dispatchStartedAt = null;
    clearTimeout(pollTimer);
    pollTimer = null;
    $("run-status").textContent = "No active session";
    $("run-detail").textContent = "PAT forgotten. Session access cleared.";
    $("run-status-dot").className = "status-dot";
    $("save-button").disabled = true;
    $("stop-button").disabled = true;
    $("vnc-password").value = "";
    $("websocket-url").value = "";
    disconnectViewer();
    updatePatStatus();
    toast("PAT forgotten and active UI session state cleared.", "success");
  }

  function toast(message, type = "") {
    const element = document.createElement("div");
    element.className = `toast ${type}`.trim();
    element.textContent = message;
    $("toast-region").appendChild(element);
    setTimeout(() => element.remove(), 5200);
  }

  function encodedRepoPath() {
    return `/repos/${encodeURIComponent(config.owner)}/${encodeURIComponent(config.repo)}`;
  }

  async function githubRequest(path, options = {}) {
    if (!pat) throw new Error("No PAT is loaded in memory.");
    let response;
    try {
      response = await fetch(`${API_ROOT}${path}`, {
        ...options,
        headers: {
          Accept: "application/vnd.github+json",
          "X-GitHub-Api-Version": "2022-11-28",
          Authorization: "Bearer " + pat,
          ...(options.body ? { "Content-Type": "application/json" } : {}),
          ...(options.headers || {})
        }
      });
    } catch {
      throw new Error("GitHub could not be reached. Check your network and try again.");
    }
    if (response.ok) {
      if (response.status === 204) return null;
      return response.json();
    }
    if (response.status === 401) throw new Error("GitHub rejected the PAT (401). Forget it and load a valid token.");
    if (response.status === 403) throw new Error("GitHub denied the request (403). Check token Actions and Contents permissions.");
    if (response.status === 404) throw new Error("Repository or workflow not found (404), or the PAT cannot access it.");
    throw new Error(`GitHub request failed (${response.status}).`);
  }

  function validateConfig() {
    saveConfig(false);
    if (!pat) throw new Error("No PAT is loaded in memory. Save it before starting a runner.");
    for (const key of ["owner", "repo", "workflow"]) {
      if (!config[key]) throw new Error(`The ${key} field is required.`);
    }
    if (config.persistencePath.includes("..")) throw new Error("Persistence folder cannot contain '..'.");
  }

  async function startRunner() {
    try {
      validateConfig();
      $("start-button").disabled = true;
      dispatchStartedAt = new Date();
      await githubRequest(
        `${encodedRepoPath()}/actions/workflows/${encodeURIComponent(config.workflow)}/dispatches`,
        {
          method: "POST",
          body: JSON.stringify({
            ref: config.ref,
            inputs: {
              persistence_mode: config.persistenceMode,
              persistence_branch: config.persistenceBranch,
              persistence_path: config.persistencePath,
              workspace_path: config.workspacePath,
              restore: String(config.restore),
              session_notes: config.notes,
              remote_websocket_url: config.remoteWebsocketUrl
            }
          })
        }
      );
      activeRun = null;
      closeAdmin();
      setRunStatus("Runner requested", "Waiting for GitHub Actions to create the run…", "active");
      toast("macOS workflow dispatch accepted.", "success");
      schedulePoll(2500);
    } catch (error) {
      toast(error.message, "error");
    } finally {
      $("start-button").disabled = false;
    }
  }

  function schedulePoll(delay = POLL_INTERVAL_MS) {
    clearTimeout(pollTimer);
    pollTimer = setTimeout(async () => {
      await refreshRuns();
      schedulePoll();
    }, delay);
  }

  async function refreshRuns() {
    if (!pat) {
      toast("Load a PAT in memory before refreshing GitHub data.", "error");
      return;
    }
    saveConfig(false);
    try {
      const runsPath = `${encodedRepoPath()}/actions/runs?branch=${encodeURIComponent(config.ref)}&per_page=20`;
      const payload = await githubRequest(runsPath);
      let run = activeRun ? payload.workflow_runs.find((item) => item.id === activeRun.id) : null;
      if (!run) {
        const workflowFragment = String(config.workflow).toLowerCase().split("/").pop();
        run = payload.workflow_runs.find((item) =>
          item.path?.toLowerCase().endsWith(workflowFragment) &&
          (!dispatchStartedAt || new Date(item.created_at) >= new Date(dispatchStartedAt.getTime() - 30000))
        );
      }
      if (run) {
        activeRun = run;
        await renderRun(run);
      } else if (dispatchStartedAt) {
        setRunStatus("Runner requested", "Waiting for the workflow run to appear…", "active");
      }
      await Promise.allSettled([loadSavedStates(), loadManifest()]);
    } catch (error) {
      setRunStatus("Refresh failed", error.message, "error");
      toast(error.message, "error");
    }
  }

  async function renderRun(run) {
    const inProgress = !["completed", "cancelled", "timed_out"].includes(run.status);
    $("save-button").disabled = !inProgress;
    $("stop-button").disabled = !inProgress;

    let label = run.status === "queued" ? "Queued" : run.status.replaceAll("_", " ");
    let detail = `Run #${run.run_number} · ${run.name || config.workflow}`;
    let dot = inProgress ? "active" : run.conclusion === "success" ? "live" : "error";

    if (run.jobs_url) {
      const jobs = await githubRequest(run.jobs_url.replace(API_ROOT, ""));
      const current = jobs.jobs.flatMap((job) => job.steps || []).find((step) => step.status === "in_progress");
      if (current?.name) label = current.name;
    }
    if (run.status === "completed") {
      label = run.conclusion === "success" ? "Session saved and completed" : `Session ${run.conclusion || "completed"}`;
      detail += ` · ${run.conclusion || "complete"}`;
    }
    setRunStatus(label, detail, dot);
    $("saved-artifact").replaceChildren(runLink(`Open run`, run.html_url));
  }

  function setRunStatus(title, detail, state = "") {
    $("run-status").textContent = title;
    $("run-detail").textContent = detail;
    $("run-status-dot").className = `status-dot ${state}`.trim();
  }

  function runLink(label, href) {
    const link = document.createElement("a");
    link.textContent = label;
    link.href = href;
    link.target = "_blank";
    link.rel = "noopener noreferrer";
    return link;
  }

  async function sendCheckpoint(stop = false) {
    if (!activeRun) {
      toast("Wait for the active workflow run to appear before sending a signal.", "error");
      return;
    }
    saveConfig(false);
    try {
      const path = `${config.persistencePath}/control.json`;
      const endpoint = `${encodedRepoPath()}/contents/${path.split("/").map(encodeURIComponent).join("/")}`;
      let sha;
      try {
        const existing = await githubRequest(`${endpoint}?ref=${encodeURIComponent(config.persistenceBranch)}`);
        sha = existing.sha;
      } catch (error) {
        if (!error.message.includes("(404)")) throw error;
      }
      const control = {
        command: stop ? "stop" : "checkpoint",
        run_id: String(activeRun.id),
        requested_at: new Date().toISOString()
      };
      const bytes = new TextEncoder().encode(`${JSON.stringify(control, null, 2)}\n`);
      let binary = "";
      bytes.forEach((byte) => { binary += String.fromCharCode(byte); });
      await githubRequest(endpoint, {
        method: "PUT",
        body: JSON.stringify({
          message: `${stop ? "Stop and save" : "Checkpoint"} Apple Instance ${activeRun.id}`,
          branch: config.persistenceBranch,
          content: btoa(binary),
          ...(sha ? { sha } : {})
        })
      });
      toast(stop ? "Stop & Save requested. Waiting for the runner cleanup…" : "Checkpoint requested. The runner will save shortly.", "success");
      if (stop) await waitForCompleted();
    } catch (error) {
      toast(`Could not signal the runner: ${error.message}`, "error");
    }
  }

  async function waitForCompleted() {
    for (let attempt = 0; attempt < 9; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 5000));
      await refreshRuns();
      if (activeRun?.status === "completed") {
        toast("Session cleanup finished before shutdown.", "success");
        return;
      }
    }
    try {
      await githubRequest(`${encodedRepoPath()}/actions/runs/${activeRun.id}/cancel`, { method: "POST" });
      toast("The runner did not acknowledge the save signal in time; cancellation was requested.", "error");
    } catch (error) {
      toast(error.message, "error");
    }
  }

  async function loadManifest() {
    const path = `${config.persistencePath}/manifest.json`;
    try {
      const payload = await githubRequest(
        `${encodedRepoPath()}/contents/${path.split("/").map(encodeURIComponent).join("/")}?ref=${encodeURIComponent(config.persistenceBranch)}`
      );
      const bytes = Uint8Array.from(atob(payload.content.replace(/\n/g, "")), (char) => char.charCodeAt(0));
      const manifest = JSON.parse(new TextDecoder().decode(bytes));
      $("saved-commit").textContent = manifest.commit_sha?.slice(0, 12) || "branch save";
      $("saved-location").textContent = `${manifest.branch || config.persistenceBranch}/${manifest.path || config.persistencePath}`;
      $("saved-time").textContent = manifest.timestamp ? new Date(manifest.timestamp).toLocaleString() : "—";
      if (manifest.websocket_url && !$("websocket-url").value) $("websocket-url").value = manifest.websocket_url;
      if (manifest.artifact_url) $("saved-artifact").replaceChildren(runLink("View artifact", manifest.artifact_url));
    } catch (error) {
      if (!error.message.includes("(404)")) throw error;
    }
  }

  async function loadSavedStates() {
    const list = $("saved-states");
    list.replaceChildren();
    const [commitsResult, artifactsResult] = await Promise.allSettled([
      githubRequest(`${encodedRepoPath()}/commits?sha=${encodeURIComponent(config.persistenceBranch)}&path=${encodeURIComponent(config.persistencePath)}&per_page=5`),
      githubRequest(`${encodedRepoPath()}/actions/artifacts?per_page=30`)
    ]);
    const items = [];
    if (commitsResult.status === "fulfilled") {
      commitsResult.value.forEach((commit) => items.push({
        label: commit.commit.message,
        date: commit.commit.committer.date,
        href: commit.html_url
      }));
    }
    if (artifactsResult.status === "fulfilled") {
      artifactsResult.value.artifacts.filter((artifact) => !artifact.expired && artifact.name.startsWith(`appleinstance-${config.repo}-`)).forEach((artifact) => items.push({
        label: `Artifact · ${artifact.name}`,
        date: artifact.created_at,
        href: activeRun ? `${activeRun.html_url}/artifacts/${artifact.id}` : artifact.archive_download_url
      }));
    }
    items.sort((a, b) => new Date(b.date) - new Date(a.date));
    if (!items.length) {
      const empty = document.createElement("p");
      empty.className = "empty-state";
      empty.textContent = "No saved branches or artifacts found yet.";
      list.appendChild(empty);
      return;
    }
    items.slice(0, 6).forEach((item) => {
      const row = document.createElement("div");
      row.className = "saved-state";
      const link = runLink(item.label, item.href);
      const time = document.createElement("time");
      time.dateTime = item.date;
      time.textContent = new Date(item.date).toLocaleString();
      row.append(link, time);
      list.appendChild(row);
    });
    if (commitsResult.status === "fulfilled" && commitsResult.value[0]) {
      const latest = commitsResult.value[0];
      $("saved-commit").replaceChildren(runLink(latest.sha.slice(0, 12), latest.html_url));
    }
  }

  function setViewerStatus(text, type = "muted") {
    $("viewer-status").textContent = text;
    $("viewer-status").className = `badge badge-${type}`;
  }

  async function connectViewer() {
    const url = $("websocket-url").value.trim();
    if (!url || !/^wss?:\/\//i.test(url)) {
      toast("Enter a valid ws:// or wss:// viewer endpoint.", "error");
      return;
    }
    disconnectViewer();
    setViewerStatus("Connecting", "warn");
    try {
      const moduleUrl = "https://cdn.jsdelivr.net/npm/@novnc/novnc@1.5.0/core/rfb.js";
      const { default: RFB } = await import(/* webpackIgnore: true */ moduleUrl);
      rfb = new RFB($("vnc-target"), url, {
        shared: true,
        viewOnly: false,
        focusOnClick: true,
        ...($("vnc-password").value ? { credentials: { password: $("vnc-password").value } } : {})
      });
      rfb.scaleViewport = fitToScreen;
      rfb.clipViewport = fitToScreen;
      rfb.addEventListener("connect", () => {
        setViewerStatus("Connected", "good");
        $("viewer-placeholder").hidden = true;
      });
      rfb.addEventListener("disconnect", (event) => {
        const clean = event.detail?.clean;
        setViewerStatus(clean ? "Disconnected" : "Error", clean ? "muted" : "bad");
        $("viewer-placeholder").hidden = false;
      });
      rfb.addEventListener("securityfailure", () => setViewerStatus("Security error", "bad"));
      rfb.addEventListener("credentialsrequired", () => {
        if ($("vnc-password").value) rfb.sendCredentials({ password: $("vnc-password").value });
        else setViewerStatus("VNC password required", "warn");
      });
    } catch {
      rfb = null;
      setViewerStatus("Error", "bad");
      toast("Could not load the noVNC client. Check network access and the endpoint.", "error");
    }
  }

  function disconnectViewer() {
    if (rfb) {
      rfb.disconnect();
      rfb = null;
    }
    $("vnc-target").replaceChildren();
    $("viewer-placeholder").hidden = false;
    setViewerStatus("Disconnected");
  }

  function toggleFit() {
    fitToScreen = !fitToScreen;
    $("scale-button").textContent = fitToScreen ? "Fit" : "1:1";
    $("scale-button").setAttribute("aria-pressed", String(fitToScreen));
    if (rfb) {
      rfb.scaleViewport = fitToScreen;
      rfb.clipViewport = fitToScreen;
      rfb.resizeSession = !fitToScreen;
    }
  }

  function sendControlAltDelete() {
    if (!rfb) {
      toast("Connect to a desktop before sending special keys.", "error");
      return;
    }
    [
      [0xffe3, true],
      [0xffe9, true],
      [0xffff, true],
      [0xffff, false],
      [0xffe9, false],
      [0xffe3, false]
    ].forEach(([key, down]) => rfb.sendKey(key, "", down));
  }

  $("open-admin").addEventListener("click", openAdmin);
  $("close-admin").addEventListener("click", closeAdmin);
  $("admin-overlay").addEventListener("click", (event) => {
    if (event.target === $("admin-overlay")) closeAdmin();
  });
  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && !$("admin-overlay").hidden) closeAdmin();
  });
  $("save-config").addEventListener("click", () => saveConfig());
  $("save-pat").addEventListener("click", savePatInMemory);
  $("forget-pat").addEventListener("click", forgetPat);
  $("toggle-pat").addEventListener("click", () => {
    const input = $("pat");
    input.type = input.type === "password" ? "text" : "password";
    $("toggle-pat").textContent = input.type === "password" ? "Show" : "Hide";
    $("toggle-pat").setAttribute("aria-label", `${input.type === "password" ? "Show" : "Hide"} token`);
  });
  $("start-button").addEventListener("click", startRunner);
  $("refresh-button").addEventListener("click", refreshRuns);
  $("save-button").addEventListener("click", () => sendCheckpoint(false));
  $("stop-button").addEventListener("click", () => sendCheckpoint(true));
  $("connect-button").addEventListener("click", connectViewer);
  $("disconnect-button").addEventListener("click", disconnectViewer);
  $("fullscreen-button").addEventListener("click", async () => {
    try {
      if (document.fullscreenElement) await document.exitFullscreen();
      else await $("viewer-frame").requestFullscreen();
    } catch {
      toast("Fullscreen is unavailable in this browser.", "error");
    }
  });
  $("scale-button").addEventListener("click", toggleFit);
  $("cad-button").addEventListener("click", sendControlAltDelete);
  window.addEventListener("beforeunload", () => {
    pat = null;
    if (rfb) rfb.disconnect();
  });

  populateFields();
  updatePatStatus();
})();
