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

  function renderAdminBadge() {
    const btn = document.getElementById("admin-toggle");
    if (!btn) return;
    if (!isAdminConfigured()) { btn.style.display = "none"; return; }
    btn.style.display = "flex";
    if (isUnlocked()) {
      btn.classList.add("unlocked");
      btn.innerHTML = `<svg viewBox="0 0 24 24">${ICONS.unlock}</svg><span>Admin</span>`;
    } else {
      btn.classList.remove("unlocked");
      btn.innerHTML = `<svg viewBox="0 0 24 24">${ICONS.lock}</svg><span>Solo lectura</span>`;
    }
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
    if (isNavigation) window.scrollTo(0, 0);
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
    view.querySelectorAll(".stat-tile .v, .hero-wl span, .pod-val").forEach(n => {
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
    else if (path.startsWith("/settings")) tab = "settings";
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
    modalRoot.querySelector(".modal-backdrop").addEventListener("click", () => { closeModal(); if (onClose) onClose(); });
    if (onMount) onMount(modalRoot);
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
    const games = [...DB.games].sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
    const live = games.filter(g => g.status === "live");
    const finished = games.filter(g => g.status === "final");
    const decided = finished.filter(g => g.oppScore !== null && g.oppScore !== undefined);
    const wins = decided.filter(g => teamScore(g) > g.oppScore).length;
    const losses = decided.filter(g => teamScore(g) < g.oppScore).length;
    const draws = decided.length - wins - losses;

    view.appendChild(el(`
      <div class="pagehead">
        <div>
          <h1>${esc(DB.team.name)}</h1>
          <div class="sub">${games.length} partido${games.length === 1 ? "" : "s"} registrado${games.length === 1 ? "" : "s"}</div>
        </div>
        <button class="iconbtn" id="new-game-btn"><svg viewBox="0 0 24 24">${ICONS.plus}</svg></button>
      </div>
    `));

    if (decided.length > 0) {
      view.appendChild(el(`
        <div class="hero-record">
          <div class="hero-crest"><img src="logo-chavalitros-trim.png" alt="${esc(DB.team.name)}"></div>
          <div class="hero-stats">
            <div class="hero-wl">
              <span class="w">${wins}V</span><span class="sep">·</span><span class="l">${losses}D</span>${draws ? `<span class="sep">·</span><span class="d">${draws}E</span>` : ""}
            </div>
            <div class="hero-form">${decided.slice(0, 5).reverse().map(g => { const w = teamScore(g) > g.oppScore, l = teamScore(g) < g.oppScore; return `<i class="${w ? "w" : l ? "l" : "d"}" title="${esc(g.opponent || "")}">${w ? "V" : l ? "D" : "E"}</i>`; }).join("")}<span class="hero-streak">${streakText(decided)}</span></div>
          </div>
        </div>
      `));
      const star = lastGameStar(decided[0] || finished[0]);
      if (star) {
        const card = el(`
          <div class="star-card">
            <div class="star-av">${avatarSVG(star.player, { bust: true })}</div>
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
    return DB.games.find(g => {
      if ((g.opponent || "").trim().toUpperCase() !== rivalNorm) return false;
      if (diaFbm && g.date) return g.date === diaFbm;
      return true;
    }) || null;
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

  function renderLiga(container) {
    container.innerHTML = `<p class="hint" style="margin-top:4px">Cargando liga…</p>`;
    fetch("calendario.json", { cache: "no-store" })
      .then(r => { if (!r.ok) throw new Error(); return r.json(); })
      .then(c => { ligaData = c; pintarLiga(container); })
      .catch(() => {
        container.innerHTML = "";
        container.appendChild(el(emptyState(ICONS.calendar, "No se pudo cargar la liga", "Revisa la conexión e inténtalo de nuevo.")));
      });
  }

  function pintarLiga(container) {
    const c = ligaData;
    container.innerHTML = "";
    const partidos = c.partidos || [];
    const ahora = Date.now();
    const proximo = partidos.find(p => !p.jugado && p.fecha && new Date(p.fecha).getTime() >= ahora)
      || partidos.find(p => !p.jugado);

    // El próximo partido solo se muestra en la pestaña Clasificación.
    const pintarProximo = (destino) => {
      if (!proximo) return;
      const f = fmtFecha(proximo.fecha);
      const filaRival = (c.clasificacion || []).find(e => e.nombre.toUpperCase() === (proximo.rival || "").toUpperCase());
      const rivalInfo = filaRival
        ? `<div class="game-meta rival-info">Puesto <b>${filaRival.puesto}º</b> · <span class="rv-w">${filaRival.pg}V</span> <span class="rv-l">${filaRival.pp}D</span></div>`
        : "";
      destino.insertAdjacentHTML("beforeend", `<div class="section-title">Próximo partido de liga</div>`);
      const tarjeta = el(`
        <div class="card next-match">
          <div class="game-vs">${proximo.esLocal ? "vs" : "@"} <b>${esc(proximo.rival)}</b></div>
          ${rivalInfo}
          <div class="game-meta" style="font-size:15px;color:var(--text-primary);margin-top:6px">${f.dia} · ${f.hora}</div>
          <div class="game-meta">${formatCampo(proximo.campo)}</div>
          <div class="cal-link-hint">Ver equipo <svg viewBox="0 0 24 24">${ICONS.chevron}</svg></div>
        </div>`);
      tarjeta.addEventListener("click", () => irAEquipo(proximo.rival, container));
      destino.appendChild(tarjeta);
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
    const wrap = el(`
      <div class="table-wrap no-fade"><table class="stats-table standings">
        <thead><tr><th>#</th><th>Equipo</th><th>PJ</th><th>PG</th><th>PP</th><th>PF</th><th>PC</th><th>Pts</th></tr></thead>
        <tbody>${c.clasificacion.map(e => `
          <tr class="${[e.nombre.toUpperCase() === mio ? "mine" : "", posClass(e)].join(" ").trim()}">
            <td>${e.puesto ?? ""}</td><td>${esc(e.nombre)}</td><td>${e.pj}</td><td>${e.pg}</td><td>${e.pp}</td>
            <td>${e.pf}</td><td>${e.pc}</td><td><b>${e.puntos}</b></td>
          </tr>`).join("")}
        </tbody></table></div>`);
    wrap.querySelectorAll("tbody tr").forEach((tr, i) => {
      tr.addEventListener("click", () => irAEquipo(c.clasificacion[i].nombre, container));
    });
    cuerpo.appendChild(wrap);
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
          ${irAlPartido ? `<svg class="cal-go" viewBox="0 0 24 24">${ICONS.chevron}</svg>` : ""}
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
      const pendiente = todos.filter(p => !p.jugado).sort((a, b) => numJ(a.jornada) - numJ(b.jornada))[0];
      ligaJornada = pendiente ? pendiente.jornada : jornadas[jornadas.length - 1];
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
        centro = `<span class="gr-score gr-pending">${f ? `${esc(f.dia)}<br>${esc(f.hora)}` : "—"}</span>`;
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
  const SKINS = ["#f6d5b8", "#e9b98f", "#c98e64", "#9a6240", "#5f3b26"];
  const HAIR_COLORS = ["#1b1410", "#4a2c17", "#8a5a2b", "#d1a24a", "#c2511f", "#8d8d95"];
  const HAIR_STYLES = ["Corto", "Rapado", "Afro", "Coleta", "Cinta", "Calvo"];
  const ATTRS = [
    { key: "ANO", name: "Anotación", unit: "pts/partido", fmt: r => fmtAvg(r.ano) },
    { key: "REB", name: "Rebote", unit: "reb/partido", fmt: r => fmtAvg(r.reb) },
    { key: "PAS", name: "Pase", unit: "ast/partido", fmt: r => fmtAvg(r.pas) },
    { key: "DEF", name: "Defensa", unit: "robos+tapones/partido", fmt: r => fmtAvg(r.def) },
    { key: "TIR", name: "Eficacia de tiro", unit: "pts por tiro", fmt: r => r.tir.toFixed(2) },
    { key: "IMP", name: "Impacto", unit: "valoración/partido", fmt: r => fmtAvg(r.imp) },
  ];
  const ATTR_W = { ANO: 0.26, TIR: 0.16, REB: 0.14, PAS: 0.14, DEF: 0.14, IMP: 0.16 };

  function hashStr(s) {
    let h = 2166136261;
    for (const ch of String(s)) { h ^= ch.charCodeAt(0); h = Math.imul(h, 16777619); }
    return h >>> 0;
  }
  function avatarCfg(p) {
    const a = p.avatar || {};
    const h = hashStr(p.id || p.name || "x");
    return {
      skin: a.skin ?? (photoFor(p) ? (PHOTO_SKIN[normNombre(p.name)] ?? 1) : h % 5),
      style: a.style ?? (h >>> 3) % 6,
      hc: a.hc ?? (h >>> 6) % 6,
      beard: a.beard ?? ((h >>> 9) % 4 === 0),
    };
  }
  // Foto del jugador (si hay): la de la plantilla, por nombre sin acentos.
  const normNombre = (n) => String(n || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/[^a-z]/g, "");
  function photoFor(p) { return p.photo || (window.BS_PHOTOS || {})[normNombre(p.name)] || null; }
  let photoSeq = 0;
  // Tono de piel del cuerpo cuando el jugador tiene foto (0 más claro ... 4 más oscuro).
  const PHOTO_SKIN = { leo: 0, samu: 1, pedro: 0, oriol: 0, alex: 0, kike: 2 };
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
    const sc = { ANO: scale("ano"), REB: scale("reb"), PAS: scale("pas"), DEF: scale("def"), TIR: scale("tir"), IMP: scale("imp") };
    raw.forEach(r => {
      const a = { ANO: sc.ANO(r.ano), REB: sc.REB(r.reb), PAS: sc.PAS(r.pas), DEF: sc.DEF(r.def), TIR: sc.TIR(r.tir), IMP: sc.IMP(r.imp) };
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

  /* ---------- Avatar ---------- */
  function shade(hex, f) {
    const n = parseInt(hex.slice(1), 16);
    const c = (v) => Math.max(0, Math.min(255, Math.round(v * f)));
    return `rgb(${c(n >> 16)},${c((n >> 8) & 255)},${c(n & 255)})`;
  }
  function hairSVG(cfg, hairC, part) {
    // part "back" se pinta antes de la cabeza; "front" después
    const s = cfg.style;
    if (part === "back") {
      if (s === 2) return `<circle cx="100" cy="54" r="34" fill="${hairC}"/>`;
      if (s === 3) return `<g class="av-pony"><ellipse cx="131" cy="66" rx="9" ry="17" fill="${hairC}" transform="rotate(-18 131 66)"/></g>`;
      return "";
    }
    if (s === 5) return `<ellipse cx="92" cy="47" rx="9" ry="4" fill="#fff" opacity=".28"/>`;
    const cap = `M75 67 Q74 40 100 40 Q126 40 125 67 Q118 53 100 53 Q82 53 75 67Z`;
    if (s === 1) return `<path d="M76 62 Q78 44 100 44 Q122 44 124 62 Q112 52 100 52 Q88 52 76 62Z" fill="${hairC}" opacity=".7"/>`;
    if (s === 2) return `<path d="M76 62 Q80 46 100 46 Q120 46 124 62 Q112 54 100 54 Q88 54 76 62Z" fill="${hairC}"/>`;
    if (s === 4) return `<path d="${cap}" fill="${hairC}"/><rect x="74" y="54" width="52" height="7" rx="3.5" fill="#ff7a1a"/><rect x="74" y="54" width="52" height="2" rx="1" fill="#fff" opacity=".35"/>`;
    return `<path d="${cap}" fill="${hairC}"/>`;
  }
  // Personaje completo (0..200 x 0..300). bust = solo cabeza y hombros.
  function avatarBody(p, { number, bust } = {}) {
    const cfg = avatarCfg(p);
    const skin = SKINS[cfg.skin], skinD = shade(skin, 0.86), hairC = HAIR_COLORS[cfg.hc];
    const num = number ?? (p.number ?? "");
    const jersey = "#ff7a1a", jerseyD = "#e0560a", trim = "#161922";
    const legs = bust ? "" : `
      <rect x="78" y="200" width="17" height="70" rx="8" fill="${skin}"/>
      <rect x="105" y="200" width="17" height="70" rx="8" fill="${skin}"/>
      <rect x="78" y="236" width="17" height="14" fill="#f4f5f8"/><rect x="105" y="236" width="17" height="14" fill="#f4f5f8"/>
      <rect x="78" y="240" width="17" height="3" fill="${jersey}"/><rect x="105" y="240" width="17" height="3" fill="${jersey}"/>
      <path d="M70 270 h27 a6 6 0 0 1 6 6 v8 h-36 a3 3 0 0 1 -3 -3z" fill="#f4f5f8"/><rect x="67" y="280" width="36" height="5" rx="2.5" fill="${jerseyD}"/>
      <path d="M130 270 h-27 a6 6 0 0 0 -6 6 v8 h36 a3 3 0 0 0 3 -3z" fill="#f4f5f8" transform="translate(0 0)"/><rect x="97" y="280" width="36" height="5" rx="2.5" fill="${jerseyD}"/>
      <path d="M70 176 H130 L135 224 H104 L100 208 L96 224 H65 Z" fill="${trim}"/>
      <path d="M70 176 H75 L70 224 H65Z M130 176 H125 L130 224 H135Z" fill="${jersey}"/>`;
    const armL = `<g class="av-arm av-arm-l"><path d="M66 121 L55 178" stroke="${skin}" stroke-width="13" stroke-linecap="round" fill="none"/><path d="M66 121 L61 149" stroke="${jersey}" stroke-width="18" stroke-linecap="round" fill="none"/><circle cx="54.5" cy="180" r="7.5" fill="${skin}"/></g>`;
    const armR = `<g class="av-arm av-arm-r"><path d="M134 121 L145 178" stroke="${skin}" stroke-width="13" stroke-linecap="round" fill="none"/><path d="M134 121 L139 149" stroke="${jersey}" stroke-width="18" stroke-linecap="round" fill="none"/><circle cx="145.5" cy="180" r="7.5" fill="${skin}"/></g>`;
    const torso = `
      <path d="M64 120 Q66 108 84 106 L116 106 Q134 108 136 120 L139 188 Q100 197 61 188 Z" fill="${jersey}"/>
      <path d="M84 106 Q100 124 116 106" fill="${skinD}"/>
      <path d="M64 120 Q66 108 84 106 L88 108 Q72 112 70 124Z M136 120 Q134 108 116 106 L112 108 Q128 112 130 124Z" fill="${jerseyD}" opacity=".55"/>
      <path d="M61 188 Q100 197 139 188 L139 183 Q100 192 61 183Z" fill="${trim}"/>
      <text x="100" y="161" text-anchor="middle" font-family="'Barlow Condensed',Impact,sans-serif" font-weight="800" font-size="${String(num).length > 1 ? 37 : 42}" fill="#fff" stroke="${trim}" stroke-width="1.2" paint-order="stroke">${esc(num)}</text>`;
    const photo = photoFor(p);
    const pid = "ph" + (++photoSeq);
    const head = photo ? `
      <rect x="92" y="92" width="16" height="22" rx="6" fill="${skinD}"/>
      <clipPath id="${pid}"><circle cx="100" cy="64" r="36"/></clipPath>
      <circle cx="100" cy="64" r="38.5" fill="#fff"/>
      <image href="${photo}" x="64" y="28" width="72" height="72" preserveAspectRatio="xMidYMid slice" clip-path="url(#${pid})"/>` : `
      <rect x="92" y="92" width="16" height="22" rx="6" fill="${skinD}"/>
      ${hairSVG(cfg, hairC, "back")}
      <circle cx="75" cy="73" r="5.5" fill="${skinD}"/><circle cx="125" cy="73" r="5.5" fill="${skinD}"/>
      <ellipse cx="100" cy="70" rx="25" ry="28" fill="${skin}"/>
      ${cfg.beard ? `<path d="M76 72 Q77 99 100 99 Q123 99 124 72 Q119 90 100 90 Q81 90 76 72Z" fill="${hairC}"/>` : ""}
      <g class="av-eyes"><ellipse cx="91" cy="70" rx="2.7" ry="3.2" fill="#1b1410"/><ellipse cx="109" cy="70" rx="2.7" ry="3.2" fill="#1b1410"/></g>
      <path d="M86 62 Q91 59.5 96 62 M104 62 Q109 59.5 114 62" stroke="${shade(hairC === "#1b1410" ? "#3a2a20" : hairC, 1)}" stroke-width="2.2" fill="none" stroke-linecap="round"/>
      <path d="M92 82 Q100 89 108 82" stroke="#3a1d12" stroke-width="2.4" fill="none" stroke-linecap="round"/>
      ${hairSVG(cfg, hairC, "front")}`;
    return { legs, torso, armL, armR, head };
  }
  function avatarSVG(p, opts = {}) {
    const b = avatarBody(p, opts);
    const vb = opts.bust ? "46 16 108 116" : "0 0 200 300";
    return `<svg class="avatar-svg" viewBox="${vb}" xmlns="http://www.w3.org/2000/svg" aria-hidden="true"><g class="av-body">${b.legs}${b.armL}${b.armR}${b.torso}${b.head}</g></svg>`;
  }

  /* ---------- Carta ---------- */
  function playerCard(p, rt, { big } = {}) {
    const tier = rt ? rt.tier : "bronze";
    const a = rt ? rt.attrs : null;
    const cell = (k) => `<div class="fc-st"><b>${a ? a[k] : "–"}</b><span>${k}</span></div>`;
    return `
      <div class="fcard-wrap ${big ? "big" : ""}" data-pid="${esc(p.id)}">
        <div class="fcard tier-${tier} ${rt ? "" : "nodata"}">
          <div class="fc-in">
            <div class="fc-shine"></div>
            <div class="fc-pattern"></div>
            <div class="fc-left">
              <div class="fc-ovr">${rt ? rt.ovr : "--"}</div>
              <div class="fc-pos">${esc(posAbbr(p))}</div>
              <div class="fc-sep"></div>
              <img class="fc-crest" src="logo-chavalitros-trim.png" alt="">
              <div class="fc-num">${p.number !== undefined && p.number !== null ? "#" + esc(p.number) : ""}</div>
            </div>
            <div class="fc-avatar">${avatarSVG(p, { bust: true })}</div>
            ${rt && rt.top ? `<div class="fc-crown" title="Mejor valoración del equipo">★</div>` : ""}
            <div class="fc-name">${esc(p.name.toUpperCase())}</div>
            <div class="fc-line"></div>
            <div class="fc-stats">${a ? ["ANO", "REB", "PAS", "DEF", "TIR", "IMP"].map(cell).join("") : `<div class="fc-nodata">Sin partidos</div>`}</div>
          </div>
        </div>
      </div>`;
  }

  // Inclinación 3D + reflejo siguiendo el dedo / ratón
  function initCardTilt(root) {
    root.querySelectorAll(".fcard-wrap").forEach(w => {
      const c = w.querySelector(".fcard");
      if (!c || c._tilt) return;
      c._tilt = true;
      const move = (e) => {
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

  /* ---------- Escenario con movimientos ---------- */
  function stageSVG(p) {
    const b = avatarBody(p, {});
    return `
    <svg class="stage-svg" viewBox="0 0 360 300" xmlns="http://www.w3.org/2000/svg">
      <defs>
        <linearGradient id="stFloor" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#3b2214"/><stop offset="1" stop-color="#1d1109"/></linearGradient>
        <radialGradient id="stSpot" cx="50%" cy="0%" r="90%"><stop offset="0" stop-color="#ffd9a8" stop-opacity=".55"/><stop offset="1" stop-color="#ffd9a8" stop-opacity="0"/></radialGradient>
        <linearGradient id="stCone" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#ffe2bd" stop-opacity=".30"/><stop offset="1" stop-color="#ffe2bd" stop-opacity="0"/></linearGradient>
      </defs>
      <rect width="360" height="300" fill="#0f121a"/>
      <g opacity=".5">${Array.from({ length: 9 }, (_, i) => `<circle cx="${20 + i * 42}" cy="${30 + (i % 3) * 14}" r="${1 + (i % 2)}" fill="#ff9b4a" opacity="${0.3 + (i % 4) * 0.12}"/>`).join("")}</g>
      <path d="M40 0 H320 L380 300 H-20Z" fill="url(#stCone)"/>
      <rect x="0" y="262" width="360" height="38" fill="url(#stFloor)"/>
      <ellipse cx="180" cy="270" rx="170" ry="26" fill="url(#stSpot)"/>
      <path d="M0 262 H360" stroke="#ff7a1a" stroke-opacity=".55" stroke-width="2"/>
      <path d="M30 286 H330 M60 276 H300" stroke="#fff" stroke-opacity=".07" stroke-width="1"/>
      <g class="hoop">
        <rect x="331" y="110" width="8" height="154" fill="#39404f"/>
        <rect x="322" y="38" width="8" height="74" rx="3" fill="#dfe4ee"/><rect x="323.5" y="72" width="5" height="26" rx="2" fill="#ff7a1a"/>
        <rect x="329" y="82" width="8" height="5" fill="#39404f"/>
        <path d="M329 86 H330" stroke="#ff7a1a"/>
        <g class="hoop-net" style="transform-origin:296px 86px"><path d="M277 88 L284 118 M287 90 L290 120 M297 90 L297 121 M307 90 L304 120 M317 88 L310 118 M281 100 H313 M285 112 H309" stroke="#f4f5f8" stroke-opacity=".75" stroke-width="1.4" fill="none"/></g>
        <ellipse cx="297" cy="86" rx="21" ry="5" fill="none" stroke="#ff7a1a" stroke-width="3.5"/>
      </g>
      <ellipse class="stage-shadow" cx="110" cy="284" rx="34" ry="6" fill="#000" opacity=".45"/>
      <g transform="translate(40 62.7) scale(.78)">
        <g class="av-body">
          ${b.legs}
          ${b.armL}${b.armR}
          ${b.torso}${b.head}
          <g transform="translate(150 178)"><g class="av-ball-x"><g class="av-ball-y"><g class="av-ball">
            <circle r="13.5" fill="#ff8a2b" stroke="#7a2e00" stroke-width="1.4"/>
            <path d="M-13.5 0 H13.5 M0 -13.5 V13.5 M-9.5 -9.5 Q0 0 -9.5 9.5 M9.5 -9.5 Q0 0 9.5 9.5" stroke="#7a2e00" stroke-width="1.3" fill="none"/>
          </g></g></g></g>
        </g>
      </g>
      <g class="stage-fx"></g>
    </svg>`;
  }
  const MOVES = [
    { id: "dribble", label: "Regate", ms: 2600 },
    { id: "shoot", label: "Tiro", ms: 2700 },
    { id: "dunk", label: "Mate", ms: 2900 },
    { id: "celebrate", label: "Celebrar", ms: 2600 },
  ];
  function confetti(host) {
    const cols = ["#ff7a1a", "#ffcf5c", "#3987e5", "#d55181", "#19c38a", "#fff"];
    for (let i = 0; i < 34; i++) {
      const s = document.createElement("i");
      s.className = "cf";
      s.style.left = (30 + Math.random() * 40) + "%";
      s.style.background = cols[i % cols.length];
      s.style.setProperty("--dx", ((Math.random() - 0.5) * 220).toFixed(0) + "px");
      s.style.setProperty("--dy", (120 + Math.random() * 120).toFixed(0) + "px");
      s.style.setProperty("--rot", (Math.random() * 720 - 360).toFixed(0) + "deg");
      s.style.animationDelay = (Math.random() * 0.25).toFixed(2) + "s";
      host.appendChild(s);
      setTimeout(() => s.remove(), 2200);
    }
  }
  function mountStage(host, p) {
    host.innerHTML = stageSVG(p);
    let timer = null;
    const svg = host.querySelector("svg");
    const play = (id) => {
      const mv = MOVES.find(m => m.id === id);
      if (!mv) return;
      clearTimeout(timer);
      MOVES.forEach(m => svg.classList.remove("mv-" + m.id));
      void svg.getBoundingClientRect();
      svg.classList.add("mv-" + id);
      host.closest(".pstage-wrap")?.querySelectorAll(".mv-btn").forEach(b => b.classList.toggle("on", b.dataset.mv === id));
      if (id === "celebrate") confetti(host);
      if (id === "shoot" || id === "dunk") setTimeout(() => { svg.classList.add("swish"); setTimeout(() => svg.classList.remove("swish"), 700); }, id === "shoot" ? 1900 : 1500);
      timer = setTimeout(() => {
        svg.classList.remove("mv-" + id);
        host.closest(".pstage-wrap")?.querySelectorAll(".mv-btn").forEach(b => b.classList.remove("on"));
      }, mv.ms);
    };
    host.addEventListener("click", () => play(MOVES[Math.floor(Math.random() * MOVES.length)].id));
    return play;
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
        w.addEventListener("click", () => go("/player/" + p.id));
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
            <div class="ri-av">${avatarSVG(p, { bust: true })}</div>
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

  /* ---------- Editor de avatar (en el formulario de jugador) ---------- */
  function avatarEditorHTML(existing) {
    const cfg = avatarCfg(existing || { id: "nuevo" });
    return `
      <div class="field">
        <label>Avatar</label>
        <div class="av-editor">
          <div class="av-prev" id="af-prev"></div>
          <div class="av-opts">
            <div class="av-row" id="af-skin">${SKINS.map((c, i) => `<button type="button" class="sw ${cfg.skin === i ? "on" : ""}" data-v="${i}" style="background:${c}" aria-label="Piel ${i + 1}"></button>`).join("")}</div>
            <div class="av-row" id="af-hc">${HAIR_COLORS.map((c, i) => `<button type="button" class="sw ${cfg.hc === i ? "on" : ""}" data-v="${i}" style="background:${c}" aria-label="Pelo ${i + 1}"></button>`).join("")}</div>
            <div class="av-row" id="af-style">${HAIR_STYLES.map((n, i) => `<button type="button" class="chip ${cfg.style === i ? "on" : ""}" data-v="${i}">${n}</button>`).join("")}</div>
            <div class="av-row"><button type="button" class="chip ${cfg.beard ? "on" : ""}" id="af-beard">Barba</button></div>
          </div>
        </div>
      </div>`;
  }
  function mountAvatarEditor(root, existing) {
    const cur = { ...avatarCfg(existing || { id: "nuevo" }) };
    const prev = root.querySelector("#af-prev");
    const draw = () => {
      const num = root.querySelector("#pf-number")?.value;
      prev.innerHTML = avatarSVG({ id: existing ? existing.id : "nuevo", name: "x", number: num === "" ? undefined : num, avatar: cur }, { bust: true, number: num });
    };
    const bind = (sel, key) => root.querySelectorAll(sel + " [data-v]").forEach(b => b.addEventListener("click", () => {
      cur[key] = Number(b.dataset.v);
      root.querySelectorAll(sel + " [data-v]").forEach(x => x.classList.toggle("on", x === b));
      draw();
    }));
    bind("#af-skin", "skin"); bind("#af-hc", "hc"); bind("#af-style", "style");
    root.querySelector("#af-beard").addEventListener("click", (e) => { cur.beard = !cur.beard; e.currentTarget.classList.toggle("on", cur.beard); draw(); });
    root.querySelector("#pf-number")?.addEventListener("input", draw);
    draw();
    return () => ({ ...cur });
  }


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

  function gameCard(g) {
    const us = teamScore(g);
    const hasRivalScore = g.oppScore !== null && g.oppScore !== undefined;
    const them = g.oppScore || 0;
    const d = g.date ? new Date(g.date) : new Date(g.createdAt);
    const dateStr = d.toLocaleDateString("es-ES", { day: "2-digit", month: "short" });
    const isLive = g.status === "live";
    const isWin = !isLive && hasRivalScore && us > them;
    const isLose = !isLive && hasRivalScore && us < them;
    const result = g.status === "final" && hasRivalScore ? (isWin ? " · Victoria" : isLose ? " · Derrota" : " · Empate") : "";
    const card = el(`
      <a class="game-card ${isLive ? "is-live" : isWin ? "is-win" : isLose ? "is-lose" : ""}" href="#/game/${g.id}">
        <div class="game-card-top">
          <div class="game-vs">vs <b>${esc(g.opponent || "Rival")}</b></div>
          <span class="badge ${isLive ? "badge-live" : "badge-final"}">${isLive ? "En vivo" : "Final"}</span>
        </div>
        <div class="game-score">
          <span class="us">${us}</span>
          ${hasRivalScore ? `<span class="dash">–</span><span class="them">${them}</span>` : `<span class="them-label">puntos</span>`}
        </div>
        <div class="game-meta">${dateStr}${result}</div>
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
          <h1 style="font-size:17px">${esc(DB.team.name)}</h1>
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
      <div class="live-sticky">
        <div class="mini-score">
          <span class="mini-us tabular">${us}</span>
          <span class="mini-us-label">PTS</span>
          <span class="mini-vs">vs ${esc(game.opponent)}</span>
          ${isFinal ? `<span class="mini-q">FINAL</span>` : `<button type="button" class="mini-finish-btn" id="finish-game-btn">Finalizar partido</button>`}
        </div>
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
      ${avatarEditorHTML(existing)}
      <button class="btn btn-primary btn-block" id="pf-save">${existing ? "Guardar cambios" : "Añadir jugador"}</button>
    `, {
      onMount(root) {
        root.querySelector("#pf-name").focus();
        const getAvatar = mountAvatarEditor(root, existing);
        root.querySelector("#pf-save").addEventListener("click", () => {
          const name = root.querySelector("#pf-name").value.trim();
          if (!name) { toast("Escribe un nombre"); return; }
          const number = root.querySelector("#pf-number").value;
          const position = root.querySelector("#pf-position").value;
          if (existing) {
            existing.name = name;
            existing.number = number === "" ? undefined : parseInt(number, 10);
            existing.position = position;
            existing.avatar = getAvatar();
          } else {
            DB.players.push({ id: uid(), name, number: number === "" ? undefined : parseInt(number, 10), position, avatar: getAvatar(), createdAt: Date.now() });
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
            <h1 style="font-size:26px">${esc(player.name)}</h1>
          </div>
        </div>
        <button class="iconbtn" id="edit-player-btn"><svg viewBox="0 0 24 24">${ICONS.edit}</svg></button>
      </div>
    `);
    view.appendChild(playerHead);
    playerHead.querySelector("#back-btn").addEventListener("click", () => goBack("/roster"));

    const ratings = computeRatings();
    const rt = ratings[player.id];
    const stageWrap = el(`<div class="pstage-wrap"><div class="pstage"></div><div class="mv-row">${MOVES.map(m => `<button type="button" class="mv-btn" data-mv="${m.id}">${m.label}</button>`).join("")}</div><div class="pstage-hint">Toca al jugador o elige un movimiento</div></div>`);
    view.appendChild(stageWrap);
    const playMove = mountStage(stageWrap.querySelector(".pstage"), player);
    stageWrap.querySelectorAll(".mv-btn").forEach(b => b.addEventListener("click", () => playMove(b.dataset.mv)));
    setTimeout(() => playMove("celebrate"), 450);

    const cardHero = el(`<div class="card-hero">${playerCard(player, rt, { big: true })}</div>`);
    view.appendChild(cardHero);
    initCardTilt(cardHero);
    if (rt) {
      const bars = el(`<div class="card attr-card"><div class="attr-title">Atributos <small>vs. el resto de la plantilla</small></div></div>`);
      ATTRS.forEach((at, i) => {
        const v = rt.attrs[at.key];
        bars.appendChild(el(`
          <div class="attr-row">
            <div class="attr-k"><b>${at.key}</b><span>${at.name}</span></div>
            <div class="attr-bar"><i style="--w:${v}%;--d:${i * 70}ms"></i></div>
            <div class="attr-v tabular">${v}</div>
            <div class="attr-raw">${at.fmt(rt.raw)} <small>${at.unit}</small></div>
          </div>`));
      });
      view.appendChild(bars);
    }

    const pmStats = seasonPMStats(player.id);
    const minAvg = seasonMinAvg(player.id);

    view.appendChild(el(`<div class="section-title">Promedios de temporada (${gp} PJ)</div>`));
    view.appendChild(el(`
      <div class="stat-tiles">
        ${statTile(fmtAvg(avg(s.pts, gp)), "PTS")}
        ${statTile(fmtAvg(avg(s.reb, gp)), "REB")}
        ${statTile(fmtAvg(avg(s.ast, gp)), "AST")}
        ${statTile(fmtAvg(avg(s.stl, gp)), "ROB")}
        ${statTile(fmtAvg(avg(s.blk, gp)), "TAP")}
        ${statTile(fmtAvg(avg(s.tov, gp)), "PÉRD")}
        ${statTile(fmtMinSec(minAvg === null ? null : Math.round(minAvg)), "MIN")}
        ${statTile(pmStats.avg === null ? "—" : fmtSigned(Math.round(pmStats.avg * 10) / 10), "+/-")}
        ${statTile(fmtAvg(avg(valoracion(s), gp)), "VAL")}
      </div>
    `));

    view.appendChild(el(`<div class="section-title">Totales acumulados</div>`));
    const totalsCard = el(`<div class="card">
      <div class="stat-tiles">
        ${statTile(s.pts, "PTS TOT.")}
        ${statTile(s.reb, "REB")}
        ${statTile(s.ast, "AST")}
        ${statTile(s.foul, "FALTAS")}
        ${statTile(s.fouled, "F. RECIB.")}
        ${statTile(fmtSigned(pmStats.total), "+/- TOT.")}
      </div>
      <div class="pct-line" style="margin-top:14px">
        <span>TC <b>${pctStr(s.fgm, s.fga)}</b> <small>${s.fgm}/${s.fga}</small></span>
        <span>T2 <b>${pctStr(s.p2m, s.p2a)}</b> <small>${s.p2m}/${s.p2a}</small></span>
        <span>T3 <b>${pctStr(s.p3m, s.p3a)}</b> <small>${s.p3m}/${s.p3a}</small></span>
        <span>TL <b>${pctStr(s.ftm, s.fta)}</b> <small>${s.ftm}/${s.fta}</small></span>
      </div>
    </div>`);
    view.appendChild(totalsCard);

    // Points per game trend (last games)
    const perGame = pointsPerGameSeries(player.id);
    if (perGame.length > 1) {
      view.appendChild(el(`<div class="section-title">Puntos por partido</div>`));
      view.appendChild(pointsTrendChart(perGame));
    }

    view.querySelector("#edit-player-btn").addEventListener("click", () => requireAdmin(() => openPlayerForm(player)));
  }

  function statTile(value, label) {
    return `<div class="stat-tile"><div class="v tabular">${value}</div><div class="k">${esc(label)}</div></div>`;
  }

  function pointsPerGameSeries(playerId) {
    const games = DB.games
      .filter(g => g.events.some(e => e.playerId === playerId))
      .sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));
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
  let seasonTableScrollLeft = 0;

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

    view.appendChild(el(`<div class="section-title">Balance</div>`));
    view.appendChild(el(`
      <div class="stat-tiles">
        ${statTile(n, "PJ")}
        ${statTile(nR ? `${ganados}-${perdidos}` : "—", "V - D")}
        ${statTile(nR ? fmtAvg(pf / nR) : "—", "PUNTOS A FAVOR")}
        ${statTile(nR ? fmtAvg(pc / nR) : "—", "PUNTOS EN CONTRA")}
        ${statTile(nR ? fmtSigned(Math.round(((pf - pc) / nR) * 10) / 10) : "—", "+/- MEDIO")}
        ${statTile(nR ? fmtSigned(pf - pc) : "—", "+/- TOTAL")}
      </div>`));

    view.appendChild(el(`<div class="section-title">Promedios por partido</div>`));
    view.appendChild(el(`
      <div class="stat-tiles">
        ${statTile(fmtAvg(avg(ts.pts, n)), "PTS")}
        ${statTile(fmtAvg(avg(ts.reb, n)), "REB")}
        ${statTile(fmtAvg(avg(ts.ast, n)), "AST")}
        ${statTile(fmtAvg(avg(ts.stl, n)), "ROB")}
        ${statTile(fmtAvg(avg(ts.blk, n)), "TAP")}
        ${statTile(fmtAvg(avg(ts.tov, n)), "PÉRD")}
        ${statTile(fmtAvg(avg(ts.foul, n)), "FALTAS")}
        ${statTile(fmtAvg(avg(ts.fouled, n)), "F. RECIB.")}
        ${statTile(fmtAvg(avg(valoracion(ts), n)), "VAL")}
      </div>`));

    view.appendChild(el(`<div class="section-title">Tiro del equipo</div>`));
    view.appendChild(el(`
      <div class="card">
        <div class="pct-line" style="margin-top:0">
          <span>TC <b>${pctStr(ts.fgm, ts.fga)}</b> <small>${ts.fgm}/${ts.fga}</small></span>
          <span>T2 <b>${pctStr(ts.p2m, ts.p2a)}</b> <small>${ts.p2m}/${ts.p2a}</small></span>
          <span>T3 <b>${pctStr(ts.p3m, ts.p3a)}</b> <small>${ts.p3m}/${ts.p3a}</small></span>
          <span>TL <b>${pctStr(ts.ftm, ts.fta)}</b> <small>${ts.ftm}/${ts.fta}</small></span>
        </div>
      </div>`));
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
            <div class="pod-av">${avatarSVG(d.player, { bust: true })}</div>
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

    const fuera = info.excluded || [];
    if (fuera.length) {
      const lista = fuera.map(r => {
        const falta = Math.max(0, info.minPJ - r.gp);
        return `<a class="excl-chip" href="#/player/${esc(r.player.id)}"><b>${esc(shortName(r.player.name))}</b><span>${r.gp}/${info.partidosEquipo} PJ · ${falta === 1 ? "falta 1" : "faltan " + falta}</span></a>`;
      }).join("");
      box.appendChild(el(`<div class="excl"><div class="excl-title">Aún sin clasificar</div><div class="excl-list">${lista}</div></div>`));
    }
    return box;
  }


  function statsTable(rows) {
    const sorted = [...rows].sort((a, b) => b.s.pts - a.s.pts);
    const wrap = el(`<div class="table-wrap"></div>`);

    const table = el(`
      <table class="stats-table">
        <thead>
          <tr>
            <th>Jugador</th><th>PJ</th><th>MIN</th><th>PTS</th><th>REB</th><th>AST</th><th>ROB</th><th>TAP</th><th>PÉR</th><th>VAL</th><th>+/-</th><th>+/- TOT</th><th>TC</th><th>T2</th><th>T3</th><th>TL</th>
          </tr>
        </thead>
        <tbody>
          ${sorted.map(r => {
            const pm = seasonPMStats(r.player.id, { finishedOnly: seasonFinishedOnly });
            const minAvg = seasonMinAvg(r.player.id, { finishedOnly: seasonFinishedOnly });
            return `
            <tr data-pid="${r.player.id}">
              <td>${esc(shortName(r.player.name))}</td>
              <td>${r.gp}</td>
              <td>${fmtMinSec(minAvg === null ? null : Math.round(minAvg))}</td>
              <td>${fmtAvg(avg(r.s.pts, r.gp))}</td>
              <td>${fmtAvg(avg(r.s.reb, r.gp))}</td>
              <td>${fmtAvg(avg(r.s.ast, r.gp))}</td>
              <td>${fmtAvg(avg(r.s.stl, r.gp))}</td>
              <td>${fmtAvg(avg(r.s.blk, r.gp))}</td>
              <td>${fmtAvg(avg(r.s.tov, r.gp))}</td>
              <td>${fmtAvg(avg(valoracion(r.s), r.gp))}</td>
              <td>${pm.avg === null ? "—" : fmtSigned(Math.round(pm.avg * 10) / 10)}</td>
              <td>${fmtSigned(pm.total)}</td>
              <td class="pct">${shootCell(r.s.fgm, r.s.fga)}</td>
              <td class="pct">${shootCell(r.s.p2m, r.s.p2a)}</td>
              <td class="pct">${shootCell(r.s.p3m, r.s.p3a)}</td>
              <td class="pct">${shootCell(r.s.ftm, r.s.fta)}</td>
            </tr>
          `; }).join("")}
        </tbody>
      </table>
    `);
    wrap.appendChild(table);
    table.querySelectorAll("tbody tr[data-pid]").forEach(tr => {
      tr.addEventListener("click", () => go("/player/" + tr.dataset.pid));
    });
    applyTableSort(wrap, "season");
    wrap.addEventListener("scroll", () => { seasonTableScrollLeft = wrap.scrollLeft; });
    // El wrap todavía no está en el DOM aquí (se añade justo después, en
    // el caller), así que fijar scrollLeft ahora no tendría efecto —
    // scrollWidth/clientWidth valen 0 hasta que esté insertado y pintado.
    requestAnimationFrame(() => { wrap.scrollLeft = seasonTableScrollLeft; });
    return wrap;
  }

  /* ---------------------------------------------------------
     VIEW: Settings
     --------------------------------------------------------- */
  route("/settings", (view) => {
    view.appendChild(el(`
      <div class="pagehead">
        <div><h1>Ajustes</h1></div>
      </div>
    `));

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
        ${isUnlocked() ? `<button class="btn btn-ghost btn-block" id="sec-lock" style="margin-bottom:10px">Bloquear este dispositivo</button>` : ""}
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
  adminToggleBtn.addEventListener("click", () => {
    if (isUnlocked() && isAdminConfigured()) {
      confirmDialog("Bloquear modo administrador", "Este dispositivo volverá a modo solo lectura.", "Bloquear", () => {
        lockAdmin();
        renderAdminBadge();
        render();
      });
    } else if (!isUnlocked()) {
      openUnlockPrompt(() => render());
    }
  });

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
