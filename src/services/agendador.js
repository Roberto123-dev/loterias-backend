const cron = require("node-cron");
const { atualizarTodasLoterias } = require("./atualizadorLoterias.js");

let tarefaAgendada = null;
let atualizacaoEmAndamento = false;

function formatarDuracao(ms) {
    const segundos = Math.round(ms / 1000);
    return segundos < 60
        ? `${segundos}s`
        : `${Math.floor(segundos / 60)}min${String(segundos % 60).padStart(2, "0")}s`;
}

// Linha final da rodada: OK, PARCIAL ou FALHOU
function resumirRodada(origem, resultado, duracaoMs) {
    const { success, parcial, falhas, parciais, totalNovos, detalhes } = resultado;
    const total = Object.keys(detalhes).length;
    const ok = total - falhas.length - parciais.length;
    const [icone, estado] = !success
        ? ["❌", "FALHOU"]
        : parcial
          ? ["⚠️", "PARCIAL"]
          : ["✅", "OK"];

    const partes = [`${ok} de ${total} ok`, `${totalNovos} concurso(s) novo(s)`];
    if (falhas.length > 0) partes.push(`falhou: ${falhas.join(", ")}`);
    if (parciais.length > 0) {
        const lista = parciais.map(
            (id) => `${id} (${detalhes[id].novos} de ${detalhes[id].totalEsperado})`,
        );
        partes.push(`parcial: ${lista.join(", ")}`);
    }

    return `${icone} [${origem.toUpperCase()}] Rodada ${estado} em ${formatarDuracao(duracaoMs)}: ${partes.join(" | ")}\n`;
}

async function executarAtualizacaoManual(origem = "manual") {
    if (atualizacaoEmAndamento) {
        console.log(
            `⚠️ [${origem.toUpperCase()}] Já existe uma atualização em andamento.`,
        );
        return {
            success: false,
            emAndamento: true,
            message: "Atualização já em andamento",
        };
    }

    atualizacaoEmAndamento = true;

    const inicio = Date.now();
    console.log(
        `\n⏰ [${origem.toUpperCase()}] Rodada iniciada ${new Date().toLocaleString("pt-BR")}`,
    );

    try {
        const resultado = await atualizarTodasLoterias();
        console.log(resumirRodada(origem, resultado, Date.now() - inicio));

        if (!resultado.success) {
            return {
                success: false,
                message: "Nenhuma loteria foi atualizada",
                resultado,
            };
        }

        return {
            success: true,
            message: resultado.parcial
                ? "Atualização parcial"
                : "Atualização concluída com sucesso",
            resultado,
        };
    } catch (error) {
        console.error(
            `   ❌ [${origem.toUpperCase()}] Erro na atualização:`,
            error,
        );
        return { success: false, message: "Erro na atualização" };
    } finally {
        atualizacaoEmAndamento = false;
    }
}

function iniciarAgendador() {
    if (tarefaAgendada) {
        console.log("⚠️ Agendador já estava iniciado.");
        return tarefaAgendada;
    }

    console.log("⏰ Agendador de atualizações iniciado!");

    tarefaAgendada = cron.schedule("*/5 * * * *", async () => {
        await executarAtualizacaoManual("agendador");
    });

    console.log("   📅 Próxima execução: a cada 5 minutos");
    return tarefaAgendada;
}

async function executarAoIniciar() {
    return await executarAtualizacaoManual("inicial");
}

module.exports = {
    iniciarAgendador,
    executarAoIniciar,
    executarAtualizacaoManual,
};
