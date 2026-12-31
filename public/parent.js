const state = { live: false };

async function api(path, options = {}) {
  const res = await fetch(path, {
    credentials: "same-origin",
    headers: { "Content-Type": "application/json", ...(options.headers || {}) },
    ...options,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const error = new Error(data.error || data.message || "Request failed");
    error.status = res.status;
    throw error;
  }
  return data;
}

function nyTime(iso) {
  if (!iso) return "";
  return new Intl.DateTimeFormat("en-US", {
    timeZone: "America/New_York",
    hour: "numeric",
    minute: "2-digit",
    hour12: true,
  }).format(new Date(iso));
}

function setLive(live) {
  state.live = live;
  document.getElementById("livebar").classList.toggle("stale", !live);
  document.getElementById("liveStatus").textContent = live ? "Live" : "Stale view — reconnecting";
}

function markUpdated() {
  document.getElementById("lastUpdated").textContent =
    `Last updated: ${new Date().toLocaleTimeString("en-US", { timeZone: "America/New_York" })} ET`;
}

async function loadChildren() {
  const data = await api("/api/parent/children");
  markUpdated();
  document.getElementById("children").innerHTML = data.children.map((row) => {
    const open = row.openVisit;
    const status = row.priorDayUnresolved
      ? "Prior visit still unresolved — please see the front desk"
      : open
        ? (open.arrivalUnknown ? `Here · arrival time unknown` : `Here since ${nyTime(open.arrivedAt)}`)
        : "Not checked in";
    return `<div class="parent-child">
      <strong>${row.student.displayName}</strong>
      <div class="muted">${status}</div>
      <div class="parent-actions">
        <button class="btn" data-in="${row.student.id}" ${open ? "disabled" : ""}>Check in</button>
        <button class="btn good" data-out="${row.student.id}" ${open && !row.priorDayUnresolved ? "" : "disabled"}>Check out</button>
      </div>
    </div>`;
  }).join("") || `<p class="muted">No linked children.</p>`;
}

async function write(path, studentId) {
  try {
    await api(path, { method: "POST", body: JSON.stringify({ studentId, idempotencyKey: crypto.randomUUID() }) });
    document.getElementById("failBanner").classList.remove("show");
    await loadChildren();
  } catch (error) {
    if (!error.status) document.getElementById("failBanner").classList.add("show");
    else alert(error.message);
  }
}

function connectStream() {
  const source = new EventSource("/api/stream");
  source.onopen = () => setLive(true);
  source.onerror = () => setLive(false);
  source.onmessage = async () => {
    setLive(true);
    try { await loadChildren(); } catch { setLive(false); }
  };
}

async function enterApp(family) {
  document.getElementById("loginView").classList.add("hidden");
  document.getElementById("appView").classList.remove("hidden");
  document.getElementById("familyName").textContent = family.name;
  connectStream();
  await loadChildren();
}

async function boot() {
  const params = new URLSearchParams(location.search);
  const link = params.get("link");
  document.getElementById("pinForm").onsubmit = async (event) => {
    event.preventDefault();
    try {
      const result = await api("/api/parent/login", { method: "POST", body: JSON.stringify({ pin: document.getElementById("pin").value }) });
      await enterApp(result.family);
    } catch (error) {
      document.getElementById("loginError").textContent = error.message;
    }
  };
  document.getElementById("logoutBtn").onclick = async () => {
    await api("/api/logout", { method: "POST", body: "{}" });
    location.href = "/parent.html";
  };
  document.getElementById("children").onclick = async (event) => {
    if (event.target.dataset.in) await write("/api/parent/check-in", event.target.dataset.in);
    if (event.target.dataset.out) await write("/api/parent/check-out", event.target.dataset.out);
  };
  if (link) {
    try {
      const result = await api(`/api/parent/link/${encodeURIComponent(link)}`);
      await enterApp(result.family);
      return;
    } catch (error) {
      document.getElementById("loginError").textContent = error.message;
    }
  }
  try {
    const me = await api("/api/me");
    if (me.kind === "parent") await enterApp(me.family);
  } catch {
    /* show login */
  }
}

boot();
