const pool = require("../config/database");
const CaixaAPI = require("./caixaAPI");
const { ResultadosAPI, resultadosApiAtiva } = require("./resultadosAPI");
const resultadosCache = require("./resultadosCache");
const { limparCacheRespostas } = require("../middlewares/cacheResposta");
const { normalizarMes } = require("../config/loterias");

// Configuração das loterias e suas APIs
const LOTERIAS_CONFIG = {
    megasena: {
        nome: "Mega-Sena",
        url: "https://servicebus3.caixa.gov.br/portaldeloterias/api/megasena",
        tabela: "megasena",
        qtdDezenas: 6,
    },
    lotofacil: {
        nome: "Lotofácil",
        url: "https://servicebus3.caixa.gov.br/portaldeloterias/api/lotofacil",
        tabela: "lotofacil",
        qtdDezenas: 15,
    },
    quina: {
        nome: "Quina",
        url: "https://servicebus3.caixa.gov.br/portaldeloterias/api/quina",
        tabela: "quina",
        qtdDezenas: 5,
    },
    lotomania: {
        nome: "Lotomania",
        url: "https://servicebus3.caixa.gov.br/portaldeloterias/api/lotomania",
        tabela: "lotomania",
        qtdDezenas: 20,
    },
    duplasena: {
        nome: "Dupla-Sena",
        url: "https://servicebus3.caixa.gov.br/portaldeloterias/api/duplasena",
        tabela: "duplasena",
        qtdDezenas: 12, // 6 + 6
    },
    timemania: {
        nome: "Timemania",
        url: "https://servicebus3.caixa.gov.br/portaldeloterias/api/timemania",
        tabela: "timemania",
        qtdDezenas: 10,
    },
    diadesorte: {
        nome: "Dia de Sorte",
        url: "https://servicebus3.caixa.gov.br/portaldeloterias/api/diadesorte",
        tabela: "diadasorte",
        qtdDezenas: 7,
    },
    maismilionaria: {
        nome: "+ Milionária",
        url: "https://servicebus3.caixa.gov.br/portaldeloterias/api/maismilionaria",
        tabela: "maismilionaria",
        qtdDezenas: 6,
    },
};

/**
 * Buscar último concurso cadastrado no banco
 */
async function buscarUltimoConcurso(tabela) {
    try {
        const result = await pool.query(
            `SELECT MAX(concurso) as ultimo FROM ${tabela}`,
        );
        return result.rows[0].ultimo || 0;
    } catch (error) {
        console.error(
            `Erro ao buscar último concurso de ${tabela}:`,
            error.message,
        );
        return 0;
    }
}

const TENTATIVAS_RESULTADOS_API = 2;
const TENTATIVAS_CAIXA = 3;

// Nome da loteria alinhado em coluna no log
const rotulo = (loteriaId) => loteriaId.padEnd(14);

/**
 * Buscar um concurso (ou o último, sem número) em uma fonte, com novas tentativas.
 * Uma linha de log por tentativa, com o tempo gasto.
 */
async function buscarComTentativas(api, fonte, loteriaId, numeroConcurso, tentativas) {
    for (let tentativa = 1; tentativa <= tentativas; tentativa++) {
        const inicio = Date.now();
        const data = numeroConcurso
            ? await api.buscarConcurso(numeroConcurso)
            : await api.buscarUltimo();
        const tempo = `${((Date.now() - inicio) / 1000).toFixed(1).replace(".", ",")}s`;
        const prefixo = `${rotulo(loteriaId)} ${fonte} ${tentativa}/${tentativas}`;

        if (data) {
            console.log(`✅ ${prefixo}  concurso ${data.numero} (${tempo})`);
            return data;
        }

        console.log(
            `❌ ${prefixo}  ${numeroConcurso ? `concurso ${numeroConcurso}: ` : ""}${
                api.ultimaFalha || "resposta vazia"
            } (${tempo})`,
        );

        if (tentativa < tentativas) {
            await new Promise((resolve) => setTimeout(resolve, tentativa * 1500));
        }
    }

    return null;
}

/**
 * Buscar dados de um concurso: resultados-loterias-api primeiro, Caixa direta como reserva.
 * `tentativaUnica` (segunda passada): 1 tentativa em cada fonte.
 */
async function buscarConcurso(
    loteriaId,
    numeroConcurso = null,
    { tentativaUnica = false } = {},
) {
    if (resultadosApiAtiva()) {
        const data = await buscarComTentativas(
            new ResultadosAPI(loteriaId),
            "ResultadosAPI",
            loteriaId,
            numeroConcurso,
            tentativaUnica ? 1 : TENTATIVAS_RESULTADOS_API,
        );
        if (data) return data;

        console.log(`↪️ ${rotulo(loteriaId)} caindo para a Caixa direta`);
    }

    return buscarComTentativas(
        new CaixaAPI(loteriaId),
        "Caixa",
        loteriaId,
        numeroConcurso,
        tentativaUnica ? 1 : TENTATIVAS_CAIXA,
    );
}

/**
 * Data da fonte → "aaaa-mm-dd" (DATE no Postgres); vazio ou inválido → null.
 * Aceita "dd/mm/aaaa" (Caixa) e "aaaa-mm-dd" com ou sem hora (ResultadosAPI manda
 * "2026-12-19T00:00:00.000Z"): usa só os 10 primeiros caracteres, sem new Date(),
 * para o fuso não trocar o dia. Valor preenchido e não reconhecido gera 1 linha de aviso.
 */
function converterData(valor) {
    const texto = String(valor ?? "").trim();
    if (!texto) return null;

    const br = /^(\d{2})\/(\d{2})\/(\d{4})$/.exec(texto); // 19/12/2026
    const iso = /^(\d{4})-(\d{2})-(\d{2})(?:[T ].*)?$/.exec(texto); // 2026-12-19[T...]
    const partes = br ? [br[3], br[2], br[1]] : iso ? [iso[1], iso[2], iso[3]] : null;

    if (partes && dataExiste(...partes.map(Number))) return partes.join("-");

    console.warn(`⚠️ Data não reconhecida: ${JSON.stringify(valor).slice(0, 60)}`);
    return null;
}

// Dia existe no calendário? (31/04 e 30/02 não; 29/02 só em ano bissexto)
function dataExiste(ano, mes, dia) {
    const bissexto = (ano % 4 === 0 && ano % 100 !== 0) || ano % 400 === 0;
    const dias = [31, bissexto ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
    return mes >= 1 && mes <= 12 && dia >= 1 && dia <= dias[mes - 1];
}

/**
 * Acumulou? true/false, ou null quando ainda não há rateio ("aguardando rateio").
 * Fonte: campo oficial `acumulado` da Caixa; na falta dele, nº de ganhadores da faixa 1.
 * Rateio vazio nunca vira "acumulou".
 */
function calcularAcumulou(dados) {
    const rateio = Array.isArray(dados.listaRateioPremio)
        ? dados.listaRateioPremio
        : [];
    if (rateio.length === 0) return null;

    if (typeof dados.acumulado === "boolean") return dados.acumulado;

    const faixa1 = rateio.find((f) => f.faixa === 1) || rateio[0];
    return typeof faixa1?.numeroDeGanhadores === "number"
        ? faixa1.numeroDeGanhadores === 0
        : null;
}

/**
 * Formatar dados do concurso para inserção no banco
 */
function formatarDados(loteriaId, dados) {
    const config = LOTERIAS_CONFIG[loteriaId];

    // ================================
    // 🔢 Extrair dezenas
    // ================================
    let dezenas = [];

    if (loteriaId === "duplasena") {
        // Dupla-Sena tem dois sorteios
        const sorteio1 = dados.listaDezenas?.slice(0, 6) || [];
        const sorteio2 = dados.listaDezenasSegundoSorteio || [];
        dezenas = [...sorteio1, ...sorteio2].map(Number);
    } else {
        dezenas = (dados.listaDezenas || []).map(Number);
    }

    return {
        concurso: dados.numero,
        data_sorteio: converterData(dados.dataApuracao),
        dezenas,
        acumulou: calcularAcumulou(dados),
        valor_estimado_proximo:
            parseFloat(dados.valorEstimadoProximoConcurso) || 0,
        data_proximo_concurso: converterData(dados.dataProximoConcurso),
        premiacoes: dados.listaRateioPremio || [], // 👈 ADICIONE ISSO
    };
}

/**
 * Inserir concurso no banco de dados
 */
async function inserirConcurso(loteriaId, dados) {
    try {
        const config = LOTERIAS_CONFIG[loteriaId];
        const dadosFormatados = formatarDados(loteriaId, dados);

        // Verificar se concurso já existe
        const existe = await pool.query(
            `SELECT concurso FROM ${config.tabela} WHERE concurso = $1`,
            [dadosFormatados.concurso],
        );

        if (existe.rows.length > 0) {
            // 🔄 Revalidar se já existir. COALESCE: um NULL da fonte (ex.: rateio
            // ainda não publicado) não apaga um valor que já conhecemos.
            await pool.query(
                `UPDATE ${config.tabela}
          SET acumulou = COALESCE($1, acumulou),
              valor_estimado_proximo = $2,
              premiacoes = $3,
              data_sorteio = COALESCE($5, data_sorteio),
              data_proximo_concurso = COALESCE($6, data_proximo_concurso)
          WHERE concurso = $4`,
                [
                    dadosFormatados.acumulou, // $1
                    dadosFormatados.valor_estimado_proximo, // $2
                    JSON.stringify(dadosFormatados.premiacoes), // $3
                    dadosFormatados.concurso, // $4
                    dadosFormatados.data_sorteio, // $5
                    dadosFormatados.data_proximo_concurso, // $6
                ],
            );

            return { success: true, updated: true };
        }

        // Inserir novo concurso - tratamento especial para cada loteria
        if (loteriaId === "duplasena") {
            // Dupla-Sena tem 2 sorteios separados
            const sorteio1 = dados.listaDezenas?.slice(0, 6).map(Number) || [];
            const sorteio2 =
                dados.listaDezenasSegundoSorteio?.map(Number) || [];

            await pool.query(
                `INSERT INTO ${config.tabela} 
        (concurso, dezenas_1, dezenas_2, acumulou, valor_estimado_proximo, premiacoes, data_sorteio, data_proximo_concurso, created_at) 
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, NOW())`,
                [
                    dadosFormatados.concurso,
                    sorteio1,
                    sorteio2,
                    dadosFormatados.acumulou,
                    dadosFormatados.valor_estimado_proximo,
                    JSON.stringify(dadosFormatados.premiacoes),
                    dadosFormatados.data_sorteio,
                    dadosFormatados.data_proximo_concurso,
                ],
            );
        } else if (loteriaId === "maismilionaria") {
            // + Milionária tem 6 números + 2 trevos
            const numeros = dados.listaDezenas?.map(Number) || [];
            const trevos = dados.trevosSorteados?.map(Number) || [];

            await pool.query(
                `INSERT INTO ${config.tabela} 
        (concurso, dezenas, trevos, acumulou, valor_estimado_proximo, premiacoes, data_sorteio, data_proximo_concurso, created_at) 
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, NOW())`,
                [
                    dadosFormatados.concurso,
                    numeros,
                    trevos,
                    dadosFormatados.acumulou,
                    dadosFormatados.valor_estimado_proximo,
                    JSON.stringify(dadosFormatados.premiacoes),
                    dadosFormatados.data_sorteio,
                    dadosFormatados.data_proximo_concurso,
                ],
            );
        } else if (loteriaId === "timemania") {
            // Timemania tem dezenas + time do coração
            const timeCoracao = dados.nomeTimeCoracaoMesSorte || "";

            await pool.query(
                `INSERT INTO ${config.tabela} 
        (concurso, dezenas, time_coracao, acumulou, valor_estimado_proximo, premiacoes, data_sorteio, data_proximo_concurso, created_at) 
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, NOW())`,
                [
                    dadosFormatados.concurso,
                    dadosFormatados.dezenas,
                    timeCoracao,
                    dadosFormatados.acumulou,
                    dadosFormatados.valor_estimado_proximo,
                    JSON.stringify(dadosFormatados.premiacoes),
                    dadosFormatados.data_sorteio,
                    dadosFormatados.data_proximo_concurso,
                ],
            );
        } else if (loteriaId === "diadesorte") {
            // Dia de Sorte tem dezenas + mês da sorte
            // Mês num formato só ("Março"); a Caixa já mandou "3", "Março" e "Mar&ccedil;o"
            const mesSorte = normalizarMes(dados.nomeTimeCoracaoMesSorte) || dados.nomeTimeCoracaoMesSorte || "";

            await pool.query(
                `INSERT INTO ${config.tabela} 
        (concurso, dezenas, mes_sorte, acumulou, valor_estimado_proximo, premiacoes, data_sorteio, data_proximo_concurso, created_at) 
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, NOW())`,
                [
                    dadosFormatados.concurso,
                    dadosFormatados.dezenas,
                    mesSorte,
                    dadosFormatados.acumulou,
                    dadosFormatados.valor_estimado_proximo,
                    JSON.stringify(dadosFormatados.premiacoes),
                    dadosFormatados.data_sorteio,
                    dadosFormatados.data_proximo_concurso,
                ],
            );
        } else {
            // ✅ VERSÃO CORRIGIDA DO INSERT PADRÃO
            await pool.query(
                `INSERT INTO ${config.tabela} 
        (concurso, dezenas, acumulou, valor_estimado_proximo, premiacoes, data_sorteio, data_proximo_concurso, created_at) 
         VALUES ($1, $2, $3, $4, $5, $6, $7, NOW())`,
                [
                    dadosFormatados.concurso,
                    dadosFormatados.dezenas,
                    dadosFormatados.acumulou,
                    dadosFormatados.valor_estimado_proximo,
                    JSON.stringify(dadosFormatados.premiacoes),
                    dadosFormatados.data_sorteio,
                    dadosFormatados.data_proximo_concurso,
                ],
            );
        }

        return {
            success: true,
            concurso: dadosFormatados.concurso,
            loteria: config.nome,
        };
    } catch (error) {
        console.error(`❌ Erro ao inserir concurso:`, error);
        return { success: false, message: "Erro ao inserir concurso" };
    }
}

/**
 * Atualizar uma loteria específica
 * VERSÃO OTIMIZADA: Reutiliza dados do último concurso já buscado
 */
async function atualizarLoteria(loteriaId, opcoes = {}) {
    try {
        const config = LOTERIAS_CONFIG[loteriaId];

        // 1. Buscar último concurso no banco
        const ultimoBanco = await buscarUltimoConcurso(config.tabela);

        // 2. Buscar último concurso da API (sem número = último)
        const ultimoCaixa = await buscarConcurso(loteriaId, null, opcoes);

        if (!ultimoCaixa) {
            return {
                success: false,
                message: "Erro ao buscar resultados",
                loteria: config.nome,
            };
        }

        const numeroUltimoCaixa = ultimoCaixa.numero;

        // Sempre reprocessar o último concurso
        if (numeroUltimoCaixa <= ultimoBanco) {
            const revalidacao = await inserirConcurso(loteriaId, ultimoCaixa);
            console.log(
                `   ${rotulo(loteriaId)} ${numeroUltimoCaixa} ${
                    revalidacao.success ? "revalidado" : "NÃO revalidado (erro ao gravar)"
                }`,
            );

            return {
                success: revalidacao.success,
                message: revalidacao.success ? "Revalidado" : "Erro ao revalidar",
                novos: 0,
                loteria: config.nome,
            };
        }

        // 4. Buscar e inserir TODOS os concursos faltantes
        const novos = [];
        const faltaram = [];
        const total = numeroUltimoCaixa - ultimoBanco;

        for (let i = ultimoBanco + 1; i <= numeroUltimoCaixa; i++) {
            // ⭐ OTIMIZAÇÃO: Se for o último, usar dados que já temos!
            // Isso evita fazer requisição desnecessária e problemas com HTTP 500
            const dados =
                i === numeroUltimoCaixa
                    ? ultimoCaixa // ← USA OS DADOS JÁ BUSCADOS!
                    : await buscarConcurso(loteriaId, i, opcoes); // ← SÓ BUSCA SE NÃO FOR O ÚLTIMO

            if (dados && dados.numero === i) {
                const resultado = await inserirConcurso(loteriaId, dados);
                if (resultado.success) {
                    novos.push(i);
                } else {
                    faltaram.push(i);
                }
            } else {
                faltaram.push(i);
            }

            // Aguardar 1 segundo entre requisições
            // (exceto se for o último, pois já temos os dados)
            if (i !== numeroUltimoCaixa) {
                await new Promise((resolve) => setTimeout(resolve, 1000));
            }
        }

        // Entrou só uma parte dos faltantes: PARCIAL
        const parcial = novos.length > 0 && novos.length < total;

        console.log(
            `${parcial ? "⚠️" : "  "} ${rotulo(loteriaId)} ${parcial ? "PARCIAL: " : ""}${novos.length} de ${total} novos${
                novos.length > 0 ? `: ${novos.join(", ")}` : ""
            }${faltaram.length > 0 ? ` | faltou: ${faltaram.join(", ")}` : ""}`,
        );

        // Havia concursos faltantes e nenhum entrou: é falha, não "0 novos"
        return {
            success: novos.length > 0,
            parcial,
            loteria: config.nome,
            novos: novos.length,
            concursos: novos,
            totalEsperado: total,
        };
    } catch (error) {
        console.error(`❌ Erro ao atualizar ${loteriaId}:`, error);
        return {
            success: false,
            message: "Erro ao atualizar loteria",
            loteria: LOTERIAS_CONFIG[loteriaId]?.nome,
        };
    }
}

/**
 * Atualizar todas as loterias. As que falharem ganham uma segunda passada no fim da fila.
 */
async function atualizarTodasLoterias() {
    const resultados = {};
    const ids = Object.keys(LOTERIAS_CONFIG);

    for (const loteriaId of ids) {
        resultados[loteriaId] = await atualizarLoteria(loteriaId);

        // Aguardar 2 segundos entre loterias
        await new Promise((resolve) => setTimeout(resolve, 2000));
    }

    const listarFalhas = () => ids.filter((id) => !resultados[id]?.success);

    // Segunda passada: a conexão com a Caixa às vezes só abre 1 a 2 min depois
    const repetir = listarFalhas();
    if (repetir.length > 0) {
        console.log(`🔁 Segunda passada: ${repetir.join(", ")}`);

        for (const [indice, loteriaId] of repetir.entries()) {
            if (indice > 0) {
                await new Promise((resolve) => setTimeout(resolve, 2000));
            }
            resultados[loteriaId] = await atualizarLoteria(loteriaId, {
                tentativaUnica: true,
            });
        }
    }

    const falhas = listarFalhas();
    const parciais = ids.filter((id) => resultados[id]?.parcial);
    const todasFalharam = falhas.length === ids.length;
    const totalNovos = ids.reduce(
        (soma, id) => soma + (resultados[id]?.novos || 0),
        0,
    );

    // 🧹 limpa o cache pra próxima requisição pegar os dados frescos
    resultadosCache.invalidate();
    limparCacheRespostas(); // estatísticas (middlewares/cacheResposta.js)

    return {
        success: !todasFalharam,
        parcial: !todasFalharam && (falhas.length > 0 || parciais.length > 0),
        falhas,
        parciais,
        timestamp: new Date(),
        totalNovos,
        detalhes: resultados,
    };
}

module.exports = {
    atualizarLoteria,
    atualizarTodasLoterias,
    buscarConcurso,
    LOTERIAS_CONFIG,
};
