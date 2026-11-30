import { describe, expect, it } from "vitest";
import { defaultScaleName, formatPersonName } from "@/lib/person-name";

/** Mesmos casos conferidos no banco (app.scale_name_default) em tests/integration/database.test.ts. */
const SCALE_NAME_CASES: [string, string][] = [
  ["Adalberto Flandes Luciano", "Adalberto Luciano"],
  ["Maria de Jesus", "Maria de Jesus"],
  ["Ana Maria da Silva", "Ana da Silva"],
  ["João Paulo dos Santos Filho", "João dos Santos Filho"],
  ["Carlos Alberto Souza Júnior", "Carlos Souza Júnior"],
  ["João Silva Filho", "João Silva Filho"],
  ["Pedro II de Alcântara", "Pedro de Alcântara"],
  ["Ana Claudia M Silva", "Ana Silva"],
  ["Washington Barbosa", "Washington Barbosa"],
  ["Cleide", "Cleide"],
  ["  Lucivânia   de Sena Ferreira dos Santos ", "Lucivânia dos Santos"]
];

describe("padrão de escrita de nomes", () => {
  it("inicial maiúscula em cada palavra e preposições em minúsculas", () => {
    expect(formatPersonName("MARIA DA SILVA")).toBe("Maria da Silva");
    expect(formatPersonName("marinaldo escorcio do nascimento")).toBe("Marinaldo Escorcio do Nascimento");
    expect(formatPersonName("ANTONIO Bartolomeu Rodrigues da Silva")).toBe("Antonio Bartolomeu Rodrigues da Silva");
    expect(formatPersonName("Cecília socorro de oliveira costa")).toBe("Cecília Socorro de Oliveira Costa");
    expect(formatPersonName("LUCIVÂNIA de Sena Ferreira dos Santos")).toBe("Lucivânia de Sena Ferreira dos Santos");
    expect(formatPersonName("Azamor dos Santos Filho")).toBe("Azamor dos Santos Filho");
  });

  it("mantém iniciais, romanos, hífen e apóstrofo", () => {
    expect(formatPersonName("ANA CLAUDIA M SILVA")).toBe("Ana Claudia M Silva");
    expect(formatPersonName("EDIMARA O. GOMES")).toBe("Edimara O. Gomes");
    expect(formatPersonName("pedro ii de alcântara")).toBe("Pedro II de Alcântara");
    expect(formatPersonName("ana-luíza d'ávila")).toBe("Ana-Luíza D'Ávila");
  });

  it("limpa espaços e não muda o que já está no padrão", () => {
    expect(formatPersonName("  Maria   do  Socorro ")).toBe("Maria do Socorro");
    expect(formatPersonName("Washington Barbosa")).toBe("Washington Barbosa");
    expect(formatPersonName("E Silva")).toBe("E Silva");
  });
});

describe("nome na escala automático", () => {
  it("primeiro e último nome, com partícula e sufixo", () => {
    for (const [full, scale] of SCALE_NAME_CASES) expect(defaultScaleName(full)).toBe(scale);
  });
});
