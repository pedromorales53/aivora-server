require("dotenv").config();
const express = require("express");
const axios = require("axios");
const fs = require("fs");
const path = require("path");

const app = express();

process.on("uncaughtException", (err) => console.error("💥 UNCAUGHT:", err));
process.on("unhandledRejection", (err) => console.error("💥 REJECTION:", err));

app.use(express.json());
app.use(express.urlencoded({ extended: true }));

const { VERIFY_TOKEN, WHATSAPP_TOKEN, PHONE_NUMBER_ID } = process.env;

// /stats y /logs exponen teléfonos de usuarios (datos personales).
// Usa un token propio y largo (STATS_TOKEN) en vez del verify token de Meta.
// Si no está definido, cae al VERIFY_TOKEN para no romper nada.
const STATS_TOKEN = process.env.STATS_TOKEN || VERIFY_TOKEN;

// 📸 Lectura de fotos del escáner (opcional). Con ANTHROPIC_API_KEY definida,
// Aivora lee la foto y extrae los códigos. Sin la llave, pide escribir el código.
const ANTHROPIC_API_KEY = process.env.ANTHROPIC_API_KEY;
const VISION_MODEL      = process.env.VISION_MODEL || "claude-haiku-5-5";

// ─────────────────────────────────────────────────────────────
// 📁 DATA DIR — PERSISTENCIA
// Si existe la variable DATA_DIR (ej. /data con un Volume de
// Railway montado ahí), los logs sobreviven redeploys/restarts.
// Sin la variable, cae al comportamiento anterior (efímero).
// ─────────────────────────────────────────────────────────────
const DATA_DIR = process.env.DATA_DIR || __dirname;
try { fs.mkdirSync(DATA_DIR, { recursive: true }); } catch (e) { console.error("mkdir DATA_DIR:", e.message); }
const IS_PERSISTENT = DATA_DIR !== __dirname;

const LOG_PATH          = path.join(DATA_DIR, "resolved_cases.jsonl");  // diagnósticos completados + fix real
const MISS_PATH         = path.join(DATA_DIR, "missed_codes.jsonl");    // códigos que pidieron y no tenemos
const INTERACTIONS_PATH = path.join(DATA_DIR, "interactions.jsonl");    // cada mensaje entrante
const SYMPTOM_PATH      = path.join(DATA_DIR, "symptom_backlog.jsonl"); // síntomas sin código
const EVENTS_PATH       = path.join(DATA_DIR, "events.jsonl");          // funnel: diag_start, diag_result, offer_shown...
const INTEREST_PATH     = path.join(DATA_DIR, "pack_interest.jsonl");   // 🎯 leads del smoke test de monetización

const SERVER_STARTED = new Date().toISOString();

function appendLine(p, obj) {
  try { fs.appendFileSync(p, JSON.stringify({ ...obj, ts: new Date().toISOString() }) + "\n"); }
  catch (e) { console.error("log error:", e.message); }
}
const logResolvedCase = (entry)            => appendLine(LOG_PATH, entry);
const logMissedCode   = (from, code, raw)  => appendLine(MISS_PATH, { from, code, rawText: raw });
const logInteraction  = (from, text, type = "text", extra = {}) => appendLine(INTERACTIONS_PATH, { from, text, type, ...extra });
const logSymptom      = (from, tag, raw)   => appendLine(SYMPTOM_PATH, { from, tag, rawText: raw });
const logEvent        = (from, event, meta = {}) => appendLine(EVENTS_PATH, { from, event, ...meta });
const logInterest     = (from, level, raw) => appendLine(INTEREST_PATH, { from, level, rawText: raw });

// ─────────────────────────────────────────────────────────────
// 💰 SMOKE TEST DE MONETIZACIÓN — "AIVORA PRO" (pack prepagado)
// NO hay paywall: Aivora sigue gratis. Esto SOLO mide señal de
// disposición a pagar. Pedro cierra los leads manualmente.
// Edita precio/copy aquí; OFFER_ENABLED=false lo apaga sin deploy
// de código (via variable de entorno en Railway).
// ─────────────────────────────────────────────────────────────
// Apagado por defecto: 14+ impresiones orgánicas, 0 interés real. OFFER_ENABLED=true lo reactiva.
const OFFER_ENABLED = (process.env.OFFER_ENABLED || "false").toLowerCase() === "true";
const OFFER_PRICE   = process.env.OFFER_PRICE || "$99 MXN";

const OFFER_FOOTER = `\n\n💡 ¿Quieres diagnósticos *prioritarios* con seguimiento personal? Manda *INFO*`;

const OFFER_FULL =
  `🚀 *Aivora Pro* — lanzamiento\n\n` +
  `Estamos armando el primer paquete de pago:\n\n` +
  `🔧 10 diagnósticos prioritarios\n` +
  `📸 Puedes mandar fotos y audios del problema\n` +
  `👨‍🔧 Seguimiento personal hasta que quede resuelto\n` +
  `💰 ${OFFER_PRICE} (precio de lanzamiento — primeros 20 lugares)\n\n` +
  `Aivora normal sigue *gratis*, esto es para quien quiere ir más a fondo.\n\n` +
  `¿Te apartamos un lugar? Responde *ME INTERESA* 👇`;

const OFFER_CONFIRMED =
  `🙌 *¡Listo, quedaste apuntado!*\n\n` +
  `Pedro (el creador de Aivora) te escribe personalmente por aquí para apartarte tu lugar y ver la forma de pago.\n\n` +
  `Mientras tanto puedes seguir usando Aivora gratis como siempre. 🔧`;

// ─────────────────────────────────────────────────────────────
// 🗃️ SESSION STORE (in-memory para V1; Redis es Phase 2)
// ─────────────────────────────────────────────────────────────
const userState = {};
const SESSION_TTL_MS = 6 * 60 * 60 * 1000; // 6h: sesión abandonada → empezar de cero

// ─────────────────────────────────────────────────────────────
// 🔧 DIAGNOSTIC DATABASE
// logic(answers, vehicle) → { cause, action }
// ─────────────────────────────────────────────────────────────
const diagnostics = {

  // ── ORIGINALES ─────────────────────────────────────────────

  P0300: {
    name: "Falla aleatoria en múltiples cilindros",
    questions: [
      { key: "idle", ask: "1️⃣ ¿El motor vibra o falla en *ralentí/mínimo*? (SI / NO)" },
      { key: "accel", ask: "2️⃣ ¿Siente *jalones o titubeo* al acelerar? (SI / NO)" },
      { key: "plugs", ask: "3️⃣ ¿Cuándo fue el último cambio de *bujías*?\n A) Reciente B) Más de 1 año C) No sé" }
    ],
    logic: (a, v) => {
      const km = parseInt(v.mileage) || 0;
      const old = km > 80000;
      if (a.idle === "SI" && a.plugs !== "A")
        return { cause: "Bujías o bobinas defectuosas", action: `Con ${km.toLocaleString()} km en un ${v.year} ${v.make} ${v.model}, revisar bujías y probar bobinas de encendido individualmente.` };
      if (a.accel === "SI")
        return { cause: "Problema de combustible o inyectores", action: "Verificar presión de combustible y flujo de inyectores. Considerar limpieza en ultrasonido." };
      if (old)
        return { cause: "Desgaste acumulado por alto kilometraje", action: `A ${km.toLocaleString()} km conviene hacer prueba de compresión y revisar estado de anillos.` };
      return { cause: "Falla intermitente — requiere escaneo en tiempo real", action: "Revisar datos de RPM, TPS y MAF con escáner mientras el fallo ocurre." };
    }
  },

  P0171: {
    name: "Mezcla pobre — Banco 1",
    questions: [
      { key: "hiss", ask: "1️⃣ ¿Escucha algún *silbido* cerca del motor encendido? (SI / NO)" },
      { key: "idle", ask: "2️⃣ ¿El motor *falla en mínimo* o se apaga solo? (SI / NO)" },
      { key: "maf", ask: "3️⃣ ¿El sensor MAF ha sido limpiado o cambiado?\n A) Sí, recientemente B) No C) No sé" }
    ],
    logic: (a, v) => {
      if (a.hiss === "SI")
        return { cause: "Fuga de vacío", action: `Inspeccionar mangueras y múltiple de admisión del ${v.make} ${v.model}. Las fugas de vacío son frecuentes con el calor de CDMX.` };
      if (a.maf === "B" || a.maf === "C")
        return { cause: "Sensor MAF sucio o degradado", action: "Limpiar con spray para MAF. Si persiste, comparar lectura g/s vs especificación de fábrica." };
      return { cause: "Inyector sucio o baja presión de combustible", action: "Medir presión de combustible en riel. Si es correcta, limpiar inyectores con servicio ultrasónico." };
    }
  },

  P0420: {
    name: "Eficiencia baja del catalizador — Banco 1",
    questions: [
      { key: "smell", ask: "1️⃣ ¿Detecta *olor a huevo podrido* en el escape? (SI / NO)" },
      { key: "power", ask: "2️⃣ ¿Nota *pérdida de potencia* o aceleración lenta? (SI / NO)" }
    ],
    logic: (a, v) => {
      const age = new Date().getFullYear() - (parseInt(v.year) || 2010);
      if (a.smell === "SI" && age > 8)
        return { cause: "Catalizador deteriorado por antigüedad", action: `Con ${age} años de uso, el catalizador del ${v.make} ${v.model} probablemente necesita reemplazo. Cotizar antes de cambiar sensores O2.` };
      if (a.smell === "NO")
        return { cause: "Sensor O2 trasero dando falsos positivos", action: "Verificar voltaje del O2 trasero con osciloscopio antes de reemplazar catalizador." };
      return { cause: "Catalizador contaminado por mezcla rica prolongada", action: "Inspeccionar visualmente. Verificar si hubo fallas de inyectores previas que lo saturaron." };
    }
  },

  P0455: {
    name: "Fuga grande en sistema EVAP",
    questions: [
      { key: "cap", ask: "1️⃣ ¿Revisó que la *tapa del tanque* esté bien cerrada? (SI / NO)" },
      { key: "smell", ask: "2️⃣ ¿Huele *gasolina* cerca del vehículo estacionado? (SI / NO)" }
    ],
    logic: (a) => {
      if (a.cap === "NO")
        return { cause: "Tapa de tanque floja o dañada", action: "Apretar o reemplazar tapa. Limpiar código y monitorear — es la causa #1 del P0455." };
      if (a.smell === "SI")
        return { cause: "Fuga física en líneas EVAP", action: "Realizar prueba de humo en sistema EVAP para localizar fuga. Revisar purge valve y mangueras." };
      return { cause: "Válvula de purga o sensor de presión EVAP defectuoso", action: "Probar válvula de purga con multímetro (12V al activar). Verificar sensor de presión del tanque." };
    }
  },

  P0128: {
    name: "Temperatura del motor bajo umbral del termostato",
    questions: [
      { key: "warmup", ask: "1️⃣ ¿El motor *tarda mucho en llegar a temperatura normal*? (SI / NO)" },
      { key: "heat", ask: "2️⃣ ¿La *calefacción* del habitáculo funciona bien? (SI / NO)" }
    ],
    logic: (a, v) => {
      if (a.warmup === "SI" && a.heat === "NO")
        return { cause: "Termostato atascado en posición abierta", action: `Reemplazar termostato del ${v.make} ${v.model} — es la reparación más probable y accesible para este código.` };
      if (a.warmup === "SI" && a.heat === "SI")
        return { cause: "Sensor ECT (temperatura) descalibrado", action: "Comparar lectura real vs escáner con termómetro infrarrojo. El sensor puede estar reportando bajo." };
      return { cause: "Falla intermitente del termostato", action: "Monitorear temperatura en tiempo real durante recorrido completo. Puede fallar solo bajo cierta carga." };
    }
  },

  // ── VERSA — PRIMERA TANDA ───────────────────────────────────

  P0507: {
    name: "RPM de ralentí por encima del rango esperado",
    questions: [
      { key: "ac", ask: "1️⃣ ¿Las RPM suben al encender el *aire acondicionado*? (SI / NO)" },
      { key: "cleaned", ask: "2️⃣ ¿El cuerpo de aceleración ha sido *limpiado recientemente*? (SI / NO)" },
      { key: "rough", ask: "3️⃣ ¿El ralentí se siente *irregular o inestable* además de alto? (SI / NO)" }
    ],
    logic: (a, v) => {
      const isVersa = v.model?.toUpperCase().includes("VERSA");
      const versaNote = isVersa ? " En la Versa este problema es muy frecuente por el cuerpo de aceleración electrónico (DBW)." : "";
      if (a.cleaned === "SI")
        return { cause: "Cuerpo de aceleración desadaptado tras limpieza", action: `Hacer reaprendizaje (Throttle Body Relearn): llave en ON sin arrancar 3 seg, apagar, repetir 3 veces, arrancar y dejar en ralentí 10 min sin tocar el acelerador.${versaNote}` };
      if (a.ac === "SI" && a.rough === "NO")
        return { cause: "Compensación normal del IAC por carga del A/C", action: "Verificar que las RPM bajen a 650–750 con A/C apagado. Si siguen altas, limpiar cuerpo de aceleración." };
      if (a.rough === "SI")
        return { cause: "Válvula IAC sucia o TPS descalibrado", action: `Limpiar IAC. Verificar TPS con escáner: 0.5V en reposo. Si falla, reemplazar TPS.${versaNote}` };
      return { cause: "Fuga de aire no controlada en admisión", action: `Inspeccionar mangueras del múltiple y empaques. Una fuga mínima eleva RPM sin otros códigos.${versaNote}` };
    }
  },

  P0340: {
    name: "Sensor de posición del árbol de levas (CMP) — Sin señal",
    questions: [
      { key: "start", ask: "1️⃣ ¿El vehículo *no enciende* o enciende con esfuerzo? (SI / NO)" },
      { key: "stall", ask: "2️⃣ ¿Se ha *apagado solo* mientras conducía? (SI / NO)" },
      { key: "recent", ask: "3️⃣ ¿Hubo trabajo en el motor *reciente* (distribución, cabeza)? (SI / NO)" }
    ],
    logic: (a, v) => {
      const isVersa = v.model?.toUpperCase().includes("VERSA");
      const versaNote = isVersa ? " En la Versa el CMP está en la parte trasera del motor — revisar conector antes de reemplazar." : "";
      if (a.recent === "SI")
        return { cause: "CMP desconectado o mal posicionado tras intervención", action: `Verificar conector del CMP y alineación del reluctor.${versaNote}` };
      if (a.start === "SI" && a.stall === "SI")
        return { cause: "Sensor CMP defectuoso — falla crítica", action: `No envía señal a la ECU; puede dejar el carro varado. Reemplazar CMP ($300–600 MXN genérico).${versaNote}` };
      if (a.stall === "SI")
        return { cause: "Señal intermitente del CMP — cableado", action: `Revisar continuidad con multímetro. Un cable roto internamente da señal intermitente sin daño visible.${versaNote}` };
      return { cause: "Fallo del circuito o interferencia eléctrica", action: `Medir resistencia del CMP (200–900 Ω en frío). Fuera de rango, reemplazar.${versaNote}` };
    }
  },

  P0101: {
    name: "Sensor MAF — fuera de especificación",
    questions: [
      { key: "filter", ask: "1️⃣ ¿El *filtro de aire* está sucio o se cambió recién? (SI / NO)" },
      { key: "power", ask: "2️⃣ ¿Nota *falta de potencia*? (SI / NO)" },
      { key: "idle", ask: "3️⃣ ¿El motor fluctúa en *ralentí*? (SI / NO)" }
    ],
    logic: (a, v) => {
      const km = parseInt(v.mileage) || 0;
      const isVersa = v.model?.toUpperCase().includes("VERSA");
      const versaNote = isVersa ? " En la Versa el MAF es sensible al aceite de filtros tipo K&N." : "";
      if (a.filter === "SI")
        return { cause: "Filtro contaminando el MAF", action: `Limpiar el MAF con spray especializado (no multiusos). Secar 30 min antes de arrancar.${versaNote}` };
      if (a.power === "SI" && a.idle === "SI")
        return { cause: "MAF degradado — lectura g/s incorrecta", action: `Con ${km.toLocaleString()} km el MAF puede estar al final de su vida. A ralentí debe leer 2–7 g/s. Fuera de rango, reemplazar.` };
      if (a.power === "SI" && a.idle === "NO")
        return { cause: "MAF leyendo bajo bajo carga", action: "Limpiar conducto de admisión y MAF. Verificar que no haya cuerpos extraños." };
      return { cause: "Falla intermitente del MAF o conexión débil", action: `Revisar conector del MAF — los pines se oxidan en clima húmedo. Limpiar con limpiador de contactos.${versaNote}` };
    }
  },

  P0605: {
    name: "Error interno de la ECU (ROM)",
    questions: [
      { key: "multiple", ask: "1️⃣ ¿Hay *múltiples códigos* además del P0605? (SI / NO)" },
      { key: "battery", ask: "2️⃣ ¿Hubo *corto eléctrico* o batería desconectada reciente? (SI / NO)" },
      { key: "start", ask: "3️⃣ ¿El carro *enciende y funciona* a pesar del código? (SI / NO)" }
    ],
    logic: (a, v) => {
      const isVersa = v.model?.toUpperCase().includes("VERSA");
      const versaNote = isVersa ? " En la Versa, verifica compatibilidad de software con tu año exacto antes de reemplazar la ECU." : "";
      if (a.battery === "SI" && a.multiple === "SI")
        return { cause: "Corrupción temporal de memoria tras evento eléctrico", action: "Desconectar batería 15 min, reconectar y borrar. Si el P0605 vuelve solo, ECU dañada; si vuelven otros, investigar esos." };
      if (a.start === "SI" && a.multiple === "NO")
        return { cause: "Error de checksum — puede ser transitorio", action: `Borrar y monitorear. Si vuelve en <50 km, ECU requiere reprogramación o reemplazo. Buscar ECU remanufacturada.${versaNote}` };
      if (a.start === "NO")
        return { cause: "Fallo crítico de ECU — inoperable", action: `Diagnóstico eléctrico presencial urgente. Verificar 12V de alimentación y tierras antes de condenar la ECU.${versaNote}` };
      return { cause: "Posible daño interno por humedad/sobretensión", action: `Inspeccionar la ECU por humedad, quemaduras o corrosión en el conector.${versaNote}` };
    }
  },

  P0868: {
    name: "Presión de línea de transmisión CVT baja",
    questions: [
      { key: "slip", ask: "1️⃣ ¿El motor *acelera pero el carro no avanza* igual (patina)? (SI / NO)" },
      { key: "fluid", ask: "2️⃣ ¿El aceite CVT se *revisó/cambió* reciente? (SI / NO)" },
      { key: "shudder", ask: "3️⃣ ¿Siente *temblor* al acelerar entre 40–80 km/h? (SI / NO)" }
    ],
    logic: (a, v) => {
      const km = parseInt(v.mileage) || 0;
      const isVersa = v.model?.toUpperCase().includes("VERSA");
      const versaNote = isVersa ? " ⚠️ La CVT de la Versa falla seguido. Verifica si tu VIN aplica a garantía extendida en nissan.com.mx." : "";
      if (a.fluid === "NO" && km > 60000)
        return { cause: "Aceite CVT degradado — baja presión", action: `Con ${km.toLocaleString()} km sin cambio, cambiar fluido SOLO con NS-3 (o NS-2). Fluidos incorrectos dañan la CVT.${versaNote}` };
      if (a.slip === "SI" && a.shudder === "SI")
        return { cause: "Falla interna de la CVT (banda o polea)", action: `Daño mecánico interno. Revisión especializada en CVT antes de que sea total.${versaNote} Evitar uso prolongado.` };
      if (a.slip === "SI" && a.shudder === "NO")
        return { cause: "Válvula de control de presión CVT sucia", action: `Cambiar fluido CVT y limpiar filtro interno. Si persiste, revisar sensor de presión de línea.${versaNote}` };
      return { cause: "Sensor de presión de línea CVT defectuoso", action: `Sin síntomas físicos, verificar presión real vs reportada con escáner. Reemplazar sensor si hay discrepancia.${versaNote}` };
    }
  },

  // ── VERSA — SEGUNDA TANDA ───────────────────────────────────

  P2135: {
    name: "Correlación de sensores del acelerador (TPS A/B)",
    questions: [
      { key: "limp", ask: "1️⃣ ¿El carro entra en *modo de emergencia* (no acelera)? (SI / NO)" },
      { key: "intermittent", ask: "2️⃣ ¿La falla es *intermitente*? (SI / NO)" },
      { key: "cleaned", ask: "3️⃣ ¿Se *limpió o desconectó* el cuerpo de aceleración reciente? (SI / NO)" }
    ],
    logic: (a, v) => {
      const isVersa = v.model?.toUpperCase().includes("VERSA");
      const versaNote = isVersa ? " En la Versa el P2135 casi siempre es el cuerpo de aceleración electrónico (TPS integrado)." : "";
      if (a.cleaned === "SI")
        return { cause: "Cuerpo de aceleración mal conectado o sin reaprendizaje", action: `Reasentar el conector y hacer reaprendizaje: llave ON sin arrancar 3 seg, apagar, repetir 3 veces, arrancar y ralentí 10 min.${versaNote}` };
      if (a.limp === "SI")
        return { cause: "Falla del TPS dentro del cuerpo de aceleración", action: `Las señales TPS1/TPS2 no coinciden; la ECU corta potencia. Revisar voltajes con escáner. Suele reemplazarse el cuerpo de aceleración completo.${versaNote}` };
      if (a.intermittent === "SI")
        return { cause: "Conector/cableado del TPS intermitente", action: `Revisar arnés y conector por pines flojos o corrosión. Mover el arnés con el motor encendido para ubicar la falla.${versaNote}` };
      return { cause: "Cuerpo de aceleración sucio o desgastado", action: `Limpiar y hacer reaprendizaje. Si vuelve, reemplazar la unidad.${versaNote}` };
    }
  },

  P0335: {
    name: "Sensor de posición del cigüeñal (CKP)",
    questions: [
      { key: "nostart", ask: "1️⃣ ¿El motor *no enciende* o arranca y se apaga? (SI / NO)" },
      { key: "hot", ask: "2️⃣ ¿*Empeora con el motor caliente*? (SI / NO)" },
      { key: "stall", ask: "3️⃣ ¿Se ha *apagado solo* mientras conduce? (SI / NO)" }
    ],
    logic: (a, v) => {
      const isVersa = v.model?.toUpperCase().includes("VERSA");
      const versaNote = isVersa ? " En la Versa el CKP es causa frecuente de fallas de arranque en caliente." : "";
      if (a.nostart === "SI")
        return { cause: "Sensor CKP defectuoso — sin señal de RPM", action: `Sin señal de cigüeñal no hay inyección ni chispa. Reemplazar CKP ($400–900 MXN).${versaNote}` };
      if (a.hot === "SI")
        return { cause: "CKP que falla por temperatura", action: `Patrón clásico: funciona en frío, falla en caliente. Reemplazar aunque la lectura en frío sea normal.${versaNote}` };
      if (a.stall === "SI")
        return { cause: "Señal intermitente del CKP o cableado", action: `Revisar conector y cableado. Verificar señal con osciloscopio durante la falla.${versaNote}` };
      return { cause: "Fallo de circuito o rueda fónica dañada", action: `Medir resistencia del CKP y revisar la rueda dentada del cigüeñal.${versaNote}` };
    }
  },

  P0011: {
    name: "Sincronización de levas muy adelantada (VVT — Banco 1)",
    questions: [
      { key: "oil", ask: "1️⃣ ¿Último *cambio de aceite*?\n A) Reciente B) +6 meses C) No sé" },
      { key: "rattle", ask: "2️⃣ ¿*Cascabeleo* al arrancar en frío? (SI / NO)" },
      { key: "rough", ask: "3️⃣ ¿El motor se siente *áspero o sin fuerza*? (SI / NO)" }
    ],
    logic: (a, v) => {
      const isVersa = v.model?.toUpperCase().includes("VERSA");
      const versaNote = isVersa ? " En la Versa el P0011 suele venir de aceite degradado o nivel bajo afectando el VVT." : "";
      if (a.oil === "B" || a.oil === "C")
        return { cause: "Aceite degradado afectando el VVT", action: `Cambiar aceite y filtro con la viscosidad exacta de Nissan. A veces el código desaparece tras el cambio.${versaNote}` };
      if (a.rattle === "SI")
        return { cause: "Solenoide/actuador VVT desgastado", action: `El cascabeleo en frío indica desgaste del actuador. Revisar/reemplazar solenoide VVT (OCV).${versaNote}` };
      if (a.rough === "SI")
        return { cause: "Válvula de control de aceite (OCV) atascada", action: `Limpiar o reemplazar la OCV y su malla filtrante.${versaNote}` };
      return { cause: "VVT fuera de rango — verificar con escáner", action: `Comparar ángulo real vs comandado. Verificar presión de aceite antes de reemplazar.${versaNote}` };
    }
  },

  P0744: {
    name: "Convertidor de par / CVT — circuito intermitente",
    questions: [
      { key: "shudder", ask: "1️⃣ ¿*Temblor* al acelerar a velocidad constante (40–80 km/h)? (SI / NO)" },
      { key: "fluid", ask: "2️⃣ ¿El aceite CVT se *cambió* reciente? (SI / NO)" },
      { key: "slip", ask: "3️⃣ ¿*Sube de RPM pero no acelera igual* (patina)? (SI / NO)" }
    ],
    logic: (a, v) => {
      const km = parseInt(v.mileage) || 0;
      const isVersa = v.model?.toUpperCase().includes("VERSA");
      const versaNote = isVersa ? " ⚠️ CVT de Versa: usar SOLO fluido NS-3." : "";
      if (a.fluid === "NO" && km > 60000)
        return { cause: "Fluido CVT degradado", action: `Con ${km.toLocaleString()} km sin cambio, cambiar fluido CVT con NS-3 y reiniciar contador de degradación con escáner.${versaNote}` };
      if (a.shudder === "SI")
        return { cause: "Embrague del convertidor con desgaste (judder)", action: `Empezar con cambio de fluido NS-3; si persiste, revisión especializada de CVT.${versaNote}` };
      if (a.slip === "SI")
        return { cause: "Patinamiento interno de la CVT", action: `Desgaste interno. Llevar a especialista en CVT antes de que sea mayor. Evitar acelerones.${versaNote}` };
      return { cause: "Falla intermitente del circuito del convertidor", action: `Revisar conector y arnés de la transmisión. Verificar datos de deslizamiento con escáner.${versaNote}` };
    }
  },

  P0443: {
    name: "Circuito de la válvula de purga EVAP",
    questions: [
      { key: "idle", ask: "1️⃣ ¿El motor *falla en ralentí*? (SI / NO)" },
      { key: "smell", ask: "2️⃣ ¿Huele a *gasolina* a veces? (SI / NO)" }
    ],
    logic: (a, v) => {
      const isVersa = v.model?.toUpperCase().includes("VERSA");
      const versaNote = isVersa ? " En la Versa la válvula de purga es de acceso y costo accesibles." : "";
      if (a.idle === "SI")
        return { cause: "Válvula de purga pegada abierta", action: `Mete vapores al motor y descontrola el ralentí. Probar con multímetro (abre/cierra a 12V) y reemplazar si falla.${versaNote}` };
      if (a.smell === "SI")
        return { cause: "Válvula o manguera de purga con fuga", action: `Revisar válvula y mangueras por grietas. Prueba de humo EVAP si es necesario.${versaNote}` };
      return { cause: "Falla eléctrica del circuito de purga", action: `Revisar conector y continuidad hacia la ECU. Reemplazar válvula si el circuito está bien.${versaNote}` };
    }
  },

  // ── VERSA — TERCERA TANDA (de uso real en grupos) ───────────

  P0123: {
    name: "Circuito alto del sensor de posición del acelerador (TPS A)",
    questions: [
      { key: "cleaned", ask: "1️⃣ ¿Se *lavó/limpió el cuerpo de aceleración* hace poco? (SI / NO)" },
      { key: "limp", ask: "2️⃣ ¿El carro *dejó de acelerar* o entró en modo de emergencia? (SI / NO)" },
      { key: "wet", ask: "3️⃣ ¿Pudo *entrar agua* al conector del sensor al lavar? (SI / NO)" }
    ],
    logic: (a, v) => {
      const isVersa = v.model?.toUpperCase().includes("VERSA");
      const versaNote = isVersa ? " En la Versa este código aparece muy seguido justo después de lavar el cuerpo de aceleración sin recalibrar." : "";
      if (a.cleaned === "SI")
        return { cause: "Cuerpo de aceleración sin reaprendizaje tras limpieza", action: `Hacer reaprendizaje (gratis): llave ON sin arrancar 3 seg, apagar, repetir 3 veces, arrancar y ralentí 10 min sin tocar acelerador ni A/C. Muchas veces el código se va solo con esto.${versaNote}` };
      if (a.wet === "SI")
        return { cause: "Humedad en el conector del TPS", action: `Desconectar, secar bien y aplicar limpiador de contactos al conector del TPS. Reconectar firme.${versaNote}` };
      if (a.limp === "SI")
        return { cause: "TPS leyendo voltaje alto — falla del sensor", action: `La ECU corta potencia por seguridad. Revisar voltaje del TPS con escáner (debe ser bajo en reposo). Si está alto, reemplazar el cuerpo de aceleración.${versaNote}` };
      return { cause: "Conector o cableado del TPS con falla", action: `Revisar conector por corrosión o pines doblados. Verificar continuidad hacia la ECU.${versaNote}` };
    }
  },

  P2096: {
    name: "Mezcla pobre post-catalizador — Banco 1",
    questions: [
      { key: "symptom", ask: "1️⃣ ¿Tiene *jalones, falta de fuerza o más consumo*? (SI / NO)" },
      { key: "exhaust", ask: "2️⃣ ¿Escucha *ruido de fuga de escape* o huele a gases? (SI / NO)" }
    ],
    logic: (a, v) => {
      const km = parseInt(v.mileage) || 0;
      if (a.exhaust === "SI")
        return { cause: "Fuga de escape metiendo aire falso", action: "Una fuga entre el motor y el catalizador mete aire y el O2 trasero lee mezcla pobre. Revisar empaques y soldaduras del escape antes de tocar sensores." };
      if (a.symptom === "SI")
        return { cause: "Inyectores deficientes o baja presión de combustible", action: "Si hay síntomas físicos, medir presión de combustible y considerar limpieza de inyectores en ultrasonido." };
      return { cause: "Sensor O2 trasero degradado (lo más probable)", action: `Sin síntomas físicos, el O2 trasero suele estar viejo y leer mal. Con ${km.toLocaleString()} km es candidato a reemplazo ($400–800 MXN) antes que el catalizador.` };
    }
  },

  P0705: {
    name: "Sensor de rango de transmisión (inhibidor / PNP)",
    questions: [
      { key: "start", ask: "1️⃣ ¿A veces *no arranca* en P o N, o arranca en posiciones raras? (SI / NO)" },
      { key: "swap", ask: "2️⃣ ¿Le hicieron *swap de transmisión* (CVT a automática o viceversa)? (SI / NO)" },
      { key: "speedo", ask: "3️⃣ ¿El *velocímetro o los testigos* se comportan raro? (SI / NO)" }
    ],
    logic: (a, v) => {
      const isVersa = v.model?.toUpperCase().includes("VERSA");
      const versaNote = isVersa ? " En la Versa CVT este sensor está integrado en la transmisión." : "";
      if (a.swap === "SI")
        return { cause: "Incompatibilidad ECU/transmisión tras swap", action: "Si cambiaron el tipo de transmisión, la ECU sigue esperando la original. Requiere reprogramar o cambiar la ECU por una compatible con la transmisión instalada, y verificar que el arnés sea el correcto." };
      if (a.start === "SI")
        return { cause: "Switch inhibidor / sensor de rango desajustado o sucio", action: `El sensor no registra bien la posición de la palanca. Primero limpiar el conector y revisar ajuste. Si persiste, reemplazar el sensor.${versaNote}` };
      if (a.speedo === "SI")
        return { cause: "Señal de rango errática hacia el tablero/ECU", action: `Revisar conector del sensor de rango y continuidad. Una señal sucia afecta velocímetro y testigos.${versaNote}` };
      return { cause: "Sensor de rango defectuoso", action: `Revisar conector primero (corrosión/pines). Si está bien, reemplazar sensor ($600–1,500 MXN genérico).${versaNote}` };
    }
  },

  P0850: {
    name: "Circuito del switch Park/Neutral (PNP)",
    questions: [
      { key: "start", ask: "1️⃣ ¿Tiene problemas para *arrancar en Park o Neutral*? (SI / NO)" },
      { key: "shift", ask: "2️⃣ ¿La transmisión *no cambia suave* o se siente rara? (SI / NO)" }
    ],
    logic: (a, v) => {
      const isVersa = v.model?.toUpperCase().includes("VERSA");
      const versaNote = isVersa ? " En la Versa CVT el PNP está integrado en la transmisión." : "";
      if (a.start === "SI")
        return { cause: "Switch Park/Neutral sucio o desajustado", action: `El switch no confirma que estás en P/N y la ECU bloquea el arranque por seguridad. Limpiar conector y revisar ajuste antes de reemplazar.${versaNote}` };
      if (a.shift === "SI")
        return { cause: "Señal PNP incorrecta afectando los cambios", action: `La ECU no sabe la posición real de la palanca. Verificar la señal del switch con escáner en cada posición.${versaNote}` };
      return { cause: "Falla eléctrica del circuito PNP", action: `Revisar conector y cableado del switch. Reemplazar si el circuito está bien pero el código persiste ($600–1,200 MXN).${versaNote}` };
    }
  },

  P2138: {
    name: "Correlación de sensores del pedal del acelerador (APP D/E)",
    questions: [
      { key: "changed", ask: "1️⃣ ¿El *sensor del pedal* ya se cambió? (SI / NO)" },
      { key: "relearn", ask: "2️⃣ ¿Después del cambio hicieron el *reaprendizaje del cuerpo de aceleración*? (SI / NO / NO SÉ)" },
      { key: "jerk", ask: "3️⃣ ¿Sigue el *tirón intermitente* aunque ya haya mejorado? (SI / NO)" }
    ],
    logic: (a, v) => {
      const isVersa = v.model?.toUpperCase().includes("VERSA");
      const versaNote = isVersa ? " En la Versa este código casi siempre involucra el pedal (dos sensores internos que deben coincidir) o el cuerpo de aceleración electrónico." : "";
      if (a.changed === "SI" && (a.relearn === "NO" || a.relearn === "NO SE" || a.relearn === "NO SÉ"))
        return { cause: "Falta reaprendizaje tras el cambio de pedal", action: `Hacer reaprendizaje (gratis): llave ON sin arrancar 3 seg, apagar, repetir 3 veces, arrancar y ralentí 10 min sin tocar el acelerador. Muchas veces el tirón residual se va con esto.${versaNote}` };
      if (a.changed === "SI" && a.jerk === "SI")
        return { cause: "Cuerpo de aceleración (TPS) sucio o desgastado", action: `Con el pedal ya bien, si sigue el tirón el sensor del lado del cuerpo de aceleración es lo siguiente a revisar. Limpiar y volver a hacer reaprendizaje; si persiste, evaluar cambio del cuerpo de aceleración.${versaNote}` };
      if (a.changed === "NO")
        return { cause: "Sensor del pedal (APP) con correlación fuera de rango", action: `Las dos señales internas del pedal no coinciden entre sí. Reemplazar el sensor del pedal — no se repara, es una sola pieza.${versaNote}` };
      return { cause: "Conector del pedal mal asentado tras la reparación", action: `Revisar que el conector nuevo quede firme y sin corrosión. Un mal contacto tras la instalación puede dar tirones intermitentes.${versaNote}` };
    }
  },

  P0603: {
    name: "Error de memoria activa (KAM) del módulo de control",
    questions: [
      { key: "event", ask: "1️⃣ ¿Hace poco se *desconectó o descargó la batería*, le pasaron corriente o prestaste la tuya? (SI / NO)" },
      { key: "terminals", ask: "2️⃣ ¿Las *terminales de la batería* están bien apretadas y sin sulfato (polvo blanco/verde)? (SI / NO / NO SÉ)" },
      { key: "recurring", ask: "3️⃣ ¿El código *regresa* aunque ya lo hayan borrado? (SI / NO)" }
    ],
    logic: (a) => {
      if (a.event === "SI" && a.recurring !== "SI")
        return { cause: "Pérdida de memoria por corte o bajón de voltaje", action: "Es lo más común y no es grave. Borra el código y maneja normal unos días: la computadora vuelve a aprender sola. Si quieres estar tranquilo, pide una prueba de batería con carga (no solo voltaje)." };
      if (a.terminals !== "SI")
        return { cause: "Terminal floja o sulfatada", action: "Limpia las terminales con bicarbonato y agua, apriétalas bien y borra el código. Un mal contacto hace que la computadora pierda memoria de forma intermitente." };
      if (a.recurring === "SI")
        return { cause: "Batería débil, alternador o alimentación de la ECU", action: "Mide voltaje: 12.4–12.6V apagado y 13.8–14.5V encendido. Si eso está bien, revisar fusible y tierra de la ECU. Solo al final pensar en la ECU." };
      return { cause: "Evento eléctrico aislado", action: "Borra el código y vigílalo. Si no regresa en una semana, no hay que hacer nada más." };
    }
  },

  P2119: {
    name: "Rango/rendimiento del actuador de control del acelerador",
    questions: [
      { key: "cleaned", ask: "1️⃣ ¿El código apareció después de una *limpieza del cuerpo de aceleración*? (SI / NO)" },
      { key: "relearn", ask: "2️⃣ ¿Ya se hizo el *reaprendizaje* después de esa limpieza? (SI / NO / NO SÉ)" },
      { key: "stall", ask: "3️⃣ ¿El motor *se apaga o casi se apaga* al frenar o bajar a velocidad casi cero? (SI / NO)" }
    ],
    logic: (a, v) => {
      const isVersa = v.model?.toUpperCase().includes("VERSA");
      const versaNote = isVersa ? " En la Versa este código suele salir junto con P0123/P0223/P2138 — todos del mismo sistema de acelerador electrónico." : "";
      if (a.cleaned === "SI" && (a.relearn === "NO" || a.relearn === "NO SE" || a.relearn === "NO SÉ"))
        return { cause: "Reaprendizaje faltante o incompleto tras la limpieza", action: `Hacer reaprendizaje completo (gratis): llave ON sin arrancar 3 seg, apagar, repetir 3 veces, arrancar y ralentí 10 min sin tocar acelerador ni A/C. Si "funcionó unos días y volvió", casi siempre es que el reaprendizaje no quedó completo.${versaNote}` };
      if (a.stall === "SI" && a.relearn === "SI")
        return { cause: "Actuador del cuerpo de aceleración con desgaste o carbón acumulado de nuevo", action: `Con reaprendizaje ya confirmado y el motor apagándose cerca de velocidad cero, el actuador puede estar fallando para sostener la posición mínima. Revisar mecánicamente el actuador; si el problema regresa seguido, evaluar reemplazo del cuerpo de aceleración.${versaNote}` };
      if (a.cleaned === "NO")
        return { cause: "Conector o cableado del actuador con falla intermitente", action: `Revisar el conector del cuerpo de aceleración por corrosión o pines flojos, y el arnés por algún roce.${versaNote}` };
      return { cause: "Actuador fuera de rango — verificar con escáner", action: `Comparar el ángulo comandado vs el real del cuerpo de aceleración. Si hay diferencia, el actuador no está respondiendo correctamente.${versaNote}` };
    }
  },

  P0223: {
    name: "Circuito del sensor de posición del pedal 'B' — señal alta",
    questions: [
      { key: "movedConn", ask: "1️⃣ ¿Se *movió o revisó el conector del pedal* recientemente (limpieza, reparación)? (SI / NO)" },
      { key: "combo", ask: "2️⃣ ¿Aparece *junto con otros códigos* de acelerador (P0123, P2119, etc.)? (SI / NO)" },
      { key: "stall", ask: "3️⃣ ¿El motor *titubea o se apaga* al soltar el acelerador por completo? (SI / NO)" }
    ],
    logic: (a, v) => {
      const isVersa = v.model?.toUpperCase().includes("VERSA");
      const versaNote = isVersa ? " En la Versa, P0223 junto con P0123/P2119 casi siempre apunta a lo mismo: reaprendizaje pendiente o conector suelto tras un servicio reciente." : "";
      if (a.movedConn === "SI")
        return { cause: "Conector del pedal mal asentado", action: `Desconectar, revisar por corrosión o pines doblados, y volver a conectar firme. Repetir el reaprendizaje después.${versaNote}` };
      if (a.combo === "SI")
        return { cause: "Falla de correlación del sistema completo de acelerador", action: `Cuando salen varios códigos de este sistema juntos, lo más común es reaprendizaje faltante tras un servicio reciente, no una pieza dañada. Hacer reaprendizaje completo antes de cambiar nada.${versaNote}` };
      if (a.stall === "SI")
        return { cause: "Sensor B fuera de rango cerca de acelerador en cero", action: `La señal se sale de rango justo donde el sistema necesita más precisión. Si el reaprendizaje no lo resuelve, reemplazar el sensor del pedal (es una sola pieza, no se repara individualmente).${versaNote}` };
      return { cause: "Sensor B del pedal defectuoso", action: `Verificar voltaje del sensor B con escáner. Si está fuera de especificación, reemplazar el conjunto del pedal.${versaNote}` };
    }
  }

};

// ── MISFIRES POR CILINDRO (P0301–P0304) generados de plantilla ──
[1, 2, 3, 4].forEach((cyl) => {
  diagnostics["P030" + cyl] = {
    name: `Falla de encendido en cilindro ${cyl}`,
    questions: [
      { key: "idle", ask: "1️⃣ ¿El motor *vibra en ralentí*? (SI / NO)" },
      { key: "plugs", ask: "2️⃣ ¿Último cambio de *bujías*?\n A) Reciente B) +1 año C) No sé" },
      { key: "accel", ask: "3️⃣ ¿*Falla o titubea al acelerar*? (SI / NO)" }
    ],
    logic: (a, v) => {
      const isVersa = v.model?.toUpperCase().includes("VERSA");
      const swap = isVersa ? ` Truco gratis: intercambia la bobina del cilindro ${cyl} con otra y borra el código — si la falla se mueve de cilindro, es la bobina.` : "";
      if (a.plugs === "B" || a.plugs === "C")
        return { cause: `Bujía o bobina del cilindro ${cyl}`, action: `Empezar por la bujía del cilindro ${cyl} (compárala con las demás). Bujía NGK/Denso $80–150 MXN.${swap}` };
      if (a.accel === "SI")
        return { cause: `Inyector del cilindro ${cyl} sucio o deficiente`, action: `Si bujía y bobina están bien, limpiar inyectores en ultrasonido ($300–500 MXN) antes de reemplazar.${swap}` };
      if (a.idle === "SI")
        return { cause: `Bobina del cilindro ${cyl}`, action: `Probar la bobina del cilindro ${cyl}.${swap}` };
      return { cause: `Falla intermitente en cilindro ${cyl}`, action: `Si bujía, bobina e inyector están bien, hacer prueba de compresión del cilindro ${cyl} para descartar desgaste interno.` };
    }
  };
});

const AVAILABLE_CODES = Object.keys(diagnostics);

// ─────────────────────────────────────────────────────────────
// 🔹 SYMPTOM HINTS (LIGHTWEIGHT — no es motor de diagnóstico)
// ─────────────────────────────────────────────────────────────
const SYMPTOM_HINTS = [
  { tag: "rpm_cap", kw: ["no pasa de 2000", "no pasa de las 2000", "no revoluciona", "se queda en 2000", "no sube de rpm"],
    hint: "Cuando un carro no pasa de cierto RPM y el escáner no marca nada, lo más común es el MAF sucio, el TPS, o falta de reaprendizaje del cuerpo de aceleración." },
  { tag: "turn_signal_jerk", kw: ["direccionales", "intermitentes"],
    hint: "Si el carro se jalonea al prender las direccionales, casi siempre es el alternador (diodo malo) o una tierra deficiente. Mide el voltaje de batería con el motor encendido: debe estar 13.8–14.5V estable." },
  { tag: "cooling_fan", kw: ["ventilador", "abanico"],
    hint: "Si el ventilador del radiador se queda encendido con el carro apagado, lo más común es el relé del ventilador pegado o el sensor de temperatura (ECT)." },
  { tag: "cruise", kw: ["crucero", "velocidad crucero"],
    hint: "Si el crucero prende pero no mantiene la velocidad, casi siempre es el switch del pedal de freno mal ajustado." },
  { tag: "rear_camera", kw: ["camara de reversa", "cámara de reversa"],
    hint: "Si la cámara prende pero no da imagen, casi siempre es el cable de video (RCA) suelto o la configuración de la pantalla, no la cámara." },
  { tag: "door_locks", kw: ["seguros", "candados"],
    hint: "Si los seguros se ponen y quitan solos, lo más común es el actuador de la puerta del conductor o el arnés de la bisagra con un cable roto." },
  { tag: "no_drive", kw: ["no agarra la d", "no entra en drive", "no agarra d"],
    hint: "Si la transmisión automática no agarra la D al primer intento, revisa primero nivel y color del aceite de transmisión, y el switch inhibidor (PNP)." }
];

function detectSymptom(text) {
  const t = text.toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "");
  for (const s of SYMPTOM_HINTS) {
    if (s.kw.some(k => t.includes(k.normalize("NFD").replace(/[\u0300-\u036f]/g, "")))) return s;
  }
  return null;
}

// ─────────────────────────────────────────────────────────────
// 🔹 INPUT PARSER (pipes, espacios, natural, solo código)
// ─────────────────────────────────────────────────────────────
const KNOWN_MAKES = {
  NISSAN: "Nissan", CHEVROLET: "Chevrolet", CHEVY: "Chevrolet",
  VOLKSWAGEN: "Volkswagen", VW: "Volkswagen", TOYOTA: "Toyota",
  HONDA: "Honda", FORD: "Ford", MAZDA: "Mazda", KIA: "Kia",
  HYUNDAI: "Hyundai", SEAT: "Seat", RENAULT: "Renault", DODGE: "Dodge"
};
const KNOWN_MODELS = {
  VERSA: "Versa", TSURU: "Tsuru", SENTRA: "Sentra", MARCH: "March",
  AVEO: "Aveo", JETTA: "Jetta", TIIDA: "Tiida", TIDA: "Tiida",
  NP300: "NP300", SPARK: "Spark", GOL: "Gol", VENTO: "Vento", FIGO: "Figo",
  FRONTIER: "Frontier", KICKS: "Kicks", ALTIMA: "Altima", XTRAIL: "X-Trail"
};

// "Po300" / "p 0300" / "PO420" → P0300 / P0420 (errores de dedo reales en los logs)
function normalizeCodes(text) {
  return text.toUpperCase()
    .replace(/\bP\s*O(?=\d{3}\b)/g, "P0")
    .replace(/\bP\s+(\d{4})\b/g, "P$1");
}

// Códigos de carrocería/chasis/red (B/C/U): aún no los diagnosticamos,
// pero los reconocemos para no contestar con la bienvenida genérica.
function findNonPCodes(text) {
  return [...new Set((text.toUpperCase().match(/\b[BCU][0-9]{4}/g) || []))];
}

const MODEL_MAKE = {
  Versa: "Nissan", Tsuru: "Nissan", Sentra: "Nissan", March: "Nissan", Tiida: "Nissan",
  NP300: "Nissan", Frontier: "Nissan", Kicks: "Nissan", Altima: "Nissan", "X-Trail": "Nissan",
  Aveo: "Chevrolet", Spark: "Chevrolet", Jetta: "Volkswagen", Gol: "Volkswagen", Vento: "Volkswagen", Figo: "Ford"
};

function parseInput(rawText) {
  // Detecta TODOS los códigos P#### del mensaje, no solo el primero.
  // Si el usuario manda varios (ej. P0203\nP0202\nP0204\nP0201), antes
  // solo se procesaba el primero y el resto se perdía sin dejar rastro.
  const text = normalizeCodes(rawText);
  const codes = [...new Set((text.match(/P[0-9]{4}/g) || []))];
  if (!codes.length) return null;

  // Prioriza un código que sí tengamos en base, para no responder
  // "no está en mi base" cuando otro código del mismo mensaje sí aplica.
  const code = codes.find(c => diagnostics[c]) || codes[0];
  const extraCodes = codes.filter(c => c !== code);

  if (text.includes("|")) {
    const parts = text.split("|").map(x => x.trim());
    const [make = "", model = "", year = "", , mileageRaw = "0"] = parts;
    return {
      code, extraCodes,
      vehicle: {
        make, model,
        year: (year.match(/\d{4}/) || [""])[0],
        mileage: (mileageRaw.replace(/[^0-9]/g, "") || "0")
      }
    };
  }

  const cleaned = text.replace(/[PBCU][0-9]{4}(-[0-9]{2})?/gi, " ");
  const upper = cleaned.toUpperCase();

  let make = "";
  for (const key in KNOWN_MAKES) { if (upper.includes(key)) { make = KNOWN_MAKES[key]; break; } }
  let model = "";
  for (const key in KNOWN_MODELS) { if (upper.includes(key)) { model = KNOWN_MODELS[key]; break; } }
  // "versa 2019" sin marca → Nissan (así se escribe en los grupos)
  if (!make && MODEL_MAKE[model]) make = MODEL_MAKE[model];

  const year = (cleaned.match(/\b(199\d|20[0-2]\d)\b/) || [""])[0];
  const nums = (cleaned.match(/\d[\d,]{2,}/g) || [])
    .map(n => n.replace(/[^0-9]/g, "")).filter(n => n && n !== year);
  const mileage = nums.length
    ? nums.sort((a, b) => b.length - a.length || Number(b) - Number(a))[0]
    : "0";

  return { code, extraCodes, vehicle: { make, model, year, mileage } };
}

function normalizeAnswer(text) {
  let t = (text || "").toUpperCase().trim();
  t = t.normalize("NFD").replace(/[\u0300-\u036f]/g, "");
  if (["SI", "S", "YES", "CLARO", "SIMON", "SIP", "AJA", "AFIRMATIVO"].includes(t)) return "SI";
  if (["NO", "N", "NEL", "NOP", "NUNCA", "NEGATIVO"].includes(t)) return "NO";
  return t;
}

// ─────────────────────────────────────────────────────────────
// 🔹 HELPERS DE LECTURA (para /stats y /logs)
// ─────────────────────────────────────────────────────────────
function readJsonl(p) {
  try {
    return fs.readFileSync(p, "utf8").trim().split("\n").filter(Boolean)
      .map(l => { try { return JSON.parse(l); } catch { return null; } })
      .filter(Boolean);
  } catch { return []; }
}

// ─────────────────────────────────────────────────────────────
// 🔹 HEALTH CHECK + STATS + LOGS
// ─────────────────────────────────────────────────────────────
app.get("/", (req, res) => res.status(200).send("Aivora Engine: Online ✅"));

// /stats?token=VERIFY_TOKEN → tablero de decisión completo
app.get("/stats", (req, res) => {
  if (!STATS_TOKEN || req.query.token !== STATS_TOKEN) return res.sendStatus(403);

  const interactions = readJsonl(INTERACTIONS_PATH);
  const events       = readJsonl(EVENTS_PATH);
  const resolved     = readJsonl(LOG_PATH);
  const missed       = readJsonl(MISS_PATH);
  const symptoms     = readJsonl(SYMPTOM_PATH);
  const interest     = readJsonl(INTEREST_PATH);

  // Usuarios únicos y returning (2+ días distintos) — LA métrica del sprint
  const byUser = {};
  interactions.forEach(i => {
    const day = (i.ts || "").slice(0, 10);
    (byUser[i.from] = byUser[i.from] || new Set()).add(day);
  });
  const uniqueUsers = Object.keys(byUser).length;
  const returning = Object.values(byUser).filter(days => days.size >= 2).length;

  // Puerta de entrada: ¿cuántos usuarios llegaron a mandar un código?
  // (La fuga más grande en los logs: gente que dice "Hola" y se va.)
  const sentCode = new Set();
  interactions.forEach(i => {
    const t = normalizeCodes(i.text || "");
    if (/P[0-9]{4}/.test(t) || findNonPCodes(t).length || (i.codesFromImage && i.codesFromImage.length)) sentCode.add(i.from);
  });
  const nonText = interactions.filter(i => (i.type && i.type !== "text") || i.text === "");
  const imagesWithCodes = interactions.filter(i => i.codesFromImage && i.codesFromImage.length).length;

  // Actividad por día (para ver tendencia, no solo acumulado)
  const daily = {};
  interactions.forEach(i => {
    const day = (i.ts || "").slice(0, 10);
    daily[day] = (daily[day] || 0) + 1;
  });

  // Funnel: iniciados → resultado entregado → fix confirmado
  const starts  = events.filter(e => e.event === "diag_start");
  const results = events.filter(e => e.event === "diag_result");

  // Top códigos pedidos (de los que sí tenemos)
  const codeCounts = {};
  starts.forEach(e => { if (e.code) codeCounts[e.code] = (codeCounts[e.code] || 0) + 1; });

  // Top códigos que NO tenemos (backlog data-driven)
  const missedCounts = {};
  missed.forEach(m => { if (m.code) missedCounts[m.code] = (missedCounts[m.code] || 0) + 1; });

  res.json({
    window: {
      server_started: SERVER_STARTED,
      first_interaction: interactions[0]?.ts || null,
      last_interaction: interactions[interactions.length - 1]?.ts || null
    },
    persistence: {
      persistent: IS_PERSISTENT,
      data_dir: DATA_DIR,
      note: IS_PERSISTENT
        ? "✅ Volumen persistente activo: los datos sobreviven redeploys."
        : "⚠️ FS efímero: configura un Volume en Railway + variable DATA_DIR."
    },
    usage: {
      total_messages: interactions.length,
      unique_users: uniqueUsers,
      returning_users: returning,
      daily_messages: daily
    },
    front_door: {
      users_sent_code: sentCode.size,
      users_never_sent_code: uniqueUsers - sentCode.size,
      code_rate: uniqueUsers ? Math.round((sentCode.size / uniqueUsers) * 100) + "%" : "0%",
      non_text_messages: nonText.length,
      images_read_ok: imagesWithCodes,
      photo_reading: ANTHROPIC_API_KEY ? "ON" : "OFF (falta ANTHROPIC_API_KEY)",
      photo_last_error: visionHealth.lastError
    },
    funnel: {
      diagnostics_started: starts.length,
      results_delivered: results.length,
      fixes_confirmed: resolved.length,
      drop_before_result: Math.max(starts.length - results.length, 0)
    },
    demand: {
      top_codes_requested: codeCounts,
      missed_codes_total: missed.length,
      top_missed_codes: missedCounts,
      symptom_messages: symptoms.length
    },
    monetization: {
      offer_enabled: OFFER_ENABLED,
      offer_price: OFFER_PRICE,
      offers_shown: events.filter(e => e.event === "offer_shown").length,
      info_requests: interest.filter(i => i.level === "info").length,
      hot_leads: interest.filter(i => i.level === "hot").length
    },
    codes_live: AVAILABLE_CODES.length
  });
});

// ─────────────────────────────────────────────────────────────
// 🧾 FACTURAS (producto aparte, ver facturas.js)
// ─────────────────────────────────────────────────────────────
const facturas = require("./facturas");
facturas.init({ DATA_DIR, WHATSAPP_TOKEN, PHONE_NUMBER_ID, ANTHROPIC_API_KEY, VISION_MODEL, STATS_TOKEN, sendRaw: (to, p) => sendRaw(to, p) });
facturas.mountRoutes(app);

// /logs?token=...&file=missed|symptoms|resolved|interactions|events|interest&limit=100
// → lee los .jsonl directo desde el navegador, sin entrar a Railway
const LOG_FILES = {
  missed: MISS_PATH,
  symptoms: SYMPTOM_PATH,
  resolved: LOG_PATH,
  interactions: INTERACTIONS_PATH,
  events: EVENTS_PATH,
  interest: INTEREST_PATH
};
app.get("/logs", (req, res) => {
  if (!STATS_TOKEN || req.query.token !== STATS_TOKEN) return res.sendStatus(403);
  const file = LOG_FILES[req.query.file];
  if (!file) return res.status(400).json({ error: "file debe ser: " + Object.keys(LOG_FILES).join(", ") });
  const limit = Math.min(parseInt(req.query.limit) || 200, 1000);
  const lines = readJsonl(file);
  res.json({ file: req.query.file, total: lines.length, showing: Math.min(limit, lines.length), entries: lines.slice(-limit) });
});

// ─────────────────────────────────────────────────────────────
// 🔹 WEBHOOK VERIFICATION
// ─────────────────────────────────────────────────────────────
app.get("/webhook", (req, res) => {
  const { "hub.mode": mode, "hub.verify_token": token, "hub.challenge": challenge } = req.query;
  if (mode === "subscribe" && token === VERIFY_TOKEN) return res.status(200).send(challenge);
  res.sendStatus(403);
});

// ─────────────────────────────────────────────────────────────
// 🔹 WEBHOOK RECEIVER
// ─────────────────────────────────────────────────────────────
app.post("/webhook", (req, res) => {
  res.status(200).send("EVENT_RECEIVED");
  const message = req.body.entry?.[0]?.changes?.[0]?.value?.messages?.[0];
  if (!message) return; // status updates → ignore
  setImmediate(() => {
    // 🧾 Facturas es un producto aparte: si el mensaje es suyo, el diagnóstico no lo ve
    if (facturas.claims(message.from, message)) {
      logInteraction(message.from, message.text?.body || "", message.type || "text", { product: "facturas" });
      return facturas.handle(message.from, message, safeSend).catch(e => console.error("🧾 error:", e.message));
    }
    handleInteraction(message);
  });
});

// ─────────────────────────────────────────────────────────────
// 🔹 MAIN INTERACTION ENGINE
// ─────────────────────────────────────────────────────────────
async function handleInteraction(message) {
  try {
    const from = message.from;
    const type = message.type || (message.text ? "text" : "unknown");
    let text = (message.text?.body || message.image?.caption || "").trim();

    // Sesión abandonada hace 6+ horas → empezar limpio (conserva el vehículo)
    let state = userState[from] || {};
    if (state.lastTs && Date.now() - state.lastTs > SESSION_TTL_MS) {
      state = { vehicle: state.vehicle };
      userState[from] = state;
    }
    state.lastTs = Date.now();
    userState[from] = state;

    // ── 📸 Fotos y otros mensajes que no son texto ──────────────
    // En los grupos la gente manda FOTO del escáner, no texto. Antes una
    // foto llegaba como texto vacío y recibía la bienvenida genérica.
    if (type !== "text") {
      if (type === "image") {
        // WhatsApp entrega varias fotos casi al mismo tiempo (un usuario mandó 7).
        // Solo la primera arranca diagnóstico; las demás solo registran códigos.
        const recentBurst = state.lastImageTs && Date.now() - state.lastImageTs < 90 * 1000;
        state.lastImageTs = Date.now();
        const read = await readImageCodes(message.image?.id);
        logInteraction(from, text, type, { codesFromImage: read?.codes || [] });

        const cur = userState[from] || state;
        const burstAlreadyStarted = cur.burstCodesTs && Date.now() - cur.burstCodesTs < 90 * 1000;

        if (read && read.codes.length) {
          if (burstAlreadyStarted) {
            read.codes.filter(c => !diagnostics[c]).forEach(c => logMissedCode(from, c, "[foto]"));
            return;
          }
          cur.burstCodesTs = Date.now(); // se marca ANTES de cualquier await
          const pCodes = read.codes.filter(c => c.startsWith("P"));
          if (pCodes.length) read.codes.filter(c => !c.startsWith("P")).forEach(c => logMissedCode(from, c, "[foto]"));
          await safeSend(from, `📸 Leí en tu foto: *${read.codes.join(", ")}*${read.vehicle ? ` (${read.vehicle})` : ""}`);
          if (!pCodes.length) return replyNonPCodes(from, read.codes, "[foto]");
          text = `${read.vehicle} ${text} ${pCodes.join(" ")}`.trim();
          state = userState[from] || cur;
          // sigue al flujo normal de texto con los códigos leídos
        } else {
          if (recentBurst || burstAlreadyStarted) return; // no contestar 7 veces a 7 fotos
          // Sin ANTHROPIC_API_KEY la lectura de fotos está apagada: no decir
          // "no alcancé a leer" (suena a falla), sino pedir el código directo.
          return safeSend(from, ANTHROPIC_API_KEY
            ? `📸 Recibí tu foto, pero no alcancé a leer el código.\n\n` +
              `Escríbemelo tal cual aparece en el escáner (empieza con *P*, ej: *P0420*) y tu modelo y año.`
            : `📸 ¡Gracias por la foto! Todavía no leo imágenes.\n\n` +
              `Escríbeme el código que aparece (empieza con *P*, ej: *P0420*) y tu modelo y año, y te digo qué es.`);
        }
      } else {
        logInteraction(from, text, type);
        if (state.lastNonTextTs && Date.now() - state.lastNonTextTs < 90 * 1000) return;
        state.lastNonTextTs = Date.now();
        const what = type === "audio" ? "audios" : "ese tipo de mensaje";
        return safeSend(from,
          `🙏 Todavía no puedo escuchar ${what}.\n\n` +
          `Escríbeme el código que te marcó el escáner (ej: *P0420*)` +
          (ANTHROPIC_API_KEY ? ` o mándame *foto* de la pantalla del escáner.` : `.`));
      }
    } else {
      logInteraction(from, text, type);
    }

    const upper = text.toUpperCase();

    if (["RESET", "REINICIAR", "NUEVO", "MENU", "MENÚ"].some(c => upper.includes(c))) {
      delete userState[from];
      return safeSend(from, welcomeMessage());
    }

    // 💰 Smoke test: leads siempre alcanzables, en cualquier punto del flujo
    if (OFFER_ENABLED && upper.includes("ME INTERESA")) {
      logInterest(from, "hot", text);
      logEvent(from, "hot_lead");
      return safeSend(from, OFFER_CONFIRMED);
    }
    if (OFFER_ENABLED && upper === "INFO") {
      logInterest(from, "info", text);
      logEvent(from, "offer_shown", { variant: "full" });
      return safeSend(from, OFFER_FULL);
    }

    // Un código nuevo SIEMPRE arranca diagnóstico nuevo, aunque estuviera
    // a medio flujo (antes se quedaban atorados si abandonaban preguntas)
    const parsed = parseInput(text);
    if (parsed) {
      const hasNewVehicle = parsed.vehicle.make || parsed.vehicle.model || parsed.vehicle.year;
      const vehicle = hasNewVehicle ? parsed.vehicle : (state.vehicle || parsed.vehicle);
      return startDiagnostic(from, parsed.code, vehicle, text, parsed.extraCodes);
    }

    if (state.stage === "awaiting_feedback") return handleFeedback(from, upper, state);
    if (state.stage === "awaiting_fix_description") return handleFixDescription(from, text, state);
    if (state.stage === "questioning") return handleAnswer(from, upper, state);

    // Códigos B/C/U (carrocería, chasis, red): respuesta honesta en vez de bienvenida
    const nonP = findNonPCodes(text);
    if (nonP.length) return replyNonPCodes(from, nonP, text);

    // ¿Describe un síntoma conocido sin código?
    const symptom = detectSymptom(text);
    if (symptom) {
      logSymptom(from, symptom.tag, text);
      return safeSend(from,
        `🔧 Por lo que describes:\n\n${symptom.hint}\n\n` +
        `Para un diagnóstico exacto necesito el *código de falla* (ej: P0420). En AutoZone te lo escanean gratis.`
      );
    }

    // Texto libre que no reconocemos: guardarlo como demanda (qué piden de verdad)
    if (text.length >= 12) logSymptom(from, "unmatched", text);

    // Ya le dimos la bienvenida en esta sesión → empujón corto, no repetir el bloque
    if (state.welcomed) {
      return safeSend(from,
        `Para ayudarte necesito el *código* que te marcó el escáner (ej: *P0420*)` +
        (ANTHROPIC_API_KEY ? ` o una *foto* de la pantalla. 📸` : `.`) +
        `\n\n¿No tienes código? Dime qué hace el carro: ¿no acelera, tiembla, se apaga, se calienta?`);
    }
    state.welcomed = true;
    return safeSend(from, welcomeMessage());

  } catch (err) {
    console.error("❌ Error:", err.message);
  }
}

// Bienvenida: UNA sola pregunta. Antes pedía "Marca Modelo Año Código Km"
// y 16 de 26 usuarios dijeron "Hola" y nunca mandaron nada más.
function welcomeMessage() {
  return (
    `👋 ¡Hola! Soy *Aivora* 🔧 Te ayudo a entender la falla de tu carro, gratis.\n\n` +
    `¿Qué código te marcó el escáner? Escríbelo tal cual (ej: *P0420*)` +
    (ANTHROPIC_API_KEY ? ` o mándame *foto* de la pantalla del escáner. 📸` : `.`) +
    `\n\n¿No tienes el código? En AutoZone te lo escanean gratis, o cuéntame qué hace el carro.`
  );
}

async function replyNonPCodes(from, codes, raw) {
  codes.forEach(c => logMissedCode(from, c, raw));
  const kinds = { B: "carrocería (bolsas de aire, seguros, luces)", C: "chasis (ABS, frenos, dirección)", U: "comunicación entre módulos" };
  const desc = [...new Set(codes.map(c => kinds[c[0]]))].join(" y ");
  return safeSend(from,
    `📋 *${codes.join(", ")}* ${codes.length > 1 ? "son códigos" : "es un código"} de ${desc}.\n\n` +
    `Por ahora Aivora diagnostica códigos de *motor y transmisión* (los que empiezan con *P*). Ya lo registré para agregarlo. 🙌\n\n` +
    `Si el escáner también te marcó algún código P, mándamelo y lo vemos.`);
}

// ─────────────────────────────────────────────────────────────
// 📸 LECTURA DE FOTOS DEL ESCÁNER (requiere ANTHROPIC_API_KEY)
// Descarga la imagen de WhatsApp y le pide al modelo los códigos.
// Devuelve { codes: [...], vehicle: "" } o null si falla / no hay llave.
// ─────────────────────────────────────────────────────────────
const visionHealth = { lastError: null };
async function readImageCodes(mediaId) {
  if (!ANTHROPIC_API_KEY || !mediaId) return null;
  try {
    const auth = { Authorization: `Bearer ${WHATSAPP_TOKEN}` };
    const meta = await axios.get(`https://graph.facebook.com/v25.0/${mediaId}`, { headers: auth, timeout: 8000 });
    const img = await axios.get(meta.data.url, { headers: auth, responseType: "arraybuffer", timeout: 15000 });
    const mediaType = (meta.data.mime_type || "image/jpeg").split(";")[0];
    const data = Buffer.from(img.data).toString("base64");

    const r = await axios.post("https://api.anthropic.com/v1/messages", {
      model: VISION_MODEL,
      max_tokens: 2000, // Haiku 5.5 razona antes de responder; con 200 el JSON salía cortado
      messages: [{ role: "user", content: [
        { type: "image", source: { type: "base64", media_type: mediaType, data } },
        { type: "text", text:
          "Esta foto es de un escáner OBD o de un reporte de diagnóstico de auto. " +
          "Extrae SOLO los códigos de falla (formato P0000, B0000, C0000 o U0000) y, si aparecen, marca, modelo y año del vehículo. " +
          'Responde únicamente JSON: {"codes":["P0420"],"vehicle":"Nissan Versa 2016"}. ' +
          'Si no hay códigos legibles responde {"codes":[],"vehicle":""}.' }
      ] }]
    }, {
      headers: { "x-api-key": ANTHROPIC_API_KEY, "anthropic-version": "2023-06-01", "content-type": "application/json" },
      timeout: 30000
    });

    const out = (r.data.content || []).map(c => c.text || "").join("");
    const json = JSON.parse(out.slice(out.indexOf("{"), out.lastIndexOf("}") + 1));
    const codes = [...new Set((json.codes || [])
      .map(c => String(c).toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, 5))
      .filter(c => /^[PBCU][0-9]{4}$/.test(c)))];
    return { codes, vehicle: String(json.vehicle || "").slice(0, 60) };
  } catch (e) {
    console.error("📸 vision error:", e.response?.data || e.message);
    visionHealth.lastError = { message: e.response?.data?.error?.message || e.message, ts: new Date().toISOString() };
    return null;
  }
}

// ─────────────────────────────────────────────────────────────
// 🔹 START DIAGNOSTIC
// ─────────────────────────────────────────────────────────────
async function startDiagnostic(from, code, vehicle, rawText, extraCodes = []) {
  const diag = diagnostics[code];

  // Códigos adicionales del mismo mensaje que no tenemos en base →
  // se registran para el backlog en vez de perderse silenciosamente.
  extraCodes.filter(c => !diagnostics[c]).forEach(c => logMissedCode(from, c, rawText));
  const extraNote = extraCodes.length
    ? `\n\n📋 También vi *${extraCodes.join(", ")}* en tu mensaje — mándamelo(s) uno por uno cuando terminemos este para diagnosticarlos también.`
    : "";

  if (!diag) {
    logMissedCode(from, code, rawText);
    return safeSend(from,
      `⚠️ El código *${code}* todavía no está en mi base.\n\n` +
      `Ya lo registré para agregarlo pronto 🙌\n\n` +
      `Tengo ${AVAILABLE_CODES.length} códigos de Versa listos. Manda uno como P0300, P0420, P0744, P2135, P0705 o P0302 para un diagnóstico al instante.` +
      extraNote
    );
  }

  const prev = userState[from] || {};
  userState[from] = {
    stage: "questioning", code, vehicle, step: 0, answers: {}, lastTs: Date.now(),
    // se conservan para no repetir bienvenida ni reiniciar con ráfagas de fotos
    welcomed: prev.welcomed, lastImageTs: prev.lastImageTs, burstCodesTs: prev.burstCodesTs
  };
  logEvent(from, "diag_start", { code, extraCodes });

  const hasVehicle = vehicle.make && vehicle.make.length > 0;
  const label = hasVehicle
    ? `🚗 ${vehicle.year} ${vehicle.make} ${vehicle.model}${vehicle.mileage > 0 ? ` · ${Number(vehicle.mileage).toLocaleString()} km` : ""}\n`
    : "";

  return safeSend(from,
    `🔍 *${code} — ${diag.name}*\n` +
    label +
    `\nVamos a identificar la causa 👇\n\n` +
    diag.questions[0].ask +
    extraNote
  );
}

// ─────────────────────────────────────────────────────────────
// 🔹 HANDLE Q&A ANSWERS
// ─────────────────────────────────────────────────────────────
async function handleAnswer(from, upper, state) {
  const diag = diagnostics[state.code];
  const current = diag.questions[state.step];

  state.answers[current.key] = normalizeAnswer(upper);
  state.step++;

  if (state.step < diag.questions.length) {
    return safeSend(from, diag.questions[state.step].ask);
  }

  const result = diag.logic(state.answers, state.vehicle);
  const v = state.vehicle;
  const hasV = v.make && v.make.length > 0;

  state.lastResult = result;
  state.stage = "awaiting_feedback";
  logEvent(from, "diag_result", { code: state.code });
  if (OFFER_ENABLED) logEvent(from, "offer_shown", { variant: "footer" });

  return safeSend(from,
    `🧠 *Diagnóstico Aivora*\n` +
    `━━━━━━━━━━━━━━━━━━\n` +
    (hasV ? `🚗 ${v.year} ${v.make} ${v.model}${v.mileage > 0 ? ` · ${Number(v.mileage).toLocaleString()} km` : ""}\n` : "") +
    `🔎 ${state.code}\n\n` +
    `*Causa probable:*\n${result.cause}\n\n` +
    `*Acción recomendada:*\n${result.action}\n\n` +
    `━━━━━━━━━━━━━━━━━━\n` +
    `¿Esto resolvió el problema?\n\n` +
    `✅ *FIXED* — Sí, resuelto\n` +
    `❌ *NO* — Sigue fallando` +
    (OFFER_ENABLED ? OFFER_FOOTER : "")
  );
}

// ─────────────────────────────────────────────────────────────
// 🔹 HANDLE FEEDBACK
// ─────────────────────────────────────────────────────────────
async function handleFeedback(from, upper, state) {
  const norm = normalizeAnswer(upper);
  const resolved = upper.includes("FIXED") || upper.includes("LISTO") || norm === "SI";

  if (resolved) {
    state.stage = "awaiting_fix_description";
    return safeSend(from,
      `✅ *¡Excelente!* 🚗💨\n\n` +
      `Una última cosa — ¿cuál fue la reparación final?\n` +
      `_(Ej: "Cambié las bujías y la bobina del cilindro 3")_\n\n` +
      `Esto hace a Aivora más preciso para todos. 🙏`
    );
  }

  state.stage = "escalated";
  return safeSend(from,
    `⚠️ *Diagnóstico no resuelto — Profundizando*\n\n` +
    `El código *${state.code}* puede tener una causa más profunda.\n\n` +
    `Pasos adicionales:\n` +
    `• Escanear datos en vivo: RPM, TPS, MAF, O2\n` +
    `• Verificar tierra del motor y voltaje de batería en ralentí\n` +
    `• Revisar boletines de servicio (TSB) del modelo\n` +
    `• Si persiste, inspección física especializada\n\n` +
    `Manda un nuevo código o escribe *MENU* para empezar de nuevo.`
  );
}

// ─────────────────────────────────────────────────────────────
// 🔹 HANDLE FIX DESCRIPTION — THE LEARNING LOOP 🎯
// ─────────────────────────────────────────────────────────────
async function handleFixDescription(from, text, state) {
  logResolvedCase({
    phone: from,
    vehicle: state.vehicle,
    code: state.code,
    answers: state.answers,
    aivora_diagnosis: state.lastResult,
    actual_fix: text
  });

  delete userState[from];
  if (OFFER_ENABLED) logEvent(from, "offer_shown", { variant: "post_fix" });

  return safeSend(from,
    `✅ *¡Registrado, gracias!*\n\n` +
    `Cada caso confirmado hace a Aivora más preciso. 🧠\n\n` +
    `Manda un nuevo código cuando lo necesites. ¡Éxito! 🔧` +
    (OFFER_ENABLED
      ? `\n\n━━━━━━━━━━━━━━━━━━\n` +
        `🚀 Por cierto: estamos armando *Aivora Pro* — 10 diagnósticos prioritarios con seguimiento personal por ${OFFER_PRICE} (lanzamiento).\n\n` +
        `Manda *INFO* si quieres los detalles. Aivora normal sigue gratis. 😉`
      : "")
  );
}

// ─────────────────────────────────────────────────────────────
// 🔹 SEND HELPER
// ─────────────────────────────────────────────────────────────
// Envía cualquier tipo de mensaje (documento, imagen…); safeSend es el caso de texto
async function sendRaw(to, payload) {
  if (to.startsWith("52") && to.length === 12) to = "521" + to.slice(2);
  try {
    await axios.post(
      `https://graph.facebook.com/v25.0/${PHONE_NUMBER_ID}/messages`,
      { messaging_product: "whatsapp", to, ...payload },
      { headers: { Authorization: `Bearer ${WHATSAPP_TOKEN}` }, timeout: 8000 }
    );
  } catch (err) {
    console.error("❌ Send Error:", err.response?.data || err.message);
  }
}

async function safeSend(to, body) {
  if (to.startsWith("52") && to.length === 12) {
    to = "521" + to.slice(2);
  }
  try {
    await axios.post(
      `https://graph.facebook.com/v25.0/${PHONE_NUMBER_ID}/messages`,
      { messaging_product: "whatsapp", to, type: "text", text: { body } },
      { headers: { Authorization: `Bearer ${WHATSAPP_TOKEN}` }, timeout: 8000 }
    );
  } catch (err) {
    console.error("❌ Send Error:", err.response?.data || err.message);
  }
}

// ─────────────────────────────────────────────────────────────
// 🔹 START
// ─────────────────────────────────────────────────────────────
const PORT = process.env.PORT || 8080;
app.listen(PORT, () => console.log(
  `🚀 Aivora V1 active on port ${PORT} — ${AVAILABLE_CODES.length} códigos activos — ` +
  `data: ${DATA_DIR} (${IS_PERSISTENT ? "PERSISTENTE ✅" : "efímero ⚠️"}) — ` +
  `offer: ${OFFER_ENABLED ? "ON" : "OFF"}`
));
