"use strict";
const $ = id => document.getElementById(id);

// ---------- карта ----------
const load = (k, d) => JSON.parse(localStorage.getItem(k)) ?? d;
const save = (k, v) => localStorage.setItem(k, JSON.stringify(v));

const tiles = (name, native, max, attribution) => L.tileLayer(`tiles/${name}/{z}/{x}/{y}`,
  { maxNativeZoom: native, maxZoom: max, attribution, updateWhenZooming: false, keepBuffer: 4 });
// скан школьной карты: координаты в его пикселях, ось y вниз
const WALL = "С подписями, как на уроке";
const WALL_BOUNDS = [[-5850, 0], [0, 10350]];
const LAYERS = {
  [WALL]: L.tileLayer("maps/wall/pyramid/{z}/{x}_{y}.jpg", {
    minZoom: -5, maxZoom: 1.5, minNativeZoom: -5, maxNativeZoom: 0, noWrap: true, bounds: WALL_BOUNDS,
    updateWhenZooming: false, keepBuffer: 4, attribution: "vladmuz.ru",
  }),
  "Физическая, высоты цветом": L.layerGroup([
    tiles("relief", 11, 13, "maps-for-free.com"), tiles("water", 11, 13)]),
  "Физическая, природные цвета": tiles("physical", 8, 13, "Esri, US National Park Service"),
  "Подробная с названиями": tiles("topo", 17, 17, "OpenTopoMap, OpenStreetMap"),
  "Спутник": tiles("satellite", 17, 17, "Esri"),
};
const mapName = LAYERS[load("map", WALL)] ? load("map", WALL) : WALL;
const wall = mapName === WALL;
const map = L.map("map", {
  zoomControl: false, zoomSnap: .25, worldCopyJump: false, keyboard: false, preferCanvas: true,
  ...(wall ? { crs: L.CRS.Simple, minZoom: -5, maxZoom: 1.5 } : { minZoom: 2 }),
}).setView(wall ? [-2925, 5175] : [62, 100], wall ? -2.5 : 3.5);
L.control.zoom({ position: "topright" }).addTo(map);
const overlay = L.layerGroup().addTo(map);

// ---------- хранилище ----------
const geo = load("geo", {});        // найденные координаты и контуры
const lists = load("lists", {});    // свои списки: название -> текст
const wallpos = load("wallpos", {}); // свои точки на карте с подписями
let sheet = null, sheetPoints = {};
let presets = [], items = [], mode = "all", order = [], pos = 0, revealed = false;
let placing = null, autoTimer = null, buildId = 0, errors = 0;

const norm = s => s.toLowerCase().replace(/ё/g, "е")
  .replace(/п-ов\S*|полуостров/g, "").replace(/о-ва|острова|остров|(^| )о\./g, " ")
  .replace(/[«»"().]/g, " ").replace(/\s+/g, " ").trim();
const expand = s => s
  .replace(/(^| )п-ов( |$)/i, "$1полуостров$2").replace(/(^| )о-ва( |$)/i, "$1острова$2")
  .replace(/(^| )о\.\s*/i, "$1остров ").replace(/(^| )оз\.\s*/i, "$1озеро ")
  .replace(/(^| )р\.\s*/i, "$1река ").replace(/(^| )г\.\s*/i, "$1гора ")
  .replace(/(^| )хр\.\s*/i, "$1хребет ").replace(/(^| )влк\.\s*/i, "$1вулкан ")
  .replace(/(^| )м\.\s*/i, "$1мыс ")
  .replace(/(^| )пр\./i, "$1пролив").replace(/(^| )зал\./i, "$1залив");

function parse(text) {
  let lines = text.split(/\r?\n/);
  if (lines.filter(l => l.trim()).length === 1) lines = lines[0].split(/[;,]/);
  const out = [];
  let group = "";
  for (let line of lines) {
    line = line.replace(/^\s*(\d+[.)]|[-–—•*])\s*/, "").trim().replace(/[;,]$/, "");
    if (!/(^|\s)(пр|зал|о|оз|г)\.$/i.test(line)) line = line.replace(/\.$/, "");
    if (!line) continue;
    if (line.endsWith(":")) { group = line.slice(0, -1); continue; }
    // «Группа: а, б, в»
    const m = line.match(/^([^:]{3,40}):\s*(.+)$/);
    if (m) {
      for (const n of m[2].split(/[;,]/)) if (n.trim()) out.push({ name: n.trim(), group: m[1], hint: "" });
      continue;
    }
    const [name, ...rest] = line.split(/\s+[—–-]\s+/);
    out.push({ name: name.trim(), group, hint: rest.join(" — ") });
  }
  return out;
}

// ---------- поиск объектов ----------
const sleep = ms => new Promise(r => setTimeout(r, ms));
const getJSON = async url => {
  const r = await fetch(url);
  if (!r.ok) throw new Error(r.status);
  return r.json();
};

async function wiki(name) {
  const q = new URLSearchParams({
    action: "query", generator: "search", gsrsearch: expand(name), gsrlimit: "8",
    prop: "coordinates", colimit: "max", format: "json", origin: "*",
  });
  const data = await getJSON("https://ru.wikipedia.org/w/api.php?" + q);
  const pages = Object.values(data.query?.pages ?? {}).filter(p => p.coordinates).sort((a, b) => a.index - b.index);
  const words = norm(expand(name)).split(" ").filter(w => w.length > 2).map(w => w.slice(0, 4));
  const page = pages.find(p => words.every(w => norm(p.title).includes(w))) ?? pages[0];
  return page && { lat: page.coordinates[0].lat, lon: page.coordinates[0].lon, found: page.title };
}

let lastOsm = 0;
async function outline(name, point) {
  await sleep(Math.max(0, lastOsm + 1100 - Date.now()));   // правило Nominatim: не чаще раза в секунду
  lastOsm = Date.now();
  const q = new URLSearchParams({
    q: expand(name), format: "jsonv2", polygon_geojson: "1", polygon_threshold: "0.02", limit: "6", "accept-language": "ru",
  });
  const data = await getJSON("https://nominatim.openstreetmap.org/search?" + q);
  const hit = data.find(d =>
    ["natural", "waterway", "place"].includes(d.category) && d.geojson && !d.geojson.type.includes("Point") &&
    (!point || Math.hypot(d.lat - point.lat, (d.lon - point.lon) * Math.cos(point.lat * Math.PI / 180)) < 14));
  return hit && { lat: +hit.lat, lon: +hit.lon, shape: hit.geojson, found: hit.display_name.split(",")[0] };
}

function known(name) {
  const key = norm(name);
  for (const p of presets) {
    const it = p.items.find(i => norm(i.name) === key);
    if (it) return { lat: it.lat, lon: it.lon, hint: it.hint, preset: true };
  }
}

async function locate(item) {
  const key = norm(item.name);
  const cached = geo[key];
  if (cached) return Object.assign(item, cached, { hint: item.hint || cached.hint || "" });
  const base = known(item.name);
  if (base) return Object.assign(item, base, { hint: item.hint || base.hint });
  let found = null;
  try { found = await wiki(item.name); } catch (e) { errors++; }
  try {
    const o = await outline(item.name, found);
    if (o) found = found ? Object.assign(found, { shape: o.shape }) : o;
  } catch (e) { errors++; }
  if (found) {
    geo[key] = found;
    try { save("geo", geo); } catch (e) { /* хранилище полно: контур не сохранится */ }
    Object.assign(item, found);
  }
  return item;
}

async function build(text) {
  const id = ++buildId;
  const parsed = parse(text);
  items = [];
  errors = 0;
  setMode("all");
  let drawn = performance.now();
  for (let i = 0; i < parsed.length; i++) {
    $("status").textContent = `Ищу ${i + 1} из ${parsed.length}: ${parsed[i].name}`;
    const it = await locate(parsed[i]);
    if (id !== buildId) return;
    items.push(it);
    if (performance.now() - drawn > 700) { renderList(); draw(); drawn = performance.now(); }
  }
  renderList();
  draw();
  const missing = items.filter(i => !isPlaced(i)).length;
  $("status").textContent = `Объектов: ${items.length}` +
    (missing ? `, не найдено: ${missing} (нажми на красный и ткни в карту)` : "") +
    (errors ? ". Были ошибки сети" : "");
  fitAll();
}

// ---------- отрисовка ----------
// точка на скане: сначала расставленные вручную, иначе расчёт по его конической проекции
function wallXY(i) {
  const key = norm(i.name);
  const own = wallpos[key] ?? sheetPoints[key];
  if (own || i.lat == null) return own;
  const p = sheet.projection, r = p.r0 - p.k * i.lat;
  const t = p.n * ((i.lon < 0 ? i.lon + 360 : i.lon) - p.lon0) * Math.PI / 180;
  return [p.cx + r * Math.sin(t), p.cy + r * Math.cos(t)];
}
const isPlaced = i => wall ? !!wallXY(i) : i.lat != null;
const placed = () => items.filter(isPlaced);
const current = () => order[pos];
const lon = x => x < -100 ? x + 360 : x;           // Чукотка без разрыва карты
const latlng = i => {
  if (!wall) return [i.lat, lon(i.lon)];
  const [x, y] = wallXY(i);
  return [-y, x];
};

function addItem(it, big, label) {
  const n = items.indexOf(it) + 1;
  let shape = null;
  if (it.shape && !wall) {
    shape = L.geoJSON(it.shape, {
      coordsToLatLng: c => L.latLng(c[1], lon(c[0])),
      style: { color: big ? "#ff2d55" : "#d7263d", weight: big ? 5 : 2.5, fillOpacity: big ? .25 : .08 },
      interactive: false,
    }).addTo(overlay);
  }
  const size = big ? 40 : 26;
  const marker = L.marker(latlng(it), {
    icon: L.divIcon({ className: "", iconSize: [size, size], html: `<div class="pin${big ? " big" : ""}">${label === null ? "?" : n}</div>` }),
  }).addTo(overlay);
  if (label) marker.bindTooltip(label, { permanent: true, direction: "top", offset: [0, -size / 2], className: "name" });
  if (mode === "all") marker.on("click", () => startAt("show", it));
  return shape;
}

function draw() {
  overlay.clearLayers();
  if (mode === "all") {
    placed().forEach(i => addItem(i, false, $("labels").checked ? i.name : ""));
    spreadLabels();
    return;
  }
  const it = current();
  if (!it) return;
  if (mode === "where" && !revealed) return;
  addItem(it, true, mode === "what" && !revealed ? null : mode === "show" ? "" : it.name);
}

// раздвигает подписи: пробует сверху, снизу, справа, слева и дальше, пока не перестанут налезать
function spreadLabels() {
  if (mode !== "all") return;
  const busy = [...document.querySelectorAll(".pin")].map(e => e.getBoundingClientRect());
  const hits = r => r.left < 0 || r.top < 0 || r.right > innerWidth || r.bottom > innerHeight || busy.some(b => r.left < b.right && r.right > b.left && r.top < b.bottom && r.bottom > b.top);
  overlay.eachLayer(marker => {
    const tip = marker.getTooltip?.();
    if (!tip) return;
    const variants = [];
    for (const d of [13, 36, 60, 86]) variants.push(
      ["top", [0, -d]], ["bottom", [0, d]], ["right", [d, 0]], ["left", [-d, 0]]);
    const fits = ([direction, offset]) => {
      tip.options.direction = direction;
      tip.options.offset = L.point(offset);
      tip.update();
      return !hits(tip.getElement().getBoundingClientRect());
    };
    if (!variants.some(fits)) fits(variants[0]);
    busy.push(tip.getElement().getBoundingClientRect());
  });
}
map.on("moveend", spreadLabels);

function fitAll() {
  const left = document.body.classList.contains("nopanel") ? 30 : 370;
  if (wall) return map.fitBounds(WALL_BOUNDS, { paddingTopLeft: [left, 0] });
  const pts = placed().map(latlng);
  if (pts.length) map.fitBounds(pts, { paddingTopLeft: [left, 40], paddingBottomRight: [40, 40], maxZoom: 7 });
}

function focusItem(it) {
  if (wall) return map.flyTo(latlng(it), -.5, { duration: 1 });   // подписи на скане читаются
  const pad = { paddingTopLeft: [document.body.classList.contains("nopanel") ? 30 : 370, 40], paddingBottomRight: [40, 260] };
  let bounds = L.latLng(latlng(it)).toBounds(900000);
  if (it.shape) bounds = L.geoJSON(it.shape, { coordsToLatLng: c => L.latLng(c[1], lon(c[0])) }).getBounds().pad(.35);
  map.flyToBounds(bounds, { ...pad, maxZoom: 6, duration: 1 });
}

function renderList() {
  const ol = $("items");
  ol.innerHTML = "";
  let group = "";
  items.forEach((it, i) => {
    if (it.group && it.group !== group) {
      group = it.group;
      const g = document.createElement("li");
      g.className = "group";
      g.textContent = group;
      ol.append(g);
    }
    const li = document.createElement("li");
    li.value = i + 1;
    li.textContent = it.name;
    li.title = it.found ? `Найдено как «${it.found}». Правый клик — поставить вручную` : "Правый клик — поставить вручную";
    if (!isPlaced(it)) li.className = "missing";
    li.onclick = () => isPlaced(it) ? startAt("show", it) : place(it);
    li.oncontextmenu = e => { e.preventDefault(); place(it); };
    ol.append(li);
  });
}

function place(it) {
  setMode("all");
  placing = it;
  $("status").textContent = `Кликни на карте, где находится «${it.name}» (Esc — отмена)`;
}

// ---------- режимы ----------
function setMode(m) {
  mode = m;
  pos = 0;
  revealed = false;
  stopAuto();
  placing = null;
  document.querySelectorAll(".modes button").forEach(b => b.classList.toggle("active", b.dataset.mode === m));
  $("card").hidden = m === "all";
  order = placed();
  if (m === "what" || m === "where") {
    for (let i = order.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [order[i], order[j]] = [order[j], order[i]];
    }
  }
  if (m === "all") { draw(); return; }
  if (!order.length) { $("card").hidden = true; return; }
  step();
}

function startAt(m, it) {
  setMode(m);
  pos = Math.max(0, order.indexOf(it));
  step();
}

function step() {
  revealed = false;
  const it = current();
  if (!it) {
    $("title").textContent = "Всё пройдено";
    $("hint").textContent = "Нажми режим ещё раз, чтобы повторить";
    $("counter").textContent = "";
    overlay.clearLayers();
    return;
  }
  render();
  if (mode === "where") fitAll(); else focusItem(it);
}

function render() {
  const it = current();
  if (!it) return;
  const quiz = mode !== "show";
  const open = !quiz || revealed;
  $("counter").textContent = `${pos + 1} / ${order.length}` + (it.group ? ` · ${it.group}` : "");
  $("title").textContent = mode === "what" && !revealed ? "Что это?" : mode === "where" ? `Где: ${it.name}?` : it.name;
  if (mode === "where" && revealed) $("title").textContent = it.name;
  $("hint").textContent = open ? it.hint : "";
  $("reveal").hidden = !quiz || revealed;
  $("yes").hidden = $("no").hidden = !quiz || !revealed;
  $("prev").hidden = $("auto").hidden = quiz;
  draw();
}

function go(d) {
  if (mode === "all" || !order.length) return;
  pos = mode === "show" ? (pos + d + order.length) % order.length : Math.min(order.length, pos + d);
  step();
}
function reveal() {
  if (mode === "show" || mode === "all" || revealed || !current()) return;
  revealed = true;
  render();
  if (mode === "where") focusItem(current());
}
function answer(ok) {
  if (!revealed) return;
  if (!ok) order.splice(Math.min(order.length, pos + 4), 0, current());   // спросить ещё раз
  go(1);
}
function stopAuto() { clearInterval(autoTimer); autoTimer = null; $("auto").classList.remove("active"); }
function toggleAuto() {
  if (autoTimer) return stopAuto();
  autoTimer = setInterval(() => go(1), 6000);
  $("auto").classList.add("active");
}
function togglePanel() {
  document.body.classList.toggle("nopanel");
  if (mode === "all") fitAll(); else if (current() && (mode !== "where" || revealed)) focusItem(current());
}

// ---------- списки ----------
const toText = list => {
  let group = "";
  return list.map(i => {
    const head = i.group && i.group !== group ? (group = i.group) + ":\n" : "";
    return head + i.name;
  }).join("\n");
};

function fillLists(selected) {
  const sel = $("lists");
  sel.innerHTML = "";
  sel.add(new Option("Новый список", ""));
  presets.forEach(p => sel.add(new Option(p.title, "p:" + p.title)));
  Object.keys(lists).forEach(t => sel.add(new Option(t, "u:" + t)));
  sel.value = selected ?? "";
}

function openList(value) {
  const title = value.slice(2);
  const text = value.startsWith("p:") ? toText(presets.find(p => p.title === title).items) : lists[title] ?? "";
  $("input").value = text;
  save("last", value);
  build(text);
}

$("lists").onchange = e => openList(e.target.value);
$("build").onclick = () => {
  const text = $("input").value.trim();
  if (!text) return;
  let value = $("lists").value;
  const same = value.startsWith("p:") && text === toText(presets.find(p => p.title === value.slice(2)).items);
  if (!same) {
    let title = value.startsWith("u:") ? value.slice(2) : "";
    if (!title) title = `Мой список ${new Date().toLocaleString("ru-RU", { day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" })}`;
    lists[title] = text;
    save("lists", lists);
    value = "u:" + title;
    fillLists(value);
  }
  save("last", value);
  build(text);
};
$("del").onclick = () => {
  const value = $("lists").value;
  if (!value.startsWith("u:") || !confirm(`Удалить «${value.slice(2)}»?`)) return;
  delete lists[value.slice(2)];
  save("lists", lists);
  fillLists("");
  $("input").value = "";
  build("");
};

Object.keys(LAYERS).forEach(n => $("layer").add(new Option(n, n)));
let layer = null;
function setLayer(name) {
  if (layer) map.removeLayer(layer);
  layer = LAYERS[name].addTo(map);
  $("layer").value = name;
  save("map", name);
}
$("layer").onchange = e => {
  const name = e.target.value;
  if ((name === WALL) === wall) return setLayer(name);
  save("map", name);          // у скана своя система координат: карта создаётся заново
  location.reload();
};
$("labels").onchange = draw;
document.querySelectorAll(".modes button").forEach(b => b.onclick = () => { b.blur(); setMode(b.dataset.mode); if (mode === "all") fitAll(); });
$("toggle").onclick = togglePanel;
$("prev").onclick = () => go(-1);
$("next").onclick = () => go(1);
$("reveal").onclick = reveal;
$("yes").onclick = () => answer(true);
$("no").onclick = () => answer(false);
$("auto").onclick = toggleAuto;

map.on("click", e => {
  if (!placing) return;
  if (wall) {
    wallpos[norm(placing.name)] = [Math.round(e.latlng.lng), Math.round(-e.latlng.lat)];
    save("wallpos", wallpos);
  } else {
    const found = { lat: +e.latlng.lat.toFixed(4), lon: +e.latlng.lng.toFixed(4) };
    geo[norm(placing.name)] = found;
    save("geo", geo);
    delete placing.shape;
    delete placing.found;
    Object.assign(placing, found);
  }
  $("status").textContent = `Сохранено: ${placing.name}`;
  placing = null;
  renderList();
  draw();
});

document.addEventListener("keydown", e => {
  if (/TEXTAREA|SELECT/.test(e.target.tagName)) return;
  const k = e.code;
  if (k === "KeyF") document.fullscreenElement ? document.exitFullscreen() : document.documentElement.requestFullscreen();
  else if (k === "KeyH") togglePanel();
  else if (k === "ArrowRight" || k === "PageDown") go(1);
  else if (k === "ArrowLeft" || k === "PageUp") go(-1);
  else if (k === "Space" || k === "Enter") { e.preventDefault(); mode === "show" ? go(1) : reveal(); }
  else if (k === "Digit1" || k === "ArrowUp") answer(true);
  else if (k === "Digit2" || k === "ArrowDown") answer(false);
  else if (k === "Escape") { placing = null; $("status").textContent = ""; }
});

(async () => {
  if (wall) {
    sheet = await getJSON("maps/wall/points.json");
    sheetPoints = Object.fromEntries(Object.entries(sheet.points).map(([n, p]) => [norm(n), p]));
    $("labels").checked = false;   // названия уже напечатаны на самой карте
  }
  setLayer(mapName);
  presets = await getJSON("presets.json");
  const last = load("last", "p:" + presets.at(-1).title);
  fillLists(last);
  if (last && $("lists").value === last) openList(last);
})();
