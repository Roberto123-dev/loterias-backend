const axios = require("axios");

class CaixaAPI {
    constructor(loteria) {
        this.loteria = loteria;
        this.baseURL = `https://servicebus3.caixa.gov.br/portaldeloterias/api/${loteria}`;

        // Limite único da requisição inteira (DNS, conexão e resposta), aplicado em request().
        // 20s: o Linux reenvia o pedido de conexão em ~1, 3, 7 e 15s; com 15s perdia-se o último.
        this.timeoutMs = 20000;
        // Motivo da última busca sem resultado; quem chama é que registra no log
        this.ultimaFalha = null;

        this.client = axios.create({
            headers: {
                Accept: "application/json, text/plain, */*",
                "User-Agent":
                    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/123.0.0.0 Safari/537.36",
                "Accept-Language": "pt-BR,pt;q=0.9,en;q=0.8",
                Referer: "https://loterias.caixa.gov.br/",
                Origin: "https://loterias.caixa.gov.br",
                Connection: "keep-alive",
            },
            validateStatus: (status) => status >= 200 && status < 300,
        });
    }

    async request(url) {
        this.ultimaFalha = null;
        const signal = AbortSignal.timeout(this.timeoutMs);

        try {
            const response = await this.client.get(url, { signal });
            return response.data;
        } catch (error) {
            this.ultimaFalha = this.descreverFalha(error, signal);
            return null;
        }
    }

    // O axios informa o fim do prazo como "canceled [ERR_CANCELED]"; aqui vira texto claro
    descreverFalha(error, signal) {
        if (signal.aborted) return `timeout após ${this.timeoutMs / 1000}s`;
        if (error.response) return `HTTP ${error.response.status}`;
        return `${error.message || "erro de rede"}${error.code ? ` [${error.code}]` : ""}`;
    }

    async buscarUltimo() {
        const data = await this.request(this.baseURL);
        return data ? this.formatarDados(data) : null;
    }

    async buscarConcurso(numero) {
        const data = await this.request(`${this.baseURL}/${numero}`);
        return data ? this.formatarDados(data) : null;
    }

    formatarDados(dados) {
        if (!dados) return null;

        const resultado = {
            numero: dados.numero,
            dataApuracao: dados.dataApuracao,
            dataProximoConcurso: dados.dataProximoConcurso,
            // Campo oficial da Caixa (boolean); ausente em algumas respostas
            acumulado:
                typeof dados.acumulado === "boolean" ? dados.acumulado : null,
            valorEstimadoProximoConcurso:
                parseFloat(dados.valorEstimadoProximoConcurso) || 0,
            listaRateioPremio: dados.listaRateioPremio || [],
            listaDezenas: (dados.listaDezenas || []).map(Number),
        };

        if (this.loteria === "duplasena") {
            resultado.listaDezenasSegundoSorteio = (
                dados.listaDezenasSegundoSorteio || []
            ).map(Number);
        }

        if (this.loteria === "timemania" || this.loteria === "diadesorte") {
            resultado.nomeTimeCoracaoMesSorte =
                dados.nomeTimeCoracaoMesSorte || "";
        }

        if (this.loteria === "maismilionaria") {
            resultado.trevosSorteados = (dados.trevosSorteados || []).map(
                Number,
            );
        }

        return resultado;
    }
}

module.exports = CaixaAPI;
