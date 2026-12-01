// ─────────────────────────────────────────────────────────────
// 🧾 FACTURAS — Paso 1 (demo): foto de ticket → fila de hoja de cálculo
//
// Producto separado del diagnóstico de autos. Comparte el webhook y el
// número de WhatsApp, pero tiene su propio estado, almacenamiento y rutas.
//
// Flujo:
//   "FACTURA"  → entra al modo facturas (el diagnóstico no ve estos mensajes)
//   foto       → visión extrae campos con confianza por campo
//   confianza baja → "confirma o corrige" (ej: "total 523.40")
//   "EXCEL"    → recibe un CSV con todos sus tickets
//   "SALIR"    → regresa al bot de diagnóstico
//
// Almacenamiento (Railway Volume, DATA_DIR/facturas/):
//   tickets.jsonl  → un registro por evento; el último con el mismo id gana
//   media/<id>.jpg → foto original, se borra a los 30 días
//
// Requiere: ANTHROPIC_API_KEY. Opcional: FACTURAS_ENABLED=false lo apaga.
// ─────────────────────────────────────────────────────────────
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const axios = require("axios");

const MEDIA_TTL_DAYS = 30;
const LOW_CONFIDENCE = 0.7;
const REQUIRED = ["merchant_name", "purchase_date", "total"]; // + ticket_number o billing_code

let cfg = null;          // se llena en init()
let FILE, MEDIA_DIR;
const mode = {};         // from → { active, awaitingConfirm: ticketId, ts }
const MODE_TTL_MS = 2 * 60 * 60 * 1000;

function init(options) {
  cfg = options;
  const dir = path.join(cfg.DATA_DIR, "facturas");
  MEDIA_DIR = path.join(dir, "media");
  FILE = path.join(dir, "tickets.jsonl");
  fs.mkdirSync(MEDIA_DIR, { recursive: true });
  purgeOldMedia();
  setInterval(purgeOldMedia, 24 * 60 * 60 * 1000).unref();
}

const enabled = () => (process.env.FACTURAS_ENABLED || "true").toLowerCase() !== "false";

// ── Almacenamiento ───────────────────────────────────────────
function saveTicket(t) {
  fs.appendFileSync(FILE, JSON.stringify({ ...t, updatedAt: new Date().toISOString() }) + "\n");
}
function allTickets() {
  let lines = [];
  try { lines = fs.readFileSync(FILE, "utf8").split("\n").filter(Boolean); } catch { return []; }
  const byId = new Map();
  for (const l of lines) { try { const t = JSON.parse(l); byId.set(t.id, { ...byId.get(t.id), ...t }); } catch {} }
  return [...byId.values()];
}
const ticketsOf = from => allTickets().filter(t => t.from === from && !t.deleted);

function purgeOldMedia() {
  try {
    const cutoff = Date.now() - MEDIA_TTL_DAYS * 24 * 60 * 60 * 1000;
    for (const f of fs.readdirSync(MEDIA_DIR)) {
      const p = path.join(MEDIA_DIR, f);
      if (fs.statSync(p).mtimeMs < cutoff) fs.unlinkSync(p);
    }
  } catch (e) { console.error("🧾 purge error:", e.message); }
}

// ── Enrutamiento: ¿este mensaje es de facturas? ──────────────
function claims(from, message) {
  if (!enabled()) return false;
  const text = (message.text?.body || "").trim().toUpperCase();
  if (/^(FACTURA|FACTURAS|FACTURAR)\b/.test(text)) return true;
  const m = mode[from];
  if (!m || !m.active) return false;
  if (Date.now() - m.ts > MODE_TTL_MS) { delete mode[from]; return false; }
  return true;
}

async function handle(from, message, send) {
  const type = message.type || "text";
  const text = (message.text?.body || message.image?.caption || "").trim();
  const upper = text.toUpperCase();
  const m = (mode[from] = mode[from] || { active: true });
  m.active = true;
  m.ts = Date.now();

  if (/^(SALIR|MENU|MENÚ)$/.test(upper)) {
    delete mode[from];
    return send(from, "👋 Saliste de facturas. Para volver escribe *FACTURA*.");
  }
  if (/^(FACTURA|FACTURAS|FACTURAR)\b/.test(upper)) {
    return send(from,
      `🧾 *Modo facturas*\n\n` +
      `Mándame la *foto de tu ticket* (una por mensaje, puedes mandar varias).\n` +
      `Te regreso los datos para facturar y los guardo en tu hoja.\n\n` +
      `• *EXCEL* → recibe tu hoja con todos tus tickets\n` +
      `• *SALIR* → regresar al menú`);
  }
  if (/^(EXCEL|HOJA|EXPORTAR)$/.test(upper)) return sendCsv(from, send);

  if (type === "image") return intakeTicket(from, message.image?.id, send);

  if (m.awaitingConfirm) return handleConfirm(from, text, send);

  return send(from, "📸 Mándame la foto del ticket, o escribe *EXCEL* para recibir tu hoja. *SALIR* para regresar.");
}

// ── a. Intake de imagen ──────────────────────────────────────
async function downloadMedia(mediaId) {
  const auth = { Authorization: `Bearer ${cfg.WHATSAPP_TOKEN}` };
  const meta = await axios.get(`https://graph.facebook.com/v25.0/${mediaId}`, { headers: auth, timeout: 8000 });
  const img = await axios.get(meta.data.url, { headers: auth, responseType: "arraybuffer", timeout: 15000 });
  return { buffer: Buffer.from(img.data), mime: (meta.data.mime_type || "image/jpeg").split(";")[0] };
}

async function intakeTicket(from, mediaId, send) {
  if (!cfg.ANTHROPIC_API_KEY) return send(from, "⚠️ La lectura de tickets no está activa todavía. Intenta más tarde.");
  const id = crypto.randomBytes(6).toString("hex");
  let media;
  try { media = await downloadMedia(mediaId); }
  catch (e) { console.error("🧾 media error:", e.message); return send(from, "😕 No pude descargar la foto. ¿Me la mandas otra vez?"); }

  // La URL de WhatsApp expira en minutos: guardamos copia propia (se borra a los 30 días)
  fs.writeFileSync(path.join(MEDIA_DIR, `${id}.jpg`), media.buffer);

  const ex = await extract(media.buffer, media.mime);
  if (!ex) return send(from, "😕 No pude leer el ticket. Intenta con una foto más cerca, derecha y con buena luz.");
  if (!ex.is_ticket) return send(from, "🤔 Eso no parece un ticket de compra. Mándame la foto del ticket completo.");

  const ticket = { id, from, createdAt: new Date().toISOString(), status: "extraido", ...ex.fields, confidence: ex.confidence };
  ticket.deadline = ex.fields.deadline || endOfMonth(ex.fields.purchase_date);
  ticket.deadline_estimated = !ex.fields.deadline;

  const doubtful = lowConfidenceFields(ticket);
  ticket.status = doubtful.length ? "por_confirmar" : "listo";
  saveTicket(ticket);

  if (doubtful.length) {
    mode[from].awaitingConfirm = id;
    return send(from, summary(ticket) +
      `\n\n⚠️ No estoy seguro de: *${doubtful.map(label).join(", ")}*.\n` +
      `Responde *OK* si todo está bien, o corrige así:\n_total 523.40_\n_fecha 2026-10-12_`);
  }
  return send(from, summary(ticket) + `\n\n✅ Guardado. Manda otro ticket o escribe *EXCEL*.`);
}

// ── b. Extracción con visión (JSON fijo + confianza por campo) ──
const FIELDS = {
  merchant_name: "Nombre comercial de la tienda (ej. OXXO, Walmart, Pemex)",
  merchant_rfc: "RFC del emisor si está impreso, si no vacío",
  branch: "Sucursal o número de tienda/estación",
  purchase_date: "Fecha de compra en formato YYYY-MM-DD",
  ticket_number: "Número de ticket, folio o transacción",
  billing_code: "Código o clave para facturar (web ID, código de facturación) si existe",
  invoice_url: "Página web para facturar impresa en el ticket, si existe",
  total: "Total pagado como número, sin signo de pesos",
  payment_method: "Forma de pago: efectivo, tarjeta de débito, tarjeta de crédito, vales, otro",
  deadline: "Fecha límite para facturar en formato YYYY-MM-DD solo si está impresa, si no vacío"
};

function prompt() {
  const list = Object.entries(FIELDS).map(([k, v]) => `- ${k}: ${v}`).join("\n");
  return (
    "Eres un extractor de datos de tickets de compra mexicanos para facturación (CFDI).\n" +
    "Lee la foto y responde SOLO un JSON con esta forma:\n" +
    '{"is_ticket": true, "fields": {<campo>: <valor o "">}, "confidence": {<campo>: <0 a 1>}}\n' +
    "Campos:\n" + list + "\n" +
    "Reglas: no inventes datos; si un campo no aparece, valor \"\" y confianza 0. " +
    "La confianza mide qué tan seguro estás de haberlo leído bien (foto borrosa o cortada = baja). " +
    "Si la imagen no es un ticket de compra, responde {\"is_ticket\": false}."
  );
}

async function extract(buffer, mime) {
  try {
    const r = await axios.post("https://api.anthropic.com/v1/messages", {
      model: cfg.VISION_MODEL,
      max_tokens: 2000, // deja espacio al razonamiento adaptativo del modelo
      messages: [{ role: "user", content: [
        { type: "image", source: { type: "base64", media_type: mime, data: buffer.toString("base64") } },
        { type: "text", text: prompt() }
      ] }]
    }, {
      headers: { "x-api-key": cfg.ANTHROPIC_API_KEY, "anthropic-version": "2023-06-01", "content-type": "application/json" },
      timeout: 45000
    });
    const out = (r.data.content || []).filter(c => c.type === "text").map(c => c.text).join("");
    return validate(JSON.parse(out.slice(out.indexOf("{"), out.lastIndexOf("}") + 1)));
  } catch (e) {
    console.error("🧾 extract error:", e.response?.data || e.message);
    return null;
  }
}

// Normaliza y valida; un valor que no pasa validación baja su confianza a 0
function validate(raw) {
  if (!raw || raw.is_ticket === false) return { is_ticket: false };
  const f = {}, c = {};
  for (const k of Object.keys(FIELDS)) {
    f[k] = String(raw.fields?.[k] ?? "").trim().slice(0, 200);
    c[k] = Math.max(0, Math.min(1, Number(raw.confidence?.[k]) || 0));
  }
  const total = Number(String(f.total).replace(/[^0-9.]/g, ""));
  if (f.total && !(total > 0 && total < 1e7)) c.total = 0; else if (f.total) f.total = total.toFixed(2);
  for (const k of ["purchase_date", "deadline"]) {
    if (f[k] && !/^\d{4}-\d{2}-\d{2}$/.test(f[k])) c[k] = 0;
  }
  if (f.merchant_rfc && !/^[A-ZÑ&]{3,4}\d{6}[A-Z0-9]{3}$/i.test(f.merchant_rfc)) c.merchant_rfc = 0;
  if (f.invoice_url && !/^(https?:\/\/)?[\w-]+(\.[\w-]+)+/i.test(f.invoice_url)) c.invoice_url = 0;
  return { is_ticket: true, fields: f, confidence: c };
}

function lowConfidenceFields(t) {
  const out = REQUIRED.filter(k => !t[k] || (t.confidence?.[k] ?? 0) < LOW_CONFIDENCE);
  const idOk = ["ticket_number", "billing_code"].some(k => t[k] && (t.confidence?.[k] ?? 0) >= LOW_CONFIDENCE);
  if (!idOk) out.push("ticket_number");
  return out;
}

function endOfMonth(ymd) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(ymd || "")) return "";
  const [y, m] = ymd.split("-").map(Number);
  return new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10);
}

// ── Confirmación / correcciones ─────────────────────────────
const ALIASES = {
  total: "total", monto: "total", importe: "total",
  fecha: "purchase_date", ticket: "ticket_number", folio: "ticket_number",
  codigo: "billing_code", código: "billing_code", clave: "billing_code",
  tienda: "merchant_name", comercio: "merchant_name", sucursal: "branch",
  url: "invoice_url", pagina: "invoice_url", página: "invoice_url", rfc: "merchant_rfc"
};

function handleConfirm(from, text, send) {
  const id = mode[from].awaitingConfirm;
  const t = ticketsOf(from).find(x => x.id === id);
  if (!t) { mode[from].awaitingConfirm = null; return send(from, "📸 Mándame la foto del ticket."); }

  if (/^(OK|SI|SÍ|CORRECTO|LISTO)$/i.test(text.trim())) {
    t.status = "listo";
    saveTicket(t);
    mode[from].awaitingConfirm = null;
    return send(from, "✅ Guardado. Manda otro ticket o escribe *EXCEL*.");
  }

  let changed = 0;
  for (const line of text.split("\n")) {
    const mm = line.trim().match(/^(\S+)\s+(.+)$/);
    const key = mm && ALIASES[mm[1].toLowerCase()];
    if (!key) continue;
    t[key] = mm[2].trim();
    t.confidence = { ...t.confidence, [key]: 1 }; // corregido por la persona
    changed++;
  }
  if (!changed) return send(from, "No entendí. Responde *OK* o corrige así: _total 523.40_");

  const v = validate({ is_ticket: true, fields: t, confidence: t.confidence });
  Object.assign(t, v.fields, { confidence: v.confidence });
  if (t.deadline_estimated) t.deadline = endOfMonth(t.purchase_date);
  const doubtful = lowConfidenceFields(t);
  t.status = doubtful.length ? "por_confirmar" : "listo";
  saveTicket(t);
  if (doubtful.length) return send(from, `Corregido. Me falta: *${doubtful.map(label).join(", ")}*.`);
  mode[from].awaitingConfirm = null;
  return send(from, summary(t) + "\n\n✅ Guardado. Manda otro ticket o escribe *EXCEL*.");
}

// ── Respuestas ───────────────────────────────────────────────
const LABELS = {
  merchant_name: "tienda", branch: "sucursal", purchase_date: "fecha", ticket_number: "número de ticket",
  billing_code: "código de facturación", invoice_url: "página para facturar", total: "total",
  payment_method: "forma de pago", merchant_rfc: "RFC de la tienda"
};
const label = k => LABELS[k] || k;

function summary(t) {
  return (
    `🧾 *${t.merchant_name || "Tienda ?"}*${t.branch ? ` · ${t.branch}` : ""}\n` +
    `📅 ${t.purchase_date || "?"}   💰 $${t.total || "?"}\n` +
    `🔢 Ticket: ${t.ticket_number || "—"}` + (t.billing_code ? `\n🔑 Código: ${t.billing_code}` : "") +
    `\n🌐 Facturar en: ${t.invoice_url || "no viene en el ticket"}` +
    (t.deadline ? `\n⏳ Fecha límite: ${t.deadline}${t.deadline_estimated ? " (estimada: fin de mes)" : ""}` : "")
  );
}

// ── Hoja de cálculo (CSV, abre directo en Excel / Google Sheets) ──
const COLUMNS = ["merchant_name", "branch", "purchase_date", "total", "ticket_number", "billing_code",
  "invoice_url", "deadline", "deadline_estimated", "payment_method", "merchant_rfc", "status", "id"];

function toCsv(rows) {
  const esc = v => `"${String(v ?? "").replace(/"/g, '""')}"`;
  return "﻿" + [COLUMNS.join(","), ...rows.map(r => COLUMNS.map(k => esc(r[k])).join(","))].join("\r\n");
}

async function sendCsv(from, send) {
  const rows = ticketsOf(from).sort((a, b) => (a.purchase_date || "").localeCompare(b.purchase_date || ""));
  if (!rows.length) return send(from, "Todavía no tienes tickets. Mándame la foto de uno.");
  try {
    const form = new FormData();
    form.append("messaging_product", "whatsapp");
    form.append("type", "text/csv");
    form.append("file", new Blob([toCsv(rows)], { type: "text/csv" }), "tickets.csv");
    const up = await axios.post(`https://graph.facebook.com/v25.0/${cfg.PHONE_NUMBER_ID}/media`, form,
      { headers: { Authorization: `Bearer ${cfg.WHATSAPP_TOKEN}` }, timeout: 15000 });
    await cfg.sendRaw(from, { type: "document", document: { id: up.data.id, filename: `tickets-${today()}.csv`, caption: `🧾 ${rows.length} tickets` } });
  } catch (e) {
    console.error("🧾 csv error:", e.response?.data || e.message);
    return send(from, "😕 No pude mandarte la hoja ahorita. Intenta en unos minutos.");
  }
}
const today = () => new Date().toISOString().slice(0, 10);

// ── Rutas de administración (mismo token que /stats) ────────
function mountRoutes(app) {
  const auth = (req, res) => {
    if (!cfg.STATS_TOKEN || req.query.token !== cfg.STATS_TOKEN) { res.sendStatus(403); return false; }
    return true;
  };
  app.get("/facturas/export.csv", (req, res) => {
    if (!auth(req, res)) return;
    const rows = allTickets().filter(t => !t.deleted && (!req.query.from || t.from === req.query.from));
    res.set("Content-Type", "text/csv; charset=utf-8").send(toCsv(rows));
  });
  app.get("/facturas/stats", (req, res) => {
    if (!auth(req, res)) return;
    const rows = allTickets().filter(t => !t.deleted);
    const users = new Set(rows.map(t => t.from));
    const by = s => rows.filter(t => t.status === s).length;
    res.json({
      tickets: rows.length, users: users.size, listos: by("listo"), por_confirmar: by("por_confirmar"),
      con_url: rows.filter(t => t.invoice_url).length,
      reading: cfg.ANTHROPIC_API_KEY ? "ON" : "OFF (falta ANTHROPIC_API_KEY)"
    });
  });
}

module.exports = { init, claims, handle, mountRoutes, _test: { validate, endOfMonth, lowConfidenceFields, toCsv } };
