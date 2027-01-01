/* =========================================================
   BasketStats — app.js
   App de estadísticas de baloncesto (sin minutos, solo stats)
   Vanilla JS, sin dependencias, persistencia en localStorage.
   ========================================================= */
(function () {
  "use strict";

  /* ---------------------------------------------------------
     Storage — Firebase Realtime Database (compartida entre todos
     los que abren el enlace) con localStorage como caché/respaldo
     offline. Escritura abierta a nivel de base de datos: la única
     protección es la contraseña de administrador de la propia app
     (ver más abajo), igual que ya era antes de añadir la nube.
     --------------------------------------------------------- */
  const DB_KEY = "basketstats_v1";
  const CLOUD_BASE = "https://basketstats-9e5e7-default-rtdb.europe-west1.firebasedatabase.app";
  // IMPORTANTE: /data.json es la base de datos real que usa todo el mundo.
  // Para pruebas se abre la app con ?testdb=1 en la URL, que la redirige a
  // un espacio aislado (_test_sandbox) — así ninguna prueba puede tocar
  // nunca los datos reales por accidente.
  const CLOUD_PATH = new URLSearchParams(location.search).get("testdb")
    ? "/_test_sandbox/data.json"
    : "/data.json";

  function uid() {
    return Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
  }

  // Firebase Realtime Database no guarda arrays/objetos vacíos (los
  // "recorta" al escribir), así que cualquier array vacío que mandemos
  // (events: [], players: [], games: []) vuelve como `undefined` al
  // leerlo. normalizeDB reconstruye esas listas para que el resto del
  // código pueda asumir siempre que son arrays.
  function asArray(v) {
    if (Array.isArray(v)) return v;
    if (v && typeof v === "object") return Object.values(v);
    return [];
  }
  function normalizeDB(db) {
    if (!db || typeof db !== "object") return defaultDB();
    db.players = asArray(db.players);
    db.games = asArray(db.games).map(g => {
      g.events = asArray(g.events);
      // Un objeto vacío también desaparece en Firebase, así que lo rehacemos.
      g.pm = g.pm && typeof g.pm === "object" ? g.pm : {};
      g.min = g.min && typeof g.min === "object" ? g.min : {};
      // Los minutos se guardaban como minutos enteros; ahora se guardan
      // en segundos totales (para poder entrar mm:ss). Migración única
      // por partido, marcada con _minInSeconds para no duplicar el valor.
      if (!g._minInSeconds) {
        Object.keys(g.min).forEach(pid => { g.min[pid] = g.min[pid] * 60; });
        g._minInSeconds = true;
      }
      return g;
    });
    if (!db.team) db.team = { name: "Mi Equipo" };
    return db;
  }

  // Aplica los datos remotos MUTANDO los objetos existentes en vez de
  // sustituir el árbol entero. Esto importa: partes de la app guardan
  // una referencia directa a un partido o jugador concreto (p. ej. el
  // selector de convocatoria, o el panel de estadísticas ya abierto) y
  // si reemplazáramos `DB.games`/`DB.players` por arrays nuevos, esas
  // referencias quedarían "huérfanas" — sus cambios ya no llegarían a
  // guardarse. Mutar en el sitio mantiene esas referencias válidas.
  function mergeInPlace(localArr, remoteArr) {
    const remoteById = new Map(remoteArr.map(x => [x.id, x]));
    for (let i = localArr.length - 1; i >= 0; i--) {
      const id = localArr[i].id;
      if (remoteById.has(id)) {
        Object.assign(localArr[i], remoteById.get(id));
        remoteById.delete(id);
      } else {
        localArr.splice(i, 1); // borrado en otro dispositivo
      }
    }
    remoteArr.forEach(r => { if (remoteById.has(r.id)) localArr.push(r); });
  }
  function applyRemoteDB(remote) {
    const clean = normalizeDB(remote);
    mergeInPlace(DB.players, clean.players);
    mergeInPlace(DB.games, clean.games);
    DB.team = clean.team;
    DB.admin = clean.admin;
  }

  function loadLocalDB() {
    try {
      const raw = localStorage.getItem(DB_KEY);
      if (!raw) return defaultDB();
      return normalizeDB(JSON.parse(raw));
    } catch (e) {
      return defaultDB();
    }
  }

  function defaultDB() {
    return { team: { name: "Mi Equipo" }, players: [], games: [] };
  }

  // Guarda local al instante (respuesta rápida) y sube a la nube en
  // segundo plano para que el resto de dispositivos lo reciban.
  function saveDB() {
    localStorage.setItem(DB_KEY, JSON.stringify(DB));
    cloudPut(DB);
  }

  let DB = loadLocalDB();
  let cloudConnected = false;

  async function cloudPut(data) {
    try {
      const res = await fetch(CLOUD_BASE + CLOUD_PATH, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(data),
      });
      setCloudConnected(res.ok);
    } catch (e) {
      setCloudConnected(false);
    }
  }

  async function cloudFetchInitial() {
    try {
      const res = await fetch(CLOUD_BASE + CLOUD_PATH, { cache: "no-store" });
      if (!res.ok) throw new Error("bad status");
      return await res.json(); // null si la nube está vacía
    } catch (e) {
      return undefined; // undefined = no se pudo contactar (offline)
    }
  }

  // Estado de conexión a la nube (sin indicador visible: la app funciona
  // igual con o sin conexión, con localStorage como respaldo automático).
  function setCloudConnected(v) {
    cloudConnected = v;
  }

  let cloudStream = null;
  function startCloudStream() {
    if (cloudStream) return;
    try {
      cloudStream = new EventSource(CLOUD_BASE + CLOUD_PATH);
      cloudStream.addEventListener("put", (e) => {
        try {
          const payload = JSON.parse(e.data);
          if (payload.path === "/" && payload.data) {
            applyRemoteDB(payload.data);
            localStorage.setItem(DB_KEY, JSON.stringify(DB));
            setCloudConnected(true);
            render();
          }
        } catch (err) { /* ignora eventos que no podamos interpretar */ }
      });
      cloudStream.onopen = () => setCloudConnected(true);
      cloudStream.onerror = () => setCloudConnected(false);
    } catch (e) {
      setCloudConnected(false);
    }
  }

  async function initCloudSync(retryDelay) {
    retryDelay = retryDelay || 3000;
    const remote = await cloudFetchInitial();
    if (remote === undefined) {
      setCloudConnected(false);
      setTimeout(() => initCloudSync(Math.min(retryDelay * 1.5, 30000)), retryDelay);
      return;
    }
    if (remote === null) {
      // La nube está vacía: la sembramos con lo que tengamos en local.
      await cloudPut(DB);
    } else {
      applyRemoteDB(remote);
      localStorage.setItem(DB_KEY, JSON.stringify(DB));
    }
    setCloudConnected(true);
    render();
    startCloudStream();
  }

  /* ---------------------------------------------------------
     Admin mode (contraseña de administrador)
     Cualquiera puede consultar; solo quien desbloquea con la
     contraseña puede crear/editar/borrar datos. Es una barrera
     de cara, no criptografía de verdad (todo vive en el cliente),
     pero evita que alguien toque los datos por error o sin permiso.
     --------------------------------------------------------- */
  const UNLOCK_KEY = "basketstats_unlocked_v1";

  function toHex(buffer) {
    return Array.from(new Uint8Array(buffer)).map(b => b.toString(16).padStart(2, "0")).join("");
  }
  function randomSaltHex() {
    const arr = new Uint8Array(16);
    crypto.getRandomValues(arr);
    return toHex(arr.buffer);
  }
  async function hashPassword(password, saltHex) {
    const data = new TextEncoder().encode(saltHex + ":" + password);
    const digest = await crypto.subtle.digest("SHA-256", data);
    return toHex(digest);
  }
  function isAdminConfigured() { return !!(DB.admin && DB.admin.hash); }
  // El desbloqueo se guarda en localStorage Y en una cookie de un año: algunos
  // navegadores (sobre todo iPhone) borran el almacenamiento de la web si
  // no se entra durante un tiempo, y con la cookie suele sobrevivir.
  const UNLOCK_COOKIE = "bs_unlocked=1";
  function hasUnlockCookie() { return document.cookie.split("; ").includes(UNLOCK_COOKIE); }
  function isUnlocked() {
    if (!isAdminConfigured()) return true;
    let ls = false;
    try { ls = localStorage.getItem(UNLOCK_KEY) === "1"; } catch (e) {}
    return ls || hasUnlockCookie();
  }
  function unlockAdmin() {
    try { localStorage.setItem(UNLOCK_KEY, "1"); } catch (e) {}
    document.cookie = UNLOCK_COOKIE + "; path=/; max-age=31536000; SameSite=Lax";
  }
  function lockAdmin() {
    try { localStorage.removeItem(UNLOCK_KEY); } catch (e) {}
    document.cookie = "bs_unlocked=; path=/; max-age=0; SameSite=Lax";
  }
  async function checkPassword(pass) {
    if (!isAdminConfigured()) return true;
    return (await hashPassword(pass || "", DB.admin.salt)) === DB.admin.hash;
  }
  async function setAdminPassword(newPass) {
    const salt = randomSaltHex();
    const hash = await hashPassword(newPass, salt);
    DB.admin = { salt, hash };
  }

  // Ejecuta `action` si ya está desbloqueado; si no, pide la contraseña primero.
  function requireAdmin(action) {
    if (isUnlocked()) { action(); return; }
    openUnlockPrompt(action);
  }

  function openUnlockPrompt(onSuccess) {
    openCenter(`
      <h3 class="modal-title">Acceso de administrador</h3>
      <p class="hint" style="margin-bottom:14px">Introduce la contraseña para añadir o modificar datos.</p>
      <div class="field"><input type="password" id="unlock-pass" placeholder="Contraseña" autocomplete="current-password"></div>
      <div id="unlock-err" class="hint" style="color:var(--critical);display:none;margin-bottom:6px">Contraseña incorrecta</div>
      <div class="modal-actions">
        <button class="btn btn-ghost btn-block" id="unlock-cancel">Cancelar</button>
        <button class="btn btn-primary btn-block" id="unlock-ok">Desbloquear</button>
      </div>
    `, {
      onMount(root) {
        const input = root.querySelector("#unlock-pass");
        const err = root.querySelector("#unlock-err");
        input.focus();
        root.querySelector("#unlock-cancel").addEventListener("click", closeModal);
        const tryUnlock = async () => {
          const ok = await checkPassword(input.value);
          if (ok) {
            unlockAdmin();
            closeModal();
            renderAdminBadge();
            onSuccess();
          } else {
            err.style.display = "block";
            input.value = "";
            input.focus();
          }
        };
        root.querySelector("#unlock-ok").addEventListener("click", tryUnlock);
        input.addEventListener("keydown", (e) => { if (e.key === "Enter") tryUnlock(); });
      }
    });
  }

  function promptText(title, desc, placeholder, onSubmit) {
    openCenter(`
      <h3 class="modal-title">${esc(title)}</h3>
      ${desc ? `<p class="hint" style="margin-bottom:14px">${esc(desc)}</p>` : ""}
      <div class="field"><input type="password" id="pt-input" placeholder="${esc(placeholder || "")}" autocomplete="current-password"></div>
      <div class="modal-actions">
        <button class="btn btn-ghost btn-block" id="pt-cancel">Cancelar</button>
        <button class="btn btn-primary btn-block" id="pt-ok">Continuar</button>
      </div>
    `, {
      onMount(root) {
        const input = root.querySelector("#pt-input");
        input.focus();
        root.querySelector("#pt-cancel").addEventListener("click", closeModal);
        const submit = () => { const v = input.value; closeModal(); onSubmit(v); };
        root.querySelector("#pt-ok").addEventListener("click", submit);
        input.addEventListener("keydown", (e) => { if (e.key === "Enter") submit(); });
      }
    });
  }

  // Botón de arriba a la derecha: lleva a Ajustes. En naranja si este
  // dispositivo puede editar.
  function renderAdminBadge() {
    const btn = document.getElementById("admin-toggle");
    if (!btn) return;
    const admin = isAdminConfigured() && isUnlocked();
    btn.style.display = parseHash().startsWith("/settings") ? "none" : "flex";
    btn.classList.toggle("unlocked", admin);
    btn.setAttribute("aria-label", "Ajustes" + (admin ? ", modo administrador" : ""));
    btn.innerHTML = `<svg viewBox="0 0 24 24">${admin ? ICONS.unlock : ICONS.settings}</svg><span>Ajustes</span>`;
  }

  /* ---------------------------------------------------------
     Stat definitions
     --------------------------------------------------------- */
  // Shot types carry made/attempt; simple types are just counted.
  const SHOT_TYPES = [
    { key: "ft", label: "T. Libre", pts: 1 },
    { key: "p2", label: "Tiro 2", pts: 2 },
    { key: "p3", label: "Triple", pts: 3 },
  ];
  const SIMPLE_TYPES = [
    { key: "reb", label: "Rebote", short: "REB" },
    { key: "ast", label: "Asist.", short: "AST" },
    { key: "stl", label: "Robo", short: "STL" },
    { key: "blk", label: "Tapón", short: "BLK" },
    { key: "tov", label: "Pérdida", short: "PER" },
    { key: "foul", label: "Falta", short: "FAL" },
    { key: "fouled", label: "Falta recibida", short: "FR" },
  ];
  const FOUL_LIMIT = 5; // se elimina al llegar a 5 faltas personales

  function pointsForEvent(ev) {
    if (ev.type === "ft" && ev.made) return 1;
    if (ev.type === "p2" && ev.made) return 2;
    if (ev.type === "p3" && ev.made) return 3;
    return 0;
  }

  // Aggregate a list of events into a stat line.
  function aggregate(events) {
    const s = {
      pts: 0, ftm: 0, fta: 0, p2m: 0, p2a: 0, p3m: 0, p3a: 0,
      oreb: 0, dreb: 0, reb: 0, ast: 0, stl: 0, blk: 0, tov: 0, foul: 0, fouled: 0,
      gp: 0,
    };
    for (const ev of events) {
      if (ev.type === "ft") { s.fta++; if (ev.made) { s.ftm++; s.pts += 1; } }
      else if (ev.type === "p2") { s.p2a++; if (ev.made) { s.p2m++; s.pts += 2; } }
      else if (ev.type === "p3") { s.p3a++; if (ev.made) { s.p3m++; s.pts += 3; } }
      // "oreb"/"dreb" son eventos antiguos: todos cuentan como rebote.
      else if (ev.type === "reb" || ev.type === "oreb" || ev.type === "dreb") s.reb++;
      else if (ev.type === "ast") s.ast++;
      else if (ev.type === "stl") s.stl++;
      else if (ev.type === "blk") s.blk++;
      else if (ev.type === "tov") s.tov++;
      else if (ev.type === "foul") s.foul++;
      else if (ev.type === "fouled") s.fouled++;
    }
    s.fgm = s.p2m + s.p3m;
    s.fga = s.p2a + s.p3a;
    s.pct = (m, a) => (a > 0 ? Math.round((m / a) * 100) : null);
    return s;
  }

  function pct(m, a) { return a > 0 ? Math.round((m / a) * 100) : null; }
  function pctStr(m, a) { const p = pct(m, a); return p === null ? "—" : p + "%"; }
  function avg(total, games) { return games > 0 ? total / games : 0; }
  // Porcentaje de tiro con los aciertos/intentos debajo (tabla de partido y de temporada).
  function shootCell(m, a) { return `${pctStr(m, a)}<small>${m}/${a}</small>`; }

  // Ordenar tablas tocando la cabecera de una columna (1er toque: mayor a
  // menor, 2º: al revés; en "Jugador" empieza de A a Z). El criterio se
  // recuerda por tabla entre renders. Las filas de equipo (totals-row) se
  // quedan siempre al final.
  const tableSort = { season: null, summary: null, liga: { col: 3, dir: -1 } };
  function sortValue(cell) {
    const raw = (cell.childNodes[0] ? cell.childNodes[0].textContent : cell.textContent).trim();
    const t = raw.match(/^(\d+):(\d{2})$/);
    if (t) return Number(t[1]) * 60 + Number(t[2]);
    const n = parseFloat(raw.replace("+", "").replace(",", "."));
    return isNaN(n) ? null : n;
  }
  function applyTableSort(wrap, key) {
    const table = wrap.querySelector("table");
    const tbody = table.tBodies[0];
    const st = tableSort[key];
    table.querySelectorAll("thead th").forEach((th, i) => {
      th.classList.add("sortable");
      th.classList.toggle("sorted-asc", !!st && st.col === i && st.dir === 1);
      th.classList.toggle("sorted-desc", !!st && st.col === i && st.dir === -1);
      th.onclick = () => {
        const cur = tableSort[key];
        tableSort[key] = cur && cur.col === i ? { col: i, dir: -cur.dir } : { col: i, dir: i === 0 ? 1 : -1 };
        applyTableSort(wrap, key);
      };
    });
    if (!st) return;
    const totals = [...tbody.querySelectorAll("tr.totals-row")];
    const filas = [...tbody.querySelectorAll("tr:not(.totals-row)")];
    const cmp = (a, b) => {
      const ca = a.children[st.col], cb = b.children[st.col];
      if (st.col === 0) return st.dir * (ca.dataset.sort ?? ca.textContent).trim().localeCompare((cb.dataset.sort ?? cb.textContent).trim(), "es");
      const va = sortValue(ca), vb = sortValue(cb);
      if (va === null && vb === null) return 0;
      if (va === null) return 1;
      if (vb === null) return -1;
      return st.dir * (va - vb);
    };
    filas.sort(cmp).forEach(f => tbody.appendChild(f));
    totals.forEach(f => tbody.appendChild(f));
  }

  // El difuminado del borde derecho de las tablas solo se ve si hay más
  // columnas por desplazar: se quita al llegar al final (si no, tapaba la
  // última columna) o si la tabla cabe entera.
  function updateTableFade(w) {
    w.classList.toggle("fade-off", w.scrollWidth <= w.clientWidth + 1 || w.scrollLeft + w.clientWidth >= w.scrollWidth - 2);
  }
  function updateAllTableFades() { document.querySelectorAll(".table-wrap").forEach(updateTableFade); }
  document.addEventListener("scroll", (e) => {
    if (e.target.classList && e.target.classList.contains("table-wrap")) updateTableFade(e.target);
  }, true);
  window.addEventListener("resize", updateAllTableFades);

  // Valoración (fórmula habitual de liga, tipo ACB/PIR): suma lo positivo
  // y resta lo negativo. Faltas recibidas no se registran en la app, así
  // que no entran; el resto sí.
  function valoracion(s) {
    return s.pts + s.reb + s.ast + s.stl + s.blk + s.fouled
      - (s.fga - s.fgm) - (s.fta - s.ftm) - s.tov - s.foul;
  }

  // +/- oficial y minutos jugados: los introduce el admin a mano cuando
  // se publican (la app no cronometra el partido). null = sin introducir.
  function gamePM(game, pid) {
    const v = game.pm && game.pm[pid];
    return typeof v === "number" ? v : null;
  }
  // Minutos jugados: se guardan en segundos totales para poder entrar
  // también los segundos (formato mm:ss), igual que +/- lo introduce el
  // admin a mano al terminar el partido.
  function gameMin(game, pid) {
    const v = game.min && game.min[pid];
    return typeof v === "number" ? v : null;
  }
  const MAX_MIN_SECONDS = 99 * 60 + 59;
  function fmtMinSec(totalSeconds) {
    if (totalSeconds === null || totalSeconds === undefined) return "—";
    const m = Math.floor(totalSeconds / 60);
    const s = totalSeconds % 60;
    return `${m}:${String(s).padStart(2, "0")}`;
  }
  // Acepta "mm:ss", "m:ss" o solo minutos ("28"); devuelve segundos totales.
  function parseMinInput(str) {
    const v = str.trim();
    if (v === "") return null;
    let m = 0, s = 0;
    if (v.includes(":")) {
      const [mPart, sPart] = v.split(":");
      m = parseInt(mPart, 10) || 0;
      s = parseInt(sPart, 10) || 0;
    } else {
      m = parseInt(v, 10) || 0;
    }
    const total = Math.max(0, m) * 60 + Math.max(0, Math.min(59, s));
    return Math.max(0, Math.min(MAX_MIN_SECONDS, total));
  }
  function fmtSigned(n) {
    if (n === null || n === undefined) return "—";
    return n > 0 ? "+" + n : String(n);
  }
  // Devuelve tanto el total acumulado como la media por partido (solo
  // cuenta los partidos en los que se llegó a introducir el dato).
  function seasonPMStats(playerId, { finishedOnly = false } = {}) {
    let total = 0, n = 0;
    for (const g of DB.games) {
      if (finishedOnly && g.status !== "final") continue;
      const v = gamePM(g, playerId);
      if (v !== null) { total += v; n++; }
    }
    return { total: n ? total : null, avg: n ? total / n : null, n };
  }
  function seasonMinAvg(playerId, { finishedOnly = false } = {}) {
    let total = 0, n = 0;
    for (const g of DB.games) {
      if (finishedOnly && g.status !== "final") continue;
      const v = gameMin(g, playerId);
      if (v !== null) { total += v; n++; }
    }
    return n ? total / n : null;
  }
  function fmtAvg(n) {
    if (!isFinite(n)) return "0.0";
    return n.toFixed(1);
  }

  /* ---------------------------------------------------------
     Data helpers
     --------------------------------------------------------- */
  function getPlayer(id) { return DB.players.find(p => p.id === id); }
  function getGame(id) { return DB.games.find(g => g.id === id); }
  function activePlayers() { return DB.players.filter(p => !p.archived); }

  function playerEventsInGame(game, playerId) {
    return game.events.filter(e => e.playerId === playerId);
  }
  function allPlayerEvents(playerId, { finishedOnly = false } = {}) {
    const out = [];
    for (const g of DB.games) {
      if (finishedOnly && g.status !== "final") continue;
      for (const e of g.events) if (e.playerId === playerId) out.push(e);
    }
    return out;
  }
  function gamesPlayedBy(playerId, { finishedOnly = false } = {}) {
    let n = 0;
    for (const g of DB.games) {
      if (finishedOnly && g.status !== "final") continue;
      if (g.events.some(e => e.playerId === playerId)) n++;
    }
    return n;
  }
  function teamScore(game) {
    return game.events.reduce((sum, e) => sum + pointsForEvent(e), 0);
  }

  /* ---------------------------------------------------------
     Router
     --------------------------------------------------------- */
  const routes = {};
  function route(pattern, handler) { routes[pattern] = handler; }

  function parseHash() {
    let h = location.hash.slice(1) || "/";
    if (!h.startsWith("/")) h = "/" + h;
    return h;
  }

  function matchRoute(path) {
    const parts = path.split("/").filter(Boolean);
    for (const pattern in routes) {
      const pp = pattern.split("/").filter(Boolean);
      if (pp.length !== parts.length) continue;
      const params = {};
      let ok = true;
      for (let i = 0; i < pp.length; i++) {
        if (pp[i].startsWith(":")) params[pp[i].slice(1)] = decodeURIComponent(parts[i]);
        else if (pp[i] !== parts[i]) { ok = false; break; }
      }
      if (ok) return { handler: routes[pattern], params };
    }
    return null;
  }

  // Muchas acciones (anotar un tiro, deshacer, sincronizar con la nube...)
  // vuelven a pintar la vista actual sin cambiar de página — en esos casos
  // NO debe saltar el scroll arriba, solo cuando la ruta cambia de verdad.
  let lastRenderedPath = null;
  function render() {
    const path = parseHash();
    const isNavigation = path !== lastRenderedPath;
    lastRenderedPath = path;
    const m = matchRoute(path);
    const view = document.getElementById("view");
    if (!m) { view.innerHTML = emptyState("¿?", "Página no encontrada", ""); return; }
    view.innerHTML = "";
    document.body.classList.remove("statpad-open");
    if (adminToggleBtn) view.appendChild(adminToggleBtn);
    if (isNavigation) { window.scrollTo(0, 0); cerrarPresentacion(); }
    m.handler(view, m.params);
    if (isNavigation) animateEntrance(view);
    updateTabbar(path);
    renderAdminBadge();
    requestAnimationFrame(updateAllTableFades);
  }

  // Entrada escalonada de los bloques de cada pantalla y números que suben
  // hasta su valor (solo al cambiar de pantalla, no en cada repintado).
  function animateEntrance(view) {
    if (window.matchMedia && matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    let i = 0;
    [...view.children].forEach(c => {
      if (c === adminToggleBtn || c.classList.contains("admin-toggle")) return;
      c.style.setProperty("--i", Math.min(i++, 9));
      c.classList.add("rise");
    });
    view.querySelectorAll(".stat-tile .v, .hero-wl span, .pod-val, .ps-top b, .pb-wl b").forEach(n => {
      const t = n.textContent.trim();
      if (/[:\/%]/.test(t)) return;
      const m = /^([+\-−]?)(\d+(?:\.\d+)?)(.*)$/.exec(t);
      if (!m) return;
      const target = parseFloat(m[2]);
      if (!isFinite(target) || target === 0) return;
      const dec = (m[2].split(".")[1] || "").length;
      const t0 = performance.now(), dur = 750;
      const tick = (now) => {
        const k = Math.min(1, (now - t0) / dur), e = 1 - Math.pow(1 - k, 3);
        n.textContent = m[1] + (target * e).toFixed(dec) + m[3];
        if (k < 1) requestAnimationFrame(tick); else n.textContent = t;
      };
      n.textContent = m[1] + (0).toFixed(dec) + m[3];
      requestAnimationFrame(tick);
    });
  }

  function updateTabbar(path) {
    let tab = "home";
    if (path.startsWith("/season")) tab = "season";
    else if (path.startsWith("/calendario")) tab = "calendario";
    else if (path.startsWith("/liga") || path.startsWith("/equipo") || path.startsWith("/calendario")) tab = "liga";
    else if (path.startsWith("/roster") || path.startsWith("/player")) tab = "roster";
    else if (path.startsWith("/settings")) tab = "";
    else if (path.startsWith("/bote")) tab = "bote";
    document.querySelectorAll("#tabbar a").forEach(a => {
      a.classList.toggle("active", a.dataset.tab === tab);
    });
  }

  window.addEventListener("hashchange", render);

  function go(path) { location.hash = path; }
  function goBack(fallback) {
    if (window.history.length > 1) window.history.back();
    else go(fallback);
  }

  /* ---------------------------------------------------------
     Small UI helpers
     --------------------------------------------------------- */
  function el(html) {
    const t = document.createElement("template");
    t.innerHTML = html.trim();
    return t.content.firstElementChild;
  }

  function esc(str) {
    return String(str).replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  }


  let toastTimer = null;
  function toast(msg) {
    const t = document.getElementById("toast");
    t.textContent = msg;
    t.classList.add("show");
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => t.classList.remove("show"), 1800);
  }

  function emptyState(iconSvg, title, desc, actionHtml) {
    return `<div class="empty-state">
      ${iconSvg ? `<div class="ic-wrap"><svg viewBox="0 0 24 24">${iconSvg}</svg></div>` : ""}
      <h3>${esc(title)}</h3>
      <p>${esc(desc)}</p>
      ${actionHtml || ""}
    </div>`;
  }

  const ICONS = {
    ball: '<circle cx="12" cy="12" r="9"/><path d="M3 12h18M12 3v18M5.6 5.6c3 3 3 9.8 0 12.8M18.4 5.6c-3 3-3 9.8 0 12.8"/>',
    team: '<circle cx="9" cy="8" r="3.5"/><path d="M2.5 20c.6-3.6 3.3-5.5 6.5-5.5s5.9 1.9 6.5 5.5"/><circle cx="17" cy="9" r="2.5"/><path d="M17 14c2.4 0 4.1 1.5 4.5 4"/>',
    chart: '<path d="M4 20V10M10 20V4M16 20v-7M22 20H2"/>',
    plus: '<path d="M12 5v14M5 12h14"/>',
    x: '<path d="M6 6l12 12M18 6L6 18"/>',
    trash: '<path d="M4 7h16M9 7V5a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2m-9 0 1 13a1 1 0 0 0 1 1h8a1 1 0 0 0 1-1l1-13"/>',
    undo: '<path d="M9 14 4 9l5-5"/><path d="M4 9h10a6 6 0 0 1 0 12h-2"/>',
    chevron: '<path d="M9 6l6 6-6 6"/>',
    back: '<path d="M19 12H5M11 5l-6 7 6 7"/>',
    calendar: '<rect x="3" y="5" width="18" height="16" rx="2"/><path d="M3 10h18M8 3v4M16 3v4"/>',
    edit: '<path d="M12 20h9"/><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4Z"/>',
    check: '<path d="M5 13l4 4L19 7"/>',
    down: '<path d="M6 9l6 6 6-6"/>',
    export: '<path d="M12 15V3M7 8l5-5 5 5"/><path d="M4 15v4a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-4"/>',
    settings: '<circle cx="12" cy="12" r="3"/><path d="M12 2v3M12 19v3M2 12h3M19 12h3M4.9 4.9l2.1 2.1M17 17l2.1 2.1M4.9 19.1 7 17M17 7l2.1-2.1"/>',
    lock: '<rect x="5" y="11" width="14" height="9" rx="2.5"/><path d="M8 11V8a4 4 0 0 1 8 0v3"/>',
    unlock: '<rect x="5" y="11" width="14" height="9" rx="2.5"/><path d="M8 11V8a4 4 0 0 1 7.6-1.8"/>',
    cloud: '<path d="M6.5 18a4 4 0 0 1-.5-7.97A5.5 5.5 0 0 1 16.9 8.5 4.5 4.5 0 0 1 16.5 18h-10Z"/>',
    cloudOff: '<path d="M6.5 18a4 4 0 0 1-.3-7.98M8.5 6.4A5.5 5.5 0 0 1 16.9 8.5 4.5 4.5 0 0 1 16.5 18h-7M3 3l18 18"/>',
  };

  /* ---------------------------------------------------------
     Modal system
     --------------------------------------------------------- */
  const modalRoot = document.getElementById("modal");

  function closeModal() {
    modalRoot.classList.remove("open");
    modalRoot.innerHTML = "";
    modalRoot.setAttribute("aria-hidden", "true");
  }

  function openSheet(innerHtml, { onMount, cls, onClose } = {}) {
    modalRoot.innerHTML = `
      <div class="modal-backdrop" data-close></div>
      <div class="modal-sheet ${cls || ""}" role="dialog">
        <div class="sheet-handle"></div>
        ${innerHtml}
      </div>`;
    modalRoot.classList.add("open");
    modalRoot.setAttribute("aria-hidden", "false");
    const cerrar = () => { closeModal(); if (onClose) onClose(); };
    modalRoot.querySelector(".modal-backdrop").addEventListener("click", cerrar);
    arrastrarParaCerrar(modalRoot.querySelector(".modal-sheet"), modalRoot.querySelector(".modal-backdrop"), cerrar);
    if (onMount) onMount(modalRoot);
  }

  // La hoja sigue al dedo hacia abajo y se cierra al soltarla. Solo cuando su
  // contenido está arriba del todo: si no, el gesto es para desplazarlo.
  function arrastrarParaCerrar(hoja, fondo, cerrar) {
    let x0 = 0, y0 = 0, dy = 0, t0 = 0, modo = "no";
    const suelta = (cancelado) => {
      if (modo !== "si") { modo = "no"; return; }
      modo = "no";
      const fuera = !cancelado && (dy > Math.min(130, hoja.offsetHeight * .3) || (dy > 30 && dy / (performance.now() - t0) > .5));
      hoja.style.transition = "transform .2s ease-out"; fondo.style.transition = "opacity .2s";
      hoja.style.transform = fuera ? "translateY(100%)" : ""; fondo.style.opacity = fuera ? "0" : "";
      if (fuera) setTimeout(() => { if (hoja.isConnected) cerrar(); }, 190);
    };
    hoja.addEventListener("touchstart", (e) => {
      modo = "no";
      if (e.touches.length > 1) return;
      for (let n = e.target; n && n !== modalRoot; n = n.parentElement) if (n.scrollTop > 0) return;
      x0 = e.touches[0].clientX; y0 = e.touches[0].clientY; t0 = performance.now(); dy = 0; modo = "duda";
    }, { passive: true });
    hoja.addEventListener("touchmove", (e) => {
      if (modo === "no") return;
      const dx = e.touches[0].clientX - x0; dy = e.touches[0].clientY - y0;
      if (modo === "duda") {
        if (Math.abs(dx) < 5 && Math.abs(dy) < 5) return;
        if (dy <= Math.abs(dx) || !e.cancelable) { modo = "no"; return; }
        modo = "si"; hoja.style.animation = "none"; hoja.style.transition = fondo.style.transition = "none";
        if (document.activeElement && hoja.contains(document.activeElement)) document.activeElement.blur();
      }
      if (e.cancelable) e.preventDefault();
      dy = Math.max(0, dy);
      hoja.style.transform = `translateY(${dy}px)`;
      fondo.style.opacity = String(Math.max(.2, 1 - dy / hoja.offsetHeight));
    }, { passive: false });
    hoja.addEventListener("touchend", () => suelta(false));
    hoja.addEventListener("touchcancel", () => suelta(true));
  }

  function openCenter(innerHtml, { onMount } = {}) {
    modalRoot.innerHTML = `
      <div class="modal-backdrop" data-close></div>
      <div class="modal-center" role="dialog">${innerHtml}</div>`;
    modalRoot.classList.add("open");
    modalRoot.setAttribute("aria-hidden", "false");
    modalRoot.querySelector(".modal-backdrop").addEventListener("click", closeModal);
    if (onMount) onMount(modalRoot);
  }

  function confirmDialog(title, desc, confirmLabel, onConfirm, danger) {
    openCenter(`
      <h3 class="modal-title">${esc(title)}</h3>
      <p class="hint">${esc(desc)}</p>
      <div class="modal-actions">
        <button class="btn btn-ghost btn-block" id="cd-cancel">Cancelar</button>
        <button class="btn ${danger ? "btn-danger" : "btn-primary"} btn-block" id="cd-ok">${esc(confirmLabel)}</button>
      </div>
    `, {
      onMount(root) {
        root.querySelector("#cd-cancel").addEventListener("click", closeModal);
        root.querySelector("#cd-ok").addEventListener("click", () => { closeModal(); onConfirm(); });
      }
    });
  }

  /* ---------------------------------------------------------
     VIEW: Home (lista de partidos)
     --------------------------------------------------------- */
  // Racha actual ("3 victorias seguidas") a partir de los partidos decididos, del más reciente al más antiguo.
  function streakText(decided) {
    if (!decided.length) return "";
    const res = (g) => teamScore(g) > g.oppScore ? "V" : teamScore(g) < g.oppScore ? "D" : "E";
    const first = res(decided[0]);
    let n = 0;
    for (const g of decided) { if (res(g) === first) n++; else break; }
    if (n < 2 || first === "E") return "";
    return first === "V" ? `${n} victorias seguidas` : `${n} derrotas seguidas`;
  }
  // Mejor valoración del equipo en un partido.
  function lastGameStar(g) {
    if (!g || !g.events || !g.events.length) return null;
    const ids = [...new Set(g.events.map(e => e.playerId))];
    let best = null;
    ids.forEach(id => {
      const p = getPlayer(id);
      if (!p) return;
      const st = aggregate(playerEventsInGame(g, id));
      const val = valoracion(st);
      if (!best || val > best.val) best = { player: p, val, pts: st.pts, reb: st.reb, ast: st.ast };
    });
    return best;
  }

  route("/", (view) => {
    const games = [...DB.games].sort((a, b) => porFecha(b, a));
    const live = games.filter(g => g.status === "live");
    const finished = games.filter(g => g.status === "final");
    const decided = finished.filter(g => g.oppScore !== null && g.oppScore !== undefined);
    const wins = decided.filter(g => teamScore(g) > g.oppScore).length;
    const losses = decided.filter(g => teamScore(g) < g.oppScore).length;
    const draws = decided.length - wins - losses;

    view.appendChild(el(`
      <div class="pagehead">
        <div>
          <h1>Partidos</h1>
          <div class="sub">${games.length} partido${games.length === 1 ? "" : "s"} registrado${games.length === 1 ? "" : "s"}</div>
        </div>
        <button class="iconbtn" id="new-game-btn"><svg viewBox="0 0 24 24">${ICONS.plus}</svg></button>
      </div>
    `));

    if (decided.length > 0) {
      const ultimos = decided.slice(0, 5).reverse();
      view.appendChild(el(`
        <div class="etiqueta">
          <div class="eti-logo"><img src="logo-chavalitros-trim.png" alt="${esc(DB.team.name)}"></div>
          <div class="eti-stars" role="img" aria-label="Últimos partidos: ${ultimos.map(g => teamScore(g) > g.oppScore ? "victoria" : teamScore(g) < g.oppScore ? "derrota" : "empate").join(", ")}">${Array.from({ length: 5 }, (_, n) => { const g = ultimos[n]; return `<svg viewBox="0 0 24 24" style="--n:${n}" class="${!g ? "nada" : teamScore(g) > g.oppScore ? "w" : ""}"><path d="M12 2.2l2.9 6.5 7 .7-5.300 4.700 1.600 6.900L12 17.400l-6.200 3.600 1.600-6.900L2.100 9.400l7-.7z"/></svg>`; }).join("")}</div>
          <div class="eti-pie">Estrella llena, partido ganado${streakText(decided) ? " · " + streakText(decided) : ""}</div>
          <div class="eti-nums">
            <div><b>${wins}-${losses}${draws ? "-" + draws : ""}</b><span>balance</span></div>
            <div><b data-puesto>–</b><span>en la liga</span></div>
            <div><b>${fmtAvg(decided.reduce((t, g) => t + teamScore(g), 0) / decided.length)}</b><span>puntos por partido</span></div>
          </div>
        </div>
      `));
      const hueco = el(`<div class="prox-hueco"></div>`);
      view.appendChild(hueco);
      cargarLiga().then(c => {
        if (!hueco.isConnected) return;
        const yo = (c.clasificacion || []).find(e => e.nombre.toUpperCase() === (c.equipo || "").toUpperCase());
        if (yo) view.querySelector("[data-puesto]").textContent = yo.puesto + "º";
        const prox = proximoPartido(c);
        if (prox) {
          const cartel = cartelPartido(c, prox);
          cartel.addEventListener("click", () => { ligaTab = "calendario"; go("/liga"); });
          hueco.appendChild(cartel);
        }
      }).catch(() => {});
      const star = lastGameStar(decided[0] || finished[0]);
      if (star) {
        const card = el(`
          <div class="star-card">
            <div class="star-av">${caraAvatar(star.player)}</div>
            <div class="star-info">
              <div class="star-k">Protagonista del último partido</div>
              <div class="star-nm">${esc(star.player.name)}</div>
              <div class="star-st">${star.pts} pts · ${star.reb} reb · ${star.ast} ast · VAL ${star.val}</div>
            </div>
            <div class="star-go"><svg viewBox="0 0 24 24">${ICONS.chevron}</svg></div>
          </div>`);
        card.addEventListener("click", () => go("/player/" + star.player.id));
        view.appendChild(card);
      }
    }

    if (games.length === 0) {
      view.appendChild(el(emptyState(
        ICONS.ball,
        "Sin partidos todavía",
        "Crea tu primer partido y empieza a registrar las estadísticas en vivo.",
        `<button class="btn btn-primary" id="new-game-btn-2">Nuevo partido</button>`
      )));
      view.querySelector("#new-game-btn-2").addEventListener("click", () => requireAdmin(openNewGameSheet));
    } else {
      if (live.length) {
        view.appendChild(el(`<div class="section-title">En juego</div>`));
        const wrap = document.createElement("div");
        live.forEach(g => wrap.appendChild(gameCard(g)));
        view.appendChild(wrap);
      }
      if (finished.length) {
        view.appendChild(el(`<div class="section-title">Finalizados</div>`));
        const wrap = document.createElement("div");
        finished.forEach(g => wrap.appendChild(gameCard(g)));
        view.appendChild(wrap);
      }
    }

    view.querySelector("#new-game-btn").addEventListener("click", () => requireAdmin(openNewGameSheet));
  });

  /* ---------------------------------------------------------
     VIEW: Calendario del equipo (calendario.json, actualizado cada
     semana desde la web de la FBM con GitHub Actions)
     --------------------------------------------------------- */
  function fmtFecha(iso) {
    const d = new Date(iso);
    const dia = d.toLocaleDateString("es-ES", { weekday: "short", day: "2-digit", month: "short" });
    const hora = d.toLocaleTimeString("es-ES", { hour: "2-digit", minute: "2-digit" });
    return { dia, hora };
  }

  // Busca si un partido del calendario de la FBM tiene ya un partido
  // creado en la app (mismo rival y, si hay fecha, el mismo día), para
  // poder ir directo a sus estadísticas al tocarlo.
  function findGameForLeagueMatch(p) {
    const rivalNorm = (p.rival || "").trim().toUpperCase();
    if (!rivalNorm) return null;
    const diaFbm = p.fecha ? p.fecha.slice(0, 10) : null;
    // La fecha apuntada en la app puede bailar unos días respecto a la oficial:
    // vale el partido contra ese rival más cercano, con una semana de margen.
    const dias = (g) => diaFbm && g.date ? Math.abs(new Date(g.date) - new Date(diaFbm)) / 864e5 : 0;
    return DB.games
      .filter(g => (g.opponent || "").trim().toUpperCase() === rivalNorm && dias(g) <= 7)
      .sort((a, b) => dias(a) - dias(b))[0] || null;
  }

  // Liga (calendario.json, actualizado desde la web de la FBM): el próximo
  // partido va siempre arriba y debajo hay tres submenús: Clasificación
  // (por defecto), Nuestro calendario y Jornadas (con selector de jornada).
  let ligaData = null;
  // Liga > Equipos (estadísticas de jugadores de cada equipo) oculto de momento.
  // Poner a true para volver a mostrarlo y que tocar un equipo lleve a él.
  const LIGA_EQUIPOS_VISIBLE = false;
  let ligaTab = "clasif";
  let ligaJornada = null;
  let ligaJornadaScroll = null;

  function cargarLiga() {
    return fetch("calendario.json", { cache: "no-store" })
      .then(r => { if (!r.ok) throw new Error(); return r.json(); })
      .then(c => (ligaData = c));
  }
  function proximoPartido(c) {
    const ahora = Date.now(), ps = c.partidos || [];
    return ps.find(p => !p.jugado && p.fecha && new Date(p.fecha).getTime() >= ahora) || ps.find(p => !p.jugado);
  }
  // Cartel del próximo partido (portada y Liga > Clasificación)
  function cartelPartido(c, p) {
    const f = p.fecha ? fmtFecha(p.fecha) : { dia: p.fechaTexto || "", hora: "" };
    const fila = (c.clasificacion || []).find(e => e.nombre.toUpperCase() === (p.rival || "").toUpperCase());
    const dia0 = (d) => { const x = new Date(d); x.setHours(0, 0, 0, 0); return x; };
    const faltan = p.fecha ? Math.round((dia0(p.fecha) - dia0(Date.now())) / 864e5) : null;
    const cuando = faltan === null || faltan < 0 ? "" : faltan === 0 ? "Hoy" : faltan === 1 ? "Mañana" : `Faltan ${faltan} días`;
    const nombre = String(p.rival || "").toLowerCase().replace(/(^|\s)\S/g, x => x.toUpperCase()).replace(/ (De|Del|La|Los) /g, x => x.toLowerCase());
    return el(`
      <div class="cartel">
        <div class="cart-top"><span>Próximo partido, ${p.esLocal ? "en casa" : "fuera"}</span><span>${cuando}</span></div>
        <div class="cart-rival">${esc(nombre)}</div>
        <div class="cart-dat"><span>${esc(f.dia)}</span><span>${esc(f.hora)}</span><span>${formatCampo(p.campo).split("<br>")[0]}</span></div>
        ${fila ? `<div class="cart-sub">Van ${fila.puesto}º, con ${fila.pg} ganados y ${fila.pp} perdidos</div>` : ""}
      </div>`);
  }

  function renderLiga(container) {
    container.innerHTML = `<p class="hint" style="margin-top:4px">Cargando liga…</p>`;
    cargarLiga()
      .then(() => pintarLiga(container))
      .catch(() => {
        container.innerHTML = "";
        container.appendChild(el(emptyState(ICONS.calendar, "No se pudo cargar la liga", "Revisa la conexión e inténtalo de nuevo.")));
      });
  }

  function pintarLiga(container) {
    const c = ligaData;
    container.innerHTML = "";
    const partidos = c.partidos || [];
    const proximo = proximoPartido(c);

    // El próximo partido solo se muestra en la pestaña Clasificación.
    const pintarProximo = (destino) => {
      if (!proximo) return;
      const cartel = cartelPartido(c, proximo);
      cartel.classList.add("suelto");
      cartel.addEventListener("click", () => irAEquipo(proximo.rival, container));
      destino.appendChild(cartel);
    };

    const pills = el(`<div class="pill-toggle fill"></div>`);
    [["clasif", "Clasificación"], ["calendario", "Calendario"], ["jornadas", "Jornadas"], ["jugadores", "Equipos"]].filter(([k]) => k !== "jugadores" || LIGA_EQUIPOS_VISIBLE).forEach(([k, label]) => {
      const b = el(`<button type="button" class="${ligaTab === k ? "active" : ""}">${label}</button>`);
      b.addEventListener("click", () => { ligaTab = k; pintarLiga(container); });
      pills.appendChild(b);
    });
    container.appendChild(pills);

    const cuerpo = el(`<div></div>`);
    container.appendChild(cuerpo);
    if (ligaTab === "clasif") { pintarProximo(cuerpo); ligaClasificacion(cuerpo, c, container); }
    else if (ligaTab === "calendario") ligaCalendario(cuerpo, partidos, container);
    else if (ligaTab === "jugadores") ligaJugadores(cuerpo, c, container);
    else ligaJornadas(cuerpo, c, container);

    const fechaAct = ligaTab === "jugadores" && ligaJugData ? ligaJugData.actualizado : c.actualizado;
    container.appendChild(el(`<p class="hint" style="margin-top:10px">Actualizado: ${new Date(fechaAct).toLocaleDateString("es-ES")}.</p>`));
    requestAnimationFrame(updateAllTableFades);
  }

  // Tocar un equipo en las tablas lleva a sus estadísticas: el nuestro, a
  // Estadísticas > Equipo; cualquier otro, a Liga > Equipos con ese equipo.
  function irAEquipo(nombre, container) {
    const n = String(nombre).toUpperCase();
    if (n === (ligaData.equipo || "").toUpperCase()) { seasonTab = "equipo"; go("/season"); return; }
    if (!LIGA_EQUIPOS_VISIBLE) return;
    ligaTab = "jugadores";
    ligaJugEquipo = n;
    pintarLiga(container);
    window.scrollTo(0, 0);
  }

  function ligaClasificacion(cuerpo, c, container) {
    if (!Array.isArray(c.clasificacion) || !c.clasificacion.length) {
      cuerpo.appendChild(el(`<p class="hint">Todavía no hay clasificación.</p>`));
      return;
    }
    const nEq = c.clasificacion.length;
    // 1º en un color, 2º y 3º en otro, y los dos últimos en otro.
    const posClass = (e) => nEq < 6 ? "" : e.puesto === 1 ? "pos-1" : (e.puesto === 2 || e.puesto === 3) ? "pos-top" : e.puesto > nEq - 2 ? "pos-bottom" : "";
    const mio = (c.equipo || "").toUpperCase();
    // Últimos cinco resultados de cada equipo, del más antiguo al más reciente
    const racha = (nombre) => {
      const n = nombre.toUpperCase();
      return (c.partidosGrupo || [])
        .filter(p => p.jugado && typeof p.puntosLocal === "number" && typeof p.puntosVisitante === "number" && [p.local, p.visitante].some(x => (x || "").toUpperCase() === n))
        .sort((x, y) => (x.fecha || "").localeCompare(y.fecha || "")).slice(-5)
        .map(p => { const d = (p.local.toUpperCase() === n ? 1 : -1) * (p.puntosLocal - p.puntosVisitante); return d > 0 ? "V" : d < 0 ? "D" : "E"; });
    };
    const pintaRacha = (nombre) => { const l = racha(nombre); return l.length ? `<span class="racha" role="img" aria-label="Últimos partidos: ${l.map(x => x === "V" ? "victoria" : x === "D" ? "derrota" : "empate").join(", ")}">${l.map(x => `<em class="${x}">${x}</em>`).join("")}</span>` : ""; };
    const wrap = el(`
      <div class="clasif"><table class="standings">
        <thead><tr><th></th><th>Equipo</th><th>PJ</th><th>G</th><th>P</th><th>PF</th><th>PC</th><th>Dif</th><th>Pts</th></tr></thead>
        <tbody>${c.clasificacion.map(e => `
          <tr class="${[e.nombre.toUpperCase() === mio ? "mine" : "", posClass(e)].join(" ").trim()}">
            <td><i>${e.puesto ?? ""}</i></td><td><span class="eq">${esc(e.nombre)}</span>${pintaRacha(e.nombre)}</td><td>${e.pj}</td><td>${e.pg}</td><td>${e.pp}</td>
            <td>${e.pf}</td><td>${e.pc}</td><td>${fmtSigned(e.pf - e.pc)}</td><td>${e.puntos}</td>
          </tr>`).join("")}
        </tbody></table></div>`);
    wrap.querySelectorAll("tbody tr").forEach((tr, i) => {
      tr.addEventListener("click", () => irAEquipo(c.clasificacion[i].nombre, container));
    });
    cuerpo.appendChild(wrap);
    cuerpo.appendChild(el(`<p class="hint" style="margin-top:12px">Debajo de cada equipo, sus últimos 5 partidos. El más reciente, a la derecha.</p>`));
  }

  function ligaCalendario(cuerpo, partidos, container) {
    const lista = el(`<div class="card"></div>`);
    partidos.forEach(p => {
      const f = p.fecha ? fmtFecha(p.fecha) : { dia: p.fechaTexto, hora: "" };
      let resultado = "";
      if (p.jugado) {
        const nuestro = p.esLocal ? p.puntosLocal : p.puntosVisitante;
        const suyo = p.esLocal ? p.puntosVisitante : p.puntosLocal;
        const gana = nuestro > suyo;
        resultado = `<span class="res ${gana ? "win" : "lose"}">${gana ? "V" : "D"} ${nuestro}-${suyo}</span>`;
      }
      const gamePartido = findGameForLeagueMatch(p);
      const irAlPartido = !!(p.jugado && gamePartido);
      const fila = el(`
        <div class="cal-row ${p.jugado ? "played" : ""}">
          <div class="cal-date"><b>${esc(f.dia)}</b><small>${esc(f.hora)}</small></div>
          <div class="cal-main">
            <div class="cal-rival">${p.esLocal ? "vs" : "@"} <b>${esc(p.rival)}</b></div>
            <div class="cal-campo">${formatCampo(p.campo)}</div>
          </div>
          <div class="cal-res">${resultado}</div>
          ${p.jugado ? `<svg class="cal-go" viewBox="0 0 24 24">${irAlPartido ? ICONS.chevron : ""}</svg>` : ""}
        </div>`);
      // Partido ya jugado y creado en la app -> sus estadísticas; si no, el equipo rival.
      fila.addEventListener("click", () => {
        if (irAlPartido) go("/game/" + gamePartido.id);
        else irAEquipo(p.rival, container);
      });
      lista.appendChild(fila);
    });
    cuerpo.appendChild(lista);
  }

  // Jugadores de la liga (jugadores-liga.json): sacado de los PDF de cada
  // partido de la app Afición FBM (dorsal, minutos, puntos, T2/T3/TL y +/-).
  // Un jugador son las filas de un mismo equipo con el mismo nombre; el
  // dorsal que se muestra es el de su último partido (cambia de un partido
  // a otro). Se actualiza a mano cuando hay jornadas nuevas.
  let ligaJugData;            // undefined = sin cargar, null = no disponible
  let ligaJugEquipo = null;   // equipo elegido en el desplegable (null = el primero)

  function cargarJugadoresLiga() {
    if (ligaJugData !== undefined) return Promise.resolve(ligaJugData);
    return fetch("jugadores-liga.json", { cache: "no-store" })
      .then(r => { if (!r.ok) throw new Error(); return r.json(); })
      .then(d => (ligaJugData = d))
      .catch(() => (ligaJugData = null));
  }
  const soloLetras = (n) => n.replace(/…/g, "").normalize("NFD").replace(/[̀-ͯ]/g, "").toUpperCase().replace(/[^A-Z]/g, "");
  const aSegundos = (s) => { const m = /^(\d+):(\d{2})$/.exec(s); return m ? Number(m[1]) * 60 + Number(m[2]) : 0; };
  function titulo(s) {
    return String(s).toLowerCase().replace(/\s+,/g, ",").replace(/\s+…/g, "…").replace(/\s+/g, " ").trim()
      .replace(/(^|[\s\-'(])(\p{L})/gu, (m, a, b) => a + b.toUpperCase());
  }

  function jugadoresDeLiga(datos) {
    const lista = [];
    datos.tablas.forEach(t => {
      const num = Number((/(\d+)/.exec(t.jornada) || [0, 0])[1]);
      t.jugadores.forEach(([dorsal, , nombre, min, pts, t2, t3, tlm, tla, pm]) => {
        const k = soloLetras(nombre);
        let j = lista.find(x => x.equipo === t.equipo && x.k === k);
        if (!j) { j = { equipo: t.equipo, k, nombre, dorsal, jorn: num, pj: 0, seg: 0, pts: 0, t2: 0, t3: 0, tlm: 0, tla: 0, pm: 0 }; lista.push(j); }
        if (num >= j.jorn) { j.dorsal = dorsal; j.jorn = num; }
        const s = aSegundos(min);
        if (s > 0 || pts > 0) { j.pj++; j.seg += s; }
        j.pts += pts; j.t2 += t2; j.t3 += t3; j.tlm += tlm; j.tla += tla; j.pm += pm;
      });
    });
    return lista.map(j => ({ ...j, minAvg: j.pj ? j.seg / j.pj : null }));
  }
  // "MIER Y TERAN ROJAS, ARMANDO JAVIER" -> "Mier Y Teran Rojas, A."
  function nombreCorto(n) {
    const [ap, pila] = String(n).split(",");
    const ini = (pila || "").trim().charAt(0);
    return titulo(ap.trim()) + (ini ? ", " + ini.toUpperCase() + "." : "");
  }

  function ligaJugadores(cuerpo, c, container) {
    if (ligaJugData === undefined) {
      cuerpo.appendChild(el(`<p class="hint">Cargando jugadores…</p>`));
      cargarJugadoresLiga().then(() => { if (ligaTab === "jugadores" && container.isConnected) pintarLiga(container); });
      return;
    }
    if (!ligaJugData) {
      cuerpo.appendChild(el(`<p class="hint">No se pudieron cargar los jugadores de la liga.</p>`));
      return;
    }
    const todos = jugadoresDeLiga(ligaJugData);
    // Solo equipos que tienen jugadores en los datos, en el orden de la clasificación
    const hay = new Set(todos.map(j => j.equipo));
    const equipos = (c.clasificacion || []).map(e => e.nombre.toUpperCase()).filter(e => hay.has(e));
    hay.forEach(e => { if (!equipos.includes(e)) equipos.push(e); });
    if (!ligaJugEquipo || !equipos.includes(ligaJugEquipo)) ligaJugEquipo = equipos[0];

    // Desplegable propio (no el nativo): puesto, nombre y registro V/D de cada equipo
    const clas = c.clasificacion || [];
    const nEq = clas.length;
    const posCls = (f) => nEq < 6 || !f ? "" : f.puesto === 1 ? "pos-1" : (f.puesto === 2 || f.puesto === 3) ? "pos-top" : f.puesto > nEq - 2 ? "pos-bottom" : "";
    const itemEquipo = (e) => {
      const f = clas.find(x => x.nombre.toUpperCase() === e);
      return `<span class="dd-pos ${posCls(f)}">${f ? f.puesto : "–"}</span><span class="dd-name">${esc(e)}</span>${f ? `<span class="dd-rec"><b class="rv-w">${f.pg}V</b> <b class="rv-l">${f.pp}D</b></span>` : ""}`;
    };
    const dd = el(`
      <div class="team-dd">
        <button type="button" class="team-dd-btn" aria-expanded="false">${itemEquipo(ligaJugEquipo)}<svg class="dd-chev" viewBox="0 0 24 24"><path d="M6 9l6 6 6-6"/></svg></button>
        <div class="team-dd-list" hidden>${equipos.map(e => `<button type="button" class="team-dd-item ${e === ligaJugEquipo ? "on" : ""}" data-e="${esc(e)}">${itemEquipo(e)}</button>`).join("")}</div>
      </div>`);
    const btnDd = dd.querySelector(".team-dd-btn"), listaDd = dd.querySelector(".team-dd-list");
    btnDd.addEventListener("click", () => {
      const abrir = listaDd.hidden;
      listaDd.hidden = !abrir;
      dd.classList.toggle("open", abrir);
      btnDd.setAttribute("aria-expanded", String(abrir));
    });
    dd.querySelectorAll(".team-dd-item").forEach(b => b.addEventListener("click", () => { ligaJugEquipo = b.dataset.e; pintarLiga(container); }));
    cuerpo.appendChild(dd);

    // Puntos anotados y recibidos por partido (de la clasificación)
    const fe = clas.find(x => x.nombre.toUpperCase() === ligaJugEquipo);
    if (fe && fe.pj) {
      const pfm = fe.pf / fe.pj, pcm = fe.pc / fe.pj;
      cuerpo.appendChild(el(`
        <div class="stat-tiles" style="margin-bottom:12px">
          ${statTile(fmtAvg(pfm), "PUNTOS A FAVOR")}
          ${statTile(fmtAvg(pcm), "PUNTOS EN CONTRA")}
          ${statTile(fmtSigned(Math.round((pfm - pcm) * 10) / 10), "DIFERENCIA")}
        </div>`));
    }

    let rows = todos.filter(j => j.equipo === ligaJugEquipo);
    // Nuestro equipo: las estadísticas salen de lo que se ha apuntado en la app
    // (igual que en Estadísticas), no de los PDF de la FBM.
    const esNuestro = ligaJugEquipo === (c.equipo || "").toUpperCase();
    if (esNuestro) {
      rows = activePlayers().map(p => {
        const gp = gamesPlayedBy(p.id, {});
        if (!gp) return null;
        const st = aggregate(allPlayerEvents(p.id, {}));
        const pm = seasonPMStats(p.id, {});
        const mn = seasonMinAvg(p.id, {});
        return { nombre: p.name, dorsal: p.number ?? "", pj: gp, minAvg: mn, pts: st.pts, t2: st.p2m, t3: st.p3m, tlm: st.ftm, tla: st.fta, pm: pm.total, pmAvg: pm.avg, ptsAvg: st.pts / gp };
      }).filter(Boolean).sort((x, y) => y.pts - x.pts);
    }
    const wrap = el(`
      <div class="table-wrap"><table class="stats-table players">
        <thead><tr><th>Jugador</th><th>PJ</th><th>MIN</th><th>PTS</th><th>PTS TOT</th><th>T2</th><th>T3</th><th>TL</th><th>+/-</th><th>+/- TOT</th></tr></thead>
        <tbody>${rows.map(j => `
          <tr>
            <td data-sort="${esc(titulo(j.nombre))}"><span class="pl-n">${esc(j.dorsal)}</span><span class="pl-name">${esc(nombreCorto(j.nombre))}</span></td>
            <td>${j.pj}</td>
            <td>${j.minAvg === null ? "—" : fmtMinSec(Math.round(j.minAvg))}</td>
            <td>${j.pj ? fmtAvg(j.pts / j.pj) : "—"}</td>
            <td>${j.pts}</td>
            <td>${j.t2}</td>
            <td>${j.t3}</td>
            <td class="pct">${shootCell(j.tlm, j.tla)}</td>
            <td>${j.pmAvg !== undefined ? (j.pmAvg === null ? "—" : fmtSigned(Math.round(j.pmAvg * 10) / 10)) : j.pj ? fmtSigned(Math.round((j.pm / j.pj) * 10) / 10) : "—"}</td>
            <td>${j.pj ? fmtSigned(j.pm) : "—"}</td>
          </tr>`).join("")}
        </tbody></table></div>`);
    cuerpo.appendChild(wrap);
    applyTableSort(wrap, "liga");
  }

  // Jornadas: selector de jornada y todos los partidos de esa jornada
  // (resultados si ya se jugaron, fecha y hora si no).
  function ligaJornadas(cuerpo, c, container) {
    const todos = c.partidosGrupo || [];
    const jornadas = [];
    todos.forEach(p => { if (!jornadas.includes(p.jornada)) jornadas.push(p.jornada); });
    const numJ = (j) => { const m = /(\d+)/.exec(j); return m ? +m[1] : 0; };
    jornadas.sort((a, b) => numJ(a) - numJ(b));
    if (!jornadas.length) {
      cuerpo.appendChild(el(`<p class="hint">Todavía no hay jornadas.</p>`));
      return;
    }
    if (!ligaJornada || !jornadas.includes(ligaJornada)) {
      // La del próximo partido por fecha (un aplazado antiguo sin resultado no cuenta).
      const hoy = new Date(); hoy.setHours(0, 0, 0, 0);
      const proximo = todos.filter(p => !p.jugado && p.fecha && new Date(p.fecha) >= hoy).sort((a, b) => a.fecha.localeCompare(b.fecha))[0];
      ligaJornada = proximo ? proximo.jornada : jornadas[jornadas.length - 1];
    }
    const etiqueta = (j) => { const m = /(\d+)/.exec(j); return m ? "J" + m[1] : j; };
    const fila = el(`<div class="pill-toggle" style="margin-top:12px"></div>`);
    jornadas.forEach(j => {
      const b = el(`<button type="button" class="${j === ligaJornada ? "active" : ""}">${esc(etiqueta(j))}</button>`);
      b.addEventListener("click", () => { ligaJornada = j; pintarLiga(container); });
      fila.appendChild(b);
    });
    fila.addEventListener("scroll", () => { ligaJornadaScroll = fila.scrollLeft; });
    cuerpo.appendChild(fila);
    requestAnimationFrame(() => {
      if (ligaJornadaScroll === null) { const a = fila.querySelector("button.active"); const fr = fila.getBoundingClientRect(), ar = a.getBoundingClientRect(); fila.scrollLeft += (ar.left - fr.left) - (fr.width - ar.width) / 2; }
      else fila.scrollLeft = ligaJornadaScroll;
    });

    const miEquipo = (c.equipo || "").toUpperCase();
    const delaJornada = todos.filter(p => p.jornada === ligaJornada);
    const tarjeta = el(`<div class="card group-results"></div>`);
    tarjeta.appendChild(el(`<div class="gr-jornada">${esc(ligaJornada)}</div>`));
    delaJornada.forEach(p => {
      const nombre = (n, gana) => `<span class="gr-team ${gana ? "win" : ""} ${n.toUpperCase() === miEquipo ? "mine" : ""}" data-equipo="${esc(n)}">${esc(n)}</span>`;
      let centro;
      if (p.jugado) {
        centro = `<span class="gr-score tabular">${p.puntosLocal} - ${p.puntosVisitante}</span>`;
      } else {
        const f = p.fecha ? fmtFecha(p.fecha) : null;
        const pasado = p.fecha && new Date(p.fecha) < new Date(new Date().setHours(0, 0, 0, 0));
        centro = `<span class="gr-score gr-pending">${pasado ? "Sin<br>resultado" : f ? `${esc(f.dia)}<br>${esc(f.hora)}` : "—"}</span>`;
      }
      tarjeta.appendChild(el(`
        <div class="gr-row">
          ${nombre(p.local, p.jugado && p.puntosLocal > p.puntosVisitante)}
          ${centro}
          ${nombre(p.visitante, p.jugado && p.puntosVisitante > p.puntosLocal)}
        </div>`));
    });
    const jugaron = new Set(delaJornada.flatMap(p => [p.local.toUpperCase(), p.visitante.toUpperCase()]));
    const descansan = (c.clasificacion || []).map(e => e.nombre).filter(n => !jugaron.has(n.toUpperCase()));
    if (descansan.length) tarjeta.appendChild(el(`<div class="gr-rest">Descansa: ${descansan.map(esc).join(", ")}</div>`));
    tarjeta.querySelectorAll(".gr-team").forEach(sp => sp.addEventListener("click", () => irAEquipo(sp.dataset.equipo, container)));
    cuerpo.appendChild(tarjeta);
  }

  /* ---------------------------------------------------------
     VIEW: Liga (clasificación, calendario de liga y próximo partido)
     --------------------------------------------------------- */
  route("/liga", (view) => {
    view.appendChild(el(`
      <div class="pagehead">
        <div>
          <h1>Liga</h1>
          <div class="sub">${esc(DB.team.name)}</div>
        </div>
      </div>
    `));
    const liga = el(`<div></div>`);
    view.appendChild(liga);
    renderLiga(liga);
  });
  route("/equipo", () => { location.replace("#/liga"); });
  route("/calendario", () => { location.replace("#/liga"); });

  /* ---------------------------------------------------------
     VIEW: Plantilla (jugadores; al tocar uno se ven sus estadísticas)
     --------------------------------------------------------- */
  /* ---------------------------------------------------------
     CARTAS TIPO FIFA + AVATARES
     Las valoraciones salen de las estadísticas apuntadas en la app:
     cada atributo se escala entre el peor y el mejor de la plantilla.
     --------------------------------------------------------- */
  const POS_ABBR = { "Base": "BAS", "Escolta": "ESC", "Alero": "ALE", "Ala-pívot": "ALP", "Pívot": "PIV" };
  const ATTRS = [
    { key: "PTS", name: "Puntos", unit: "por partido", fmt: r => fmtAvg(r.ano) },
    { key: "REB", name: "Rebote", unit: "por partido", fmt: r => fmtAvg(r.reb) },
    { key: "PAS", name: "Pase", unit: "asist. por partido", fmt: r => fmtAvg(r.pas) },
    { key: "DEF", name: "Defensa", unit: "robos + tapones", fmt: r => fmtAvg(r.def) },
    { key: "EFI", name: "Eficacia", unit: "puntos por tiro", fmt: r => r.tir.toFixed(2) },
    { key: "IMP", name: "Impacto", unit: "valoración media", fmt: r => fmtAvg(r.imp) },
  ];
  const ATTR_W = { PTS: 0.26, EFI: 0.16, REB: 0.14, PAS: 0.14, DEF: 0.14, IMP: 0.16 };

  function posAbbr(p) { return POS_ABBR[p.position] || "JUG"; }

  // Valoraciones de todos los jugadores con partidos jugados.
  function computeRatings() {
    const raw = [];
    activePlayers().forEach(p => {
      const gp = gamesPlayedBy(p.id);
      if (!gp) return;
      const s = aggregate(allPlayerEvents(p.id));
      const att = s.fga + 0.44 * s.fta;
      raw.push({
        p, gp,
        ano: s.pts / gp, reb: s.reb / gp, pas: s.ast / gp, def: (s.stl + s.blk) / gp,
        tir: (s.pts + 5 * 0.75) / (att + 5), imp: valoracion(s) / gp,
      });
    });
    const out = {};
    if (!raw.length) return out;
    const scale = (key) => {
      const vs = raw.map(r => r[key]);
      const lo = Math.min(...vs), hi = Math.max(...vs);
      return (v) => hi === lo ? 72 : Math.round(52 + 44 * (v - lo) / (hi - lo));
    };
    const sc = { PTS: scale("ano"), REB: scale("reb"), PAS: scale("pas"), DEF: scale("def"), EFI: scale("tir"), IMP: scale("imp") };
    raw.forEach(r => {
      const a = { PTS: sc.PTS(r.ano), REB: sc.REB(r.reb), PAS: sc.PAS(r.pas), DEF: sc.DEF(r.def), EFI: sc.EFI(r.tir), IMP: sc.IMP(r.imp) };
      let ovr = 0;
      Object.keys(ATTR_W).forEach(k => { ovr += a[k] * ATTR_W[k]; });
      ovr = Math.round(ovr);
      out[r.p.id] = { attrs: a, ovr, raw: r, gp: r.gp };
    });
    // Rareza según la valoración y "corona" para el mejor de la plantilla
    const best = Math.max(...Object.values(out).map(x => x.ovr));
    Object.values(out).forEach(x => {
      x.tier = x.ovr >= 78 ? "elite" : x.ovr >= 72 ? "gold" : x.ovr >= 62 ? "silver" : "bronze";
      x.top = x.ovr === best && Object.keys(out).length > 1;
    });
    return out;
  }

  /* ---------- Retratos ilustrados ----------
     Dibujo vectorial de cada jugador, hecho a partir de las proporciones de su
     cara y sus rasgos. Se usa como imagen (<img>) para que pinte rápido. */
  const RETRATOS = (() => {
    // Retratos ilustrados de la plantilla. Cada cara usa las proporciones medidas en
    // sus fotos (en unidades "distancia entre centros de ojos") y rasgos a mano.
    const U=44, CX=120, EY=112;
    const SKIN={
     light:{b:'#f3c8a6',s:'#dda07c',d:'#b8745a',h:'#ffe3ca',lip:'#cf7a6c'},
     mid:  {b:'#e9b48d',s:'#cd8c66',d:'#a5634a',h:'#fbd5b2',lip:'#bd6a5c'},
     tan:  {b:'#d69d72',s:'#b57650',d:'#8b5138',h:'#eec096',lip:'#a95a4c'}};
    const M={faceW:2.27,jawW:1.87,chinW:1.06,chin:1.82,eyeW:.435,gap:.565,browY:.365,browIn:.35,noseW:.71,noseY:.67,mouthY:1.04,mouthW:1.01};
    // hair: [base, luz, sombra]
    const P={
     oscar:{skin:'mid',faceW:2.26,jawW:1.89,chinW:1.07,chin:1.89,eyeW:.45,eyeH:.13,gap:.55,browY:.42,browIn:.42,noseW:.77,noseY:.72,mouthY:1.05,mouthW:1.12,smile:.09,open:0,
      iris:'#5a3a22',brow:5.6,bc:'#33221a',hair:['#3b271c','#6a4a35','#21140e'],beard:{c:'#2f1f17',d:.62,cheek:.3,mo:.8},style:{k:'side',vol:13,drop:4,n:15,sweep:.45}},
     saiz:{skin:'mid',faceW:2.38,jawW:1.95,chinW:1.13,chin:2.1,eyeW:.43,eyeH:.1,gap:.57,browY:.30,browIn:.25,noseW:.79,noseY:.8,mouthY:1.25,mouthW:1.12,smile:.12,open:.2,
      iris:'#4d3620',brow:7.4,bc:'#261811',hair:['#33221a','#6b4a33','#1b100b'],beard:{c:'#33211a',d:.5,cheek:.18,mo:.72},style:{k:'back',vol:27,drop:-6,n:15,sweep:.15}},
     leo:{skin:'light',faceW:2.3,jawW:1.88,chinW:1.1,chin:1.98,eyeW:.43,eyeH:.14,gap:.57,browY:.41,browIn:.38,noseW:.72,noseY:.7,mouthY:1.15,mouthW:1,smile:.08,open:.13,
      iris:'#56616a',brow:5,bc:'#5c4433',hair:['#6a4f3b','#9c7a5c','#44301f'],beard:{c:'#6a4c38',d:.46,cheek:.3,mo:.5},style:{k:'quiff',vol:23,drop:-5,n:13,sweep:.8},glasses:1},
     guille:{skin:'mid',faceW:2.22,jawW:1.84,chinW:1.06,chin:1.9,eyeW:.43,eyeH:.12,gap:.57,browY:.39,browIn:.35,noseW:.75,noseY:.67,mouthY:1.04,mouthW:1,smile:.07,open:0,
      iris:'#4b2f1c',brow:6.6,bc:'#2e1d14',hair:['#3d281c','#70503a','#22140d'],beard:{c:'#472c1d',d:.93,cheek:.62,mo:.95},style:{k:'quiff',vol:17,drop:3,n:13,sweep:.95}},
     oriol:{skin:'light',faceW:2.1,jawW:1.72,chinW:1.0,chin:1.8,eyeW:.45,eyeH:.14,gap:.55,browY:.37,browIn:.33,noseW:.65,noseY:.69,mouthY:1.01,mouthW:.84,smile:-.01,open:0,
      iris:'#7f98a5',brow:7,bc:'#2a1d18',hair:['#30241e','#54423a','#1a120e'],beard:{c:'#35251e',d:.66,cheek:.4,mo:.7},style:{k:'crop',vol:8,drop:-2,n:17,peak:7}},
     galdeano:{skin:'light',faceW:2.38,jawW:2.0,chinW:1.16,chin:1.82,eyeW:.47,eyeH:.13,gap:.53,browY:.37,browIn:.34,noseW:.74,noseY:.66,mouthY:.97,mouthW:1.02,smile:.04,open:.12,
      iris:'#3d2618',brow:6.4,bc:'#271b16',hair:['#332722','#66544a','#1a1210'],beard:{c:'#4a352b',d:.3,cheek:.22,mo:.34},style:{k:'fringe',vol:19,drop:17,n:12,sweep:.9,long:1}},
     samu:{skin:'light',faceW:2.15,jawW:1.74,chinW:1.0,chin:1.84,eyeW:.43,eyeH:.1,gap:.58,browY:.39,browIn:.36,noseW:.75,noseY:.66,mouthY:1.02,mouthW:1.16,smile:.16,open:.27,
      iris:'#5f432b',brow:4.8,bc:'#65452c',hair:['#7c5637','#b58458','#523520'],beard:null,style:{k:'messy',vol:24,drop:5,n:17,sweep:.75}},
     victor:{skin:'light',rosy:1,faceW:2.34,jawW:1.95,chinW:1.1,chin:1.8,eyeW:.44,eyeH:.12,gap:.56,browY:.39,browIn:.35,noseW:.72,noseY:.67,mouthY:.98,mouthW:1.02,smile:.09,open:0,
      iris:'#59412b',brow:6,bc:'#2e1f18',hair:['#35261e','#604838','#1d130e'],beard:{c:'#4a3328',d:.3,cheek:.14,mo:.42},style:{k:'side',vol:13,drop:2,n:16,sweep:-.6}},
     pedro:{skin:'light',rosy:1,faceW:2.16,jawW:1.78,chinW:1.04,chin:1.84,eyeW:.45,eyeH:.14,gap:.56,browY:.33,browIn:.3,noseW:.7,noseY:.67,mouthY:1.03,mouthW:.92,smile:.03,open:0,
      iris:'#7ba0ae',brow:4.4,bc:'#8d6c48',hair:['#a98456','#d6b582','#7c5c38'],beard:null,style:{k:'fringe',vol:12,drop:3,n:15,sweep:-.25}},
     kike:{skin:'tan',faceW:2.3,jawW:1.87,chinW:1.06,chin:1.95,eyeW:.43,eyeH:.11,gap:.57,browY:.34,browIn:.3,noseW:.73,noseY:.71,mouthY:1.09,mouthW:1.17,smile:.14,open:.22,
      iris:'#38220f',brow:6.6,bc:'#1b120e',hair:['#211814','#4a3830','#110b08'],beard:{c:'#1d1410',d:.88,cheek:.55,mo:.9},style:{k:'spike',vol:17,drop:-4,n:15,sweep:.2}},
     mario:{skin:'light',faceW:2.3,jawW:1.9,chinW:1.08,chin:1.86,eyeW:.43,eyeH:.1,gap:.57,browY:.36,browIn:.33,noseW:.69,noseY:.68,mouthY:1.02,mouthW:1.04,smile:.13,open:.2,
      iris:'#5c5a3c',brow:5.4,bc:'#33231b',hair:['#38271f','#6a4f3e','#1f140f'],beard:null,style:{k:'messy',vol:24,drop:13,n:15,sweep:-.3,wave:1}},
     romo:{skin:'light',faceW:2.34,jawW:2.0,chinW:1.14,chin:1.82,eyeW:.43,eyeH:.1,gap:.58,browY:.35,browIn:.32,noseW:.72,noseY:.66,mouthY:1.0,mouthW:1.09,smile:.12,open:.16,
      iris:'#5d4029',brow:5.6,bc:'#3c291e',hair:['#4b3325','#7d5b43','#2c1c13'],beard:{c:'#5d4434',d:.14,cheek:.1,mo:.14},style:{k:'side',vol:16,drop:2,n:14,sweep:.9}},
     romero:{skin:'mid',faceW:2.1,jawW:1.74,chinW:1.0,chin:1.92,eyeW:.43,eyeH:.11,gap:.57,browY:.35,browIn:.3,noseW:.68,noseY:.7,mouthY:1.08,mouthW:.98,smile:.08,open:.1,
      iris:'#341f12',brow:7.2,bc:'#17100d',hair:['#1e1714','#43352e','#0e0907'],beard:{c:'#1a1210',d:.95,cheek:.68,mo:.95},style:{k:'crop',vol:11,drop:-3,n:17,sweep:.3}},
     alex:{skin:'light',faceW:2.2,jawW:1.77,chinW:1.04,chin:1.84,eyeW:.43,eyeH:.1,gap:.57,browY:.35,browIn:.32,noseW:.68,noseY:.68,mouthY:1.06,mouthW:.98,smile:.12,open:.2,
      iris:'#5b452c',brow:5,bc:'#3e2b1f',hair:['#4d3627','#80604a','#2d1d13'],beard:null,style:{k:'messy',vol:19,drop:11,n:14,sweep:.45}},
     odrio:{skin:'mid',faceW:2.2,jawW:1.85,chinW:1.06,chin:1.78,eyeW:.43,eyeH:.1,gap:.57,browY:.35,browIn:.31,noseW:.68,noseY:.65,mouthY:.98,mouthW:1.0,smile:.1,open:.13,
      iris:'#33200f',brow:6.4,bc:'#17110e',hair:['#1e1815','#473a34','#0e0a08'],beard:{c:'#1f1612',d:.55,cheek:.2,mo:.72},style:{k:'messy',vol:22,drop:15,n:13,sweep:-.6,long:1}},
    };
    const r1=n=>Math.round(n*10)/10, pt=(x,y)=>r1(x)+' '+r1(y);
    // curva suave cerrada/abierta por puntos
    function spline(ps,closed,t=.5){const n=ps.length,g=i=>closed?ps[(i+n)%n]:ps[Math.max(0,Math.min(n-1,i))];let d='M'+pt(...ps[0]);
     for(let i=0;i<(closed?n:n-1);i++){const a=g(i-1),b=g(i),c=g(i+1),e=g(i+2);d+='C'+pt(b[0]+(c[0]-a[0])*t/3*1,b[1]+(c[1]-a[1])*t/3)+' '+pt(c[0]-(e[0]-b[0])*t/3,c[1]-(e[1]-b[1])*t/3)+' '+pt(...c)}return d+(closed?'Z':'')}
    function rng(s){let h=7;for(const c of s)h=h*31+c.charCodeAt(0)>>>0;return()=>{h=(h*1664525+1013904223)>>>0;return h/4294967296}}
    function lock(x0,y0,x1,y1,w,b,c,o){const dx=x1-x0,dy=y1-y0,l=Math.hypot(dx,dy)||1,nx=-dy/l,ny=dx/l,mx=x0+dx*.5+nx*b,my=y0+dy*.5+ny*b;
     return `<path d="M${pt(x0-nx*w*.35,y0-ny*w*.35)}Q${pt(mx-nx*w*.62,my-ny*w*.62)} ${pt(x1,y1)}Q${pt(mx+nx*w*.62,my+ny*w*.62)} ${pt(x0+nx*w*.35,y0+ny*w*.35)}Z" fill="${c}"${o?` opacity="${o}"`:''}/>`}
    function head(name,cuerpo){
     const q=P[name],S=SKIN[q.skin],R=rng(name),f={};
     const ex=(k,a=1.35)=>M[k]+(q[k]-M[k])*a;
     for(const k in M)f[k]=ex(k,/chin$|mouthY|noseY/.test(k)?1.15:1.3);
     const X=u=>CX+u*U,Y=v=>EY+v*U,hw=f.faceW/2,top=-1.0;
     const half=[[hw*.55,top-.34],[hw*.9,-.72],[hw*.985,-.2],[hw*.975,.35],[f.jawW/2*1.01,f.chin*.57],[f.jawW/2*.84,f.chin*.76],[f.chinW/2*.86,f.chin*.945],[f.chinW/2*.34,f.chin*1.0]];
     const face=[[0,top-.48],...half,...half.slice().reverse().map(([a,b])=>[-a,b])].map(([a,b])=>[X(a),Y(b)]);
     const F=spline(face,true,.55);
     const cy0=Y(f.chin),nk=f.jawW/2*.74*U;
     let o=`<path d="M${pt(CX-nk,cy0-44)}L${pt(CX-nk-2,cy0+14)}Q${pt(CX-nk-12,cy0+26)} ${pt(CX-64,cy0+44)}L${pt(CX+64,cy0+44)}Q${pt(CX+nk+12,cy0+26)} ${pt(CX+nk+2,cy0+14)}L${pt(CX+nk,cy0-44)}Z" fill="${S.b}"/><path d="M${pt(CX-nk,cy0-30)}Q${pt(CX,cy0+34)} ${pt(CX+nk,cy0-30)}L${pt(CX+nk+2,cy0+14)}Q${pt(CX+10,cy0+34)} ${pt(CX-nk,cy0-4)}Z" fill="${S.d}" opacity=".6"/>`+(cuerpo?"":jersey(cy0,nk,S));
     // orejas
     for(const s of [-1,1]){const ex=X(s*hw*.97),ey=Y(.14);o+=`<path d="M${pt(ex-s*3,ey-18)}C${pt(ex+s*9,ey-25)} ${pt(ex+s*15,ey-12)} ${pt(ex+s*12,ey+2)}C${pt(ex+s*10,ey+15)} ${pt(ex+s*3,ey+22)} ${pt(ex-s*3,ey+17)}Z" fill="${s>0?S.s:S.b}"/><path d="M${pt(ex+s*1,ey-13)}C${pt(ex+s*8,ey-17)} ${pt(ex+s*10,ey-6)} ${pt(ex+s*6,ey+5)}" stroke="${S.d}" stroke-width="2" fill="none" opacity=".55" stroke-linecap="round"/>`}
     // cara + volumen
     o+=`<path d="${F}" fill="url(#sk)"/><g clip-path="url(#fc)">`;
     o+=`<path d="M${pt(X(hw*.62),30)}C${pt(X(hw*.78),80)} ${pt(X(hw*.66),110)} ${pt(X(hw*.74),Y(.5))}C${pt(X(hw*.62),Y(.95))} ${pt(X(hw*.5),Y(1.3))} ${pt(X(.18),Y(f.chin+.1))}L200 230L200 20Z" fill="${S.s}" opacity=".62"/>`;
     o+=`<ellipse cx="${r1(X(-.16))}" cy="${r1(Y(-.72))}" rx="27" ry="13" fill="${S.h}" opacity=".5"/>`;
     for(const s of[-1,1])o+=`<ellipse cx="${r1(X(s*.66))}" cy="${r1(Y(.52))}" rx="15" ry="9" fill="${q.rosy?'#e8775f':S.lip}" opacity="${q.rosy?.3:.16}" filter="url(#b3)"/><ellipse cx="${r1(X(s*.64-.06))}" cy="${r1(Y(.36))}" rx="11" ry="4.5" fill="${S.h}" opacity="${s<0?.55:.28}" filter="url(#b2)"/>`;
     // cuencas de los ojos
     const ec=f.gap/2+f.eyeW/2;
     for(const s of[-1,1])o+=`<ellipse cx="${r1(X(s*ec*.96))}" cy="${r1(Y(-.1))}" rx="15" ry="9.5" fill="${S.s}" opacity=".6" filter="url(#b2)"/>`;
     // barba
     const mw=f.mouthW/2,my=f.mouthY;
     if(q.beard){const b=q.beard;
      const outer=[[hw*1.02,.12],[hw*1.03,.5],[f.jawW/2*1.06,f.chin*.58],[f.jawW/2*.9,f.chin*.8],[f.chinW/2*.95,f.chin*.99],[0,f.chin*1.07]];
      const ck=b.cheek; // altura de la barba en la mejilla
      const inner=[[mw*.78,my+.32],[mw*1.22,my+.06-ck*.08],[hw*.68,my-.12-ck*.25],[hw*.83,.42],[hw*.9,.1]];
      const ch=[[0,my+.34]];
      const R1=[...outer,...outer.slice(0,-1).reverse().map(([a,c])=>[-a,c])];
      const I1=[...inner.slice().reverse().map(([a,c])=>[-a,c]),...ch,...inner];
      const poly=[...R1,...I1].map(([a,c])=>[X(a),Y(c)]);
      o+=`<path d="${spline(poly,true,.8)}" fill="${b.c}" opacity="${b.d}" filter="url(#${b.d>.8?'b1':'b2'})"/>`;
      // perilla bajo el labio
      o+=`<path d="M${pt(X(-.1),Y(my+.27))}Q${pt(X(0),Y(my+.23))} ${pt(X(.1),Y(my+.27))}L${pt(X(.22),Y(my+.5))}L${pt(X(-.22),Y(my+.5))}Z" fill="${b.c}" opacity="${b.d}" filter="url(#b1)"/>`;
      // bigote
      const ny=f.noseY+.1,w=mw*1.13;
      o+=`<path d="M${pt(X(0),Y(ny+.03))}C${pt(X(w*.45),Y(ny-.02))} ${pt(X(w*.85),Y(my-.16))} ${pt(X(w),Y(my+.1))}C${pt(X(w*.8),Y(my-.01))} ${pt(X(w*.4),Y(my-.1))} ${pt(X(0),Y(my-.1))}C${pt(X(-w*.4),Y(my-.1))} ${pt(X(-w*.8),Y(my-.01))} ${pt(X(-w),Y(my+.1))}C${pt(X(-w*.85),Y(my-.16))} ${pt(X(-w*.45),Y(ny-.02))} ${pt(X(0),Y(ny+.03))}Z" fill="${b.c}" opacity="${b.mo}" filter="url(#b1)"/>`;
      if(b.d>.45){ // pelitos de la barba
       let h='';for(let i=0;i<46;i++){const a=(R()*2-1),xx=a*f.jawW/2*.92,base=f.chin*(1-.36*a*a);const yy=base-.05-R()*.2;h+=`M${pt(X(xx),Y(yy))}l${r1(a*2+R()-.5)} ${r1(3+R()*2)}`}
       o+=`<path d="${h}" stroke="${b.d>.8?q.hair[1]:b.c}" stroke-width="1" opacity="${b.d>.8?.38:.55}" fill="none" stroke-linecap="round"/>`}
     }
     o+=`</g>`;
     // nariz
     const nw=f.noseW/2*.76,ny=f.noseY;
     o+=`<path d="M${pt(X(.1),Y(-.12))}C${pt(X(.13),Y(.2))} ${pt(X(.17),Y(.4))} ${pt(X(nw),Y(ny-.1))}C${pt(X(nw*.9),Y(ny+.06))} ${pt(X(nw*.4),Y(ny+.1))} ${pt(X(.04),Y(ny+.08))}C${pt(X(.13),Y(.45))} ${pt(X(.02),Y(.1))} ${pt(X(.1),Y(-.12))}Z" fill="${S.s}" opacity=".75"/>`;
     o+=`<path d="M${pt(X(-.05),Y(-.05))}C${pt(X(-.03),Y(.2))} ${pt(X(-.06),Y(.38))} ${pt(X(-.05),Y(ny-.16))}" stroke="${S.h}" stroke-width="5" stroke-linecap="round" fill="none" opacity=".6"/>`;
     o+=`<ellipse cx="${r1(X(-.03))}" cy="${r1(Y(ny-.1))}" rx="5" ry="3.6" fill="${S.h}" opacity=".75" filter="url(#b1)"/>`;
     for(const s of[-1,1])o+=`<path d="M${pt(X(s*nw*.95),Y(ny-.17))}C${pt(X(s*nw*1.22),Y(ny-.08))} ${pt(X(s*nw*1.08),Y(ny+.07))} ${pt(X(s*nw*.72),Y(ny+.04))}" stroke="${S.d}" stroke-width="1.7" fill="none" stroke-linecap="round" opacity=".75"/><path d="M${pt(X(s*nw*.72),Y(ny+.03))}Q${pt(X(s*nw*.5),Y(ny-.04))} ${pt(X(s*nw*.24),Y(ny+.06))}" stroke="#5b2c20" stroke-width="2.3" fill="none" stroke-linecap="round" opacity=".8"/>`;
     // boca
     const sm=q.smile*(q.open?1.15:1.5),cy=my-sm,line=my+sm*.28;
     if(q.smile>.05)for(const s of[-1,1])o+=`<path d="M${pt(X(s*nw*1.35),Y(ny-.02))}Q${pt(X(s*(mw*1.24)),Y(my-.32))} ${pt(X(s*mw*1.27),Y(my+.02))}" stroke="${S.d}" stroke-width="1.6" fill="none" opacity="${q.open?.5:.34}" stroke-linecap="round"/>`;
     if(q.open){const op=q.open*1.2,L=X(-mw),Ri=X(mw),c=Y(cy),t=Y(my-.1),bo=Y(my+op*1.02);
      o+=`<path d="M${pt(L-1,c)}C${pt(X(-mw*.5),t-4)} ${pt(X(-.1),t-4.5)} ${pt(X(0),t-3)}C${pt(X(.1),t-4.5)} ${pt(X(mw*.5),t-4)} ${pt(Ri+1,c)}C${pt(X(mw*.62),bo+7)} ${pt(X(-mw*.62),bo+7)} ${pt(L-1,c)}Z" fill="${S.lip}"/>`;
      const inn=`M${pt(L+2,c+.6)}C${pt(X(-mw*.5),t)} ${pt(X(mw*.5),t)} ${pt(Ri-2,c+.6)}C${pt(X(mw*.58),bo+2)} ${pt(X(-mw*.58),bo+2)} ${pt(L+2,c+.6)}Z`;
      o+=`<path d="${inn}" fill="#4a1517"/><path d="M${pt(L+4,c+1)}C${pt(X(-mw*.5),t+.6)} ${pt(X(mw*.5),t+.6)} ${pt(Ri-4,c+1)}C${pt(X(mw*.55),t+op*U*.86)} ${pt(X(-mw*.55),t+op*U*.86)} ${pt(L+4,c+1)}Z" fill="#fffaf2"/>`;
      let te='';for(const u of[-.36,-.12,.12,.36])te+=`M${pt(X(u*mw*1.3),t+1.5)}l0 ${r1(op*U*.5)}`;o+=`<path d="${te}" stroke="#d9c8bb" stroke-width=".7" opacity=".7"/>`;
     }else{
      o+=`<path d="M${pt(X(-mw*.94),Y(cy))}C${pt(X(-mw*.45),Y(my-.13))} ${pt(X(-.12),Y(my-.15))} ${pt(X(0),Y(my-.11))}C${pt(X(.12),Y(my-.15))} ${pt(X(mw*.45),Y(my-.13))} ${pt(X(mw*.94),Y(cy))}C${pt(X(mw*.5),Y(line+.2))} ${pt(X(-mw*.5),Y(line+.2))} ${pt(X(-mw*.94),Y(cy))}Z" fill="${S.lip}"/>`;
      o+=`<path d="M${pt(X(-mw),Y(cy-.01))}C${pt(X(-mw*.5),Y(line+.05))} ${pt(X(mw*.5),Y(line+.05))} ${pt(X(mw),Y(cy-.01))}" stroke="#6b2b25" stroke-width="2.1" fill="none" stroke-linecap="round"/><ellipse cx="${r1(X(-.05))}" cy="${r1(Y(line+.1))}" rx="9" ry="1.8" fill="#fff" opacity=".24"/>`;
     }
     // ojos
     const ew=f.eyeW/2*1.16,eh=Math.max(.085,q.eyeH*.5+.03)*1.16;
     for(const s of[-1,1]){const x=u=>X(s*ec+s*u),id=s>0?'eR':'eL';
      const lid=`M${pt(x(-ew),Y(.035))}C${pt(x(-ew*.5),Y(-eh*1.35))} ${pt(x(ew*.45),Y(-eh*1.4))} ${pt(x(ew),Y(-.03))}`;
      const shape=`${lid}C${pt(x(ew*.5),Y(eh*.98))} ${pt(x(-ew*.45),Y(eh*1.05))} ${pt(x(-ew),Y(.035))}Z`;
      o+=`<clipPath id="${id}"><path d="${shape}"/></clipPath><path d="${shape}" fill="#fbf6f0"/><g clip-path="url(#${id})"><circle cx="${r1(x(0))}" cy="${r1(Y(-.012))}" r="5.5" fill="${q.iris}"/><circle cx="${r1(x(0))}" cy="${r1(Y(-.012))}" r="5.5" fill="none" stroke="#1a100a" stroke-width="1.3" opacity=".7"/><circle cx="${r1(x(0))}" cy="${r1(Y(-.012))}" r="2.5" fill="#120a07"/><path d="${lid}" stroke="#3b1f14" stroke-width="5" fill="none" opacity=".25"/></g><circle cx="${r1(x(0)-2)}" cy="${r1(Y(-.06))}" r="1.5" fill="#fff"/><path d="${lid}" stroke="#2a1610" stroke-width="2.5" fill="none" stroke-linecap="round"/><path d="M${pt(x(-ew*.8),Y(-eh*1.05-.08))}Q${pt(x(0),Y(-eh*1.35-.13))} ${pt(x(ew*1.05),Y(-eh*.6-.07))}" stroke="${S.d}" stroke-width="1.4" fill="none" opacity=".65" stroke-linecap="round"/><path d="M${pt(x(-ew*.6),Y(eh*.95+.05))}Q${pt(x(0),Y(eh*1.3+.05))} ${pt(x(ew*.8),Y(eh*.7+.04))}" stroke="${S.d}" stroke-width="1.2" fill="none" opacity=".4" stroke-linecap="round"/>`;
      // ceja
      const th=q.brow*1.32/U,bi=f.gap/2-.07,bo=f.gap/2+f.eyeW+.17,by=f.browY+.02,bn=f.browIn-.05;
      const bx=u=>X(s*u);
      o+=`<path d="M${pt(bx(bi),Y(-bn+th*.42))}C${pt(bx(bi+.02),Y(-bn-th*.55))} ${pt(bx(bi+(bo-bi)*.45),Y(-by-th*.72))} ${pt(bx(bo),Y(-by+.19))}C${pt(bx(bi+(bo-bi)*.62),Y(-by+th*.3))} ${pt(bx(bi+(bo-bi)*.3),Y(-by+th*.62))} ${pt(bx(bi),Y(-bn+th*.42))}Z" fill="${q.bc}" opacity=".93"/>`;
     }
     o+=hair(q,f,hw,R,S,X,Y,F);
     if(q.glasses){const gw=.5,y0=-.24,y1=.4;
      for(const s of[-1,1]){const x=u=>X(s*(ec+.03)+s*u);const g=`M${pt(x(-gw*.84),Y(y0+.06))}Q${pt(x(0),Y(y0-.09))} ${pt(x(gw),Y(y0))}C${pt(x(gw*1.02),Y(y1*.7))} ${pt(x(gw*.5),Y(y1))} ${pt(x(0),Y(y1))}C${pt(x(-gw*.62),Y(y1))} ${pt(x(-gw*.9),Y(y1*.55))} ${pt(x(-gw*.84),Y(y0+.06))}Z`;
       o+=`<path d="${g}" fill="url(#gl)" stroke="#8d949c" stroke-width="4.4" stroke-linejoin="round"/><path d="${g}" fill="none" stroke="#d3d9de" stroke-width="1" opacity=".8"/><path d="M${pt(x(-.28),Y(-.12))}L${pt(x(-.1),Y(-.14))}L${pt(x(-.26),Y(.16))}Z" fill="#fff" opacity=".22"/><path d="M${pt(x(gw),Y(y0+.06))}L${pt(X(s*hw*1.02),Y(y0+.1))}" stroke="#8d949c" stroke-width="4.5" stroke-linecap="round"/>`}
      o+=`<path d="M${pt(X(-(ec+.03-gw*.84)),Y(y0+.1))}Q${pt(X(0),Y(y0-.06))} ${pt(X(ec+.03-gw*.84),Y(y0+.1))}" stroke="#8d949c" stroke-width="4.4" fill="none"/>`}
     return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="10 2 220 252" width="440" height="504"><defs><linearGradient id="js" x1="0" y1="0" x2="1" y2=".3"><stop offset="0" stop-color="#31353f"/><stop offset=".5" stop-color="#1f222a"/><stop offset="1" stop-color="#101217"/></linearGradient><linearGradient id="sk" x1="0" y1="0" x2="1" y2=".35"><stop offset="0" stop-color="${S.h}"/><stop offset=".4" stop-color="${S.b}"/><stop offset="1" stop-color="${S.s}"/></linearGradient><linearGradient id="gl" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#1c1a26"/><stop offset="1" stop-color="#6d5664"/></linearGradient><clipPath id="fc"><path d="${F}"/></clipPath><filter id="b1" x="-20%" y="-20%" width="140%" height="140%"><feGaussianBlur stdDeviation=".7"/></filter><filter id="b2" x="-30%" y="-30%" width="160%" height="160%"><feGaussianBlur stdDeviation="2"/></filter><filter id="b3" x="-50%" y="-50%" width="200%" height="200%"><feGaussianBlur stdDeviation="4"/></filter></defs>${o}</svg>`;
    }
    function jersey(c,nk,S){const t=c+16,n=nk+9;
     const hombros=`M${pt(CX-n-3,t-4)}C${pt(CX-n-22,t+7)} ${pt(CX-92,t+8)} ${pt(CX-106,t+28)}C${pt(CX-114,t+40)} ${pt(CX-118,t+60)} ${pt(CX-120,t+110)}L${pt(CX+120,t+110)}C${pt(CX+118,t+60)} ${pt(CX+114,t+40)} ${pt(CX+106,t+28)}C${pt(CX+92,t+8)} ${pt(CX+n+22,t+7)} ${pt(CX+n+3,t-4)}Z`;
     const cam=`M${pt(CX-n-10,t+4)}L${pt(CX-n-31,t+10)}C${pt(CX-n-22,t+40)} ${pt(CX-n-28,t+70)} ${pt(CX-n-40,t+110)}L${pt(CX+n+40,t+110)}C${pt(CX+n+28,t+70)} ${pt(CX+n+22,t+40)} ${pt(CX+n+31,t+10)}L${pt(CX+n+10,t+4)}Q${pt(CX+n-8,t+30)} ${pt(CX,t+38)}Q${pt(CX-n+8,t+30)} ${pt(CX-n-10,t+4)}Z`;
     return `<path d="${hombros}" fill="${S.b}"/><path d="M${pt(CX+60,t+6)}L${pt(CX+106,t+28)}L${pt(CX+120,t+110)}L${pt(CX+84,t+110)}Z" fill="${S.s}"/><path d="${cam}" fill="url(#js)" stroke="#07080b" stroke-width="3"/>`}
    function hair(q,f,hw,R,S,X,Y,F){
     const st=q.style,[c,l,d]=q.hair,v=st.vol/U,side=st.long?.2:.08,sw=st.sweep||0;
     const hl=u=>-1.0+Math.abs(u/hw)**3*.5; // línea de nacimiento del pelo
     const pk=(st.peak||0)/U;
     const out=[[-hw*1.0,side],[-hw*1.07,-.3],[-hw*1.05,-.85],[-hw*.84,-1.3-v*.45],[-hw*.42,-1.5-v*.9],[sw*.1,-1.56-v],[hw*.44,-1.5-v*.9],[hw*.85,-1.3-v*.45],[hw*1.05,-.85],[hw*1.07,-.3],[hw*1.0,side]];
     const inn=[[hw*.93,side-.08],[hw*.9,-.42],[hw*.8,-.74],[hw*.5,-1.0],[hw*.2,-1.04],[0,-1.02+pk],[-hw*.2,-1.04],[-hw*.5,-1.0],[-hw*.8,-.74],[-hw*.9,-.42],[-hw*.93,side-.08]];
     const px=a=>a.map(([x,y])=>[X(x),Y(y)]);
     const cap=spline([...px(out)],false,1)+'L'+spline(px(inn),false,1).slice(1)+'Z';
     let o='';
     const drop=st.drop/U;
     // sombra del flequillo sobre la frente
     o+=`<g clip-path="url(#fc)"><path d="${spline(px(inn.map(([x,y])=>[x*.97,y+.1+Math.max(0,drop)*.9])),false,1)}L${pt(X(-hw),Y(-1.9))}L${pt(X(hw),Y(-1.9))}Z" fill="${S.d}" opacity=".34" filter="url(#b2)"/></g>`;
     o+=`<path d="${cap}" fill="${c}"/>`;
     // laterales más oscuros (degradado)
     for(const s of[-1,1])o+=`<path d="M${pt(X(s*hw*1.0),Y(side))}C${pt(X(s*hw*1.1),Y(-.35))} ${pt(X(s*hw*1.08),Y(-.9))} ${pt(X(s*hw*.9),Y(-1.25))}C${pt(X(s*hw*.86),Y(-.9))} ${pt(X(s*hw*.9),Y(-.5))} ${pt(X(s*hw*.93),Y(side-.08))}Z" fill="${d}" opacity="${st.k==='crop'?.35:.6}"/>`;
     const n=st.n,A=[];
     const col=i=>[c,l,c,d,c][i%5];
     for(let i=0;i<n;i++){const t=(i+.5)/n,u=(t*2-1),j=R()-.5;
      if(st.k==='fringe'||st.k==='messy'||st.k==='side'){ // flequillo hacia abajo / de lado
       const mess=st.k==='messy'?.2:st.k==='side'?.07:.06;
       const rx=u*hw*.72-sw*.28,tx=u*hw*.9+sw*.24+j*mess*1.6,ty=hl(tx*.94)+drop*(st.k==='side'?1-Math.abs(u+sw*.3):1-.25*u*u)+j*mess;
       A.push([1,lock(X(rx),Y(-1.5-v*.72*(1-u*u*.6)),X(Math.max(-hw*.97,Math.min(hw*.97,tx))),Y(ty),15,sw*9,col(i))]);
       A.push([0,lock(X(u*hw*.7),Y(-1.28-v*.5),X(u*hw*.98+j*.08+sw*.05),Y(-1.5-v*(1-u*u)+.34*u**4-(st.k==='messy'?.07+R()*.08:.0)),14,-sw*6,i%3?c:l)]);
       if(i%2)A.push([2,lock(X(rx),Y(-1.45-v*.6),X(tx*.96),Y(ty-.1),3.2,sw*9,l,.75)]);
      }else if(st.k==='quiff'||st.k==='back'||st.k==='spike'){ // peinado hacia arriba / atrás
       const up=st.k==='spike'?.16:.1,bx=u*hw*.8,by=hl(bx)+.02+Math.max(0,drop)*(1-u*u);
       const tx=u*hw*.98+sw*.24*(1-Math.abs(u)*.85)+j*.08,ty=-1.52-v*(1-u*u*.9)+.3*u**4-up*R();
       A.push([1,lock(X(bx),Y(by),X(tx),Y(ty),14,(st.k==='back'?u*-7:sw*-9),col(i))]);
       A.push([0,lock(X(bx*1.02),Y(-1.2),X(tx*1.05),Y(ty-.04+R()*.05),13,sw*-6,c)]);
       if(i%2===0)A.push([2,lock(X(bx),Y(by-.04),X(tx*.97),Y(ty+.1),3.4,(st.k==='back'?u*-7:sw*-9),l,.8)]);
      }else{ // crop: muy corto, textura fina
       const bx=u*hw*.84;A.push([1,lock(X(bx-sw*.12),Y(-1.38-v*.6*(1-u*u)),X(bx+sw*.16+j*.05),Y(hl(bx)+drop*(1-u*u*.6)+(1-Math.abs(u)*3>0?pk*(1-Math.abs(u)*3):0)+.03),9.5,sw*3,col(i))]);
       A.push([0,lock(X(bx*.96),Y(-1.3),X(u*hw*.97+j*.05),Y(-1.53-v*(1-u*u)+.34*u**4-.03*R()),8.5,0,i%3?c:l)]);
       A.push([2,lock(X(bx*.9),Y(-1.5-v*.5*(1-u*u)),X(bx*.96+sw*.1),Y(-1.2-v*.1),2.6,2,l,.55)]);
      }}
     A.sort((a,b)=>a[0]-b[0]);o+=A.map(a=>a[1]).join('');
     // brillo
     o+=`<path d="M${pt(X(-hw*.72),Y(-1.15-v*.3))}C${pt(X(-hw*.5),Y(-1.5-v*.55))} ${pt(X(-hw*.1),Y(-1.6-v*.6))} ${pt(X(hw*.25),Y(-1.52-v*.55))}" stroke="${l}" stroke-width="5" opacity=".28" fill="none" stroke-linecap="round" filter="url(#b2)"/>`;
     // patillas en los peinados largos
     if(st.long)for(const s of[-1,1])for(let k=0;k<2;k++)o+=lock(X(s*hw*(.92+k*.035)),Y(-.9),X(s*hw*(.94+k*.045)),Y(side+.1-k*.09),9,s*-4,k%2?c:d);
     return o}
    return { P, SKIN, head };
  })();
  const normNombre = (n) => String(n || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/[^a-z ]/g, "").trim();
  const clavePersona = (p) => { const n = normNombre(p.name); return RETRATOS.P[n] ? n : n.split(" ")[0]; };
  // Jugador sin retrato todavía: silueta con la camiseta del equipo.
  const SILUETA = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="10 2 220 252" width="440" height="504"><path d="M96 160h48v60H96z" fill="#39404f"/><path d="M0 330C4 250 20 226 84 212q36 30 72 0c64 14 80 38 84 118z" fill="#1f222a"/><path d="M84 212q36 30 72 0" fill="none" stroke="#14171f" stroke-width="6"/><path d="M120 34c36 0 52 26 50 66-2 46-24 84-50 84s-48-38-50-84c-2-40 14-66 50-66z" fill="#4a5263"/></svg>`;
  const retratoCache = {};
  function avatarSVG(p) {
    const k = clavePersona(p);
    if (!retratoCache[k]) {
      retratoCache[k] = "data:image/svg+xml," + encodeURIComponent(RETRATOS.P[k] ? RETRATOS.head(k) : SILUETA);
      rasterizar(k);
    }
    return `<img class="avatar-svg" data-av="${esc(k)}" src="${retratoCache[k]}" alt="" draggable="false">`;
  }
  // El dibujo se convierte una sola vez en imagen de píxeles: redibujar los
  // vectores (con sus difuminados) mientras se hace scroll va a tirones.
  function rasterizar(k) {
    const im = new Image();
    im.onload = () => {
      try {
        const c = document.createElement("canvas");
        c.width = 660; c.height = 756;
        c.getContext("2d").drawImage(im, 0, 0, c.width, c.height);
        c.toBlob((b) => {
          if (!b) return;
          const url = URL.createObjectURL(b), listo = new Image();
          listo.src = url;
          listo.decode().then(() => {
            retratoCache[k] = url;
            document.querySelectorAll("img[data-av]").forEach(x => { if (x.dataset.av === k) x.src = url; });
          }).catch(() => {});
        });
      } catch (e) { /* se queda el vectorial */ }
    };
    im.src = retratoCache[k];
  }

  // Foto de la carta: el jugador real recortado con la camiseta; si no hay, el dibujo.
  function fotoCarta(p) {
    const f = (window.BS_FOTOS || {})[clavePersona(p)];
    return f ? `<img class="fc-foto" src="${f}" alt="" draggable="false">` : avatarSVG(p);
  }

  // La misma cara, encuadrada para los círculos (lista, podio, protagonista).
  function caraAvatar(p) {
    const f = (window.BS_FOTOS || {})[clavePersona(p)];
    return f ? `<img class="cara" src="${f}" alt="" draggable="false">` : avatarSVG(p);
  }

  /* ---------- Banderas ---------- */
  // Banderas oficiales (Wikimedia Commons, dominio público), 640 px.
  const BANDERAS = {
    es: ["España", "data:image/webp;base64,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"],
    ar: ["Argentina", "data:image/webp;base64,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"],
  };
  const NACION = { leo: "ar" };
  function bandera(p) { const [n, src] = BANDERAS[NACION[clavePersona(p)] || "es"]; return `<img src="${src}" alt="${n}" draggable="false">`; }

  /* ---------- Carta ---------- */
  const fondoCarta = (tier) => (window.BS_CARTAS || {})[tier] || "";
  function playerCard(p, rt, { big } = {}) {
    const tier = rt ? rt.tier : "bronze";
    const a = rt ? rt.attrs : null;
    const cell = (k) => `<div class="fc-st"><b>${a ? a[k] : "–"}</b><span>${k}</span></div>`;
    return `
      <div class="fcard-wrap ${big ? "big" : ""}" data-pid="${esc(p.id)}">
        <div class="fcard tier-${tier} ${rt ? "" : "nodata"}">
          <div class="fc-in">
            <img class="fc-fondo" src="${fondoCarta(tier)}" alt="" draggable="false">
            <div class="fc-shine"></div>
            <div class="fc-left">
              <div class="fc-ovr">${rt ? rt.ovr : "--"}</div>
              <div class="fc-pos">${esc(posAbbr(p))}</div>
              <div class="fc-sep"></div>
              <div class="fc-flag">${bandera(p)}</div>
              <div class="fc-sep"></div>
              <div class="fc-num">${p.number !== undefined && p.number !== null ? "#" + esc(p.number) : ""}</div>
            </div>
            <div class="fc-avatar">${fotoCarta(p)}</div>
            ${rt && rt.top ? `<div class="fc-crown" title="Mejor valoración del equipo">★</div>` : ""}
            <div class="fc-name">${esc(p.name.toUpperCase())}</div>
            <div class="fc-line"></div>
            <div class="fc-stats">${a ? ATTRS.map(t => cell(t.key)).join("") : `<div class="fc-nodata">Sin partidos</div>`}</div>
            <div class="fc-line fin"></div>
          </div>
        </div>
      </div>`;
  }

  // Destello de las cartas: pasa por una sola carta visible cada vez y se para
  // mientras se hace scroll, para que no cueste nada.
  let ultimoScroll = 0, turnoBrillo = 0;
  window.addEventListener("scroll", () => { ultimoScroll = Date.now(); }, { passive: true });
  setInterval(() => {
    if (document.hidden || Date.now() - ultimoScroll < 350) return;
    const raiz = document.querySelector(".wk") || document;
    const vis = [...raiz.querySelectorAll(".fcard:not(.nodata)")].filter(x => { const r = x.getBoundingClientRect(); return r.width && r.top < innerHeight - 90 && r.bottom > 90; });
    if (!vis.length) return;
    const x = vis[turnoBrillo++ % vis.length];
    x.classList.add("brilla");
    setTimeout(() => x.classList.remove("brilla"), 1150);
  }, 1300);

  // Inclinación 3D + reflejo siguiendo el dedo / ratón
  function initCardTilt(root) {
    root.querySelectorAll(".fcard-wrap").forEach(w => {
      const c = w.querySelector(".fcard");
      if (!c || c._tilt) return;
      c._tilt = true;
      const move = (e) => {
        // Con el dedo solo en la presentación: en las pantallas con scroll da tirones.
        if (e.pointerType !== "mouse" && !w.closest(".wk")) return;
        const r = w.getBoundingClientRect();
        const x = (e.clientX - r.left) / r.width, y = (e.clientY - r.top) / r.height;
        c.style.setProperty("--mx", (x * 100).toFixed(1) + "%");
        c.style.setProperty("--my", (y * 100).toFixed(1) + "%");
        c.style.setProperty("--rx", ((0.5 - y) * 14).toFixed(2) + "deg");
        c.style.setProperty("--ry", ((x - 0.5) * 16).toFixed(2) + "deg");
        c.classList.add("tilting");
      };
      const end = () => { c.classList.remove("tilting"); c.style.setProperty("--rx", "0deg"); c.style.setProperty("--ry", "0deg"); };
      w.addEventListener("pointermove", move);
      w.addEventListener("pointerdown", move);
      w.addEventListener("pointerleave", end);
      w.addEventListener("pointerup", end);
      w.addEventListener("pointercancel", end);
    });
  }

  /* ---------- Hexágono de atributos ---------- */
  function radarSVG(rt) {
    const cx = 180, cy = 158, R = 92;
    const at = (i, r) => { const g = (-90 + i * 60) * Math.PI / 180; return [cx + Math.cos(g) * r, cy + Math.sin(g) * r]; };
    const poly = (f) => ATTRS.map((_, i) => at(i, f(i)).map(n => n.toFixed(1)).join(",")).join(" ");
    // Las valoraciones van de 52 a 96: el centro es 40 para que se noten las diferencias.
    const rad = (v) => R * Math.max(0.08, Math.min(1, (v - 40) / 59));
    const vals = ATTRS.map(t => rt.attrs[t.key]);
    const labels = ATTRS.map((t, i) => {
      const [x, y] = at(i, R + 16);
      const anchor = i === 0 || i === 3 ? "middle" : i < 3 ? "start" : "end";
      const y0 = i === 0 ? y - 30 : i === 3 ? y + 10 : y - 10;
      return `<g text-anchor="${anchor}"><text class="rd-k" x="${x}" y="${y0}">${t.name} <tspan class="rd-v">${vals[i]}</tspan></text><text class="rd-r" x="${x}" y="${y0 + 16}">${t.fmt(rt.raw)}</text><text class="rd-u" x="${x}" y="${y0 + 28}">${t.unit}</text></g>`;
    }).join("");
    return `
      <svg class="radar" viewBox="0 0 360 322" role="img" aria-label="${ATTRS.map((t, i) => t.name + " " + vals[i]).join(", ")}">
        <defs><linearGradient id="rdFill" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#ffb04d"/><stop offset="1" stop-color="#f0401f"/></linearGradient></defs>
        ${[1, 0.75, 0.5, 0.25].map((k, i) => `<polygon class="rd-grid ${i === 0 ? "out" : ""}" points="${poly(() => R * k)}"/>`).join("")}
        ${ATTRS.map((_, i) => { const [x, y] = at(i, R); return `<line class="rd-axis" x1="${cx}" y1="${cy}" x2="${x.toFixed(1)}" y2="${y.toFixed(1)}"/>`; }).join("")}
        <g class="rd-shape" style="transform-origin:${cx}px ${cy}px">
          <polygon class="rd-area" points="${poly(i => rad(vals[i]))}"/>
          ${vals.map((v, i) => { const [x, y] = at(i, rad(v)); return `<circle class="rd-dot" cx="${x.toFixed(1)}" cy="${y.toFixed(1)}" r="4"/>`; }).join("")}
        </g>
        ${labels}
      </svg>`;
  }

  /* ---------- Presentación del jugador ----------
     Pabellón a oscuras que se enciende, carta en blanco en lo alto de la
     escalera, paneles laterales con bandera, posición y valoración, y la carta
     que gira y se descubre entre fuego y confeti. Un toque salta al final. */
  const presentados = new Set((() => { try { return JSON.parse(localStorage.getItem("bs_presentados")) || []; } catch (e) { return []; } })());
  const PABELLON = (() => {
    const n = (v) => v.toFixed(1);
    // Techo: celosía de triángulos en perspectiva, más pequeña cuanto más lejos
    const filas = [[-40, 210], [70, 168], [162, 134], [238, 106], [300, 84], [350, 66]];
    const pt = (r, i) => { const [y, s] = filas[r], x = (i + (r % 2) / 2) * s; return [600 + x, y + x * x * 0.00034]; };
    let barras = "", nudos = "", focos = "";
    filas.forEach(([, s], r) => {
      const m = Math.ceil(720 / s), op = 1 - r * 0.13;
      let d = "";
      for (let i = -m; i <= m; i++) {
        const [x, y] = pt(r, i), [x2, y2] = pt(r, i + 1);
        d += `M${n(x)} ${n(y)}L${n(x2)} ${n(y2)}`;
        if (r < filas.length - 1) [0, 1].forEach(k => { const [a, b] = pt(r + 1, i - 1 + k + (r % 2)); d += `M${n(x)} ${n(y)}L${n(a)} ${n(b)}`; });
        nudos += `<circle cx="${n(x)}" cy="${n(y)}" r="${n(7 - r * 0.8)}" opacity="${n(op)}"/>`;
        if ((r === 2 || r === 4) && i % 2 === 0) focos += `<circle cx="${n(x)}" cy="${n(y + 12)}" r="${r === 2 ? 62 : 38}" fill="url(#wkF)"/><circle cx="${n(x)}" cy="${n(y + 12)}" r="${r === 2 ? 8 : 5}" fill="#fff"/>`;
      }
      const w = 13 - r * 1.7;
      barras += `<g opacity="${n(op)}" fill="none"><path d="${d}" stroke="#05060a" stroke-width="${n(w + 4)}"/><path d="${d}" stroke="currentColor" stroke-opacity=".5" stroke-width="${n(w)}"/><path d="${d}" stroke="#fff" stroke-opacity=".5" stroke-width="${n(w * 0.22)}"/></g>`;
    });
    const techo = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1200 520" preserveAspectRatio="xMidYMin slice"><defs><radialGradient id="wkF"><stop offset="0" stop-color="#fff" stop-opacity=".95"/><stop offset=".25" stop-color="currentColor" stop-opacity=".55"/><stop offset="1" stop-color="currentColor" stop-opacity="0"/></radialGradient></defs>${barras}<g fill="#fff" fill-opacity=".75">${nudos}</g>${focos}</svg>`;
    // Grada: puntos de luz del público
    let s = 7, grada = "";
    const az = () => (s = (s * 16807) % 2147483647) / 2147483647;
    for (let i = 0; i < 260; i++) grada += `<circle cx="${n(az() * 1200)}" cy="${n(az() * 200)}" r="${n(1 + az() * 2.6)}" fill="${az() > 0.6 ? "#fff" : "currentColor"}" opacity="${n(0.15 + az() * 0.5)}"/>`;
    grada = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1200 200" preserveAspectRatio="xMidYMid slice">${grada}</svg>`;
    // Suelo: parqué en fuga, tarima y escalera con pasamanos
    let tablas = "", peld = "";
    for (let i = -16; i <= 16; i++) tablas += `M${600 + i * 26} 40L${600 + i * 150} 500`;
    [62, 96, 146, 216, 312, 440].forEach(y => { tablas += `M0 ${y}H1200`; });
    const N = 9, yy = (k) => 52 + 448 * Math.pow(k / N, 1.35), xx = (k) => 118 + 150 * Math.pow(k / N, 1.2);
    for (let k = 0; k < N; k++) {
      const y = yy(k), y2 = yy(k + 1), a = xx(k), b = xx(k + 1), h = y + (y2 - y) * 0.52;
      peld += `<path d="M${n(600 - a)} ${n(y)}H${n(600 + a)}L${n(600 + b)} ${n(h)}H${n(600 - b)}Z" fill="url(#wkH)"/><path d="M${n(600 - b)} ${n(h)}H${n(600 + b)}V${n(y2)}H${n(600 - b)}Z" fill="url(#wkC)"/><path d="M${n(600 - b)} ${n(h)}H${n(600 + b)}" stroke="#fff" stroke-opacity=".85" stroke-width="${n(1.5 + k * 0.25)}"/>`;
    }
    const riel = (m) => `<g transform="${m ? "translate(1200 0) scale(-1 1)" : ""}"><path d="M${n(600 - xx(0))} 52L${n(600 - xx(N))} 500H${n(600 - xx(N) - 46)}L${n(600 - xx(0) - 16)} 52Z" fill="url(#wkR)"/><path d="M${n(600 - xx(0) - 8)} 24L${n(600 - xx(N) - 30)} 430" stroke="url(#wkR)" stroke-width="9" stroke-linecap="round"/><path d="M${n(600 - xx(0) - 8)} 22L${n(600 - xx(N) - 30)} 427" stroke="#fff" stroke-opacity=".8" stroke-width="2"/><path d="${[0, 0.2, 0.42, 0.68, 0.98].map(t => `M${n(600 - xx(0) - 8 - t * (xx(N) - xx(0) + 22))} ${n(24 + t * 406)}v${n(30 + t * 62)}`).join("")}" stroke="url(#wkR)" stroke-width="6"/></g>`;
    const suelo = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1200 500" preserveAspectRatio="xMidYMin slice"><defs>
      <linearGradient id="wkP" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="currentColor" stop-opacity=".75"/><stop offset=".35" stop-color="currentColor" stop-opacity=".22"/><stop offset="1" stop-color="#07080d"/></linearGradient>
      <linearGradient id="wkH"><stop offset="0" stop-color="#12141d"/><stop offset=".5" stop-color="currentColor"/><stop offset="1" stop-color="#12141d"/></linearGradient>
      <linearGradient id="wkC"><stop offset="0" stop-color="#07080d"/><stop offset=".5" stop-color="#2b2f3f"/><stop offset="1" stop-color="#07080d"/></linearGradient>
      <linearGradient id="wkR" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#fff3c4"/><stop offset=".45" stop-color="#e0a82e"/><stop offset="1" stop-color="#7a4d0c"/></linearGradient>
      <radialGradient id="wkT"><stop offset="0" stop-color="#fff"/><stop offset=".6" stop-color="currentColor"/><stop offset="1" stop-color="currentColor" stop-opacity=".25"/></radialGradient></defs>
      <rect y="34" width="1200" height="466" fill="#090a10"/><rect y="34" width="1200" height="466" fill="url(#wkP)"/>
      <path d="${tablas}" stroke="#fff" stroke-opacity=".13" stroke-width="1.6" fill="none"/>
      ${peld}${riel(0)}${riel(1)}
      <ellipse cx="600" cy="48" rx="168" ry="24" fill="#07080d"/><ellipse cx="600" cy="40" rx="164" ry="22" fill="url(#wkR)"/><ellipse cx="600" cy="37" rx="154" ry="18" fill="url(#wkT)"/></svg>`;
    return { techo, grada, suelo };
  })();

  // El pabellón se pinta una vez en un lienzo: así moverlo todo encima no cuesta nada
  async function pintarPabellon(ov) {
    const c = ov.querySelector(".wk-fondo"), W = ov.clientWidth, H = ov.clientHeight, k = Math.min(window.devicePixelRatio || 1, 1.5);
    const color = getComputedStyle(ov).getPropertyValue("--glow").trim();
    const capas = [[PABELLON.grada, 0.44, 0.22], [PABELLON.techo, 0, 0.47], [PABELLON.suelo, 0.64, 0.36]];
    const ims = await Promise.all(capas.map(async ([svg, , h]) => {
      const im = new Image();
      im.src = "data:image/svg+xml," + encodeURIComponent(svg.replace(/currentColor/g, color).replace("<svg ", `<svg width="${Math.round(W * k)}" height="${Math.round(H * h * k)}" `));
      await im.decode();
      return im;
    }));
    c.width = W * k; c.height = H * k;
    // willReadFrequently: se pinta en el momento, sin dejarle el trabajo a medias a la gráfica
    const g = c.getContext("2d", { willReadFrequently: true });
    ims.forEach((im, i) => g.drawImage(im, 0, Math.round(H * capas[i][1] * k)));
  }

  // Fuego, bengalas y confeti en dos lienzos: uno detrás de la carta y otro delante
  function efectosPabellon(ov) {
    const at = ov.querySelector(".wk-fx"), de = ov.querySelector(".wk-fx2");
    const g = at.getContext("2d"), g2 = de.getContext("2d");
    const k = Math.min(window.devicePixelRatio || 1, 1.5);
    let W, H, id = 0, antes = 0, delante = false, detras = false;
    const medir = () => { W = ov.clientWidth; H = ov.clientHeight; [at, de].forEach(c => { c.width = W * k; c.height = H * k; }); };
    medir();
    window.addEventListener("resize", medir);
    const bola = (a, b) => {
      const c = document.createElement("canvas"); c.width = c.height = 64;
      const x = c.getContext("2d"), d = x.createRadialGradient(32, 32, 0, 32, 32, 32);
      d.addColorStop(0, a); d.addColorStop(0.45, b); d.addColorStop(1, "rgba(0,0,0,0)");
      x.fillStyle = d; x.fillRect(0, 0, 64, 64); return c;
    };
    const FUEGO = [bola("rgba(255,255,225,.95)", "rgba(255,214,90,.5)"), bola("rgba(255,205,80,.85)", "rgba(255,120,20,.42)"), bola("rgba(255,110,20,.6)", "rgba(190,30,5,.26)")];
    const COL = ["#ff6b1a", "#ffcf5c", "#ffffff", getComputedStyle(ov).getPropertyValue("--glow").trim() || "#ffc33d"];
    let fuego = [], chispa = [], papel = [], llama = 0, bengala = 0;
    const az = (a, b) => a + Math.random() * (b - a);
    const paso = (t) => {
      id = requestAnimationFrame(paso);
      const dt = Math.min(0.04, (t - (antes || t)) / 1000); antes = t;
      const cx = W / 2, y0 = H * 0.735;
      if (llama > 0) {
        llama -= dt;
        [-1, 1].forEach(l => [Math.min(W * 0.43, 470), Math.min(W * 0.3, 330)].forEach((dx, i) => {
          for (let q = 0; q < dt * 75; q++) fuego.push({ x: cx + l * dx + az(-5, 5), y: y0 + i * 14, vx: az(-16, 16), vy: -az(0.5, 1) * H * (i ? 0.8 : 1), v: 0, m: az(0.38, 0.72), r: az(0.022, 0.04) * Math.min(H, 900) });
        }));
      }
      if (bengala > 0) {
        bengala -= dt;
        [-1, 1].forEach(l => { for (let q = 0; q < dt * 110; q++) { const a = az(-0.3, 0.3); chispa.push({ x: cx + l * Math.min(W * 0.36, 400), y: y0, vx: Math.sin(a) * H * 0.34, vy: -Math.cos(a) * az(0.45, 0.85) * H, v: 0, m: az(0.6, 1.2) }); } });
      }
      // Sin partículas no se pinta nada
      const hay = fuego.length + chispa.length > 0;
      if (hay || detras) { g.setTransform(k, 0, 0, k, 0, 0); g.clearRect(0, 0, W, H); g.globalCompositeOperation = "lighter"; }
      detras = hay;
      fuego = fuego.filter(p => (p.v += dt) < p.m);
      fuego.forEach(p => { const u = p.v / p.m; p.x += p.vx * dt; p.y += p.vy * dt; p.vy *= 1 - 1.5 * dt; const r = p.r * (0.22 + 1.9 * u) * (u > 0.75 ? (1 - u) * 4 : 1); g.globalAlpha = (1 - u * 0.5) * Math.min(1, 0.35 + u * 3); g.drawImage(FUEGO[u < 0.2 ? 0 : u < 0.52 ? 1 : 2], p.x - r, p.y - r * 1.5, r * 2, r * 3); });
      chispa = chispa.filter(p => (p.v += dt) < p.m);
      g.lineWidth = 1.7; g.lineCap = "round";
      [["#fff6d0", 0, 0.4], ["#ffc04a", 0.4, 0.75], ["#ff6b1a", 0.75, 1]].forEach(([c, a, b]) => {
        g.strokeStyle = c; g.globalAlpha = 1.15 - b * 0.6; g.beginPath();
        chispa.forEach(p => { const u = p.v / p.m; if (u < a || u >= b) return; g.moveTo(p.x, p.y); g.lineTo(p.x - p.vx * 0.022, p.y - p.vy * 0.022); });
        g.stroke();
      });
      chispa.forEach(p => { p.x += p.vx * dt; p.y += p.vy * dt; p.vy += H * 0.85 * dt; });
      if (papel.length || delante) {
        delante = papel.length > 0;
        g2.setTransform(k, 0, 0, k, 0, 0); g2.clearRect(0, 0, W, H);
        papel = papel.filter(p => (p.v += dt) < p.m && p.y < H + 20);
        papel.forEach(p => {
          p.vx *= 1 - 1.6 * dt; p.vy += (H * 0.16 - p.vy) * 1.5 * dt; p.x += (p.vx + Math.sin(p.v * 3 + p.f) * 26) * dt; p.y += p.vy * dt;
          const a = p.f + p.v * p.w, s = Math.cos(a * 1.7);
          g2.globalAlpha = Math.min(1, (p.m - p.v) * 2); g2.fillStyle = p.c;
          g2.setTransform(Math.cos(a) * k, Math.sin(a) * k, -Math.sin(a) * s * k, Math.cos(a) * s * k, p.x * k, p.y * k);
          g2.fillRect(-p.t / 2, -p.t * 0.3, p.t, p.t * 0.6);
        });
      }
    };
    id = requestAnimationFrame(paso);
    return {
      fuego: (s) => { llama = s; }, bengalas: (s) => { bengala = s; },
      confeti: (n) => { for (let i = 0; i < n; i++) { const a = az(0, Math.PI * 2), f = az(0.15, 1.1) * H; papel.push({ x: W / 2, y: H * 0.42, vx: Math.cos(a) * f * 0.75, vy: Math.sin(a) * f - H * 0.3, v: 0, m: az(2.4, 4.6), f: az(0, 6), w: az(-5, 5), t: az(6, 12), c: COL[i % 4] }); } },
      parar: () => { cancelAnimationFrame(id); window.removeEventListener("resize", medir); }
    };
  }

  /* ---------- Música de la presentación ----------
     Compuesta aquí con Web Audio: no hay archivos que descargar ni derechos
     de nadie. La intro dura 5 s, con un golpe en cada fase (bandera 1,0 ·
     posición 2,1 · valoración 3,1 · giro 4,2), y el tema entra a los 5,0 s,
     justo con el destello que descubre la carta. */
  const ENTRADA = 5;
  const hz = (n) => 440 * Math.pow(2, (n - 69) / 12);
  function instrumentos(c, salida) {
    const SR = c.sampleRate, buf = (s, ch, f) => { const b = c.createBuffer(ch, SR * s, SR); for (let k = 0; k < ch; k++) { const d = b.getChannelData(k); for (let i = 0; i < d.length; i++) d[i] = f(i / SR); } return b; };
    // Se calculan una vez y valen para todas las veces
    const B = c.sonidos = c.sonidos || { ruido: buf(2, 1, () => Math.random() * 2 - 1), sala: buf(1.9, 2, (t) => (Math.random() * 2 - 1) * Math.pow(1 - t / 1.9, 3.2)) }, ruido = B.ruido;
    const lim = c.createDynamicsCompressor(); lim.threshold.value = -14; lim.ratio.value = 8; lim.attack.value = .004; lim.release.value = .16;
    const bus = c.createGain(), eco = c.createConvolver(), ecoG = c.createGain();
    eco.buffer = B.sala; ecoG.gain.value = .5;
    bus.connect(lim); eco.connect(ecoG).connect(lim); lim.connect(salida);
    const filtro = (tipo, f, q) => { const x = c.createBiquadFilter(); x.type = tipo; x.frequency.value = f; x.Q.value = q || .7; return x; };
    // Volumen con subida a, mantenimiento hasta d y caída r
    const vol = (t, v, a, d, r, reverb) => {
      const g = c.createGain(); g.gain.setValueAtTime(0, t); g.gain.linearRampToValueAtTime(v, t + a); g.gain.setValueAtTime(v, t + Math.max(a, d)); g.gain.exponentialRampToValueAtTime(.0008, t + Math.max(a, d) + r);
      g.connect(bus); if (reverb) { const s = c.createGain(); s.gain.value = reverb; g.connect(s).connect(eco); } return g;
    };
    const osc = (tipo, f, t, fin, a, cents) => { const o = c.createOscillator(); o.type = tipo; o.frequency.setValueAtTime(f, t); if (cents) o.detune.value = cents; o.connect(a); o.start(t); o.stop(fin); return o; };
    const soplo = (t, dur, a) => { const s = c.createBufferSource(); s.buffer = ruido; s.loop = true; s.connect(a); s.start(t, Math.random()); s.stop(t + dur); };
    return {
      golpe(t, v) { // impacto grave de cine
        const o = osc("sine", 120, t, t + 1.7, vol(t, .95 * v, .004, .08, 1.5, .25)); o.frequency.exponentialRampToValueAtTime(36, t + .35);
        const f = filtro("lowpass", 900); f.connect(vol(t, .5 * v, .002, .02, .35, .7)); soplo(t, .5, f);
      },
      foco(t) { const f = filtro("bandpass", 1900, 3); f.connect(vol(t, .5, .001, .01, .1, .9)); soplo(t, .2, f); osc("square", 62, t, t + .2, vol(t, .16, .002, .03, .14, .5)); },
      metal(t, notas, dur, v) {
        const f = filtro("lowpass", 500, 1.1); f.frequency.setValueAtTime(500, t); f.frequency.linearRampToValueAtTime(3400, t + .05); f.frequency.exponentialRampToValueAtTime(900, t + dur + .2);
        f.connect(vol(t, v, .018, dur, .22, .45));
        notas.forEach(n => [-8, 7].forEach(d => osc("sawtooth", hz(n), t, t + dur + .3, f, d)));
      },
      colchon(t, notas, dur, v) { const f = filtro("lowpass", 1100); f.connect(vol(t, v, .25, dur - .1, .5, .8)); notas.forEach(n => [-11, 10].forEach(d => osc("sawtooth", hz(n), t, t + dur + .5, f, d))); },
      bombo(t) { const o = osc("sine", 170, t, t + .4, vol(t, .95, .002, .05, .28)); o.frequency.exponentialRampToValueAtTime(48, t + .09); },
      bajo(t, n, dur) { const o = osc("sine", hz(n) * 1.5, t, t + dur + .2, vol(t, .55, .006, dur, .14)); o.frequency.exponentialRampToValueAtTime(hz(n), t + .05); osc("triangle", hz(n + 12), t, t + dur + .2, vol(t, .17, .006, dur, .14)); },
      palmas(t, v) { const f = filtro("bandpass", 1500, .9); f.connect(vol(t, .75 * v, .001, .025, .17, .35)); soplo(t, .3, f); const h = filtro("highpass", 3000); h.connect(vol(t + .012, .22 * v, .001, .01, .12)); soplo(t + .012, .2, h); },
      plato(t, v, r) { const f = filtro("highpass", 7500); f.connect(vol(t, v, .001, .005, r || .045, r > .3 ? .4 : 0)); soplo(t, (r || .045) + .05, f); },
      subida(t, dur) {
        const f = filtro("bandpass", 300, 1.4); f.frequency.setValueAtTime(300, t); f.frequency.exponentialRampToValueAtTime(7000, t + dur);
        const g = c.createGain(); g.gain.setValueAtTime(.001, t); g.gain.exponentialRampToValueAtTime(.5, t + dur - .06); g.gain.linearRampToValueAtTime(0, t + dur - .01); f.connect(g).connect(bus); soplo(t, dur, f);
      },
      publico(t, puntos) { // [segundo, volumen]
        const g = c.createGain(), fin = puntos[puntos.length - 1][0]; g.gain.setValueAtTime(0, t); puntos.forEach(([s, v]) => g.gain.linearRampToValueAtTime(v, t + s));
        [[650, .8], [1250, 1.1], [2300, 1.6]].forEach(([f, q], i) => { const b = filtro("bandpass", f, q), o = c.createOscillator(), m = c.createGain(); o.frequency.value = [5.3, 3.1, 7.7][i]; m.gain.value = f * .14; o.connect(m).connect(b.frequency); o.start(t); o.stop(t + fin); b.connect(g); soplo(t, fin, b); });
        g.connect(bus); const s = c.createGain(); s.gain.value = .4; g.connect(s).connect(eco);
      }
    };
  }
  function tocaIntro(I, t) {
    I.publico(t, [[.5, .05], [4.2, .13], [4.95, .2], [5.2, 0]]);
    [.24, .52, .6].forEach(s => I.foco(t + s));
    I.colchon(t + .1, [26, 38, 45], 4.7, .09);
    [[1, [38, 45, 50], 1], [2.1, [34, 46, 53], 1], [3.1, [36, 48, 55], 1.1], [4.2, [33, 45, 49, 52], 1.1]].forEach(([s, n, v]) => { I.golpe(t + s, .8 * v); I.metal(t + s, n, s > 4 ? .6 : .5, .13 * v); });
    [1.55, 2.6, 3.6, 3.85].forEach(s => I.golpe(t + s, .3));
    I.subida(t + 3.1, ENTRADA - 3.1);
    for (let s = 4.25, paso = .125; s < 4.93; s += paso, paso = Math.max(.045, paso * .88)) I.palmas(t + s, .18 + (s - 4.2) * .6);
  }
  function tocaTema(I, t) {
    const S = .125, ACORDES = [[38, [50, 57, 62, 65]], [34, [46, 53, 58, 62]], [41, [53, 57, 60, 65]], [36, [48, 55, 60, 64]]];
    const MELODIA = [[[0, 62, 3], [3, 65, 3], [6, 69, 6], [12, 67, 2], [14, 65, 2]], [[0, 65, 3], [3, 62, 3], [6, 58, 6], [12, 60, 2], [14, 62, 2]], [[0, 60, 3], [3, 65, 3], [6, 69, 6], [12, 72, 4]], [[0, 67, 6], [6, 64, 4], [10, 67, 2], [12, 72, 4]]];
    I.golpe(t, 1.1); I.plato(t, .3, 1.6); I.publico(t, [[.12, .34], [2.5, .2], [7, .07], [15, .07], [16.2, .26], [19.5, 0]]);
    for (let c = 0; c < 8; c++) {
      const T = t + c * 16 * S, [raiz, ac] = ACORDES[c % 4];
      [0, 6, 10].forEach((p, i) => { I.bombo(T + p * S); I.bajo(T + p * S, raiz, [.6, .36, .6][i]); });
      I.palmas(T + 4 * S, 1); I.palmas(T + 12 * S, 1);
      for (let p = 0; p < 16; p += 2) I.plato(T + p * S, p % 4 ? .17 : .1);
      if (c % 2) [13, 14.5, 15, 15.5].forEach(p => I.plato(T + p * S, .1));
      I.metal(T, ac, .24, .075); I.metal(T + 6 * S, ac, .4, .065);
      if (c > 3) I.colchon(T, ac.map(n => n + 12), 16 * S, .03);
      MELODIA[c % 4].forEach(([p, n, l]) => I.metal(T + p * S, c > 3 ? [n, n + 12] : [n], l * S * .85, c > 3 ? .1 : .13));
      if (c === 3 || c === 7) I.subida(T + 8 * S, 8 * S);
    }
    I.golpe(t + 16, 1.1); I.plato(t + 16, .3, 1.8); I.metal(t + 16, [38, 50, 57, 62, 65, 74], 1.1, .09);
  }
  let audioCtx = null;
  // Hay que llamarla dentro del toque: si no, el móvil no deja sonar nada.
  function musicaPresentacion() {
    const AC = window.AudioContext || window.webkitAudioContext;
    const nada = { intro() {}, tema() {}, parar() {} };
    if (!AC) return nada;
    try { audioCtx = audioCtx || new AC(); audioCtx.resume().catch(() => {}); } catch (e) { return nada; }
    const c = audioCtx;
    let g = null, t0 = 0, parado = false;
    const fuera = (s) => { if (!g) return; const v = g; g = null; v.gain.cancelScheduledValues(c.currentTime); v.gain.setValueAtTime(v.gain.value, c.currentTime); v.gain.linearRampToValueAtTime(0, c.currentTime + s); setTimeout(() => v.disconnect(), s * 1000 + 80); };
    const abre = () => { g = c.createGain(); g.gain.value = .5; g.connect(c.destination); return instrumentos(c, g); };
    const primero = abre();
    const visible = () => { if (document.hidden) c.suspend().catch(() => {}); else if (!parado) c.resume().catch(() => {}); };
    document.addEventListener("visibilitychange", visible);
    return {
      intro() { const I = primero; t0 = c.currentTime + .03; tocaIntro(I, t0); tocaTema(I, t0 + ENTRADA); },
      // Al saltarse la animación, directo al tema (si no estaba ya sonando)
      tema() { if (t0 && c.currentTime - t0 >= ENTRADA) return; fuera(.06); const I = abre(); t0 = c.currentTime + .03 - ENTRADA; tocaTema(I, t0 + ENTRADA); },
      parar() { parado = true; document.removeEventListener("visibilitychange", visible); fuera(.9); }
    };
  }

  let cerrarPresentacion = () => {};
  function presentarJugador(p, rt, { verFicha } = {}) {
    cerrarPresentacion();
    const tier = rt ? rt.tier : "bronze", FIN = 6;
    const panel = (l) => `
      <div class="wk-panel ${l}"><div class="wk-pantalla">
        <div class="wk-dato d2">${bandera(p)}</div>
        <div class="wk-dato d3"><b>${esc(posAbbr(p))}</b></div>
        <div class="wk-dato d4"><b>${rt ? rt.ovr : "--"}</b></div>
      </div></div>`;
    const ov = el(`
      <div class="wk tier-${tier}" role="dialog" aria-label="${esc(p.name)}">
        <div class="wk-sala">
          <canvas class="wk-fondo"></canvas>
          <div class="wk-beams">${[-38, -20, 20, 38].map((a, i) => `<i style="--a:${a}deg;--k:${i};--x:${[18, 38, 62, 82][i]}%"></i>`).join("")}</div>
          <div class="wk-led"><span>${"CHAVALITROS ★ ".repeat(12)}</span></div>
        </div>
        <div class="wk-noche"></div>
        <div class="wk-halo"></div>
        <canvas class="wk-fx"></canvas>
        ${panel("izq")}${panel("der")}
        <div class="wk-cardbox"><div class="wk-card">
          <div class="wk-front">${playerCard(p, rt, { big: true })}</div>
          <div class="wk-back"><img src="${fondoCarta(tier)}" alt="" draggable="false"></div>
        </div></div>
        <div class="wk-smoke"><i></i><i></i><i></i><i></i></div>
        <canvas class="wk-fx2"></canvas>
        <div class="wk-flash"></div>
      </div>`);
    const timers = [], musica = musicaPresentacion();
    let fx = null, fase = 0;
    const repintar = () => pintarPabellon(ov).catch(() => {});
    const onKey = (e) => { if (e.key === "Escape") cerrarPresentacion(); else if (e.key === "Enter") { e.preventDefault(); toque(); } };
    cerrarPresentacion = () => {
      timers.forEach(clearTimeout);
      musica.parar();
      if (fx) fx.parar();
      window.removeEventListener("resize", repintar);
      document.removeEventListener("keydown", onKey);
      document.body.classList.remove("wk-open");
      ov.remove();
      cerrarPresentacion = () => {};
    };
    const pasar = (n) => {
      fase = n; ov.dataset.fase = n;
      if (fx && n === 2) fx.bengalas(1.9);
      if (fx && n === 4) fx.fuego(0.9);
      if (fx && n === 5) timers.push(setTimeout(() => { fx.fuego(1.7); fx.bengalas(3.2); fx.confeti(150); }, 820));
      if (n === FIN) initCardTilt(ov);
    };
    const saltar = () => {
      timers.forEach(clearTimeout);
      ov.classList.add("directo");
      musica.tema();
      if (fx) { fx.fuego(0.8); fx.bengalas(1.6); if (fase < 5) fx.confeti(110); }
      pasar(FIN);
    };
    // Un toque en cualquier sitio: a mitad de animación la adelanta; con la
    // carta ya descubierta, lleva a sus estadísticas.
    const toque = () => {
      if (fase < FIN) { saltar(); return; }
      cerrarPresentacion();
      if (verFicha) verFicha();
    };
    ov.addEventListener("click", toque);
    document.addEventListener("keydown", onKey);
    document.body.classList.add("wk-open");
    document.body.appendChild(ov);
    const pintado = repintar();
    window.addEventListener("resize", repintar);
    if (window.matchMedia && matchMedia("(prefers-reduced-motion: reduce)").matches) { saltar(); return; }
    fx = efectosPabellon(ov);
    // 1 se encienden las luces · 2 bandera · 3 posición · 4 valoración · 5 la carta se descubre · 6 fin
    // Antes de empezar se deja pintado el pabellón, para que no dé tirones al arrancar.
    const arrancar = () => {
      if (fase || !ov.isConnected) return;
      musica.intro();
      pasar(1);
      [[2, 1000], [3, 2100], [4, 3100], [5, 4200], [6, 5900]].forEach(([n, ms]) => timers.push(setTimeout(() => pasar(n), ms)));
    };
    timers.push(setTimeout(arrancar, 900));
    pintado.then(() => requestAnimationFrame(() => requestAnimationFrame(arrancar)));
  }

  /* ---------- Vista: Plantilla en cartas ---------- */
  let rosterMode = (() => { try { return localStorage.getItem("bs_roster_mode") || "cards"; } catch (e) { return "cards"; } })();
  route("/roster", (view) => {
    view.appendChild(el(`
      <div class="pagehead">
        <div>
          <h1>Plantilla</h1>
          <div class="sub">${DB.players.length} jugador${DB.players.length === 1 ? "" : "es"}</div>
        </div>
        <button class="iconbtn" id="add-player-btn"><svg viewBox="0 0 24 24">${ICONS.plus}</svg></button>
      </div>
    `));
    view.querySelector("#add-player-btn").addEventListener("click", () => requireAdmin(() => openPlayerForm()));

    if (DB.players.length === 0) {
      view.appendChild(el(emptyState(ICONS.team, "Sin jugadores", "Añade a los jugadores de tu equipo para empezar.")));
      return;
    }
    const toggle = el(`<div class="pill-toggle fill" style="margin-bottom:14px"></div>`);
    [["cards", "Cartas"], ["list", "Lista"]].forEach(([k, label]) => {
      const b = el(`<button type="button" class="${rosterMode === k ? "active" : ""}">${label}</button>`);
      b.addEventListener("click", () => { rosterMode = k; try { localStorage.setItem("bs_roster_mode", k); } catch (e) {} render(); });
      toggle.appendChild(b);
    });
    view.appendChild(toggle);

    const ratings = computeRatings();
    const sorted = [...DB.players].sort((a, b) => {
      const ra = ratings[a.id], rb = ratings[b.id];
      if (rosterMode === "cards") return (rb ? rb.ovr : -1) - (ra ? ra.ovr : -1) || (a.number ?? 999) - (b.number ?? 999);
      return (a.number ?? 999) - (b.number ?? 999);
    });
    if (rosterMode === "cards") {
      const grid = el(`<div class="card-grid"></div>`);
      sorted.forEach((p, i) => {
        const w = el(playerCard(p, ratings[p.id]));
        w.style.setProperty("--d", (i * 60) + "ms");
        w.addEventListener("click", () => {
          // La presentación solo sale sola la primera vez; después, directo a su
          // ficha (y allí se repite tocando la carta).
          if (presentados.has(p.id)) { go("/player/" + p.id); return; }
          presentados.add(p.id);
          try { localStorage.setItem("bs_presentados", JSON.stringify([...presentados])); } catch (e) {}
          presentarJugador(p, ratings[p.id], { verFicha: () => go("/player/" + p.id) });
        });
        grid.appendChild(w);
      });
      view.appendChild(grid);
      initCardTilt(grid);
      view.appendChild(el(`<p class="hint" style="text-align:center;margin-top:14px">La valoración se calcula con las estadísticas apuntadas en la app, comparando a los jugadores de la plantilla entre sí.</p>`));
    } else {
      const card = el(`<div class="card"></div>`);
      sorted.forEach(p => {
        const rt = ratings[p.id];
        card.appendChild(el(`
          <a class="roster-item" href="#/player/${p.id}">
            <div class="ri-av">${caraAvatar(p)}</div>
            <div class="info">
              <div class="nm">${esc(p.name)} <small class="ri-num">#${esc(p.number ?? "-")}</small></div>
              <div class="pos">${esc(p.position || "Jugador")}</div>
            </div>
            ${rt ? `<div class="ri-ovr tier-${rt.tier}">${rt.ovr}</div>` : ""}
            <div class="go"><svg viewBox="0 0 24 24">${ICONS.chevron}</svg></div>
          </a>`));
      });
      view.appendChild(card);
    }
  });

  // "MORATALAZ P3c/ VALDEBERNARDO, 2 28030, Madrid" -> pista y calle en dos líneas
  function formatCampo(campo) {
    if (!campo) return "";
    // La "c" de "P2c" significa "calle": la pista es P2 y la calle es Valdebernardo.
    const [pistaRaw, ...resto] = campo.split("/");
    const pista = pistaRaw.trim().replace(/(P\d+)c\b/i, "$1");
    const calle = resto.join("/")
      .replace(/,?\s*\d{5}.*$/, "")
      .replace(/,?\s*Madrid\s*$/i, "")
      .trim();
    return calle ? `${esc(pista)}<br>${esc("Calle " + calle)}` : esc(pista);
  }

  // Marcador de dos filas (tarjetas de partido y cabecera de un partido acabado)
  function marcador(g, fecha) {
    const us = teamScore(g), hay = g.oppScore !== null && g.oppScore !== undefined, them = g.oppScore;
    const live = g.status === "live";
    const res = live ? `<span class="badge badge-live">En vivo</span>` : !hay ? "" : us > them ? `<span class="mk-res w">Victoria</span>` : us < them ? `<span class="mk-res l">Derrota</span>` : `<span class="mk-res">Empate</span>`;
    return `
      <div class="mk-top"><span>${fecha}</span>${res}</div>
      <div class="mk-row nos ${live || !hay || us >= them ? "gana" : ""}"><span>${esc(DB.team.name)}</span><b>${us}</b></div>
      <div class="mk-row ${!live && hay && them >= us ? "gana" : ""}"><span>${esc(g.opponent || "Rival")}</span><b>${hay ? them : "–"}</b></div>`;
  }

  // Los partidos van por la fecha en que se jugaron, no por cuándo se apuntaron
  const cuandoJugado = (g) => (g.date ? new Date(g.date).getTime() : 0) || g.createdAt || 0;
  const porFecha = (a, b) => cuandoJugado(a) - cuandoJugado(b) || (a.createdAt || 0) - (b.createdAt || 0);

  function gameCard(g) {
    const us = teamScore(g);
    const hasRivalScore = g.oppScore !== null && g.oppScore !== undefined;
    const them = g.oppScore || 0;
    const d = g.date ? new Date(g.date) : new Date(g.createdAt);
    const dateStr = d.toLocaleDateString("es-ES", { day: "2-digit", month: "short" });
    const isLive = g.status === "live";
    const isWin = !isLive && hasRivalScore && us > them;
    const isLose = !isLive && hasRivalScore && us < them;
    if (!isLive && hasRivalScore) {
      const larga = d.toLocaleDateString("es-ES", { weekday: "long", day: "numeric", month: "long" });
      return el(`
        <a class="partido ${isWin ? "w" : isLose ? "l" : ""}" href="#/game/${g.id}">
          <span class="pt-res" aria-label="${isWin ? "Victoria" : isLose ? "Derrota" : "Empate"}">${isWin ? "V" : isLose ? "D" : "E"}</span>
          <span class="pt-t"><b>${esc(g.opponent || "Rival")}</b><small>${larga}</small></span>
          <span class="pt-m"><b>${us}</b><i>-</i><span>${them}</span></span>
        </a>`);
    }
    const card = el(`
      <a class="game-card ${isLive ? "is-live" : isWin ? "is-win" : isLose ? "is-lose" : ""}" href="#/game/${g.id}">
        ${marcador(g, dateStr)}
      </a>
    `);
    return card;
  }

  function openNewGameSheet() {
    if (activePlayers().length === 0) {
      confirmDialog(
        "Añade jugadores primero",
        "Necesitas al menos un jugador en la plantilla para poder registrar un partido.",
        "Ir a plantilla",
        () => go("/roster")
      );
      return;
    }
    openSheet(`
      <h3 class="modal-title">Nuevo partido</h3>
      <div class="field">
        <label>Rival</label>
        <input type="text" id="ng-opponent" placeholder="Nombre del equipo rival" autocomplete="off">
      </div>
      <div class="field">
        <label>Fecha</label>
        <input type="date" id="ng-date">
      </div>
      <button class="btn btn-primary btn-block" id="ng-create">Empezar partido</button>
    `, {
      onMount(root) {
        const dateInput = root.querySelector("#ng-date");
        dateInput.value = new Date().toISOString().slice(0, 10);
        root.querySelector("#ng-opponent").focus();
        root.querySelector("#ng-create").addEventListener("click", () => {
          const opponent = root.querySelector("#ng-opponent").value.trim();
          const game = {
            id: uid(),
            opponent: opponent || "Rival",
            date: dateInput.value || new Date().toISOString().slice(0, 10),
            status: "live",
            oppScore: null,
            events: [],
            rosterIds: [],
            createdAt: Date.now(),
          };
          DB.games.push(game);
          saveDB();
          closeModal();
          go("/game/" + game.id);
          // Preguntamos de inmediato quién juega hoy, así no hay que
          // buscar el botón después con el partido ya empezado.
          setTimeout(() => openRosterPicker(game), 260);
        });
      }
    });
  }

  /* ---------------------------------------------------------
     VIEW: Live game
     --------------------------------------------------------- */
  let liveSelectedPlayer = {}; // gameId -> playerId

  route("/game/:id", (view, params) => {
    const game = getGame(params.id);
    if (!game) { view.appendChild(el(emptyState(ICONS.ball, "Partido no encontrado", ""))); return; }
    renderLiveGame(view, game);
  });

  let liveStickyObserver = null;
  function renderLiveGame(view, game) {
    const us = teamScore(game);
    const them = game.oppScore || 0;
    const isFinal = game.status === "final";
    // El fondo deja de animarse en cuanto se entra a un partido en vivo
    // (no hace falta esperar a tocar un jugador): esta pantalla se usa a
    // toques rápidos y sin parar, y el balón botando de fondo distrae.
    if (!isFinal) document.body.classList.add("statpad-open");

    // Cabecera mínima: el nombre del rival y el marcador ya se ven en la
    // barra fija de abajo, así que aquí no los repetimos — solo lo
    // imprescindible para volver atrás o abrir el menú del partido.
    const gameHead = el(`
      <div class="pagehead" style="margin-bottom:14px">
        <div class="pagehead-left">
          <button class="iconbtn iconbtn-sm" id="back-btn"><svg viewBox="0 0 24 24">${ICONS.back}</svg></button>
          <h1 style="font-size:26px">${isFinal ? "Partido" : esc(DB.team.name)}</h1>
        </div>
        <button class="iconbtn iconbtn-sm" id="game-menu-btn"><svg viewBox="0 0 24 24"><circle cx="5" cy="12" r="1.6"/><circle cx="12" cy="12" r="1.6"/><circle cx="19" cy="12" r="1.6"/></svg></button>
      </div>
    `);
    view.appendChild(gameHead);
    gameHead.querySelector("#back-btn").addEventListener("click", () => goBack("/"));

    // Cabecera fija (puntos + selector de jugador): se queda pegada
    // arriba al hacer scroll para que nunca haga falta buscarla. No
    // mostramos el marcador del rival durante el partido — solo importa
    // al finalizar, y ahí se puede añadir si se quiere. Sin periodos:
    // "Finalizar partido" es un botón directo, de un solo toque.
    const sticky = el(`
      <div class="live-sticky ${isFinal ? "final" : ""}">
        ${isFinal ? `<div class="final-board ${game.oppScore == null ? "" : us > game.oppScore ? "is-win" : us < game.oppScore ? "is-lose" : ""}">${marcador(game, game.date ? new Date(game.date).toLocaleDateString("es-ES", { day: "numeric", month: "long" }) : "Final")}</div>` : `<div class="mini-score">
          <span class="mini-us tabular">${us}</span>
          <span class="mini-us-label">PTS</span>
          <span class="mini-vs">vs ${esc(game.opponent)}</span>
          <button type="button" class="mini-finish-btn" id="finish-game-btn">Finalizar partido</button>
        </div>`}
        <div class="roster-row" ${isFinal ? "hidden" : ""}>
          <span class="hint" id="roster-count"></span>
          ${!isFinal ? `<button type="button" class="roster-edit-btn" id="roster-edit-btn"><svg viewBox="0 0 24 24">${ICONS.team}</svg>Convocatoria</button>` : ""}
        </div>
        <div class="player-strip" id="player-strip" ${isFinal ? "hidden" : ""}></div>
      </div>
    `);
    // Un centinela justo encima: mientras se ve, la cabecera está en su
    // sitio (transparente); en cuanto sale por arriba, está pegada y tapa
    // contenido, así que pasa a tener fondo sólido (.stuck).
    const sentinel = el(`<div class="live-sentinel"></div>`);
    view.appendChild(sentinel);
    view.appendChild(sticky);
    if (liveStickyObserver) liveStickyObserver.disconnect();
    if ("IntersectionObserver" in window) {
      liveStickyObserver = new IntersectionObserver(([entry]) => {
        sticky.classList.toggle("stuck", !entry.isIntersecting && entry.boundingClientRect.top < 0);
      });
      liveStickyObserver.observe(sentinel);
    } else {
      sticky.classList.add("stuck");
    }

    if (!isFinal) {
      sticky.querySelector("#finish-game-btn").addEventListener("click", () => requireAdmin(() => openFinishGameSheet(game)));
    }

    // Convocatoria: si el partido ya tiene jugadores seleccionados, se
    // muestran solo esos (de un vistazo, sin scroll lateral). Si todavía
    // no se ha elegido a nadie, se muestra la plantilla completa como
    // valor por defecto para no bloquear el registro de estadísticas.
    const allPlayers = activePlayers();
    const roster = (game.rosterIds && game.rosterIds.length)
      ? allPlayers.filter(p => game.rosterIds.includes(p.id))
      : allPlayers;

    sticky.querySelector("#roster-count").textContent =
      game.rosterIds && game.rosterIds.length ? `${roster.length} convocados` : "Sin convocatoria (se ven todos)";

    const strip = sticky.querySelector("#player-strip");
    const selected = liveSelectedPlayer[game.id];
    roster.forEach(p => {
      const s = aggregate(playerEventsInGame(game, p.id));
      const chip = el(`
        <div class="player-chip ${selected === p.id ? "active" : ""}" data-pid="${p.id}">
          <div class="num">${esc(p.number ?? "")}</div>
          <div class="nm">${esc(shortName(p.name))}</div>
          <div class="pts">${s.pts} pts</div>
        </div>
      `);
      chip.addEventListener("click", () => {
        liveSelectedPlayer[game.id] = p.id;
        renderView();
      });
      strip.appendChild(chip);
    });

    if (!isFinal) {
      sticky.querySelector("#roster-edit-btn").addEventListener("click", () => requireAdmin(() => openRosterPicker(game)));
    }

    const selectedPlayer = selected && roster.some(p => p.id === selected) ? getPlayer(selected) : null;

    if (allPlayers.length === 0) {
      view.appendChild(el(`<p class="hint" style="margin-top:14px">Añade jugadores en la Plantilla para poder registrar estadísticas.</p>`));
    } else if (roster.length === 0) {
      view.appendChild(el(`<p class="hint" style="margin-top:14px">No hay jugadores convocados. Toca "Convocatoria" para elegir quién juega.</p>`));
    } else if (isFinal) {
      // El resumen completo siempre va primero (aunque haya un jugador
      // seleccionado de cuando el partido estaba en juego), y si además
      // hay alguien seleccionado se ve su detalle jugada a jugada debajo.
      renderGameSummary(view, game, roster);
      if (selectedPlayer) {
        view.appendChild(el(`<div class="section-title">Detalle: ${esc(selectedPlayer.name)}</div>`));
        renderReadOnlyPlayerStats(view, game, selectedPlayer, isUnlocked() ? "" : "Partido finalizado.");
      }
    } else if (selectedPlayer && isUnlocked()) {
      renderStatPad(view, game, selectedPlayer);
    } else if (selectedPlayer) {
      renderReadOnlyPlayerStats(view, game, selectedPlayer, "Modo solo lectura. Desbloquea el modo administrador para registrar estadísticas.");
    } else {
      view.appendChild(el(`<p class="hint" style="margin-top:14px">Toca un jugador arriba para empezar a anotar.</p>`));
    }

    view.querySelector("#game-menu-btn").addEventListener("click", () => requireAdmin(() => openGameMenu(game)));

    function renderView() { location.hash = location.hash; render(); }
  }

  // Sheet a pantalla completa para elegir qué jugadores están convocados
  // a este partido. Cada fila se marca/desmarca al tocarla — sin botón
  // de confirmar al final, así nunca hay que hacer scroll para guardar.
  function openRosterPicker(game) {
    const allPlayers = [...activePlayers()].sort((a, b) => (a.number ?? 999) - (b.number ?? 999));
    if (!game.rosterIds) game.rosterIds = [];

    openSheet(`
      <div class="picker-head">
        <h3 class="modal-title" style="margin-bottom:0">¿Quién juega hoy?</h3>
      </div>
      <div class="picker-list" id="rp-list"></div>
      <div class="picker-footer">
        <button type="button" class="btn btn-primary btn-block" id="rp-confirm">Confirmar convocatoria</button>
      </div>
    `, {
      cls: "tall",
      onClose() { location.hash = location.hash; render(); },
      onMount(root) {
        const list = root.querySelector("#rp-list");
        const confirmBtn = root.querySelector("#rp-confirm");
        function updateConfirmLabel() {
          const n = game.rosterIds.length;
          confirmBtn.textContent = n > 0 ? `Confirmar convocatoria (${n})` : "Confirmar convocatoria";
        }
        function renderRows() {
          list.innerHTML = "";
          allPlayers.forEach(p => {
            const checked = game.rosterIds.includes(p.id);
            const row = el(`
              <div class="picker-row ${checked ? "checked" : ""}" data-pid="${p.id}">
                <div class="num">${esc(p.number ?? "")}</div>
                <div class="info"><div class="nm">${esc(p.name)}</div><div class="pos">${esc(p.position || "")}</div></div>
                <div class="check">${checked ? `<svg viewBox="0 0 24 24">${ICONS.check}</svg>` : ""}</div>
              </div>
            `);
            row.addEventListener("click", () => {
              const idx = game.rosterIds.indexOf(p.id);
              if (idx >= 0) game.rosterIds.splice(idx, 1); else game.rosterIds.push(p.id);
              saveDB();
              renderRows();
              updateConfirmLabel();
            });
            list.appendChild(row);
          });
        }
        renderRows();
        updateConfirmLabel();
        confirmBtn.addEventListener("click", () => {
          closeModal();
          location.hash = location.hash; render();
        });
      }
    });
  }

  // Sheet sencilla para cerrar el partido: un único botón grande, con
  // el resultado del rival como campo opcional (no lo llevamos durante
  // el partido, solo interesa el resultado final si se quiere guardar).
  function openFinishGameSheet(game) {
    openSheet(`
      <h3 class="modal-title">Finalizar partido</h3>
      <p class="hint" style="margin-bottom:14px">Vuestros puntos: <b class="tabular" style="color:var(--text-primary)">${teamScore(game)}</b></p>
      <div class="field">
        <label>Puntos del rival (opcional)</label>
        <input type="number" id="fg-opp" min="0" placeholder="Déjalo en blanco si no lo apuntas">
      </div>
      <button class="btn btn-primary btn-block" id="fg-confirm">Finalizar partido</button>
    `, {
      onMount(root) {
        root.querySelector("#fg-opp").focus();
        root.querySelector("#fg-confirm").addEventListener("click", () => {
          const v = root.querySelector("#fg-opp").value;
          game.oppScore = v === "" ? null : Math.max(0, parseInt(v, 10) || 0);
          game.status = "final";
          delete liveSelectedPlayer[game.id]; // al finalizar, la vista pasa a ser la tabla
          saveDB();
          closeModal();
          location.hash = location.hash; render();
          toast("Partido finalizado");
        });
      }
    });
  }

  // Resumen del partido finalizado: estadísticas completas de cada
  // convocado que llegó a jugar, para verlo todo de un vistazo.
  // Resumen del partido finalizado: tabla con todos los convocados que
  // llegaron a jugar. Al tocar una fila se ve su detalle en grande debajo;
  // al volver a tocarla se cierra.
  function renderGameSummary(view, game, roster) {
    const rows = roster
      .map(p => ({ player: p, s: aggregate(playerEventsInGame(game, p.id)) }))
      .filter(r => r.s.pts + r.s.reb + r.s.ast + r.s.stl + r.s.blk + r.s.tov + r.s.foul + r.s.fouled + r.s.fga + r.s.fta > 0 || gamePM(game, r.player.id) !== null);

    view.appendChild(el(`<div class="section-title">Resumen del partido</div>`));

    if (rows.length === 0) {
      view.appendChild(el(`<p class="hint" style="margin-top:2px">No se registraron estadísticas en este partido.</p>`));
      return;
    }

    rows.sort((a, b) => valoracion(b.s) - valoracion(a.s));
    const sum = (k) => rows.reduce((a, r) => a + r.s[k], 0);
    const sumMin = rows.reduce((a, r) => a + (gameMin(game, r.player.id) || 0), 0);
    const teamS = aggregate(rows.flatMap(r => playerEventsInGame(game, r.player.id)));
    const selectedId = liveSelectedPlayer[game.id];

    const table = el(`
      <div class="table-wrap">
      <table class="stats-table">
        <thead>
          <tr>
            <th>Jugador</th><th>MIN</th><th>VAL</th><th>+/-</th><th>PTS</th><th>REB</th><th>AST</th><th>ROB</th><th>TAP</th><th>PÉR</th><th>FAL</th><th>FR</th><th>TC</th><th>T2</th><th>T3</th><th>TL</th>
          </tr>
        </thead>
        <tbody>
          ${rows.map(r => `
            <tr data-pid="${r.player.id}" class="${selectedId === r.player.id ? "selected" : ""}">
              <td>${esc(shortName(r.player.name))}</td>
              <td>${fmtMinSec(gameMin(game, r.player.id))}</td>
              <td class="${valoracion(r.s) < 0 ? "neg" : ""}">${valoracion(r.s)}</td>
              <td>${fmtSigned(gamePM(game, r.player.id))}</td>
              <td>${r.s.pts}</td>
              <td>${r.s.reb}</td>
              <td>${r.s.ast}</td>
              <td>${r.s.stl}</td>
              <td>${r.s.blk}</td>
              <td>${r.s.tov}</td>
              <td>${r.s.foul}${r.s.foul >= FOUL_LIMIT ? " ⚠" : ""}</td>
              <td>${r.s.fouled}</td>
              <td class="pct">${shootCell(r.s.fgm, r.s.fga)}</td>
              <td class="pct">${shootCell(r.s.p2m, r.s.p2a)}</td>
              <td class="pct">${shootCell(r.s.p3m, r.s.p3a)}</td>
              <td class="pct">${shootCell(r.s.ftm, r.s.fta)}</td>
            </tr>
          `).join("")}
          <tr class="totals-row">
            <td>Equipo</td>
            <td>${sumMin ? fmtMinSec(sumMin) : ""}</td>
            <td></td>
            <td></td>
            <td>${sum("pts")}</td>
            <td>${sum("reb")}</td>
            <td>${sum("ast")}</td>
            <td>${sum("stl")}</td>
            <td>${sum("blk")}</td>
            <td>${sum("tov")}</td>
            <td>${sum("foul")}</td>
            <td>${sum("fouled")}</td>
            <td class="pct">${shootCell(teamS.fgm, teamS.fga)}</td>
            <td class="pct">${shootCell(teamS.p2m, teamS.p2a)}</td>
            <td class="pct">${shootCell(teamS.p3m, teamS.p3a)}</td>
            <td class="pct">${shootCell(teamS.ftm, teamS.fta)}</td>
          </tr>
        </tbody>
      </table>
      </div>
    `);
    table.querySelectorAll("tbody tr[data-pid]").forEach(tr => {
      tr.addEventListener("click", () => {
        const pid = tr.dataset.pid;
        liveSelectedPlayer[game.id] = liveSelectedPlayer[game.id] === pid ? null : pid;
        location.hash = location.hash; render();
      });
    });
    view.appendChild(table);
    applyTableSort(table, "summary");
    view.appendChild(el(`<p class="hint" style="margin-top:10px">VAL =puntos + rebotes + asistencias + robos + tapones + faltas recibidas − tiros fallados − pérdidas − faltas cometidas.</p>`));
  }

  function shortName(name) {
    if (!name) return "";
    const parts = name.trim().split(/\s+/);
    if (parts.length === 1) return parts[0];
    return parts[0] + " " + parts[1][0] + ".";
  }

  function renderStatPad(view, game, player) {
    const events = playerEventsInGame(game, player.id);
    const s = aggregate(events);

    const head = el(`
      <div class="statpad-head">
        <div class="num">${esc(player.number ?? "")}</div>
        <div style="flex:1;min-width:0">
          <div class="name">${esc(player.name)}</div>
          <div class="line">${s.pts} PTS · ${s.reb} REB · ${s.ast} AST · ${pctStr(s.fgm, s.fga)} TC · VAL ${valoracion(s)}</div>
        </div>
        <div class="statpad-meta">
          <label class="pm-box" id="min-box">
            <span>MIN</span>
            <input type="text" inputmode="numeric" id="min-input" placeholder="mm:ss" value="${gameMin(game, player.id) !== null ? fmtMinSec(gameMin(game, player.id)) : ""}">
          </label>
          <label class="pm-box">
            <span>+/-</span>
            <input type="number" inputmode="numeric" id="pm-input" placeholder="—" value="${gamePM(game, player.id) ?? ""}">
          </label>
        </div>
      </div>
    `);
    view.appendChild(head);
    head.querySelector("#pm-input").addEventListener("change", (e) => {
      const v = e.target.value.trim();
      game.pm = game.pm || {};
      if (v === "") delete game.pm[player.id];
      else game.pm[player.id] = Math.max(-60, Math.min(60, parseInt(v, 10) || 0));
      saveDB();
      location.hash = location.hash; render();
    });
    head.querySelector("#min-input").addEventListener("change", (e) => {
      const parsed = parseMinInput(e.target.value);
      game.min = game.min || {};
      if (parsed === null) delete game.min[player.id];
      else game.min[player.id] = parsed;
      saveDB();
      location.hash = location.hash; render();
    });

    const pad = el(`<div></div>`);

    // Tiro: botones grandes, agrupados por tipo (acierto/fallo en la misma fila).
    const shotGroup = el(`<div class="statgroup"><div class="statgroup-label">Tiro</div><div class="statgrid statgrid-2" id="shot-grid"></div></div>`);
    SHOT_TYPES.forEach(st => {
      const made = st.key === "ft" ? s.ftm : st.key === "p2" ? s.p2m : s.p3m;
      const att = st.key === "ft" ? s.fta : st.key === "p2" ? s.p2a : s.p3a;
      const bMade = el(`<button class="statbtn statbtn-lg made" data-type="${st.key}" data-made="1"><span class="lbl">${st.label} ✓</span><span class="cnt">${made}/${att}</span></button>`);
      const bMiss = el(`<button class="statbtn statbtn-lg miss" data-type="${st.key}" data-made="0"><span class="lbl">${st.label} ✗</span><span class="cnt">&nbsp;</span></button>`);
      shotGroup.querySelector("#shot-grid").appendChild(bMade);
      shotGroup.querySelector("#shot-grid").appendChild(bMiss);
    });
    pad.appendChild(shotGroup);

    // Otras estadísticas: 2 columnas, botones grandes (fáciles de acertar sin mirar).
    const simpleGroup = el(`<div class="statgroup"><div class="statgroup-label">Otras estadísticas</div><div class="statgrid" id="simple-grid"></div></div>`);
    SIMPLE_TYPES.forEach(t => {
      const count = s[t.key] !== undefined ? s[t.key] : events.filter(e => e.type === t.key).length;
      const isFoul = t.key === "foul";
      const foulOut = isFoul && count >= FOUL_LIMIT;
      const b = el(`<button class="statbtn statbtn-lg ${foulOut ? "foul-out" : ""}" data-type="${t.key}"><span class="lbl">${t.label}${isFoul && foulOut ? " ⚠" : ""}</span><span class="cnt">${isFoul ? `${count}/${FOUL_LIMIT}` : count}</span></button>`);
      simpleGroup.querySelector("#simple-grid").appendChild(b);
    });
    pad.appendChild(simpleGroup);

    view.appendChild(pad);

    pad.querySelectorAll(".statbtn").forEach(btn => {
      btn.addEventListener("click", () => {
        const type = btn.dataset.type;
        if (type === "foul" && s.foul >= FOUL_LIMIT) {
          toast(`${player.name.split(" ")[0]} ya tiene ${FOUL_LIMIT} faltas`);
          if (navigator.vibrate) navigator.vibrate([10, 40, 10]);
          return;
        }
        const made = btn.dataset.made === undefined ? undefined : btn.dataset.made === "1";
        const ev = { id: uid(), playerId: player.id, type, made: made === undefined ? undefined : made, ts: Date.now() };
        game.events.push(ev);
        saveDB();
        if (type === "foul" && s.foul + 1 >= FOUL_LIMIT) {
          toast(`${player.name.split(" ")[0]} eliminado por faltas (${FOUL_LIMIT})`);
          if (navigator.vibrate) navigator.vibrate([10, 40, 10, 40, 10]);
        } else {
          toast(statAddedMsg(type, made));
          if (navigator.vibrate) navigator.vibrate(12);
        }
        location.hash = location.hash; render();
      });
    });

    // Registro del partido, colapsado por defecto para no distraer.
    renderEventLog(view, game, player.id, true);

    // Deshacer: botón flotante siempre a mano, sin tener que buscarlo.
    const lastEv = events[events.length - 1];
    if (lastEv) {
      const fab = el(`
        <button class="undo-fab" id="undo-last" title="Deshacer: ${esc(describeEvent(lastEv))}">
          <svg viewBox="0 0 24 24">${ICONS.undo}</svg>
        </button>
      `);
      fab.addEventListener("click", () => {
        const idx = game.events.findIndex(e => e.id === lastEv.id);
        if (idx >= 0) game.events.splice(idx, 1);
        saveDB();
        toast("Deshecho: " + describeEvent(lastEv));
        if (navigator.vibrate) navigator.vibrate(8);
        location.hash = location.hash; render();
      });
      view.appendChild(fab);
    }
  }

  function renderReadOnlyPlayerStats(view, game, player, reason) {
    const events = playerEventsInGame(game, player.id);
    const s = aggregate(events);

    view.appendChild(el(`
      <div class="statpad-head">
        <div class="num">${esc(player.number ?? "")}</div>
        <div>
          <div class="name">${esc(player.name)}</div>
          <div class="line">${s.pts} PTS · ${s.reb} REB · ${s.ast} AST · ${pctStr(s.fgm, s.fga)} TC</div>
        </div>
      </div>
    `));
    view.appendChild(el(`
      <div class="stat-tiles">
        ${statTile(s.pts, "PTS")}
        ${statTile(s.reb, "REB")}
        ${statTile(s.ast, "AST")}
        ${statTile(s.stl, "ROB")}
        ${statTile(s.blk, "TAP")}
        ${statTile(s.tov, "PÉR")}
        ${statTile(fmtMinSec(gameMin(game, player.id)), "MIN")}
        ${statTile(fmtSigned(gamePM(game, player.id)), "+/-")}
        ${statTile(valoracion(s), "VAL")}
      </div>
    `));
    view.appendChild(el(`
      <div class="pct-line">
        <span>TC <b>${pctStr(s.fgm, s.fga)}</b> <small>${s.fgm}/${s.fga}</small></span>
        <span>T2 <b>${pctStr(s.p2m, s.p2a)}</b> <small>${s.p2m}/${s.p2a}</small></span>
        <span>T3 <b>${pctStr(s.p3m, s.p3a)}</b> <small>${s.p3m}/${s.p3a}</small></span>
        <span>TL <b>${pctStr(s.ftm, s.fta)}</b> <small>${s.ftm}/${s.fta}</small></span>
      </div>
    `));
    if (reason) view.appendChild(el(`<p class="hint" style="margin:14px 2px">${esc(reason)}</p>`));
    renderEventLog(view, game, player.id, false);
  }

  function statAddedMsg(type, made) {
    if (type === "ft") return made ? "Tiro libre anotado (+1)" : "Tiro libre fallado";
    if (type === "p2") return made ? "Tiro de 2 anotado (+2)" : "Tiro de 2 fallado";
    if (type === "p3") return made ? "Triple anotado (+3)" : "Triple fallado";
    const t = SIMPLE_TYPES.find(x => x.key === type);
    return t ? t.label + " registrado" : "Registrado";
  }

  function describeEvent(ev) {
    if (ev.type === "ft" || ev.type === "p2" || ev.type === "p3") {
      const label = ev.type === "ft" ? "T. libre" : ev.type === "p2" ? "Tiro 2" : "Triple";
      return `${label} ${ev.made ? "anotado" : "fallado"}`;
    }
    const t = SIMPLE_TYPES.find(x => x.key === ev.type);
    return t ? t.label : ev.type;
  }

  let liveLogOpen = {}; // "gameId:playerId" -> bool, colapsado por defecto

  function renderEventLog(view, game, playerId, editable) {
    const events = playerEventsInGame(game, playerId).slice().reverse();
    if (!events.length) return;
    const logKey = game.id + ":" + playerId;
    const isOpen = !!liveLogOpen[logKey];
    const toggle = el(`
      <button type="button" class="log-toggle" id="log-toggle-${logKey.replace(/[^a-z0-9]/gi, "")}">
        <span>Registro del partido (${events.length})</span>
        <svg viewBox="0 0 24 24" class="${isOpen ? "open" : ""}">${ICONS.down}</svg>
      </button>
    `);
    view.appendChild(toggle);
    toggle.addEventListener("click", () => {
      liveLogOpen[logKey] = !isOpen;
      location.hash = location.hash; render();
    });
    if (!isOpen) return;
    const log = el(`<div class="card event-log"></div>`);
    events.forEach(ev => {
      const isShot = ev.type === "ft" || ev.type === "p2" || ev.type === "p3";
      const iconTxt = isShot ? (ev.made ? "✓" : "✗") : (SIMPLE_TYPES.find(t => t.key === ev.type)?.short || "?");
      const row = el(`
        <div class="event-item">
          <div class="ic" style="color:${isShot ? (ev.made ? "var(--good)" : "var(--critical)") : "var(--text-secondary)"}">${iconTxt}</div>
          <div class="tx"><b>${esc(describeEvent(ev))}</b></div>
          ${editable ? `<div class="del" data-evid="${ev.id}"><svg viewBox="0 0 24 24">${ICONS.trash}</svg></div>` : ""}
        </div>
      `);
      log.appendChild(row);
    });
    view.appendChild(log);
    if (editable) {
      log.querySelectorAll(".del").forEach(d => {
        d.addEventListener("click", () => {
          const id = d.dataset.evid;
          const idx = game.events.findIndex(e => e.id === id);
          if (idx >= 0) game.events.splice(idx, 1);
          saveDB();
          location.hash = location.hash; render();
        });
      });
    }
  }

  function openGameMenu(game) {
    const isFinal = game.status === "final";
    openSheet(`
      <h3 class="modal-title">vs ${esc(game.opponent)}</h3>
      <div class="field">
        <label>Rival</label>
        <input type="text" id="gm-opponent" value="${esc(game.opponent)}">
      </div>
      <div class="field">
        <label>Fecha</label>
        <input type="date" id="gm-date" value="${esc(game.date || "")}">
      </div>
      <div class="field">
        <label>Resultado del rival (opcional)</label>
        <input type="number" id="gm-oppscore" min="0" value="${game.oppScore ?? ""}" placeholder="Sin apuntar">
      </div>
      ${isFinal ? `<button class="btn btn-ghost btn-block" id="gm-reopen" style="margin-bottom:10px">Reabrir partido</button>` : ""}
      <button class="btn btn-danger btn-block" id="gm-delete">Eliminar partido</button>
    `, {
      onMount(root) {
        root.querySelector("#gm-opponent").addEventListener("change", (e) => { game.opponent = e.target.value.trim() || "Rival"; saveDB(); });
        root.querySelector("#gm-date").addEventListener("change", (e) => { game.date = e.target.value; saveDB(); });
        root.querySelector("#gm-oppscore").addEventListener("change", (e) => {
          const v = e.target.value;
          game.oppScore = v === "" ? null : Math.max(0, parseInt(v, 10) || 0);
          saveDB();
        });
        root.querySelector("#gm-reopen")?.addEventListener("click", () => {
          game.status = "live";
          saveDB();
          closeModal();
          location.hash = location.hash; render();
          toast("Partido reabierto");
        });
        root.querySelector("#gm-delete").addEventListener("click", () => {
          closeModal();
          confirmDialog("Eliminar partido", "Se perderán todas las estadísticas registradas en este partido. Esta acción no se puede deshacer.", "Eliminar", () => {
            DB.games = DB.games.filter(g => g.id !== game.id);
            saveDB();
            go("/");
            toast("Partido eliminado");
          }, true);
        });
      }
    });
  }

  /* ---------------------------------------------------------
     VIEW: Roster (plantilla)
     --------------------------------------------------------- */
  function openPlayerForm(existing) {
    openSheet(`
      <h3 class="modal-title">${existing ? "Editar jugador" : "Nuevo jugador"}</h3>
      <div class="field">
        <label>Nombre</label>
        <input type="text" id="pf-name" placeholder="Nombre y apellido" value="${existing ? esc(existing.name) : ""}" autocomplete="off">
      </div>
      <div class="field">
        <label>Dorsal</label>
        <input type="number" id="pf-number" placeholder="Nº" min="0" max="99" value="${existing && existing.number !== undefined ? existing.number : ""}">
      </div>
      <div class="field">
        <label>Posición</label>
        <select id="pf-position">
          ${["", "Base", "Escolta", "Alero", "Ala-pívot", "Pívot"].map(p => `<option value="${p}" ${existing && existing.position === p ? "selected" : ""}>${p || "Sin especificar"}</option>`).join("")}
        </select>
      </div>
      <button class="btn btn-primary btn-block" id="pf-save">${existing ? "Guardar cambios" : "Añadir jugador"}</button>
    `, {
      onMount(root) {
        root.querySelector("#pf-name").focus();
        root.querySelector("#pf-save").addEventListener("click", () => {
          const name = root.querySelector("#pf-name").value.trim();
          if (!name) { toast("Escribe un nombre"); return; }
          const number = root.querySelector("#pf-number").value;
          const position = root.querySelector("#pf-position").value;
          if (existing) {
            existing.name = name;
            existing.number = number === "" ? undefined : parseInt(number, 10);
            existing.position = position;
          } else {
            DB.players.push({ id: uid(), name, number: number === "" ? undefined : parseInt(number, 10), position, createdAt: Date.now() });
          }
          saveDB();
          closeModal();
          render();
          toast(existing ? "Jugador actualizado" : "Jugador añadido");
        });
      }
    });
  }

  route("/player/:id", (view, params) => {
    const player = getPlayer(params.id);
    if (!player) { view.appendChild(el(emptyState(ICONS.team, "Jugador no encontrado", ""))); return; }
    renderPlayerDetail(view, player);
  });

  function renderPlayerDetail(view, player) {
    const events = allPlayerEvents(player.id);
    const gp = gamesPlayedBy(player.id);
    const s = aggregate(events);

    const playerHead = el(`
      <div class="pagehead">
        <div class="pagehead-left">
          <button class="iconbtn" id="back-btn"><svg viewBox="0 0 24 24">${ICONS.back}</svg></button>
          <div>
            <div class="sub">#${esc(player.number ?? "-")} · ${esc(player.position || "Jugador")}</div>
            <h1>${esc(player.name)}</h1>
          </div>
        </div>
        <button class="iconbtn" id="edit-player-btn"><svg viewBox="0 0 24 24">${ICONS.edit}</svg></button>
      </div>
    `);
    view.appendChild(playerHead);
    playerHead.querySelector("#back-btn").addEventListener("click", () => goBack("/roster"));

    const ratings = computeRatings();
    const rt = ratings[player.id];
    const cardHero = el(`<div class="card-hero">${playerCard(player, rt, { big: true })}</div>`);
    view.appendChild(cardHero);
    initCardTilt(cardHero);
    cardHero.querySelector(".fcard-wrap").addEventListener("click", () => presentarJugador(player, rt));
    if (rt) view.appendChild(el(`<div class="card radar-card"><div class="attr-title">Atributos <small>comparado con el resto de la plantilla</small></div>${radarSVG(rt)}</div>`));

    const pmStats = seasonPMStats(player.id);
    const minAvg = seasonMinAvg(player.id);

    view.appendChild(el(`<div class="section-title">Temporada</div>`));
    const pj = `${gp} partido${gp === 1 ? "" : "s"}`;
    view.appendChild(panelStats([
      [fmtAvg(avg(s.pts, gp)), "Puntos", `${s.pts} en ${pj}`],
      [fmtAvg(avg(valoracion(s), gp)), "Valoración", "por partido"],
      [fmtMinSec(minAvg === null ? null : Math.round(minAvg)), "Minutos", "por partido"],
    ], [...filasStats(s, gp), ["Más/menos", pmStats.avg === null ? "—" : fmtSigned(Math.round(pmStats.avg * 10) / 10), fmtSigned(pmStats.total)]]));
    view.appendChild(el(`<div class="section-title">Tiro</div>`));
    view.appendChild(panelTiro(s));

    // Points per game trend (last games)
    const perGame = pointsPerGameSeries(player.id);
    if (perGame.length > 1) {
      view.appendChild(el(`<div class="section-title">Puntos por partido</div>`));
      view.appendChild(pointsTrendChart(perGame));
    }

    view.querySelector("#edit-player-btn").addEventListener("click", () => requireAdmin(() => openPlayerForm(player)));
  }

  // Panel de estadísticas: tres cifras grandes y, debajo, una lista con la
  // media por partido y el total de cada cosa.
  function filasStats(s, n) {
    return [["Rebotes", "reb"], ["Asistencias", "ast"], ["Robos", "stl"], ["Tapones", "blk"], ["Pérdidas", "tov"], ["Faltas cometidas", "foul"], ["Faltas recibidas", "fouled"]]
      .map(([t, k]) => [t, fmtAvg(avg(s[k], n)), s[k]]);
  }
  function panelStats(grandes, filas) {
    return el(`
      <div class="card panel-st">
        <div class="ps-top">${grandes.map(([v, k, sub]) => `<div><b>${v}</b><span>${k}</span><small>${sub}</small></div>`).join("")}</div>
        <table class="ps-tabla"><thead><tr><th></th><th>Por partido</th><th>Total</th></tr></thead>
        <tbody>${filas.map(([t, m, tot]) => `<tr><th scope="row">${t}</th><td>${m}</td><td>${tot}</td></tr>`).join("")}</tbody></table>
      </div>`);
  }
  function panelTiro(s) {
    return el(`<div class="card panel-tiro">${[["Tiros de campo", s.fgm, s.fga], ["De dos", s.p2m, s.p2a], ["Triples", s.p3m, s.p3a], ["Tiros libres", s.ftm, s.fta]].map(([t, m, n]) => `
      <div class="pt-fila"><span>${t}</span><small>${m} de ${n}</small><b>${pctStr(m, n)}</b><div class="pt-bar"><i style="width:${pct(m, n) || 0}%"></i></div></div>`).join("")}</div>`);
  }

  function statTile(value, label) {
    return `<div class="stat-tile"><div class="v tabular">${value}</div><div class="k">${esc(label)}</div></div>`;
  }

  function pointsPerGameSeries(playerId) {
    const games = DB.games
      .filter(g => g.events.some(e => e.playerId === playerId))
      .sort(porFecha);
    return games.map((g, i) => ({
      label: "P" + (i + 1),
      opponent: g.opponent,
      pts: aggregate(playerEventsInGame(g, playerId)).pts,
    }));
  }

  /* ---------------------------------------------------------
     Chart: simple line/area trend (points per game) — single series
     Follows dataviz spec: thin 2px line, sequential blue, markers,
     recessive grid, hover tooltip via title (lightweight).
     --------------------------------------------------------- */
  function pointsTrendChart(series) {
    const W = 600, H = 180, padL = 28, padR = 12, padT = 16, padB = 24;
    const max = Math.max(4, ...series.map(d => d.pts));
    const niceMax = Math.ceil(max / 5) * 5;
    const innerW = W - padL - padR, innerH = H - padT - padB;
    const stepX = series.length > 1 ? innerW / (series.length - 1) : 0;
    const x = (i) => padL + i * stepX;
    const y = (v) => padT + innerH - (v / niceMax) * innerH;

    const points = series.map((d, i) => `${x(i)},${y(d.pts)}`).join(" ");
    const areaPts = `${padL},${padT + innerH} ${points} ${x(series.length - 1)},${padT + innerH}`;

    const gridLines = [0, 0.5, 1].map(f => {
      const gy = padT + innerH * (1 - f);
      const val = Math.round(niceMax * f);
      return `<line x1="${padL}" y1="${gy}" x2="${W - padR}" y2="${gy}" stroke="var(--grid)" stroke-width="1"/>
              <text x="${padL - 6}" y="${gy + 3}" text-anchor="end" font-size="9" fill="var(--muted)">${val}</text>`;
    }).join("");

    const dots = series.map((d, i) => `<circle cx="${x(i)}" cy="${y(d.pts)}" r="3.5" fill="var(--line)" stroke="var(--surface)" stroke-width="1.5"><title>${esc(d.opponent)}: ${d.pts} pts</title></circle>`).join("");

    const labels = series.map((d, i) => {
      if (series.length > 10 && i % Math.ceil(series.length / 8) !== 0 && i !== series.length - 1) return "";
      return `<text x="${x(i)}" y="${H - 6}" text-anchor="middle" font-size="9" fill="var(--muted)">${i + 1}</text>`;
    }).join("");

    const wrap = el(`
      <div class="card chart-card">
        <div class="chart-title">Evolución de puntos anotados</div>
        <svg viewBox="0 0 ${W} ${H}" style="width:100%;height:auto;display:block;--grid:var(--gridline,#2c2c2a);--muted:var(--text-muted);--line:var(--sequential-400);--surface:var(--surface-1)">
          ${gridLines}
          <polygon points="${areaPts}" fill="var(--sequential-400)" opacity="0.12"/>
          <polyline points="${points}" fill="none" stroke="var(--sequential-400)" stroke-width="2" stroke-linejoin="round" stroke-linecap="round"/>
          ${dots}
          ${labels}
        </svg>
      </div>
    `);
    return wrap;
  }

  /* ---------------------------------------------------------
     VIEW: Season stats
     --------------------------------------------------------- */
  // Cada métrica define cómo calcular su valor medio por jugador (getValue)
  // y cómo formatearlo (fmt), para poder mezclar sumas simples (PTS, REB…)
  // con cálculos especiales (+/-, MIN en mm:ss, % de tiro).
  const STAT_METRICS = [
    { key: "pts", label: "Puntos", short: "PTS", caption: "Promedio de puntos por partido", getValue: r => avg(r.s.pts, r.gp), fmt: fmtAvg },
    { key: "reb", label: "Rebotes", short: "REB", caption: "Promedio de rebotes por partido", getValue: r => avg(r.s.reb, r.gp), fmt: fmtAvg },
    { key: "ast", label: "Asistencias", short: "AST", caption: "Promedio de asistencias por partido", getValue: r => avg(r.s.ast, r.gp), fmt: fmtAvg },
    { key: "stl", label: "Robos", short: "ROB", caption: "Promedio de robos por partido", getValue: r => avg(r.s.stl, r.gp), fmt: fmtAvg },
    { key: "blk", label: "Tapones", short: "TAP", caption: "Promedio de tapones por partido", getValue: r => avg(r.s.blk, r.gp), fmt: fmtAvg },
    { key: "tov", label: "Pérdidas", short: "PÉR", caption: "Promedio de pérdidas por partido", getValue: r => avg(r.s.tov, r.gp), fmt: fmtAvg },
    { key: "val", label: "Valoración", short: "VAL", caption: "Valoración media por partido", getValue: r => avg(valoracion(r.s), r.gp), fmt: fmtAvg },
    { key: "pm", label: "+/-", short: "+/-", caption: "+/- medio por partido", getValue: r => seasonPMStats(r.player.id, { finishedOnly: seasonFinishedOnly }).avg, fmt: v => fmtSigned(Math.round(v * 10) / 10) },
    { key: "min", label: "Minutos", short: "MIN", caption: "Minutos medios por partido", getValue: r => seasonMinAvg(r.player.id, { finishedOnly: seasonFinishedOnly }), fmt: v => fmtMinSec(Math.round(v)) },
    { key: "tcpct", label: "% de tiro", short: "TC%", caption: "Porcentaje de tiros de campo de la temporada", getValue: r => r.s.fga > 0 ? (r.s.fgm / r.s.fga) * 100 : null, fmt: v => Math.round(v) + "%" },
    { key: "t2pct", label: "% de tiro de 2", short: "T2%", caption: "Porcentaje de tiros de 2 de la temporada", getValue: r => r.s.p2a > 0 ? (r.s.p2m / r.s.p2a) * 100 : null, fmt: v => Math.round(v) + "%" },
    { key: "t3pct", label: "% de triples", short: "T3%", caption: "Porcentaje de triples de la temporada", getValue: r => r.s.p3a > 0 ? (r.s.p3m / r.s.p3a) * 100 : null, fmt: v => Math.round(v) + "%" },
    { key: "tlpct", label: "% de tiros libres", short: "TL%", caption: "Porcentaje de tiros libres de la temporada", getValue: r => r.s.fta > 0 ? (r.s.ftm / r.s.fta) * 100 : null, fmt: v => Math.round(v) + "%" },
  ];
  let seasonMetric = "pts";
  let seasonFinishedOnly = false;
  let seasonTab = "ranking";
  let pillRowScrollLeft = 0;
  // Cada render() reconstruye el DOM entero, así que sin esto el scroll
  // horizontal de la tabla completa se perdía (volvía a la izquierda) cada
  // vez que algo en la página disparaba un re-render, p.ej. al cambiar de
  // pestaña en el ranking de arriba.

  route("/season", (view) => {
    view.appendChild(el(`
      <div class="pagehead">
        <div>
          <h1>Estadísticas</h1>
          <div class="sub">${DB.games.length} partido${DB.games.length === 1 ? "" : "s"} · ${DB.games.filter(g=>g.status==='final').length} finalizados</div>
        </div>
      </div>
    `));

    if (DB.players.length === 0 || DB.games.length === 0) {
      view.appendChild(el(emptyState(
        ICONS.chart,
        "Todavía sin datos",
        "En cuanto registres estadísticas en un partido, aquí verás los totales y promedios de la temporada.",
        ""
      )));
      return;
    }

    const rows = activePlayers().map(p => {
      const events = allPlayerEvents(p.id, { finishedOnly: seasonFinishedOnly });
      const gp = gamesPlayedBy(p.id, { finishedOnly: seasonFinishedOnly });
      const s = aggregate(events);
      return { player: p, s, gp };
    }).filter(r => r.gp > 0);

    if (rows.length === 0) {
      view.appendChild(el(emptyState(ICONS.chart, "Sin partidos con datos", "Ajusta el filtro o registra estadísticas en un partido.", "")));
      return;
    }

    // Submenús: Ranking (por defecto), Tabla completa y Equipo.
    const tabPills = el(`<div class="pill-toggle fill"></div>`);
    [["ranking", "Ranking"], ["tabla", "Jugadores"], ["equipo", "Equipo"]].forEach(([k, label]) => {
      const b = el(`<button type="button" class="${seasonTab === k ? "active" : ""}">${label}</button>`);
      b.addEventListener("click", () => { seasonTab = k; render(); });
      tabPills.appendChild(b);
    });
    view.appendChild(tabPills);
    if (seasonTab === "tabla") { view.appendChild(statsTable(rows)); return; }
    if (seasonTab === "equipo") { renderTeamStats(view); return; }

    // Ranking
    const pillRow = el(`<div class="pill-toggle"></div>`);
    STAT_METRICS.forEach(m => {
      const b = el(`<button type="button" class="${seasonMetric === m.key ? "active" : ""}">${m.short}</button>`);
      b.addEventListener("click", () => { seasonMetric = m.key; render(); });
      pillRow.appendChild(b);
    });
    view.appendChild(pillRow);
    // Para salir en el ranking hay que haber jugado al menos el 50% de los
    // partidos del equipo.
    const partidosEquipo = DB.games.filter(g => (!seasonFinishedOnly || g.status === "final") && g.events.length).length;
    const rowsRanking = rows.filter(r => r.gp >= partidosEquipo * 0.5);
    const minPJ = Math.ceil(partidosEquipo * 0.5);
    view.appendChild(leaderboardChart(rowsRanking, seasonMetric, { minPJ, partidosEquipo, excluded: rows.filter(r => r.gp < partidosEquipo * 0.5) }));
    // Cada clic reconstruye la vista entera, así que sin esto la fila de
    // pestañas volvería siempre al principio en vez de quedarse donde
    // estaba el usuario. scrollIntoView no vale: solo garantiza que el
    // botón quede visible, no que el scroll se quede donde estaba (podía
    // saltar a otra posición igualmente). Guardamos y restauramos el
    // valor exacto, después de que la fila esté insertada de verdad (si
    // no, scrollLeft no tiene efecto porque el ancho aún vale 0).
    pillRow.addEventListener("scroll", () => { pillRowScrollLeft = pillRow.scrollLeft; });
    requestAnimationFrame(() => { pillRow.scrollLeft = pillRowScrollLeft; });
  });

  // Pestaña "Equipo": las estadísticas de toda la plantilla sumada, a nivel
  // de equipo (medias por partido, balance y tiro).
  function renderTeamStats(view) {
    const partidos = DB.games.filter(g => (!seasonFinishedOnly || g.status === "final") && g.events.length);
    const n = partidos.length;
    if (!n) {
      view.appendChild(el(`<p class="hint">Todavía no hay partidos con estadísticas.</p>`));
      return;
    }
    const ts = aggregate(partidos.flatMap(g => g.events));
    const conRival = partidos.filter(g => typeof g.oppScore === "number");
    const nR = conRival.length;
    const pf = conRival.reduce((a, g) => a + teamScore(g), 0);
    const pc = conRival.reduce((a, g) => a + g.oppScore, 0);
    const ganados = conRival.filter(g => teamScore(g) > g.oppScore).length;
    const perdidos = conRival.filter(g => teamScore(g) < g.oppScore).length;

    const dif = nR ? (pf - pc) / nR : 0;
    view.appendChild(el(`<div class="section-title">Balance</div>`));
    view.appendChild(el(`
      <div class="card panel-bal">
        <div class="pb-wl"><div><b class="w">${nR ? ganados : "—"}</b><span>ganados</span></div><div><b class="l">${nR ? perdidos : "—"}</b><span>perdidos</span></div></div>
        ${nR ? `<div class="pb-pts">
          <div class="pb-fila"><span>Anotamos</span><div class="pt-bar"><i style="width:${Math.round(pf / Math.max(pf, pc, 1) * 100)}%"></i></div><b>${fmtAvg(pf / nR)}</b></div>
          <div class="pb-fila contra"><span>Recibimos</span><div class="pt-bar"><i style="width:${Math.round(pc / Math.max(pf, pc, 1) * 100)}%"></i></div><b>${fmtAvg(pc / nR)}</b></div>
        </div>
        <p class="pb-dif">${dif >= 0 ? "Ganamos" : "Perdemos"} de <b>${fmtAvg(Math.abs(dif))}</b> puntos de media. En toda la temporada, <b>${fmtSigned(pf - pc)}</b>.</p>` : ""}
      </div>`));

    view.appendChild(el(`<div class="section-title">Juego</div>`));
    view.appendChild(panelStats([
      [fmtAvg(avg(ts.pts, n)), "Puntos", `${ts.pts} en total`],
      [fmtAvg(avg(ts.reb, n)), "Rebotes", `${ts.reb} en total`],
      [fmtAvg(avg(valoracion(ts), n)), "Valoración", "por partido"],
    ], filasStats(ts, n).slice(1)));

    view.appendChild(el(`<div class="section-title">Tiro</div>`));
    view.appendChild(panelTiro(ts));
  }

  // Ranking: podio con los tres primeros y lista con el resto. Quien no llega
  // al 50% de partidos jugados no entra, pero se muestra aparte con lo que
  // le falta para clasificarse.
  function leaderboardChart(rows, metricKey, info = {}) {
    const metric = STAT_METRICS.find(m => m.key === metricKey);
    const data = rows
      .map(r => ({ player: r.player, avgVal: metric.getValue(r) }))
      .filter(d => d.avgVal !== null && d.avgVal !== undefined && isFinite(d.avgVal))
      .sort((a, b) => b.avgVal - a.avgVal)
      .slice(0, 10);

    const box = document.createElement("div");
    const card = el(`<div class="card rank-card"></div>`);
    box.appendChild(card);
    if (data.length === 0) {
      card.appendChild(el(`<p class="hint" style="margin:0">Sin datos todavía para este criterio.</p>`));
    } else {
      const podium = data.slice(0, 3);
      const order = podium.length === 3 ? [1, 0, 2] : podium.map((_, i) => i);
      const wrap = el(`<div class="podium n${podium.length}"></div>`);
      order.forEach(i => {
        const d = podium[i];
        const pod = el(`
          <div class="pod p${i + 1}" style="--d:${i === 0 ? 260 : i === 1 ? 120 : 380}ms">
            ${i === 0 ? `<div class="pod-crown">★</div>` : ""}
            <div class="pod-av">${caraAvatar(d.player)}</div>
            <div class="pod-nm">${esc(shortName(d.player.name))}</div>
            <div class="pod-val tabular">${metric.fmt(d.avgVal)}</div>
            <div class="pod-base"><span>${i + 1}</span></div>
          </div>`);
        pod.addEventListener("click", () => go("/player/" + d.player.id));
        wrap.appendChild(pod);
      });
      card.appendChild(wrap);

      const rest = data.slice(3);
      const max = Math.max(1, ...data.map(d => Math.abs(d.avgVal)));
      rest.forEach((d, i) => {
        const pctW = Math.max(4, (Math.abs(d.avgVal) / max) * 100);
        const row = el(`
          <div class="leaderboard-row">
            <div class="rk">${i + 4}</div>
            <div class="nm">${esc(d.player.name)}</div>
            <div class="val tabular">${metric.fmt(d.avgVal)}</div>
            <div class="barwrap"><div class="bar" style="width:${pctW}%"></div></div>
          </div>`);
        row.addEventListener("click", () => go("/player/" + d.player.id));
        card.appendChild(row);
      });
    }
    const minTxt = info.partidosEquipo ? `mínimo ${info.minPJ} de ${info.partidosEquipo} partidos (50%)` : "mínimo 50% de partidos jugados";
    card.appendChild(el(`<div class="hint" style="margin-top:10px">${esc(metric.caption)} · ${minTxt}</div>`));

    // Primero a quien menos partidos le faltan; a igualdad, por nombre.
    const fuera = [...(info.excluded || [])].sort((a, b) => b.gp - a.gp || a.player.name.localeCompare(b.player.name, "es"));
    if (fuera.length) {
      const lista = fuera.map(r => {
        const falta = Math.max(0, info.minPJ - r.gp);
        return `<a class="excl-chip" href="#/player/${esc(r.player.id)}"><b>${esc(shortName(r.player.name))}</b><span>${r.gp}/${info.partidosEquipo} PJ · ${falta === 1 ? "falta 1" : "faltan " + falta}</span></a>`;
      }).join("");
      box.appendChild(el(`<div class="excl"><div class="excl-title">Aún sin clasificar</div><div class="excl-list">${lista}</div></div>`));
    }
    return box;
  }


  // Jugadores: una sola tabla, con las columnas agrupadas bajo su título y el
  // nombre fijo a la izquierda al desplazarla.
  // En naranja, el mejor de cada columna entre quienes han jugado al menos la
  // mitad de los partidos (y, en tiro, con 10 intentos o más).
  let jugScroll = 0; // se conserva al repintar
  const CELDA_TIRO = (m, n) => (r) => ({ h: shootCell(r.s[m], r.s[n]), v: pct(r.s[m], r.s[n]), ok: r.s[n] >= 10 });
  const CELDA_MEDIA = (k) => (r) => ({ h: fmtAvg(avg(r.s[k], r.gp)), v: avg(r.s[k], r.gp) });
  const SIN_MEJOR = (f) => (r) => ({ ...f(r), ok: false });
  const GRUPOS_JUG = [
    ["General", [["PJ", r => ({ h: r.gp, ok: false })], ["MIN", r => ({ h: fmtMinSec(r.min === null ? null : Math.round(r.min)), ok: false })], ["PTS", CELDA_MEDIA("pts")], ["REB", CELDA_MEDIA("reb")], ["AST", CELDA_MEDIA("ast")], ["VAL", r => { const v = avg(valoracion(r.s), r.gp); return { h: fmtAvg(v), v }; }]]],
    ["Defensa y +/-", [["ROB", CELDA_MEDIA("stl")], ["TAP", CELDA_MEDIA("blk")], ["PÉR", SIN_MEJOR(CELDA_MEDIA("tov"))], ["FAL", SIN_MEJOR(CELDA_MEDIA("foul"))], ["+/-", r => ({ h: r.pm.avg === null ? "—" : fmtSigned(Math.round(r.pm.avg * 10) / 10), v: r.pm.avg })], ["TOTAL", r => ({ h: fmtSigned(r.pm.total), v: r.pm.total })]]],
    ["Tiro", [["TC", CELDA_TIRO("fgm", "fga")], ["T2", CELDA_TIRO("p2m", "p2a")], ["T3", CELDA_TIRO("p3m", "p3a")], ["TL", CELDA_TIRO("ftm", "fta")]]],
  ];
  function statsTable(rows) {
    const minimo = DB.games.filter(g => (!seasonFinishedOnly || g.status === "final") && g.events.length).length * 0.5;
    const datos = [...rows].sort((a, b) => avg(b.s.pts, b.gp) - avg(a.s.pts, a.gp)).map(r => ({
      ...r,
      pm: seasonPMStats(r.player.id, { finishedOnly: seasonFinishedOnly }),
      min: seasonMinAvg(r.player.id, { finishedOnly: seasonFinishedOnly }),
    }));
    const cols = GRUPOS_JUG.flatMap(([, cs]) => cs.map(([t, f], i) => ({ t, f, cls: i ? "" : "ini" })));
    const celdas = datos.map(r => cols.map(c => c.f(r)));
    const mejor = cols.map((_, i) => {
      const vs = celdas.filter((c, j) => datos[j].gp >= minimo && c[i].ok !== false && typeof c[i].v === "number").map(c => c[i].v);
      const m = vs.length ? Math.max(...vs) : 0;
      return m > 0 ? m : null;
    });
    const caja = el(`
      <div>
        <div class="jug-marco"><div class="jug-wrap"><table class="jug">
          <thead>
            <tr class="jg-grupos"><td></td>${GRUPOS_JUG.map(([t, cs]) => `<td class="ini" colspan="${cs.length}"><span>${t}</span></td>`).join("")}</tr>
            <tr><th>Jugador</th>${cols.map(c => `<th class="${c.cls}">${c.t}</th>`).join("")}</tr>
          </thead>
          <tbody>${datos.map((r, j) => `
            <tr data-pid="${esc(r.player.id)}">
              <td data-sort="${esc(r.player.name)}"><span class="jg-n"><span class="ri-av">${caraAvatar(r.player)}</span><span>${esc(shortName(r.player.name))}</span></span></td>
              ${celdas[j].map((c, i) => `<td class="${cols[i].cls}${c.ok !== false && r.gp >= minimo && mejor[i] !== null && c.v === mejor[i] ? " top" : ""}">${c.h}</td>`).join("")}
            </tr>`).join("")}</tbody>
        </table></div></div>
        <p class="hint" style="margin-top:12px">Medias por partido, menos TOTAL, que es el +/- de toda la temporada. Toca una columna para ordenar. TC: tiros de campo. T2: de dos. T3: triples. TL: tiros libres.</p>
        <p class="hint" style="margin-top:8px">En naranja, el mejor entre quienes han jugado al menos la mitad de los partidos (en tiro, con 10 intentos o más).</p>
      </div>`);
    const marco = caja.querySelector(".jug-marco"), wrap = caja.querySelector(".jug-wrap");
    wrap.querySelectorAll("tbody tr").forEach(tr => tr.addEventListener("click", () => go("/player/" + tr.dataset.pid)));
    applyTableSort(wrap, "season");
    const bordes = () => {
      if (!wrap.isConnected) return;
      jugScroll = wrap.scrollLeft;
      marco.classList.toggle("movida", jugScroll > 2);
      marco.classList.toggle("fin", jugScroll + wrap.clientWidth >= wrap.scrollWidth - 2);
    };
    wrap.addEventListener("scroll", bordes, { passive: true });
    new ResizeObserver(bordes).observe(wrap);
    const antes = jugScroll;
    requestAnimationFrame(() => { wrap.scrollLeft = antes; bordes(); });
    return caja;
  }

  /* ---------------------------------------------------------
     VIEW: Bote (multas del equipo)
     Vive dentro de DB.team a propósito: una versión antigua de la app
     conserva `team` entero al guardar, así que no puede borrarlo.
     Movimientos: {id, tipo: "multa"|"gasto"|"ingreso", pid, nombre, concepto,
     importe, fecha, pagado, pagadoEl, ts}
     --------------------------------------------------------- */
  const TARIFAS_INICIALES = [
    { id: "tecnica", nombre: "Técnica", importe: 5 },
    { id: "antideportiva", nombre: "Antideportiva", importe: 5 },
    { id: "tarde", nombre: "Llegar tarde", importe: 2 },
    { id: "falta", nombre: "Faltar sin avisar", importe: 3 },
  ];
  const boteMovs = () => asArray(DB.team.bote && DB.team.bote.movs);
  const boteTarifas = () => (DB.team.bote && DB.team.bote.tarifas ? asArray(DB.team.bote.tarifas) : TARIFAS_INICIALES);
  const euros = (n) => (Math.round(n * 100) / 100).toLocaleString("es-ES", { minimumFractionDigits: Number.isInteger(Math.round(n * 100) / 100) ? 0 : 2, maximumFractionDigits: 2 }) + " €";
  const leerImporte = (t) => { const n = Math.round(parseFloat(String(t).replace(",", ".")) * 100) / 100; return n > 0 && n < 10000 ? n : null; };
  const hoyISO = () => { const d = new Date(); return new Date(d - d.getTimezoneOffset() * 60000).toISOString().slice(0, 10); };
  const fechaCorta = (iso) => new Date(iso + "T12:00").toLocaleDateString("es-ES", { day: "numeric", month: "short" });
  const suma = (l) => l.reduce((t, m) => t + m.importe, 0);
  const boteSaldo = (movs) => movs.reduce((t, m) => t + (m.tipo === "gasto" ? -m.importe : m.tipo === "ingreso" || m.pagado ? m.importe : 0), 0);
  function guardarBote(cambios) {
    const antes = boteSaldo(boteMovs());
    DB.team.bote = Object.assign({ tarifas: boteTarifas(), movs: boteMovs() }, cambios);
    saveDB();
    render();
    // Si cambia el dinero, arriba se ven caer (o salir) las monedas.
    if (boteSaldo(boteMovs()) !== antes) window.scrollTo({ top: 0, behavior: "smooth" });
  }

  /* ---------- El tarro: monedas con física ----------
     Una moneda por euro hasta 60; a partir de ahí, una cada 8 (máximo 90).
     Las x son relativas al centro del tarro. El bucle se para solo cuando
     las monedas se quedan quietas. */
  const TARRO = { w: 196, arriba: 44, abajo: 236, alto: 252, esq: 30, r: 10 };
  const tarro = { mon: [], visto: 0, vivo: false, retraso: 0, gx: 0, raf: 0 };
  const sinMovimiento = () => !!(window.matchMedia && matchMedia("(prefers-reduced-motion: reduce)").matches);
  const cuantasMonedas = (s) => s <= 0 ? 0 : Math.round(Math.min(90, s <= 60 ? Math.max(1, s) : 60 + (s - 60) / 8));
  window.addEventListener("hashchange", () => {
    if (parseHash() === "/bote") return;
    tarro.vivo = false;
    document.querySelector(".multazo")?.remove();
  });

  let spritesMoneda = null;
  function monedas() {
    if (spritesMoneda) return spritesMoneda;
    const S = 66, c = S / 2;
    return spritesMoneda = ["#ffc640", "#ff6b1a"].map((color, balon) => {
      const k = document.createElement("canvas"); k.width = k.height = S;
      const x = k.getContext("2d"); x.lineWidth = 5; x.strokeStyle = "#14110d"; x.fillStyle = color;
      x.beginPath(); x.arc(c, c, c - 3, 0, 7); x.fill(); x.stroke();
      x.lineWidth = 3.5;
      if (balon) {
        x.beginPath(); x.arc(c, c, c - 5, 0, 7); x.clip();
        x.beginPath(); x.moveTo(0, c); x.lineTo(S, c); x.moveTo(c, 0); x.lineTo(c, S); x.stroke();
        x.beginPath(); x.arc(-4, c, 22, 0, 7); x.stroke(); x.beginPath(); x.arc(S + 4, c, 22, 0, 7); x.stroke();
      } else {
        x.strokeStyle = "rgba(20,17,13,.4)"; x.beginPath(); x.arc(c, c, c - 11, 0, 7); x.stroke();
        x.fillStyle = "#14110d"; x.font = "900 34px Roboto, sans-serif"; x.textAlign = "center"; x.textBaseline = "middle"; x.fillText("€", c, c + 2);
      }
      return k;
    });
  }

  function pasoTarro() {
    const T = TARRO, L = -T.w / 2 + T.r, R = -L, B = T.abajo - T.r, e = T.esq - T.r, g = 0.125;
    const act = tarro.mon.filter(m => m.espera <= 0);
    tarro.mon.forEach(m => { if (m.espera > 0) m.espera -= 1000 / 120; });
    for (const m of act) {
      const vx = (m.x - m.px) * 0.998, vy = (m.y - m.py) * 0.998;
      m.px = m.x; m.py = m.y;
      m.x += vx + (m.sale ? 0 : g * tarro.gx); m.y += Math.min(vy, 8) + g;
      if (m.sale && !m.fuera && m.y < T.arriba - 12) { m.fuera = true; m.px = m.x - m.sale * (1 + Math.random() * 1.6); }
    }
    const den = act.filter(m => !m.sale);
    for (let it = 0; it < 4; it++) {
      for (let i = 0; i < den.length; i++) {
        const a = den[i];
        for (let j = i + 1; j < den.length; j++) {
          const b = den[j], dx = b.x - a.x, dy = b.y - a.y, d2 = dx * dx + dy * dy, D = T.r * 2;
          if (d2 >= D * D) continue;
          const d = Math.sqrt(d2) || 0.01, k = (D - d) / d / 2, ox = (dx || 0.01) * k, oy = dy * k;
          a.x -= ox; a.y -= oy; b.x += ox; b.y += oy; a.toca = b.toca = true;
        }
      }
      for (const m of den) {
        if (m.y > B - e && Math.abs(m.x) > R - e) {
          const s = Math.sign(m.x), cx = s * (R - e), cy = B - e, dx = m.x - cx, dy = m.y - cy, d = Math.hypot(dx, dy);
          if (d > e) { m.x = cx + dx / d * e; m.y = cy + dy / d * e; m.toca = true; }
        }
        const h = m.y < T.arriba + 24 ? 12 : 0; // los hombros del tarro
        if (m.x < L + h) { m.x = L + h; m.toca = true; } else if (m.x > R - h) { m.x = R - h; m.toca = true; }
        if (m.y > B) { m.y = B; m.toca = true; }
      }
    }
    let mov = 0;
    for (const m of act) {
      if (m.toca) { m.px += (m.x - m.px) * 0.05; m.py += (m.y - m.py) * 0.05; m.toca = false; }
      m.a += (m.x - m.px) / T.r;
      mov = Math.max(mov, Math.abs(m.x - m.px), Math.abs(m.y - m.py));
    }
    tarro.mon = tarro.mon.filter(m => m.y < T.alto + 30);
    return mov;
  }

  function pintaTarro() {
    const cv = tarro.cv; if (!cv || !cv.width) return;
    const T = TARRO, x = cv.getContext("2d"), k = cv.width / cv.clientWidth, L = -T.w / 2, sp = monedas();
    x.setTransform(k, 0, 0, k, cv.width / 2, 0);
    x.clearRect(-cv.clientWidth / 2, 0, cv.clientWidth, T.alto);
    x.fillStyle = "rgba(20,17,13,.13)"; x.beginPath(); x.ellipse(0, T.abajo + 5, T.w * .56, 7, 0, 0, 7); x.fill();
    const cuerpo = () => { x.beginPath(); x.moveTo(L + 12, T.arriba); x.bezierCurveTo(L + 12, T.arriba + 12, L, T.arriba + 10, L, T.arriba + 30); x.lineTo(L, T.abajo - T.esq); x.arcTo(L, T.abajo, L + T.esq, T.abajo, T.esq); x.lineTo(-L - T.esq, T.abajo); x.arcTo(-L, T.abajo, -L, T.abajo - T.esq, T.esq); x.lineTo(-L, T.arriba + 30); x.bezierCurveTo(-L, T.arriba + 10, -L - 12, T.arriba + 12, -L - 12, T.arriba); };
    x.fillStyle = "rgba(255,255,255,.6)"; cuerpo(); x.fill();
    if (!tarro.mon.length) { x.fillStyle = "rgba(20,17,13,.34)"; x.font = `900 40px "Sofia Sans Extra Condensed", sans-serif`; x.textAlign = "center"; x.fillText("VACÍO", 0, 160); }
    for (const m of tarro.mon) {
      if (m.espera > 0) continue;
      x.save(); x.translate(m.x, m.y); x.rotate(m.a); x.drawImage(sp[m.t], -T.r, -T.r, T.r * 2, T.r * 2); x.restore();
    }
    // Cristal por delante: brillo, contorno y boca
    x.lineCap = "round"; x.strokeStyle = "rgba(255,255,255,.75)"; x.lineWidth = 7;
    x.beginPath(); x.moveTo(L + 15, T.arriba + 42); x.lineTo(L + 15, T.abajo - 62); x.moveTo(L + 15, T.abajo - 46); x.lineTo(L + 15, T.abajo - 42); x.stroke();
    x.strokeStyle = "#14110d"; x.lineWidth = 4.5; cuerpo(); x.stroke();
    x.beginPath(); x.roundRect ? x.roundRect(L + 4, T.arriba - 10, T.w - 8, 13, 6) : x.rect(L + 4, T.arriba - 10, T.w - 8, 13);
    x.fillStyle = "rgba(255,255,255,.55)"; x.fill(); x.stroke();
  }

  function despiertaTarro() {
    tarro.hasta = performance.now() + 7000 + tarro.mon.reduce((t, m) => Math.max(t, m.espera), 0);
    if (tarro.raf) return;
    let antes = performance.now(), resto = 0, quietos = 0;
    const cuadro = (t) => {
      tarro.raf = 0;
      if (!tarro.cv || !tarro.cv.isConnected) return;
      resto = Math.min(resto + Math.max(0, t - antes), 50); antes = t;
      while (resto >= 1000 / 120) { resto -= 1000 / 120; quietos = pasoTarro() < 0.06 && !tarro.mon.some(m => m.espera > 0) ? quietos + 1 : 0; }
      pintaTarro();
      if (quietos < 50 && t < tarro.hasta) tarro.raf = requestAnimationFrame(cuadro);
    };
    tarro.raf = requestAnimationFrame(cuadro);
  }

  function agitaTarro() {
    if (navigator.vibrate) navigator.vibrate(25);
    tarro.cv.animate?.([{ transform: "none" }, { transform: "rotate(-4deg)" }, { transform: "rotate(3.5deg)" }, { transform: "rotate(-2deg)" }, { transform: "none" }], { duration: 420, easing: "ease-out" });
    tarro.mon.forEach(m => { if (m.espera > 0 || m.sale) return; m.px = m.x - (Math.random() - .5) * 4; m.py = m.y + 1.5 + Math.random() * 4; });
    despiertaTarro();
  }

  // Donde el móvil lo permite sin pedir permiso, al inclinarlo ruedan las monedas.
  function inclinaTarro(e) {
    if (!tarro.cv || !tarro.cv.isConnected) { window.removeEventListener("deviceorientation", inclinaTarro); return; }
    if (e.gamma === null) return;
    const gx = Math.sin(Math.max(-50, Math.min(50, e.gamma)) * Math.PI / 180);
    if (Math.abs(gx - tarro.gx) > 0.07) { tarro.gx = gx; despiertaTarro(); }
  }

  function montarTarro(hero, saldo) {
    const quieto = sinMovimiento(), num = hero.querySelector(".bh-v"), retraso = quieto ? 0 : tarro.retraso;
    if (!tarro.vivo) { tarro.mon = []; tarro.visto = 0; tarro.gx = 0; }
    tarro.vivo = true; tarro.retraso = 0;
    cancelAnimationFrame(tarro.raf); tarro.raf = 0;
    const cv = tarro.cv = hero.querySelector("canvas"), T = TARRO;
    const medir = () => { const d = Math.min(2, window.devicePixelRatio || 1); cv.width = cv.clientWidth * d; cv.height = T.alto * d; pintaTarro(); };
    const dentro = tarro.mon.filter(m => !m.sale), dif = cuantasMonedas(saldo) - dentro.length;
    const cada = Math.min(70, 1900 / Math.max(1, dif));
    for (let i = 0; i < dif; i++) {
      const x = (Math.random() - .5) * (T.w - 70), y = -14 - Math.random() * 10;
      tarro.mon.push({ x, y, px: x - (Math.random() - .5), py: y - 2, a: Math.random() * 6, t: Math.random() < .3 ? 1 : 0, espera: retraso + 1 + i * cada });
    }
    if (dif < 0) dentro.sort((a, b) => a.y - b.y).slice(0, -dif).forEach((m, i) => { m.espera = 0; m.sale = i % 2 ? 1 : -1; m.px = m.x; m.py = m.y + 7 + Math.random() * 1.5; });
    if (quieto) { for (let i = 0; i < 900; i++) pasoTarro(); } else despiertaTarro();
    medir();
    if (window.ResizeObserver) new ResizeObserver(() => { if (cv.isConnected) medir(); }).observe(cv);
    hero.querySelector(".bh-tarro").addEventListener("click", agitaTarro);
    if (!quieto && window.DeviceOrientationEvent && !DeviceOrientationEvent.requestPermission) window.addEventListener("deviceorientation", inclinaTarro);

    // La cifra acompaña a las monedas
    const de = tarro.visto, entero = Number.isInteger(de) && Number.isInteger(saldo), t0 = performance.now() + retraso, dur = Math.min(2200, 700 + Math.abs(dif) * 45);
    const pon = (v) => { tarro.visto = v; num.textContent = euros(v); num.classList.toggle("largo", num.textContent.length > 7); num.classList.toggle("rojo", v < 0); };
    if (quieto || de === saldo) { pon(saldo); return; }
    const sube = (t) => {
      if (!num.isConnected) return;
      const k = Math.max(0, Math.min(1, (t - t0) / dur)), v = de + (saldo - de) * (1 - Math.pow(1 - k, 3));
      pon(k === 1 ? saldo : entero ? Math.round(v) : Math.round(v * 100) / 100);
      if (k < 1) requestAnimationFrame(sube);
    };
    pon(de); requestAnimationFrame(sube);
  }

  // El momento de la multa: caras, motivo y sello con el importe.
  function multazo(personas, concepto, importe) {
    document.querySelector(".multazo")?.remove();
    const n = personas.length, nombres = n > 3 ? n + " multados" : personas.map(p => p.name).join(n === 2 ? " y " : ", ");
    const o = el(`
      <div class="multazo" role="status">
        <div class="mz-caras n${Math.min(n, 4)}">${personas.slice(0, 6).map((p, i) => `<span class="ri-av" style="--i:${i}">${caraAvatar(p)}</span>`).join("")}</div>
        <div class="mz-nom">${esc(nombres)}</div>
        <div class="mz-con" style="--l:${Math.max(7, ...concepto.split(/\s+/).map(s => s.length))}">${esc(concepto)}</div>
        <div class="mz-sello">${euros(importe)}${n > 1 ? "<small>cada uno</small>" : ""}</div>
      </div>`);
    const fin = () => { if (o.classList.contains("fuera")) return; o.classList.add("fuera"); setTimeout(() => o.remove(), 260); };
    o.addEventListener("click", fin);
    document.body.appendChild(o);
    if (navigator.vibrate) navigator.vibrate([40, 560, 120]);
    setTimeout(fin, 2400);
  }
  let boteTodo = false;

  route("/bote", (view) => {
    const movs = [...boteMovs()].sort((a, b) => (b.fecha || "").localeCompare(a.fecha || "") || (b.ts || 0) - (a.ts || 0));
    const multas = movs.filter(m => m.tipo === "multa"), debidas = multas.filter(m => !m.pagado);
    const gastos = movs.filter(m => m.tipo === "gasto");
    const saldo = Math.round(boteSaldo(movs) * 100) / 100;

    view.appendChild(el(`<div class="pagehead"><div><h1>Bote</h1><div class="sub">Multas del equipo</div></div></div>`));
    const hero = el(`
      <div class="bote-hero">
        <div class="bh-k">Hay en el bote</div>
        <div class="bh-v">${euros(saldo)}</div>
        <button type="button" class="bh-tarro" aria-label="Agitar el bote"><canvas></canvas></button>
        <div class="bh-pie"><span>Por cobrar <b>${euros(suma(debidas))}</b></span><span>Gastado <b>${euros(suma(gastos))}</b></span></div>
      </div>`);
    view.appendChild(hero);
    montarTarro(hero, saldo);
    const acc = el(`
      <div class="bote-acc">
        <button type="button" class="btn btn-primary" data-multa><svg viewBox="0 0 24 24">${ICONS.plus}</svg>Poner multa</button>
        <button type="button" class="btn btn-ghost" data-otro>Gasto o ingreso</button>
      </div>`);
    acc.querySelector("[data-multa]").addEventListener("click", () => requireAdmin(() => openMultaSheet()));
    acc.querySelector("[data-otro]").addEventListener("click", () => requireAdmin(openMovimientoSheet));
    view.appendChild(acc);

    // Quién debe
    view.appendChild(el(`<div class="section-title">Quién debe</div>`));
    const porPid = new Map();
    multas.forEach(m => { const d = porPid.get(m.pid) || { pid: m.pid, nombre: m.nombre, debe: 0, n: 0, total: 0 }; d.total += m.importe; d.n++; if (!m.pagado) d.debe += m.importe; porPid.set(m.pid, d); });
    const deudores = [...porPid.values()].filter(d => d.debe > 0).sort((a, b) => b.debe - a.debe);
    if (!deudores.length) {
      view.appendChild(el(`<div class="card bote-vacio">${multas.length ? "Todo el mundo está al día." : "Todavía no hay multas. Cuando alguien se lleve una técnica o llegue tarde, apúntala aquí."}</div>`));
    } else {
      const lista = el(`<div class="card bote-lista"></div>`), tope = deudores[0].debe;
      deudores.forEach(d => {
        const p = getPlayer(d.pid);
        const f = el(`
          <div class="bote-fila">
            <div class="ri-av">${p ? caraAvatar(p) : ""}</div>
            <div class="bf-t"><b>${esc(p ? p.name : d.nombre)}</b><span>${d.n} multa${d.n === 1 ? "" : "s"}, ${euros(d.total)} en total</span><span class="bf-bar"><i style="width:${Math.round(d.debe / tope * 100)}%"></i></span></div>
            <div class="bf-v debe">${euros(d.debe)}</div>
            <button type="button" class="btn btn-sm btn-ghost">Cobrar</button>
          </div>`);
        f.querySelector("button").addEventListener("click", () => requireAdmin(() => confirmDialog(
          "Cobrar a " + (p ? p.name : d.nombre), `Se marcan como pagadas todas sus multas pendientes: ${euros(d.debe)} al bote.`, "Ha pagado", () => {
            guardarBote({ movs: boteMovs().map(m => m.tipo === "multa" && m.pid === d.pid && !m.pagado ? { ...m, pagado: true, pagadoEl: hoyISO() } : m) });
            toast(euros(d.debe) + " al bote");
          })));
        lista.appendChild(f);
      });
      view.appendChild(lista);
    }

    // Los más multados y días sin multas
    if (multas.length) {
      view.appendChild(el(`<div class="section-title">Los más multados</div>`));
      const top = [...porPid.values()].sort((a, b) => b.total - a.total || b.n - a.n).slice(0, 3);
      const orden = top.length === 3 ? [1, 0, 2] : top.map((_, i) => i);
      view.appendChild(el(`<div class="bote-podio">${orden.map(i => {
        const d = top[i], p = getPlayer(d.pid);
        return `<div class="bp p${i + 1}"><div class="ri-av">${p ? caraAvatar(p) : ""}</div><b>${esc(p ? p.name : d.nombre)}</b><div class="bp-col" style="--h:${Math.round(128 * d.total / top[0].total)}px">${euros(d.total)}<span>${d.n} multa${d.n === 1 ? "" : "s"}</span></div></div>`;
      }).join("")}</div>`));
      const dia = (iso) => Math.round(Date.parse(iso + "T12:00Z") / 864e5);
      const fechas = [...new Set(multas.map(m => dia(m.fecha)))].sort((a, b) => a - b), dias = Math.max(0, dia(hoyISO()) - fechas[fechas.length - 1]);
      const record = fechas.reduce((t, f, i) => i ? Math.max(t, f - fechas[i - 1]) : t, dias);
      view.appendChild(el(`<div class="card bote-dias"><div class="bd-n">${[...String(dias).padStart(2, "0")].map(c => `<i>${c}</i>`).join("")}</div><div><b>${dias === 1 ? "Día" : "Días"} sin multas</b><span>${dias === 0 ? "Hoy ha caído una." : ""}${record > dias ? ` El récord está en ${record} día${record === 1 ? "" : "s"}.` : dias ? "Es el récord del equipo." : ""}</span></div></div>`));
    }

    // Tarifas: cada una abre la multa con ese motivo ya puesto
    view.appendChild(el(`<div class="section-title">Cuánto cuesta</div>`));
    const tar = el(`<div class="bote-tiles">${boteTarifas().map((t, i) => `<button type="button" data-i="${i}" aria-label="Poner multa: ${esc(t.nombre)}, ${euros(t.importe)}"><span class="bt-mon">${euros(t.importe)}</span><span class="bt-n">${esc(t.nombre)}</span></button>`).join("")}</div>`);
    tar.addEventListener("click", (e) => { const b = e.target.closest("button"); if (b) requireAdmin(() => openMultaSheet(b.dataset.i)); });
    view.appendChild(tar);
    const ed = el(`<button type="button" class="btn btn-ghost btn-block" style="margin-top:12px">Cambiar conceptos y precios</button>`);
    ed.addEventListener("click", () => requireAdmin(openTarifasSheet));
    view.appendChild(ed);

    // Movimientos
    if (movs.length) {
      view.appendChild(el(`<div class="section-title">Movimientos</div>`));
      const lista = el(`<div class="card bote-lista"></div>`);
      (boteTodo ? movs : movs.slice(0, 12)).forEach(m => {
        const p = m.pid && getPlayer(m.pid), multa = m.tipo === "multa";
        const f = el(`
          <button type="button" class="bote-fila toca">
            <div class="bf-t"><b>${esc(multa ? (p ? p.name : m.nombre) : m.concepto)}</b><span>${multa ? esc(m.concepto) + ", " : m.tipo === "gasto" ? "Gasto, " : "Ingreso, "}${fechaCorta(m.fecha)}</span></div>
            ${multa ? `<span class="bf-e ${m.pagado ? "ok" : ""}">${m.pagado ? "Pagada" : "Pendiente"}</span>` : ""}
            <div class="bf-v ${m.tipo === "gasto" ? "sale" : ""}">${m.tipo === "gasto" ? "−" : ""}${euros(m.importe)}</div>
          </button>`);
        f.addEventListener("click", () => requireAdmin(() => openDetalleMov(m)));
        lista.appendChild(f);
      });
      view.appendChild(lista);
      if (!boteTodo && movs.length > 12) {
        const b = el(`<button type="button" class="btn btn-ghost btn-block" style="margin-top:12px">Ver los ${movs.length} movimientos</button>`);
        b.addEventListener("click", () => { boteTodo = true; render(); });
        view.appendChild(b);
      }
    }
  });

  function openMultaSheet(inicial) {
    const jug = activePlayers().slice().sort((a, b) => a.name.localeCompare(b.name, "es")), tarifas = boteTarifas();
    openSheet(`
      <h3 class="modal-title">Poner multa</h3>
      <div class="field"><label>A quién (uno o varios)</label><div class="bote-quien">${jug.map(p => `<button type="button" data-p="${esc(p.id)}" aria-pressed="false"><span class="ri-av">${caraAvatar(p)}</span><span>${esc(p.name)}</span></button>`).join("")}</div></div>
      <div class="field"><label>Por qué</label><div class="bote-motivos">${tarifas.map((t, i) => `<button type="button" data-t="${i}" aria-pressed="false">${esc(t.nombre)} <b>${euros(t.importe)}</b></button>`).join("")}<button type="button" data-t="otro" aria-pressed="false">Otro</button></div></div>
      <div class="field" id="mu-otro" hidden><label>Motivo</label><input type="text" id="mu-txt" maxlength="40"></div>
      <div class="bote-dos"><div class="field"><label>Importe (€)</label><input type="text" inputmode="decimal" id="mu-imp"></div><div class="field"><label>Fecha</label><input type="date" id="mu-fecha" value="${hoyISO()}"></div></div>
      <label class="checkbox-row bote-check"><input type="checkbox" id="mu-pag"><span>Ya la ha pagado</span></label>
      <div class="bote-err" id="mu-err" role="alert"></div>
      <button type="button" class="btn btn-primary btn-block" id="mu-ok">Apuntar</button>
    `, { onMount(root) {
      const sel = new Set(); let motivo = null;
      const $ = (q) => root.querySelector(q);
      root.querySelectorAll("[data-p]").forEach(b => b.addEventListener("click", () => {
        const on = !sel.has(b.dataset.p); on ? sel.add(b.dataset.p) : sel.delete(b.dataset.p); b.setAttribute("aria-pressed", on);
      }));
      root.querySelectorAll("[data-t]").forEach(b => b.addEventListener("click", () => {
        motivo = b.dataset.t;
        root.querySelectorAll("[data-t]").forEach(x => x.setAttribute("aria-pressed", x === b));
        $("#mu-otro").hidden = motivo !== "otro";
        $("#mu-imp").value = motivo === "otro" ? "" : String(tarifas[motivo].importe).replace(".", ",");
      }));
      if (inicial !== undefined) root.querySelector(`[data-t="${inicial}"]`)?.click();
      $("#mu-ok").addEventListener("click", () => {
        const concepto = motivo === "otro" ? $("#mu-txt").value.trim() : motivo !== null ? tarifas[motivo].nombre : "", importe = leerImporte($("#mu-imp").value), fecha = $("#mu-fecha").value;
        const falta = !sel.size ? "Elige al menos a un jugador." : motivo === null ? "Elige el motivo." : !concepto ? "Escribe el motivo." : importe === null ? "Pon un importe mayor que cero." : !fecha ? "Pon la fecha." : "";
        if (falta) { $("#mu-err").textContent = falta; return; }
        const pagado = $("#mu-pag").checked;
        const nuevas = jug.filter(p => sel.has(p.id)).map(p => ({ id: uid(), tipo: "multa", pid: p.id, nombre: p.name, concepto, importe, fecha, pagado, ...(pagado ? { pagadoEl: hoyISO() } : {}), ts: Date.now() }));
        closeModal();
        tarro.retraso = 2300; // las monedas esperan a que termine el multazo
        guardarBote({ movs: [...boteMovs(), ...nuevas] });
        multazo(jug.filter(p => sel.has(p.id)), concepto, importe);
      });
    } });
  }

  function openMovimientoSheet() {
    openSheet(`
      <h3 class="modal-title">Gasto o ingreso</h3>
      <div class="bote-motivos dos" style="margin-bottom:16px"><button type="button" data-k="gasto" aria-pressed="true">Sale dinero</button><button type="button" data-k="ingreso" aria-pressed="false">Entra dinero</button></div>
      <div class="field"><label>Concepto</label><input type="text" id="mo-txt" maxlength="40" placeholder="Por ejemplo, cena del equipo"></div>
      <div class="bote-dos"><div class="field"><label>Importe (€)</label><input type="text" inputmode="decimal" id="mo-imp"></div><div class="field"><label>Fecha</label><input type="date" id="mo-fecha" value="${hoyISO()}"></div></div>
      <div class="bote-err" id="mo-err" role="alert"></div>
      <button type="button" class="btn btn-primary btn-block" id="mo-ok">Apuntar</button>
    `, { onMount(root) {
      let tipo = "gasto"; const $ = (q) => root.querySelector(q);
      root.querySelectorAll("[data-k]").forEach(b => b.addEventListener("click", () => { tipo = b.dataset.k; root.querySelectorAll("[data-k]").forEach(x => x.setAttribute("aria-pressed", x === b)); }));
      $("#mo-ok").addEventListener("click", () => {
        const concepto = $("#mo-txt").value.trim(), importe = leerImporte($("#mo-imp").value), fecha = $("#mo-fecha").value;
        const falta = !concepto ? "Escribe el concepto." : importe === null ? "Pon un importe mayor que cero." : !fecha ? "Pon la fecha." : "";
        if (falta) { $("#mo-err").textContent = falta; return; }
        closeModal();
        guardarBote({ movs: [...boteMovs(), { id: uid(), tipo, concepto, importe, fecha, ts: Date.now() }] });
        toast("Apuntado");
      });
    } });
  }

  function openDetalleMov(m) {
    const multa = m.tipo === "multa", p = m.pid && getPlayer(m.pid);
    openSheet(`
      <h3 class="modal-title">${esc(multa ? (p ? p.name : m.nombre) : m.concepto)}</h3>
      <p class="hint" style="margin-bottom:18px">${multa ? esc(m.concepto) + ", " : ""}${euros(m.importe)}, ${fechaCorta(m.fecha)}${multa ? (m.pagado ? ". Pagada" + (m.pagadoEl ? " el " + fechaCorta(m.pagadoEl) : "") + "." : ". Pendiente de pago.") : "."}</p>
      ${multa ? `<button type="button" class="btn ${m.pagado ? "btn-ghost" : "btn-primary"} btn-block" id="dm-pag" style="margin-bottom:10px">${m.pagado ? "Marcar como pendiente" : "Marcar como pagada"}</button>` : ""}
      <button type="button" class="btn btn-danger btn-block" id="dm-del">Borrar</button>
    `, { onMount(root) {
      root.querySelector("#dm-pag")?.addEventListener("click", () => {
        closeModal();
        guardarBote({ movs: boteMovs().map(x => { if (x.id !== m.id) return x; const { pagadoEl, ...r } = x; return m.pagado ? { ...r, pagado: false } : { ...r, pagado: true, pagadoEl: hoyISO() }; }) });
      });
      root.querySelector("#dm-del").addEventListener("click", () => confirmDialog("Borrar movimiento", "Desaparece del bote y no se puede recuperar.", "Borrar", () => { guardarBote({ movs: boteMovs().filter(x => x.id !== m.id) }); toast("Borrado"); }, true));
    } });
  }

  function openTarifasSheet() {
    const fila = (t) => `<div class="bote-tar"><input type="text" maxlength="40" aria-label="Concepto" placeholder="Concepto" value="${esc(t.nombre)}"><input type="text" inputmode="decimal" aria-label="Importe en euros" placeholder="€" value="${t.importe ? String(t.importe).replace(".", ",") : ""}"><button type="button" class="iconbtn" aria-label="Quitar"><svg viewBox="0 0 24 24">${ICONS.x}</svg></button></div>`;
    openSheet(`
      <h3 class="modal-title">Conceptos y precios</h3>
      <p class="hint" style="margin-bottom:14px">Los cambios valen para las multas nuevas. Las ya apuntadas no cambian.</p>
      <div class="field" id="ta-l">${boteTarifas().map(fila).join("")}</div>
      <button type="button" class="btn btn-ghost btn-block" id="ta-mas" style="margin-bottom:14px">Añadir concepto</button>
      <div class="bote-err" id="ta-err" role="alert"></div>
      <button type="button" class="btn btn-primary btn-block" id="ta-ok">Guardar</button>
    `, { onMount(root) {
      const l = root.querySelector("#ta-l");
      l.addEventListener("click", (e) => { const b = e.target.closest("button"); if (b) b.parentElement.remove(); });
      root.querySelector("#ta-mas").addEventListener("click", () => { l.appendChild(el(fila({ nombre: "", importe: 0 }))); l.lastElementChild.querySelector("input").focus(); });
      root.querySelector("#ta-ok").addEventListener("click", () => {
        const fs = [...l.querySelectorAll(".bote-tar")].map(f => { const [a, b] = f.querySelectorAll("input"); return { id: uid(), nombre: a.value.trim(), importe: leerImporte(b.value), vacia: !a.value.trim() && !b.value.trim() }; }).filter(f => !f.vacia);
        if (!fs.length || fs.some(f => !f.nombre || f.importe === null)) { root.querySelector("#ta-err").textContent = fs.length ? "Cada concepto necesita nombre e importe." : "Deja al menos un concepto."; return; }
        closeModal();
        guardarBote({ tarifas: fs.map(({ vacia, ...t }) => t) });
        toast("Guardado");
      });
    } });
  }

  /* ---------------------------------------------------------
     VIEW: Settings
     --------------------------------------------------------- */
  route("/settings", (view) => {
    view.appendChild(el(`
      <div class="pagehead">
        <div class="pagehead-left"><button class="iconbtn" id="back-btn" aria-label="Volver"><svg viewBox="0 0 24 24">${ICONS.back}</svg></button><h1>Ajustes</h1></div>
      </div>
    `));
    view.querySelector("#back-btn").addEventListener("click", () => goBack("/"));

    const card = el(`
      <div class="card">
        <div class="field">
          <label>Nombre del equipo</label>
          <input type="text" id="team-name" value="${esc(DB.team.name)}">
        </div>
      </div>
    `);
    view.appendChild(card);
    const teamNameInput = card.querySelector("#team-name");
    teamNameInput.addEventListener("change", (e) => {
      const newVal = e.target.value.trim() || "Mi Equipo";
      if (!isUnlocked()) {
        e.target.value = DB.team.name;
        requireAdmin(() => { DB.team.name = newVal; saveDB(); render(); toast("Guardado"); });
        return;
      }
      DB.team.name = newVal;
      saveDB();
      toast("Guardado");
    });

    view.appendChild(el(`<div class="section-title">Seguridad</div>`));
    const secCard = el(`<div class="card"></div>`);
    if (!isAdminConfigured()) {
      secCard.innerHTML = `
        <p class="hint" style="margin-bottom:14px">Activa una contraseña de administrador para que solo tú puedas crear partidos, registrar estadísticas o editar la plantilla. Cualquiera que abra este enlace podrá seguir consultando todo, pero no modificar nada sin la contraseña.</p>
        <div class="field"><label>Nueva contraseña</label><input type="password" id="sec-new1" autocomplete="new-password"></div>
        <div class="field"><label>Confirmar contraseña</label><input type="password" id="sec-new2" autocomplete="new-password"></div>
        <button class="btn btn-primary btn-block" id="sec-activate">Activar protección</button>
      `;
    } else {
      secCard.innerHTML = `
        <p class="hint" style="margin-bottom:14px">Protección activada. Este dispositivo está ${isUnlocked() ? "<b style='color:var(--good)'>desbloqueado (modo administrador)</b>" : "<b>en modo solo lectura</b>"}.</p>
        ${isUnlocked() ? `<button class="btn btn-ghost btn-block" id="sec-lock" style="margin-bottom:10px">Bloquear este dispositivo</button>` : `<button class="btn btn-primary btn-block" id="sec-unlock" style="margin-bottom:10px">Entrar como administrador</button>`}
        <button class="btn btn-ghost btn-block" id="sec-change" style="margin-bottom:10px">Cambiar contraseña</button>
        <button class="btn btn-danger btn-block" id="sec-disable">Desactivar protección</button>
      `;
    }
    view.appendChild(secCard);

    secCard.querySelector("#sec-activate")?.addEventListener("click", async () => {
      const n1 = secCard.querySelector("#sec-new1").value;
      const n2 = secCard.querySelector("#sec-new2").value;
      if (n1.length < 4) { toast("Mínimo 4 caracteres"); return; }
      if (n1 !== n2) { toast("Las contraseñas no coinciden"); return; }
      await setAdminPassword(n1);
      unlockAdmin();
      saveDB();
      render();
      toast("Protección activada");
    });
    secCard.querySelector("#sec-unlock")?.addEventListener("click", () => openUnlockPrompt(() => render()));
    secCard.querySelector("#sec-lock")?.addEventListener("click", () => {
      lockAdmin();
      render();
      toast("Dispositivo bloqueado");
    });
    secCard.querySelector("#sec-change")?.addEventListener("click", () => openChangePasswordSheet());
    secCard.querySelector("#sec-disable")?.addEventListener("click", () => openDisableProtectionFlow());

    view.appendChild(el(`<div class="section-title">Datos</div>`));
    const dataCard = el(`<div class="card"></div>`);
    const exportBtn = el(`<button class="btn btn-ghost btn-block" style="margin-bottom:10px"><svg viewBox="0 0 24 24">${ICONS.export}</svg>Exportar copia de seguridad</button>`);
    const importBtn = el(`<button class="btn btn-ghost btn-block" style="margin-bottom:10px">Importar copia de seguridad</button>`);
    const wipeBtn = el(`<button class="btn btn-danger btn-block">Borrar todos los datos</button>`);
    dataCard.appendChild(exportBtn);
    dataCard.appendChild(importBtn);
    dataCard.appendChild(wipeBtn);
    view.appendChild(dataCard);

    exportBtn.addEventListener("click", () => {
      const blob = new Blob([JSON.stringify(DB, null, 2)], { type: "application/json" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = `basketstats-backup-${new Date().toISOString().slice(0,10)}.json`;
      a.click();
      URL.revokeObjectURL(url);
      toast("Copia exportada");
    });

    importBtn.addEventListener("click", () => requireAdmin(() => {
      const input = document.createElement("input");
      input.type = "file";
      input.accept = "application/json";
      input.addEventListener("change", () => {
        const file = input.files[0];
        if (!file) return;
        const reader = new FileReader();
        reader.onload = () => {
          try {
            const data = JSON.parse(reader.result);
            if (!data.players || !data.games) throw new Error("Formato inválido");
            confirmDialog("Importar copia", "Esto sustituirá todos los datos actuales (los de todos los que usan este enlace) por los del archivo. ¿Continuar?", "Importar", () => {
              DB = data;
              if (!DB.team) DB.team = { name: "Mi Equipo" };
              saveDB();
              render();
              toast("Datos importados");
            }, true);
          } catch (e) {
            toast("Archivo no válido");
          }
        };
        reader.readAsText(file);
      });
      input.click();
    }));

    wipeBtn.addEventListener("click", () => requireAdmin(() => {
      confirmDialog("Borrar todos los datos", "Se eliminarán todos los jugadores, partidos y estadísticas de forma permanente para todo el mundo que use este enlace.", "Borrar todo", () => {
        DB = defaultDB();
        saveDB();
        go("/");
        toast("Datos borrados");
      }, true);
    }));

    view.appendChild(el(`<div class="section-title">Acerca de</div>`));
    view.appendChild(el(`<div class="card hint">Los partidos, jugadores y estadísticas se guardan en una base de datos compartida: todo el que abra este enlace ve los mismos datos en tiempo real. Si no hay conexión, la app sigue funcionando con la última copia guardada en este dispositivo y se sincroniza en cuanto vuelve la conexión. Usa "Exportar copia de seguridad" regularmente por si acaso.</div>`));
  });

  function openChangePasswordSheet() {
    openSheet(`
      <h3 class="modal-title">Cambiar contraseña</h3>
      <div class="field"><label>Contraseña actual</label><input type="password" id="cp-cur" autocomplete="current-password"></div>
      <div class="field"><label>Nueva contraseña</label><input type="password" id="cp-new1" autocomplete="new-password"></div>
      <div class="field"><label>Confirmar nueva contraseña</label><input type="password" id="cp-new2" autocomplete="new-password"></div>
      <div id="cp-err" class="hint" style="color:var(--critical);display:none;margin-bottom:8px"></div>
      <button class="btn btn-primary btn-block" id="cp-save">Guardar</button>
    `, {
      onMount(root) {
        root.querySelector("#cp-cur").focus();
        root.querySelector("#cp-save").addEventListener("click", async () => {
          const cur = root.querySelector("#cp-cur").value;
          const n1 = root.querySelector("#cp-new1").value;
          const n2 = root.querySelector("#cp-new2").value;
          const err = root.querySelector("#cp-err");
          const ok = await checkPassword(cur);
          if (!ok || n1.length < 4 || n1 !== n2) {
            err.textContent = !ok ? "La contraseña actual no es correcta" : (n1.length < 4 ? "La nueva contraseña debe tener al menos 4 caracteres" : "Las contraseñas nuevas no coinciden");
            err.style.display = "block";
            return;
          }
          await setAdminPassword(n1);
          saveDB();
          closeModal();
          toast("Contraseña actualizada");
        });
      }
    });
  }

  function openDisableProtectionFlow() {
    openSheet(`
      <h3 class="modal-title">Desactivar protección</h3>
      <p class="hint" style="margin-bottom:14px">Cualquiera con el enlace podrá añadir y modificar datos. Confirma tu contraseña para continuar.</p>
      <div class="field"><input type="password" id="dp-cur" placeholder="Contraseña actual" autocomplete="current-password"></div>
      <div id="dp-err" class="hint" style="color:var(--critical);display:none;margin-bottom:8px">Contraseña incorrecta</div>
      <button class="btn btn-danger btn-block" id="dp-save">Desactivar protección</button>
    `, {
      onMount(root) {
        root.querySelector("#dp-cur").focus();
        root.querySelector("#dp-save").addEventListener("click", async () => {
          const cur = root.querySelector("#dp-cur").value;
          const ok = await checkPassword(cur);
          const err = root.querySelector("#dp-err");
          if (!ok) { err.style.display = "block"; return; }
          DB.admin = undefined;
          saveDB();
          closeModal();
          render();
          toast("Protección desactivada");
        });
      }
    });
  }

  /* ---------------------------------------------------------
     Init
     --------------------------------------------------------- */
  const adminToggleBtn = document.getElementById("admin-toggle");
  adminToggleBtn.addEventListener("click", () => go("/settings"));

  // Sin "arrastrar para refrescar". En Android lo hace el CSS (overscroll-behavior
  // en html); en iPhone además se corta el gesto, pero solo estando arriba del
  // todo: un touchmove no pasivo permanente frena el scroll de toda la app.
  if (/iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1)) {
    let toqueX = 0, toqueY = 0, puesto = false;
    const cortar = (e) => {
      if (e.touches.length > 1 || !e.cancelable) return;
      const dx = e.touches[0].clientX - toqueX, dy = e.touches[0].clientY - toqueY;
      if (dy <= 0 || Math.abs(dx) > dy || window.scrollY > 0) return;
      // Si hay una ventana o lista con scroll propio que aún puede subir, se deja.
      for (let n = e.target; n && n !== document.body && n.nodeType === 1; n = n.parentElement) {
        if (n.scrollTop > 0) return;
      }
      e.preventDefault();
    };
    const revisar = () => {
      const arriba = window.scrollY <= 0;
      if (arriba === puesto) return;
      puesto = arriba;
      if (arriba) document.addEventListener("touchmove", cortar, { passive: false });
      else document.removeEventListener("touchmove", cortar, { passive: false });
    };
    document.addEventListener("touchstart", (e) => { toqueX = e.touches[0].clientX; toqueY = e.touches[0].clientY; }, { passive: true });
    window.addEventListener("scroll", revisar, { passive: true });
    revisar();
  }

  render();
  initCloudSync();

  // Register service worker for installable/offline PWA (best-effort).
  if ("serviceWorker" in navigator) {
    // Cada vez que se abre la app (y al volver a ella) se busca una versión
    // nueva. Cuando la encuentra, se recarga sola para mostrarla.
    let recargando = false;
    navigator.serviceWorker.addEventListener("controllerchange", () => {
      if (recargando) return;
      recargando = true;
      location.reload();
    });
    window.addEventListener("load", () => {
      navigator.serviceWorker.register("sw.js", { updateViaCache: "none" }).then(reg => {
        reg.update();
        document.addEventListener("visibilitychange", () => { if (!document.hidden) reg.update(); });
      }).catch(() => {});
    });
  }
})();
