/**
 * Padrão de escrita de nomes de pessoas: cada palavra com inicial maiúscula e o resto minúsculo,
 * preposições em minúsculas (de, da, do, das, dos, e), iniciais e algarismos romanos em maiúsculas.
 * Ex.: "MARIA DA SILVA" e "maria da silva" → "Maria da Silva"; "ANA CLAUDIA M SILVA" → "Ana Claudia M Silva".
 */
const PARTICLES = new Set(["de", "da", "do", "das", "dos", "e", "di", "du", "del"]);
const ROMAN = /^(ii|iii|iv|vi|vii|viii|ix|xi|xii)$/;

const capitalize = (part: string): string => {
  // D'Ávila, O'Neil: maiúscula também depois do apóstrofo.
  const quote = part.search(/['’]/);
  if (quote > 0 && quote < part.length - 1) return capitalize(part.slice(0, quote)) + part[quote] + capitalize(part.slice(quote + 1));
  return part.charAt(0).toLocaleUpperCase("pt-BR") + part.slice(1);
};

export function formatPersonName(value: string) {
  const words = value.normalize("NFC").trim().replace(/\s+/g, " ").split(" ").filter(Boolean);
  return words.map((word, index) => word.split("-").map((raw) => {
    const part = raw.toLocaleLowerCase("pt-BR");
    if (!part) return part;
    if (index > 0 && PARTICLES.has(part)) return part;
    if (index > 0 && ROMAN.test(part)) return part.toLocaleUpperCase("pt-BR");
    // Inicial solta (com ou sem ponto): "M" ou "M.".
    if (/^\p{L}\.?$/u.test(part)) return part.toLocaleUpperCase("pt-BR");
    return capitalize(part);
  }).join("-")).join(" ");
}

/** Partículas que vão junto do último nome e sufixos que levam o sobrenome anterior. */
const SCALE_PARTICLES = new Set(["de", "da", "do", "das", "dos", "di", "du", "del"]);
const SCALE_SUFFIXES = new Set(["filho", "filha", "neto", "neta", "junior", "júnior", "jr", "jr.", "sobrinho", "sobrinha", "segundo", "ii", "iii", "iv"]);

/**
 * Nome na escala automático: primeiro e último nome ("Adalberto Flandes Luciano" → "Adalberto Luciano"),
 * com a partícula antes do último ("Maria de Jesus") e o sobrenome antes de Filho/Júnior/Neto ("João da Silva Filho").
 * Espelho de app.scale_name_default (supabase/migrations/202611301500_nome_na_escala.sql), que é quem grava:
 * aqui serve só para a ficha mostrar o nome enquanto se digita.
 */
export function defaultScaleName(fullName: string) {
  const words = fullName.normalize("NFC").trim().split(/\s+/).filter(Boolean);
  if (words.length <= 2) return words.join(" ");
  let start = words.length - 1;
  if (SCALE_SUFFIXES.has(words[start].toLocaleLowerCase("pt-BR")) && start - 1 > 0) start -= 1;
  if (start - 1 > 0 && SCALE_PARTICLES.has(words[start - 1].toLocaleLowerCase("pt-BR"))) start -= 1;
  return [words[0], ...words.slice(start)].join(" ");
}
