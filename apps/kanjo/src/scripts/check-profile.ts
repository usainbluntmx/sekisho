import { rmSync } from "node:fs";

// Base de datos temporal, aislada de data/kanjo.db
const TEST_DB = "data/test-profile.db";
const cleanup = () => {
  for (const suffix of ["", "-wal", "-shm"]) rmSync(TEST_DB + suffix, { force: true });
};
cleanup();
process.env.DB_PATH = TEST_DB;

const { db } = await import("../db.js");
const store = await import("../store.js");
const { validateProfile, fulfillmentLine, profileForPrompt, EMPTY_PROFILE, businessName, parseLeadTime, formatLeadTime } = await import("../store-profile.js");

let failures = 0;
function check(label: string, condition: boolean): void {
  console.log(`${condition ? "✔" : "✘"} ${label}`);
  if (!condition) failures++;
}

const carniceria = {
  businessType: "carniceria",
  description: "Carnicería de barrio",
  address: "Av. Juárez 123",
  hours: "Lun a sáb 7:00–15:00",
  fulfillment: "both",
  deliveryArea: "Centro y Roma",
  prepMinutes: 20,
};

console.log("─── Validación ───");
const ok = validateProfile(carniceria);
check("Un perfil completo es válido", ok.ok);
check("Lo que no se llena toma su valor por defecto", ok.ok && ok.profile.policies === "" && ok.profile.tone === "");
check("Moneda por defecto: MXN (los perfiles de antes también)", ok.ok && ok.profile.currency === "MXN");
{
  const cop = validateProfile({ ...carniceria, currency: "COP" });
  check("Moneda COP es válida y el agente la ve en sus datos", cop.ok && /Moneda local de la tienda: pesos colombianos \(COP\)/.test(profileForPrompt(cop.profile)));
  check("Moneda que no está en la lista (EUR) → error que dice cuáles valen", (() => { const r = validateProfile({ ...carniceria, currency: "EUR" }); return !r.ok && /moneda: debe ser uno de MXN, ARS, COP, BRL, VES, PEN, USD/.test(r.problems.join()); })());
  const usd = validateProfile({ ...carniceria, currency: "USD" });
  check("En USD el agente no recibe una 'moneda local' aparte", usd.ok && !/Moneda local/.test(profileForPrompt(usd.profile)));
}

const problems = (input: unknown) => {
  const r = validateProfile(input);
  return r.ok ? "" : r.problems.join(" | ");
};
check("Giro inexistente → error que dice cuáles valen", /giro: debe ser uno de .*carniceria/.test(problems({ ...carniceria, businessType: "joyeria" })));
check("Con entrega, falta la zona → error claro", /zona de entrega/.test(problems({ ...carniceria, deliveryArea: "" })));
check("Para recoger, falta la dirección → error claro", /dirección/.test(problems({ businessType: "abarrotes", fulfillment: "pickup" })));
check("Solo entrega a domicilio no exige dirección", validateProfile({ businessType: "abarrotes", fulfillment: "delivery", deliveryArea: "Centro" }).ok);
check("Un campo mal escrito se rechaza (no se pierde en silencio)", /campos que no existen: horario/.test(problems({ ...carniceria, horario: "x" })));
check("Tiempo de entrega con decimales → error", /tiempo de entrega/.test(problems({ ...carniceria, prepMinutes: 7.5 })));
check("Texto demasiado largo → error con el máximo", /máximo 400/.test(problems({ ...carniceria, description: "x".repeat(401) })));

console.log("─── Guardar sin romper ───");
db.prepare("INSERT INTO stores (id, name, merchant_address) VALUES ('don-pepe', 'Carnicería Don Pepe', '0x0000000000000000000000000000000000000001')").run();
check("Una tienda nueva arranca con el perfil vacío", JSON.stringify(store.getStore("don-pepe")!.profile) === JSON.stringify(EMPTY_PROFILE));
check("Guardar un perfil válido", store.setStoreProfile("don-pepe", carniceria).ok);
const bad = store.setStoreProfile("don-pepe", { ...carniceria, fulfillment: "dron" });
check("Un perfil inválido NO se guarda…", !bad.ok);
check("…y el perfil anterior queda intacto", store.getStore("don-pepe")!.profile.fulfillment === "both");
check("Guardar en una tienda inexistente → error", !store.setStoreProfile("no-existe", carniceria).ok);
db.prepare("UPDATE stores SET profile = '{no es json' WHERE id = 'don-pepe'").run();
check("Un perfil dañado en la base no tumba al agente (se usa uno vacío)", store.getStore("don-pepe")!.profile.businessType === "otro");

console.log("─── Lo que ve el agente y el cliente ───");
const p = (ok as { profile: any }).profile;
const prompt = profileForPrompt(p);
check("El agente recibe giro, horario, entrega y tiempo", /carnicería/.test(prompt) && /7:00–15:00/.test(prompt) && /domicilio/.test(prompt) && /20 min/.test(prompt));
const empty = profileForPrompt(EMPTY_PROFILE);
check("Sin horario ni tiempo, el agente lee 'no registrado'", /Horario: no registrado/.test(empty) && /Tiempo de entrega: no registrado/.test(empty));
check("Recoger: el cliente lee la dirección y el tiempo", fulfillmentLine({ ...p, fulfillment: "pickup" }) === "Recógelo en Av. Juárez 123. Estará listo en unos 20 min.");
check("Entrega: el cliente lee la zona", /entrega a domicilio \(Centro y Roma\)/.test(fulfillmentLine({ ...p, fulfillment: "delivery" })));
check("Sin dirección: no se inventa nada", fulfillmentLine(EMPTY_PROFILE) === "La tienda te confirmará dónde recogerlo.");

console.log("─── Negocios en línea y giro libre (paso 59) ───");
{
  const online = validateProfile({ businessType: "otro", businessLabel: "Diseño web", fulfillment: "online", prepMinutes: 4320 });
  check("En línea: no exige dirección ni zona", online.ok);
  check("A coordinar: tampoco", validateProfile({ businessType: "servicios", fulfillment: "arrange" }).ok);
  check("Recoger sigue exigiendo dirección", !validateProfile({ businessType: "otro", fulfillment: "pickup" }).ok);
  check("Una forma de entrega que no existe → error", /entrega: debe ser uno de/.test(problems({ ...carniceria, fulfillment: "teletransporte" })));
  check("Giro libre: el cliente ve sus palabras", online.ok && businessName(online.profile) === "Diseño web");
  check("Sin giro libre: el de la lista", businessName({ businessType: "tlapaleria", businessLabel: "" }) === "tlapalería");
  check("Giro de más de 60 caracteres → error", /máximo 60/.test(problems({ ...carniceria, businessLabel: "x".repeat(61) })));
  if (online.ok) {
    const line = fulfillmentLine(online.profile);
    check("En línea: el cliente lee que la tienda le escribe y el tiempo en días", line === "La tienda te contactará por este chat para entregarte tu pedido (tiempo de entrega: unos 3 días).");
    const prompt = profileForPrompt(online.profile);
    check("El agente sabe que no hay dirección y no la inventa", /no inventes una/.test(prompt) && !/Dirección para recoger/.test(prompt) && /Giro: Diseño web/.test(prompt));
    check("…y lee 'Tiempo de entrega', no 'preparación'", /Tiempo de entrega: unos 3 días/.test(prompt));
  }
  check("A coordinar: el cliente lee que acordarán la entrega", /para acordar la entrega/.test(fulfillmentLine({ ...EMPTY_PROFILE, fulfillment: "arrange" })));
  check("Tiempos: 20 → 20 min, '2 horas' → 120, '3 días' → 4320, '1 semana' → 10080, '1.5h' → 90",
    parseLeadTime("20") === 20 && parseLeadTime("2 horas") === 120 && parseLeadTime("3 días") === 4320 && parseLeadTime("1 semana") === 10080 && parseLeadTime("1.5h") === 90);
  check("Tiempos inválidos: 'mañana', 0, 61 días", parseLeadTime("mañana") === undefined && parseLeadTime("0") === undefined && parseLeadTime("61 dias") === undefined);
  check("Se muestran legibles", formatLeadTime(20) === "20 min" && formatLeadTime(120) === "2 horas" && formatLeadTime(1440) === "1 día" && formatLeadTime(4320) === "3 días");
  check("Un perfil viejo (sin businessLabel) se sigue leyendo", validateProfile({ ...carniceria }).ok);
}

db.close();
cleanup();
console.log(failures === 0 ? "\n✅ Todas las pruebas pasaron" : `\n❌ ${failures} prueba(s) fallaron`);
process.exit(failures === 0 ? 0 : 1);
