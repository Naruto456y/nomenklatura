"use strict";
const $ = id => document.getElementById(id);
const load = (k, d) => JSON.parse(localStorage.getItem(k)) ?? d;
const save = (k, v) => localStorage.setItem(k, JSON.stringify(v));

// ---------- карта ----------
// Координаты Leaflet — пиксели скана школьной карты (ось y вниз), немая карта нарисована в той же проекции.
const BOUNDS = L.latLngBounds([[-5797, 82], [-59, 10276]]);   // внутренняя рамка, без белых полей
const VERSION = 2;                                            // поменять, если плитки перерисованы
// Плитки берутся на уровень детальнее масштаба и ужимаются вдвое: картинка только уменьшается и не мылится.
function makeLayer(name, native) {
  const url = `maps/wall/pyramid/${name}`;
  return L.layerGroup([
    // лёгкая подложка под плитками: видна, пока они грузятся
    L.imageOverlay(`${url}/preview.webp?v=${VERSION}`, BOUNDS, { pane: "under" }),
    L.tileLayer(`${url}/{z}/{x}_{y}.webp?v=${VERSION}`, {
      tileSize: 128, zoomOffset: 1, minZoom: -8, maxZoom: 1, minNativeZoom: -6, maxNativeZoom: native - 1,
      noWrap: true, bounds: BOUNDS, updateWhenIdle: false, updateWhenZooming: false, keepBuffer: 4,
    }),
  ]);
}
const LAYERS = { map: makeLayer("map", 0), blank: makeLayer("blank", -1) };
const map = L.map("map", {
  crs: L.CRS.Simple, zoomControl: false, zoomSnap: 0, zoomDelta: .5, wheelPxPerZoomLevel: 90,
  maxZoom: .5, keyboard: false, preferCanvas: true, maxBoundsViscosity: 1, attributionControl: false,
});
map.createPane("under").style.zIndex = 100;          // ниже плиток (у них 200)
map.fitBounds(BOUNDS);
L.control.zoom({ position: "topright" }).addTo(map);
const overlay = L.layerGroup().addTo(map);

let shown = null;
function setMap(name) {
  if (shown === name) return;
  if (shown) map.removeLayer(LAYERS[shown]);
  shown = name;
  LAYERS[name].addTo(map);
}

// размер окна меняется (панель, карточка сверху): не даём уехать или отдалиться в пустоту
function fit() {
  map.invalidateSize({ pan: false });
  map.setMaxBounds(null);
  map.setMinZoom(-6);
  map.setMinZoom(map.getBoundsZoom(BOUNDS));
  map.fitBounds(BOUNDS, { animate: false });
  map.setMaxBounds(BOUNDS);
}

// ---------- данные ----------
const geo = load("geo", {});          // найденные в Википедии координаты
const lists = load("lists", {});      // свои списки: название -> текст
const wallpos = load("wallpos", {});  // точки, поставленные вручную (пиксели скана)
const progress = load("train", {});   // название -> 0 новый, 1–3 в работе, 4 выучен
let sheet = null, sheetPoints = {}, zones = {};
let presets = [], items = [], mode = "all", buildId = 0, errors = 0, placing = null;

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
  return page && { lat: page.coordinates[0].lat, lon: page.coordinates[0].lon };
}

function known(name) {
  const key = norm(name);
  for (const p of presets) {
    const it = p.items.find(i => norm(i.name) === key);
    if (it) return { lat: it.lat, lon: it.lon, hint: it.hint };
  }
}

async function locate(item) {
  const key = norm(item.name);
  const base = geo[key] ?? known(item.name);
  if (base) return Object.assign(item, { lat: base.lat, lon: base.lon, hint: item.hint || base.hint || "" });
  try {
    const found = await wiki(item.name);
    if (found) {
      geo[key] = found;
      save("geo", geo);
      Object.assign(item, found);
    }
  } catch (e) { errors++; }
  return item;
}

async function build(text) {
  const id = ++buildId;
  const parsed = parse(text);
  items = [];
  errors = 0;
  setMode("all");
  for (let i = 0; i < parsed.length; i++) {
    $("status").textContent = `Ищу ${i + 1} из ${parsed.length}: ${parsed[i].name}`;
    const it = await locate(parsed[i]);
    if (id !== buildId) return;
    items.push(it);
  }
  const missing = items.filter(i => !isPlaced(i)).length;
  $("status").textContent = (missing ? `Не найдено: ${missing} — нажми на красный и ткни в карту. ` : "") +
    (errors ? "Были ошибки сети." : "");
  renderList();
  draw();
}

// ---------- проекция ----------
// та же равнопромежуточная коническая, что у скана
function project(lat, lon) {
  const p = sheet.projection, r = p.r0 - p.k * lat;
  const t = p.n * ((lon < 0 ? lon + 360 : lon) - p.lon0) * Math.PI / 180;
  return [p.cx + r * Math.sin(t), p.cy + r * Math.cos(t)];
}
function unproject(x, y) {
  const p = sheet.projection;
  return {
    lat: (p.r0 - Math.hypot(x - p.cx, y - p.cy)) / p.k,
    lon: p.lon0 + Math.atan2(x - p.cx, y - p.cy) * 180 / Math.PI / p.n,
  };
}
const at = ([x, y]) => L.latLng(-y, x);
// где поставить номер: вручную, рядом с напечатанной подписью или расчётом по координатам
const spot = i => wallpos[norm(i.name)] ?? sheetPoints[norm(i.name)] ?? (i.lat == null ? null : project(i.lat, i.lon));
const isPlaced = i => !!spot(i);
const placed = () => items.filter(isPlaced);
// сам объект на местности (для проверки ответов)
function truth(i) {
  const own = wallpos[norm(i.name)];
  return own ? unproject(...own) : i.lat != null ? { lat: i.lat, lon: i.lon } : unproject(...spot(i));
}

function zone(i) {
  const set = !wallpos[norm(i.name)] && zones[norm(i.name)];
  if (set) return { r: set[0], pts: set.slice(1).map(([lat, lon]) => ({ lat, lon })) };
  return { r: RADIUS[i.group] ?? 300, pts: [truth(i)] };
}
// км от точки до объекта (до ломаной через его точки)
function distance(i, p) {
  const flat = q => {
    let d = q.lon - p.lon;
    d -= 360 * Math.round(d / 360);
    return [d * 111.2 * Math.cos((p.lat + q.lat) / 2 * Math.PI / 180), (q.lat - p.lat) * 111.2];
  };
  const pts = zone(i).pts.map(flat);
  let best = Math.hypot(...pts[0]);
  for (let k = 1; k < pts.length; k++) {
    const [ax, ay] = pts[k - 1], dx = pts[k][0] - ax, dy = pts[k][1] - ay;
    const t = Math.max(0, Math.min(1, -(ax * dx + ay * dy) / (dx * dx + dy * dy || 1)));
    best = Math.min(best, Math.hypot(ax + dx * t, ay + dy * t));
  }
  return best;
}
// засчитано, если в пределах радиуса и соседний объект той же группы не заметно ближе
function isRight(i, p) {
  const d = distance(i, p);
  return d <= zone(i).r && !items.some(o => o !== i && o.group === i.group && isPlaced(o) && distance(o, p) < d * .6);
}

// ---------- отрисовка ----------
function pin(latlng, cls, text, size) {
  return L.marker(latlng, {
    icon: L.divIcon({ className: "", iconSize: [size, size], html: `<div class="${cls}">${text}</div>` }),
    keyboard: false,
  }).addTo(overlay);
}
const number = i => items.indexOf(i) + 1;

function draw() {
  if (mode !== "all") return;
  overlay.clearLayers();
  for (const it of placed()) {
    const marker = pin(at(spot(it)), "pin", number(it), 26);
    if ($("labels").checked) marker.bindTooltip(it.name, { permanent: true, direction: "top", offset: [0, -13], className: "name" });
    marker.on("click", () => startShow(it));
  }
  spreadLabels();
}

// раздвигает подписи: пробует сверху, снизу, справа, слева и дальше, пока не перестанут налезать
function spreadLabels() {
  if (mode !== "all" || !$("labels").checked) return;
  const box = $("map").getBoundingClientRect();
  const busy = [...document.querySelectorAll(".pin")].map(e => e.getBoundingClientRect());
  const hits = r => r.left < box.left || r.top < box.top || r.right > box.right || r.bottom > box.bottom ||
    busy.some(b => r.left < b.right && r.right > b.left && r.top < b.bottom && r.bottom > b.top);
  overlay.eachLayer(marker => {
    const tip = marker.getTooltip?.();
    if (!tip) return;
    const variants = [];
    for (const d of [13, 36, 60, 86]) variants.push(["top", [0, -d]], ["bottom", [0, d]], ["right", [d, 0]], ["left", [-d, 0]]);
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
map.on("zoomend", spreadLabels);

const stage = i => progress[norm(i.name)] ?? 0;
const learned = () => items.filter(i => stage(i) >= 4).length;
function setStage(i, v) {
  progress[norm(i.name)] = v;
  save("train", progress);
  renderList();
}

function renderList() {
  const ol = $("items");
  const scroll = ol.scrollTop;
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
    li.title = "Правый клик — поставить номер вручную";
    li.className = !isPlaced(it) ? "missing" : stage(it) >= 4 ? "learned" : stage(it) ? "started" : "";
    li.onclick = () => isPlaced(it) ? startShow(it) : place(it);
    li.oncontextmenu = e => { e.preventDefault(); place(it); };
    ol.append(li);
  });
  ol.scrollTop = scroll;
  $("progress").querySelector("i").style.width = (items.length ? learned() / items.length * 100 : 0) + "%";
  const best = load("best", null);
  $("progress").querySelector("span").textContent =
    `Выучено ${learned()} из ${items.length}` + (best == null ? "" : ` · лучший экзамен ${best}%`);
}

function place(it) {
  setMode("all");
  setMap("map");
  placing = it;
  $("status").textContent = `Кликни на карте, где «${it.name}» (Esc — отмена)`;
}

// ---------- карточка ----------
const BUTTONS = ["prev", "next", "auto", "skip", "mistakes", "again"];
function card({ counter = "", title = "", hint = "", tone = "", buttons = [], options = [] }) {
  $("card").hidden = false;
  $("counter").textContent = counter;
  $("title").textContent = title;
  $("title").className = tone;
  $("hint").textContent = hint;
  BUTTONS.forEach(id => $(id).hidden = !buttons.includes(id));
  $("options").replaceChildren(...options.map((o, k) => {
    const b = document.createElement("button");
    b.textContent = `${k + 1}. ${o.name}`;
    b.onclick = () => { b.blur(); choose(o, b); };
    return b;
  }));
  fit();   // карточка изменила высоту карты
}

// плавный перелёт к объекту; на этом масштабе подписи скана хорошо читаются
function view(it, zoom = -.5) {
  map.flyTo(at(spot(it)), Math.max(zoom, map.getMinZoom()), { duration: .7 });
}

// ---------- режимы ----------
let timer = null, autoTimer = null, task = null;
function stopTimers() {
  clearTimeout(timer);
  clearInterval(autoTimer);
  timer = autoTimer = null;
  $("auto").classList.remove("active");
}

function setMode(m) {
  stopTimers();
  mode = m !== "all" && !placed().length ? "all" : m;
  placing = null;
  task = null;
  overlay.clearLayers();
  document.querySelectorAll(".modes button").forEach(b => b.classList.toggle("active", b.dataset.mode === mode));
  $("map").classList.remove("aim");
  if (mode === "all") {
    $("card").hidden = true;
    setMap($("layer").value);
    fit();
    draw();
  } else if (mode === "show") showItem(0);
  else if (mode === "train") startTrain();
  else startExam();
}

// ----- показ -----
let showPos = 0;
function startShow(it) {
  setMode("show");
  showItem(placed().indexOf(it));
}
function showItem(p) {
  const list = placed();
  showPos = (p + list.length) % list.length;
  const it = list[showPos];
  setMap($("layer").value);
  card({
    counter: `${showPos + 1} / ${list.length}` + (it.group ? ` · ${it.group}` : ""),
    title: `${number(it)}. ${it.name}`, hint: it.hint, buttons: ["prev", "next", "auto"],
  });
  overlay.clearLayers();
  pin(at(spot(it)), "pin big", number(it), 38);
  view(it);
}

// ----- тренировка -----
// этапы объекта: 0 знакомство, 1 «что это», 2 и 3 «покажи на карте», 4 выучен
let step = 0, lastItem = null, queue = [];
function startTrain() {
  step = 0;
  lastItem = null;
  queue = [];
  nextTask();
}

function pick() {
  // ошибки возвращаются через пару вопросов, одновременно в работе не больше шести объектов
  const due = queue.findIndex(q => q.step <= step);
  if (due >= 0) return queue.splice(due, 1)[0].item;
  const waiting = queue.map(q => q.item);
  const active = placed().filter(i => stage(i) < 4 && !waiting.includes(i)).slice(0, 6);
  if (!active.length) return waiting.length ? queue.shift().item : null;
  const pool = active.length > 1 ? active.filter(i => i !== lastItem) : active;
  return pool[Math.floor(Math.random() * pool.length)];
}

const counter = it => `${it.group ? it.group + " · " : ""}выучено ${learned()} из ${items.length}`;

function nextTask() {
  stopTimers();
  const it = pick();
  step++;
  overlay.clearLayers();
  $("map").classList.remove("aim");
  if (!it) {
    task = null;
    setMap("map");
    card({ title: "Всё выучено", hint: "Теперь проверь себя: экзамен без подсказок.", tone: "good", buttons: ["again"] });
    return;
  }
  lastItem = it;
  const s = stage(it);
  task = { it, kind: s === 0 ? "meet" : s === 1 ? "what" : "where", done: false };
  if (task.kind === "meet") {
    setMap("map");
    card({
      counter: "Новый объект · " + counter(it), title: it.name,
      hint: (it.hint ? it.hint + "\n" : "") + "Найди название на карте и запомни место.", buttons: ["next"],
    });
    pin(at(spot(it)), "pin big", number(it), 38);
    view(it);
  } else if (task.kind === "what") {
    const t = truth(it), point = at(project(t.lat, t.lon));
    setMap("blank");
    card({ counter: counter(it), title: "Что это?" + (it.group ? ` (${it.group.toLowerCase()})` : ""), options: choices(it) });
    pin(point, "ring", "", 46);
    map.setView(point, Math.max(-2, map.getMinZoom()), { animate: false });
  } else {
    setMap("blank");
    card({ counter: counter(it), title: `Покажи: ${it.name}`, hint: "Ткни в это место на карте без подписей.", buttons: ["skip"] });
    $("map").classList.add("aim");
  }
}

// варианты ответа: три ближайших объекта той же группы и правильный, вперемешку
function choices(it) {
  const t = truth(it);
  const near = placed().filter(o => o !== it)
    .sort((a, b) => (a.group !== it.group) - (b.group !== it.group) || distance(a, t) - distance(b, t)).slice(0, 3);
  return shuffle([it, ...near]);
}
function shuffle(list) {
  for (let i = list.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [list[i], list[j]] = [list[j], list[i]];
  }
  return list;
}

function settle(right) {
  task.done = true;
  const { it, kind } = task;
  if (right) setStage(it, stage(it) + 1);
  else {
    setStage(it, kind === "what" ? 1 : Math.max(1, stage(it) - 1));
    queue.push({ item: it, step: step + 2 });
  }
}

// после ответа показываем тот же объект на карте с подписями
function reveal(right, extra = "", click = null) {
  const { it } = task;
  $("map").classList.remove("aim");
  setMap("map");
  card({
    counter: counter(it), title: right ? `Верно: ${it.name}` : `Неверно. Это ${it.name}`, tone: right ? "good" : "bad",
    hint: [extra, it.hint].filter(Boolean).join("\n"), buttons: ["next"],
  });
  overlay.clearLayers();
  pin(at(spot(it)), "pin big" + (right ? " good" : ""), number(it), 38);
  if (click && !right) {
    // видно и свой промах, и правильное место
    miss(click, at(spot(it)));
    map.flyToBounds(L.latLngBounds([click, at(spot(it))]).pad(.5), { duration: .7, maxZoom: -1 });
  } else view(it, -1.5);
  if (right) timer = setTimeout(nextTask, 1800);
}

function choose(option, button) {
  if (!task || task.done || task.kind !== "what") return;
  const right = option === task.it;
  settle(right);
  if (!right) button.classList.add("bad");
  reveal(right, right ? "" : `Ты выбрал: ${option.name}`);
}

function answerWhere(latlng) {
  const right = !!latlng && isRight(task.it, unproject(latlng.lng, -latlng.lat));
  if (mode === "exam") return record(latlng, right);
  settle(right);
  reveal(right, "", latlng);
}
function miss(from, to) {
  L.circleMarker(from, { radius: 8, color: "#fff", weight: 2, fillColor: "#ff4d6d", fillOpacity: 1, interactive: false }).addTo(overlay);
  L.polyline([from, to], { color: "#ff4d6d", weight: 3, dashArray: "8 6", interactive: false }).addTo(overlay);
}

// ----- экзамен: все объекты подряд, как на контурной карте -----
let exam = null;
function startExam() {
  exam = { list: shuffle(placed()), pos: 0, answers: [] };
  askExam();
}
function askExam() {
  task = { it: exam.list[exam.pos], kind: "where", done: false };
  overlay.clearLayers();
  setMap("blank");
  $("map").classList.add("aim");
  card({ counter: `Экзамен · ${exam.pos + 1} из ${exam.list.length}`, title: `Покажи: ${task.it.name}`, buttons: ["skip"] });
}
function record(latlng, right) {
  task.done = true;
  exam.answers.push({ it: task.it, latlng, right });
  if (++exam.pos < exam.list.length) askExam(); else finishExam();
}
const grade = percent => percent >= 90 ? 5 : percent >= 70 ? 4 : percent >= 50 ? 3 : 2;
function finishExam() {
  const right = exam.answers.filter(a => a.right).length, total = exam.answers.length;
  const percent = Math.round(right / total * 100);
  save("best", Math.max(percent, load("best", 0)));
  exam.answers.forEach(a => setStage(a.it, a.right ? 4 : 2));
  const wrong = exam.answers.filter(a => !a.right).map(a => a.it);
  task = null;
  setMap("map");
  $("map").classList.remove("aim");
  card({
    counter: `Верно ${right} из ${total} (${percent}%)`, title: `Оценка: ${grade(percent)}`, tone: grade(percent) === 5 ? "good" : "bad",
    hint: wrong.length ? `Ошибки: ${wrong.map(i => i.name).join(", ")}` : "Ни одной ошибки.",
    buttons: wrong.length ? ["mistakes", "again"] : ["again"],
  });
  overlay.clearLayers();
  for (const a of exam.answers) {
    if (!a.right && a.latlng) miss(a.latlng, at(spot(a.it)));
    pin(at(spot(a.it)), a.right ? "pin good" : "pin", number(a.it), 26)
      .bindTooltip(a.it.name, { direction: "top", offset: [0, -13], className: "name" });
  }
}

// ---------- кнопки, клавиши, списки ----------
function next() {
  if (mode === "show") showItem(showPos + 1);
  else if (mode === "train" && task && (task.kind === "meet" || task.done)) {
    if (task.kind === "meet") setStage(task.it, 1);
    nextTask();
  }
}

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

$("lists").onchange = e => { e.target.blur(); openList(e.target.value); };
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
$("reset").onclick = () => {
  if (!confirm("Сбросить прогресс тренировки по этому списку?")) return;
  items.forEach(i => delete progress[norm(i.name)]);
  save("train", progress);
  renderList();
  if (mode === "train") setMode("train");
};
$("layer").onchange = e => {
  e.target.blur();
  save("view", e.target.value);
  if (mode === "all" || mode === "show") setMap(e.target.value);
};
$("labels").onchange = draw;
document.querySelectorAll(".modes button").forEach(b => b.onclick = () => { b.blur(); setMode(b.dataset.mode); });

// размер окна изменился: перестраиваем общий вид
function relayout() {
  if (mode === "all" || $("map").classList.contains("aim")) fit();
  else map.invalidateSize();
  draw();
}
addEventListener("resize", relayout);
function togglePanel() {
  document.body.classList.toggle("nopanel");
  relayout();
}

const click = (id, fn) => $(id).onclick = () => { $(id).blur(); fn(); };
click("toggle", togglePanel);
click("prev", () => showItem(showPos - 1));
click("next", next);
click("auto", () => {
  if (autoTimer) return stopTimers();
  autoTimer = setInterval(next, 5000);
  $("auto").classList.add("active");
});
click("skip", () => task && !task.done && answerWhere(null));
click("again", () => setMode("exam"));
click("mistakes", () => setMode("train"));

map.on("click", e => {
  if (placing) {
    wallpos[norm(placing.name)] = [Math.round(e.latlng.lng), Math.round(-e.latlng.lat)];
    save("wallpos", wallpos);
    $("status").textContent = `Сохранено: ${placing.name}`;
    placing = null;
    renderList();
    draw();
  } else if (task && !task.done && task.kind === "where") answerWhere(e.latlng);
});

document.addEventListener("keydown", e => {
  if (/TEXTAREA|SELECT/.test(e.target.tagName)) return;
  const k = e.code, digit = /^(Digit|Numpad)([1-4])$/.exec(k);
  if (k === "KeyF") document.fullscreenElement ? document.exitFullscreen() : document.documentElement.requestFullscreen();
  else if (k === "KeyH") togglePanel();
  else if (digit) $("options").children[digit[2] - 1]?.click();
  else if (k === "Space" || k === "Enter" || k === "ArrowRight" || k === "PageDown") { e.preventDefault(); next(); }
  else if ((k === "ArrowLeft" || k === "PageUp") && mode === "show") showItem(showPos - 1);
  else if (k === "Escape") { placing = null; $("status").textContent = ""; }
});

(async () => {
  sheet = await getJSON("maps/wall/points.json");
  sheetPoints = Object.fromEntries(Object.entries(sheet.points).map(([n, p]) => [norm(n), p]));
  zones = Object.fromEntries(Object.entries(ZONES).map(([n, z]) => [norm(n), z]));
  $("layer").value = load("view", "map");
  setMap($("layer").value);
  fit();
  presets = await getJSON("presets.json");
  const last = load("last", "p:" + presets.at(-1).title);
  fillLists(last);
  if (last && $("lists").value === last) openList(last);
})();
