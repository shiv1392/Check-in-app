const state = {
  me: null,
  view: "today",
  today: null,
  search: [],
  query: "",
  live: false,
  lastUpdated: null,
  failedWrite: false,
};

const $ = (id) => document.getElementById(id);

function nyTime(iso) {
  if (!iso) return "";
  return new Intl.DateTimeFormat("en-US", {
    timeZone: "America/New_York",
    hour: "numeric",
    minute: "2-digit",
    hour12: true,
  }).format(new Date(iso));
}

function nyDateTime(iso) {
  if (!iso) return "";
  return new Intl.DateTimeFormat("en-US", {
    timeZone: "America/New_York",
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
    hour12: true,
  }).format(new Date(iso));
}

function duration(fromIso) {
  const ms = Date.now() - Date.parse(fromIso);
  const mins = Math.max(0, Math.floor(ms / 60000));
  const h = Math.floor(mins / 60);
  const m = mins % 60;
  return h ? `${h}h ${m}m` : `${m}m`;
}

function key() {
  return crypto.randomUUID();
}

async function api(path, options = {}) {
  const res = await fetch(path, {
    credentials: "same-origin",
    headers: { "Content-Type": "application/json", ...(options.headers || {}) },
    ...options,
  });
  const text = await res.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch { data = { error: text }; }
  if (!res.ok) {
    const error = new Error((data && (data.error || data.message)) || `Request failed (${res.status})`);
    error.status = res.status;
    error.data = data;
    throw error;
  }
  return data;
}

function setLive(live) {
  state.live = live;
  const bar = $("livebar");
  bar.classList.toggle("stale", !live);
  $("liveStatus").textContent = live ? "Live — screens are in sync" : "Stale view — reconnecting to the center server";
}

function markUpdated() {
  state.lastUpdated = new Date();
  $("lastUpdated").textContent = `Last updated: ${nyDateTime(state.lastUpdated.toISOString())} ET`;
}

function showFail(show) {
  state.failedWrite = show;
  $("failBanner").classList.toggle("show", show);
}

function elevated() {
  return state.me && (state.me.user.role === "owner" || state.me.user.role === "supervisor");
}

function renderNav() {
  const items = [["today", "Today"]];
  if (elevated()) {
    items.push(["roster", "Roster"], ["import", "K-SIS import"], ["families", "Family PINs"], ["history", "History"], ["corrections", "Corrections"], ["backup", "Backup"]);
  }
  if (state.me.user.role === "owner") items.push(["users", "Staff"]);
  $("nav").innerHTML = items.map(([id, label]) => `<button data-view="${id}" class="${state.view === id ? "active" : ""}">${label}</button>`).join("")
    + `<button id="logoutBtn">Sign out</button>`;
  $("nav").querySelectorAll("button[data-view]").forEach((btn) => {
    btn.onclick = () => { state.view = btn.dataset.view; render(); };
  });
  $("logoutBtn").onclick = async () => {
    await api("/api/logout", { method: "POST", body: "{}" });
    location.reload();
  };
}

function studentLabel(student) {
  return `${student.displayName}${student.disambiguation ? ` · ${student.disambiguation}` : ""}`;
}

function arrivalLabel(visit) {
  if (visit.arrivalUnknown) return `Arrival unknown · observed ${nyTime(visit.arrivalObservedAt)}`;
  return `Arrived ${nyTime(visit.arrivedAt)} · ${duration(visit.arrivedAt || visit.arrivalObservedAt)}`;
}

async function loadToday() {
  state.today = await api("/api/today");
  state.search = (await api(`/api/students/search?q=${encodeURIComponent(state.query)}`)).students;
  markUpdated();
}

function presentIds() {
  return new Set((state.today?.present || []).map((v) => v.studentId));
}

function renderToday() {
  const present = state.today?.present || [];
  const prior = state.today?.priorDayUnresolved || [];
  $("main").innerHTML = `
    <div class="grid-2">
      <section class="card">
        <h2>Find a student</h2>
        <input id="searchBox" placeholder="Search name, K-SIS ID, or family" value="${state.query.replace(/"/g, "&quot;")}">
        <div id="searchResults" class="stack" style="margin-top:12px"></div>
        <hr style="border:0;border-top:1px solid var(--line);margin:16px 0">
        <h2>Paper fallback / manual entry</h2>
        <p class="muted small">If the host was unreachable, enter the times from the paper sheet. These writes use source <code>manual</code>.</p>
        <div class="stack">
          <select id="manualStudent"></select>
          <input id="manualArrival" type="datetime-local">
          <input id="manualReason" placeholder="Reason, e.g. paper sheet after Wi-Fi outage">
          <div class="row">
            <button class="btn secondary" id="manualInBtn">Manual check in</button>
            <button class="btn secondary" id="manualOutBtn">Manual check out</button>
          </div>
        </div>
      </section>
      <section class="card">
        <h2>Here now (${present.length})</h2>
        <div id="presentList"></div>
        <h2 style="margin-top:18px">Prior-day unresolved · presence unverified</h2>
        <p class="muted small">A date change never closes a visit. Resolve these before the student starts a new visit.</p>
        <div id="priorList"></div>
        <h2 style="margin-top:18px">Closing review</h2>
        <p class="muted">Open visits still on the live list: <strong>${present.length}</strong>. Confirm each student is still on site or check them out.</p>
      </section>
    </div>`;

  const results = $("searchResults");
  const here = presentIds();
  results.innerHTML = state.search.map((student) => {
    const open = here.has(student.id);
    return `<div class="student">
      <div>
        <strong>${studentLabel(student)}</strong>
        <div class="muted small">${student.familyName}${student.ksisId ? ` · ${student.ksisId}` : ""}</div>
      </div>
      <div class="row">
        ${open ? `<span class="pill present">Present</span><button class="btn good" data-out="${student.id}">Check out</button>`
          : `<button class="btn" data-in="${student.id}">Check in</button>
             <button class="btn warn" data-miss="${student.id}">Missed desk</button>`}
      </div>
    </div>`;
  }).join("") || `<p class="muted">No matching active students.</p>`;

  $("presentList").innerHTML = present.map((visit) => `
    <div class="visit">
      <div>
        <strong>${studentLabel(visit.student)}</strong>
        <div class="small">${arrivalLabel(visit)}</div>
        ${visit.arrivalUnknown ? `<span class="pill unknown">Arrival time unknown</span>` : `<span class="pill present">Present</span>`}
        <span class="pill">${visit.source}</span>
      </div>
      <div class="row">
        <button class="btn good" data-out="${visit.studentId}">Check out</button>
        <button class="btn secondary" data-unknown="${visit.id}" data-version="${visit.version}">Left, time unknown</button>
      </div>
    </div>`).join("") || `<p class="muted">No students currently verified present.</p>`;

  $("priorList").innerHTML = prior.map((visit) => `
    <div class="visit">
      <div>
        <strong>${studentLabel(visit.student)}</strong>
        <div class="small">${arrivalLabel(visit)}</div>
        <span class="pill exception">Presence unverified</span>
      </div>
      <div class="row">
        <button class="btn good" data-out="${visit.studentId}">Resolve: check out</button>
        <button class="btn secondary" data-unknown="${visit.id}" data-version="${visit.version}">Left, time unknown</button>
      </div>
    </div>`).join("") || `<p class="muted">No prior-day exceptions.</p>`;

  $("manualStudent").innerHTML = state.search.map((s) => `<option value="${s.id}">${studentLabel(s)}</option>`).join("");

  $("searchBox").oninput = async (event) => {
    state.query = event.target.value;
    state.search = (await api(`/api/students/search?q=${encodeURIComponent(state.query)}`)).students;
    renderToday();
    $("searchBox").focus();
    $("searchBox").setSelectionRange(state.query.length, state.query.length);
  };

  $("main").onclick = async (event) => {
    const t = event.target;
    try {
      if (t.dataset.in) {
        await write("/api/visits/check-in", { studentId: t.dataset.in, idempotencyKey: t.dataset.key || (t.dataset.key = key()) });
      } else if (t.dataset.out) {
        await write("/api/visits/check-out", { studentId: t.dataset.out, idempotencyKey: key() });
      } else if (t.dataset.miss) {
        await write("/api/visits/missed-desk", { studentId: t.dataset.miss, idempotencyKey: key() });
      } else if (t.dataset.unknown) {
        await write("/api/visits/unknown-departure", {
          visitId: t.dataset.unknown,
          expectedVersion: Number(t.dataset.version),
          reason: "Staff verified departure; time unknown",
          idempotencyKey: key(),
        });
      }
    } catch (error) {
      alert(error.message);
    }
  };

  $("manualInBtn").onclick = async () => {
    const local = $("manualArrival").value;
    if (!local) return alert("Enter the arrival time from the paper sheet.");
    await write("/api/visits/manual-check-in", {
      studentId: $("manualStudent").value,
      arrivedAt: new Date(local).toISOString(),
      reason: $("manualReason").value || "Paper fallback reconciliation",
      idempotencyKey: key(),
    });
  };
  $("manualOutBtn").onclick = async () => {
    const local = $("manualArrival").value;
    if (!local) return alert("Enter the departure time from the paper sheet.");
    await write("/api/visits/manual-check-out", {
      studentId: $("manualStudent").value,
      departedAt: new Date(local).toISOString(),
      reason: $("manualReason").value || "Paper fallback reconciliation",
      idempotencyKey: key(),
    });
  };
}

async function write(path, body) {
  try {
    const result = await api(path, { method: "POST", body: JSON.stringify(body) });
    showFail(false);
    await refresh();
    return result;
  } catch (error) {
    if (!error.status) showFail(true);
    throw error;
  }
}

async function renderRoster() {
  const data = await api("/api/roster");
  $("main").innerHTML = `<section class="card">
    <h2>Roster</h2>
    <form id="addForm" class="row" style="margin-bottom:12px">
      <input name="firstName" placeholder="First name" required>
      <input name="lastName" placeholder="Last name" required>
      <input name="ksisId" placeholder="K-SIS ID">
      <input name="familyName" placeholder="Family name" required>
      <button class="btn" type="submit">Add student</button>
    </form>
    <table><thead><tr><th>Student</th><th>K-SIS</th><th>Family</th><th>Status</th><th></th></tr></thead>
    <tbody>
      ${data.students.map((s) => `<tr>
        <td>${s.displayName}${s.disambiguation ? `<div class="disambig">${s.disambiguation}</div>` : ""}</td>
        <td>${s.ksisId || "—"}</td>
        <td>${s.familyName}</td>
        <td>${s.archived ? "Archived" : "Active"}</td>
        <td>${s.archived ? "" : `<button class="btn secondary" data-archive="${s.id}">Archive</button>`}</td>
      </tr>`).join("")}
    </tbody></table>
  </section>`;
  $("addForm").onsubmit = async (event) => {
    event.preventDefault();
    const form = new FormData(event.target);
    await api("/api/roster/students", {
      method: "POST",
      body: JSON.stringify({
        firstName: form.get("firstName"),
        lastName: form.get("lastName"),
        ksisId: form.get("ksisId"),
        familyName: form.get("familyName"),
      }),
    });
    renderRoster();
  };
  $("main").onclick = async (event) => {
    if (event.target.dataset.archive) {
      await api(`/api/roster/students/${event.target.dataset.archive}`, {
        method: "PATCH",
        body: JSON.stringify({ archived: true }),
      });
      renderRoster();
    }
  };
}

async function renderImport() {
  $("main").innerHTML = `<section class="card stack">
    <h2>K-SIS CSV import</h2>
    <p class="muted">Preview before applying. Duplicate IDs, ambiguous matches, and skipped rows are flagged. Updates match by stable K-SIS ID so history stays attached.</p>
    <input id="csvFile" type="file" accept=".csv,text/csv">
    <textarea id="csvText" rows="8" placeholder="Or paste CSV including the header row"></textarea>
    <div id="mapping" class="row"></div>
    <button class="btn secondary" id="previewBtn">Preview import</button>
    <div id="previewOut"></div>
    <button class="btn hidden" id="applyBtn">Apply previewed adds and updates</button>
  </section>`;
  $("csvFile").onchange = async (event) => {
    const file = event.target.files[0];
    if (file) $("csvText").value = await file.text();
  };
  let lastPreview = null;
  $("previewBtn").onclick = async () => {
    const csv = $("csvText").value;
    const first = await api("/api/import/preview", { method: "POST", body: JSON.stringify({ csv }) });
    const headers = first.preview.headers;
    const mapping = first.suggestedMapping;
    $("mapping").innerHTML = ["ksisId", "firstName", "lastName", "fullName", "familyName"].map((field) => `
      <label>${field}<select data-map="${field}">
        <option value="">—</option>
        ${headers.map((h) => `<option value="${h}" ${mapping[field] === h ? "selected" : ""}>${h}</option>`).join("")}
      </select></label>`).join("");
    const chosen = {};
    $("mapping").querySelectorAll("select").forEach((sel) => { if (sel.value) chosen[sel.dataset.map] = sel.value; });
    const previewed = await api("/api/import/preview", { method: "POST", body: JSON.stringify({ csv, mapping: chosen }) });
    lastPreview = { csv, mapping: chosen };
    const p = previewed.preview;
    $("previewOut").innerHTML = `<p>Add ${p.addCount} · Update ${p.updateCount} · Skip ${p.skipCount} · Duplicate ${p.duplicateCount} · Ambiguous ${p.ambiguousCount}</p>
      <table><thead><tr><th>Row</th><th>Status</th><th>Student</th><th>Reason</th></tr></thead>
      <tbody>${p.rows.map((r) => `<tr><td>${r.rowNumber}</td><td>${r.status}</td><td>${r.firstName} ${r.lastName} ${r.ksisId || ""}</td><td>${r.reason}</td></tr>`).join("")}</tbody></table>`;
    $("applyBtn").classList.remove("hidden");
  };
  $("applyBtn").onclick = async () => {
    if (!lastPreview) return;
    const result = await api("/api/import/apply", { method: "POST", body: JSON.stringify(lastPreview) });
    alert(`Imported. Added ${result.applied.added}, updated ${result.applied.updated}, skipped ${result.applied.skipped}.`);
  };
}

async function renderFamilies() {
  const data = await api("/api/families");
  $("main").innerHTML = `<section class="card">
    <h2>Family PIN and private links</h2>
    <p class="muted">Parents only see their linked children. Rotate a PIN or link if it was shared too widely. The new secret is shown once.</p>
    ${data.families.map((family) => `<div class="visit">
      <div><strong>${family.name}</strong><div class="small">${family.children.map((c) => c.displayName).join(", ") || "No active children"}</div></div>
      <div class="row">
        <button class="btn secondary" data-pin="${family.id}">Rotate PIN</button>
        <button class="btn secondary" data-link="${family.id}">Rotate link</button>
      </div>
    </div>`).join("")}
    <p id="secretOut" class="muted"></p>
  </section>`;
  $("main").onclick = async (event) => {
    if (event.target.dataset.pin) {
      const result = await api(`/api/families/${event.target.dataset.pin}/rotate-pin`, { method: "POST", body: "{}" });
      $("secretOut").textContent = `New PIN (shown once): ${result.pin}`;
    }
    if (event.target.dataset.link) {
      const result = await api(`/api/families/${event.target.dataset.link}/rotate-link`, { method: "POST", body: "{}" });
      $("secretOut").textContent = `New private link (shown once): ${location.origin}${result.path}`;
    }
  };
}

async function renderHistory() {
  $("main").innerHTML = `<section class="card stack">
    <h2>History</h2>
    <div class="row">
      <input id="fromDate" type="date">
      <input id="toDate" type="date">
      <select id="historyStudent"><option value="">All students</option></select>
      <button class="btn" id="historyBtn">Filter</button>
      <a class="btn secondary" id="csvLink" href="#">CSV export</a>
      <a class="btn secondary" id="printLink" href="#" target="_blank">Print view</a>
    </div>
    <div id="historyOut"></div>
  </section>`;
  const run = async () => {
    const params = new URLSearchParams();
    if ($("fromDate").value) params.set("from", $("fromDate").value);
    if ($("toDate").value) params.set("to", $("toDate").value);
    if ($("historyStudent").value) params.set("studentId", $("historyStudent").value);
    $("csvLink").href = `/api/history.csv?${params}`;
    $("printLink").href = `/print/history?${params}`;
    const data = await api(`/api/history?${params}`);
    $("historyOut").innerHTML = `<table><thead><tr><th>Student</th><th>Arrival (ET)</th><th>Departure (ET)</th><th>Status</th><th>Source</th><th>Flags</th></tr></thead>
      <tbody>${data.visits.map((v) => `<tr>
        <td>${v.student.displayName}</td>
        <td>${v.arrivalUnknown ? "Unknown" : nyDateTime(v.arrivedAt)}</td>
        <td>${v.status === "open" ? "Open" : v.departureUnknown ? "Unknown" : nyDateTime(v.departedAt)}</td>
        <td>${v.status}</td>
        <td>${v.source}${v.closeSource ? " → " + v.closeSource : ""}</td>
        <td>${[v.corrected ? "Corrected" : "", v.arrivalUnknown ? "Arrival unknown" : "", v.departureUnknown ? "Departure unknown" : ""].filter(Boolean).join(", ")}</td>
      </tr>`).join("")}</tbody></table>
      <h3>Audit trail</h3>
      <table><thead><tr><th>When</th><th>Action</th><th>Actor</th><th>Source</th><th>Reason</th></tr></thead>
      <tbody>${data.events.map((e) => `<tr><td>${nyDateTime(e.createdAt)}</td><td>${e.action}</td><td>${e.actor.name} (${e.actor.kind})</td><td>${e.source}</td><td>${e.reason || ""}</td></tr>`).join("")}</tbody></table>`;
  };
  const roster = await api("/api/roster");
  $("historyStudent").innerHTML = `<option value="">All students</option>` + roster.students.map((s) => `<option value="${s.id}">${s.displayName}${s.ksisId ? " · " + s.ksisId : ""}</option>`).join("");
  $("historyBtn").onclick = run;
  await run();
}

async function renderCorrections() {
  const roster = await api("/api/roster");
  $("main").innerHTML = `<section class="card stack">
    <h2>Corrections</h2>
    <p class="muted">Original records stay in the audit trail with actor, reason, and correction time. Invalid order or overlapping visits are rejected.</p>
    <select id="corrStudent">${roster.students.map((s) => `<option value="${s.id}">${s.displayName} ${s.ksisId || ""}</option>`).join("")}</select>
    <input id="corrArrival" type="datetime-local">
    <input id="corrDepart" type="datetime-local">
    <label><input id="corrArrUnknown" type="checkbox"> Arrival time unknown</label>
    <label><input id="corrDepUnknown" type="checkbox"> Departure time unknown</label>
    <input id="corrReason" placeholder="Reason">
    <div class="row">
      <button class="btn" id="addMissedBtn">Add missed visit</button>
      <button class="btn secondary" id="loadVisitsBtn">Load visits for edits</button>
    </div>
    <div id="corrVisits"></div>
  </section>`;
  $("addMissedBtn").onclick = async () => {
    await api("/api/corrections/add", {
      method: "POST",
      body: JSON.stringify({
        studentId: $("corrStudent").value,
        arrivedAt: $("corrArrival").value ? new Date($("corrArrival").value).toISOString() : null,
        departedAt: $("corrDepart").value ? new Date($("corrDepart").value).toISOString() : null,
        arrivalUnknown: $("corrArrUnknown").checked,
        departureUnknown: $("corrDepUnknown").checked,
        stillOpen: !$("corrDepart").value && !$("corrDepUnknown").checked,
        reason: $("corrReason").value,
        idempotencyKey: key(),
      }),
    });
    alert("Missed visit recorded.");
  };
  $("loadVisitsBtn").onclick = async () => {
    const data = await api(`/api/history?studentId=${$("corrStudent").value}`);
    $("corrVisits").innerHTML = data.visits.map((v) => `<div class="visit">
      <div>
        ${v.status} · ${v.arrivalUnknown ? "arrival unknown" : nyDateTime(v.arrivedAt)} → ${v.departureUnknown ? "departure unknown" : (v.departedAt ? nyDateTime(v.departedAt) : "open")}
        <div class="row" style="margin-top:8px">
          <input type="datetime-local" data-edit-arr="${v.id}" value="${toLocalInput(v.arrivedAt)}">
          <input type="datetime-local" data-edit-dep="${v.id}" value="${toLocalInput(v.departedAt)}">
        </div>
      </div>
      <div class="row">
        <button class="btn secondary" data-edit="${v.id}" data-version="${v.version}" data-status="${v.status}">Save times</button>
        <button class="btn secondary" data-void="${v.id}" data-version="${v.version}">Void</button>
        <button class="btn secondary" data-unkdep="${v.id}" data-version="${v.version}">Unknown departure</button>
      </div>
    </div>`).join("");
  };
  $("corrVisits").onclick = async (event) => {
    const reason = $("corrReason").value || prompt("Reason for this correction");
    if (!reason) return;
    if (event.target.dataset.void) {
      await api("/api/corrections/void", { method: "POST", body: JSON.stringify({ visitId: event.target.dataset.void, expectedVersion: Number(event.target.dataset.version), reason, idempotencyKey: key() }) });
    }
    if (event.target.dataset.unkdep) {
      await api("/api/corrections/unknown-departure", { method: "POST", body: JSON.stringify({ visitId: event.target.dataset.unkdep, expectedVersion: Number(event.target.dataset.version), reason, idempotencyKey: key() }) });
    }
    if (event.target.dataset.edit) {
      const id = event.target.dataset.edit;
      const arr = document.querySelector(`[data-edit-arr="${id}"]`).value;
      const dep = document.querySelector(`[data-edit-dep="${id}"]`).value;
      await api("/api/corrections/edit", {
        method: "POST",
        body: JSON.stringify({
          visitId: id,
          expectedVersion: Number(event.target.dataset.version),
          arrivedAt: arr ? new Date(arr).toISOString() : null,
          arrivalUnknown: !arr,
          departedAt: event.target.dataset.status === "open" ? undefined : (dep ? new Date(dep).toISOString() : null),
          departureUnknown: event.target.dataset.status === "open" ? undefined : !dep,
          reason,
          idempotencyKey: key(),
        }),
      });
    }
    $("loadVisitsBtn").click();
  };
}

function toLocalInput(iso) {
  if (!iso) return "";
  const d = new Date(iso);
  const pad = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

async function renderBackup() {
  const data = await api("/api/backup");
  $("main").innerHTML = `<section class="card stack">
    <h2>Backup health</h2>
    <p>Last successful backup: <strong>${data.lastSuccessAt ? nyDateTime(data.lastSuccessAt) + " ET" : "none yet"}</strong></p>
    <p>Last backup file: ${data.lastSuccessPath || "—"}</p>
    <p>Last failure: ${data.lastFailureAt ? `${nyDateTime(data.lastFailureAt)} ET — ${data.lastError}` : "none"}</p>
    <p class="muted">Encrypted copies go to ${data.backupDir}. Keep the backup key separate from the backup files.</p>
    ${state.me.user.role === "owner" ? `<button class="btn" id="backupNow">Run backup now</button>` : ""}
  </section>`;
  if ($("backupNow")) $("backupNow").onclick = async () => { await api("/api/backup/run", { method: "POST", body: "{}" }); renderBackup(); };
}

async function renderUsers() {
  const data = await api("/api/users");
  $("main").innerHTML = `<section class="card stack">
    <h2>Named staff accounts</h2>
    <form id="userForm" class="row">
      <input name="username" placeholder="Username" required>
      <input name="displayName" placeholder="Display name" required>
      <input name="password" placeholder="Password" required>
      <select name="role"><option>staff</option><option>supervisor</option><option>owner</option></select>
      <button class="btn">Add account</button>
    </form>
    <table><thead><tr><th>Username</th><th>Name</th><th>Role</th></tr></thead>
    <tbody>${data.users.map((u) => `<tr><td>${u.username}</td><td>${u.displayName}</td><td>${u.role}</td></tr>`).join("")}</tbody></table>
  </section>`;
  $("userForm").onsubmit = async (event) => {
    event.preventDefault();
    const form = new FormData(event.target);
    await api("/api/users", { method: "POST", body: JSON.stringify(Object.fromEntries(form.entries())) });
    renderUsers();
  };
}

async function refresh() {
  if (state.view === "today") {
    await loadToday();
    renderToday();
  }
}

async function render() {
  renderNav();
  try {
    if (state.view === "today") { await loadToday(); renderToday(); }
    if (state.view === "roster") await renderRoster();
    if (state.view === "import") await renderImport();
    if (state.view === "families") await renderFamilies();
    if (state.view === "history") await renderHistory();
    if (state.view === "corrections") await renderCorrections();
    if (state.view === "backup") await renderBackup();
    if (state.view === "users") await renderUsers();
  } catch (error) {
    if (error.status === 401) location.reload();
    else $("main").innerHTML = `<p>${error.message}</p>`;
  }
}

function connectStream() {
  const source = new EventSource("/api/stream");
  source.onopen = () => setLive(true);
  source.onerror = () => setLive(false);
  source.onmessage = async () => {
    setLive(true);
    if (state.view === "today") {
      try { await loadToday(); renderToday(); } catch { setLive(false); }
    } else {
      markUpdated();
    }
  };
}

async function boot() {
  $("loginForm").onsubmit = async (event) => {
    event.preventDefault();
    try {
      await api("/api/login", { method: "POST", body: JSON.stringify({ username: $("username").value, password: $("password").value }) });
      location.reload();
    } catch (error) {
      $("loginError").textContent = error.message;
    }
  };
  try {
    const me = await api("/api/me");
    if (me.kind !== "staff") {
      location.href = "/parent.html";
      return;
    }
    state.me = me;
    $("loginView").classList.add("hidden");
    $("appView").classList.remove("hidden");
    $("whoami").textContent = `${me.user.displayName} · ${me.user.role}`;
    connectStream();
    await render();
  } catch {
    $("loginView").classList.remove("hidden");
  }
}

boot();
