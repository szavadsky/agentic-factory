function setText(id, text) {
  const el = document.getElementById(id);
  if (el) el.textContent = text;
}

function setHidden(id, hidden) {
  const el = document.getElementById(id);
  if (el) el.hidden = hidden;
}

function renderCounts(tasks) {
  const root = document.getElementById("task-counts");
  if (!root || !tasks) return;
  root.innerHTML = "";
  const entries = [
    ["Open", tasks.open?.length ?? 0],
    ["Merged", tasks.merged?.length ?? 0],
    ["Finished", tasks.finished?.length ?? 0],
    ["Parked", tasks.parked?.length ?? 0],
    ["Cancelled", tasks.cancelled?.length ?? 0],
  ];
  for (const [label, count] of entries) {
    const dt = document.createElement("dt");
    dt.textContent = label;
    const dd = document.createElement("dd");
    dd.textContent = String(count);
    root.append(dt, dd);
  }
}

async function loadStatus() {
  setHidden("error-card", true);
  try {
    const response = await fetch("/api/status", { credentials: "same-origin" });
    if (!response.ok) {
      const payload = await response.json().catch(() => ({}));
      throw new Error(payload.message ?? `HTTP ${response.status}`);
    }
    const status = await response.json();
    setText("goal-title", status.goal ?? "Factory Dashboard");
    setText(
      "goal-subtitle",
      status.updatedAt ? `Updated ${status.updatedAt}` : "Live goal view",
    );
    setText("status-badge", status.status ?? "unknown");
    setText("iteration-badge", `iteration ${status.iteration ?? 0}`);
    setText("summary-text", status.summary?.text ?? "");
    renderCounts(status.tasks);
    setHidden("summary-card", false);
  } catch (err) {
    setHidden("summary-card", true);
    setText("error-text", err instanceof Error ? err.message : String(err));
    setHidden("error-card", false);
  }
}

document.getElementById("refresh-btn")?.addEventListener("click", () => {
  void loadStatus();
});

void loadStatus();
