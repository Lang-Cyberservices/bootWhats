require('dotenv').config();

const express = require('express');
// Tem que vir antes do whatsapp-web.js (ver o módulo).
const { setCallbackErrorHandler: onWwebjsCallbackError } = require('./services/wwebjsCallbackGuard');
const { Client, LocalAuth, MessageMedia } = require('whatsapp-web.js');
const { withMediaTimeout, onStall: onMediaStall } = require('./services/mediaHealth');
const qrcode = require('qrcode-terminal');
const MessageFilter = require('./services/MessageFilter');
const MediaIngest = require('./services/MediaIngest');
const VerdictDispatcher = require('./services/VerdictDispatcher');
const CommandHandler = require('./services/CommandHandler');
const AuditLogger = require('./services/AuditLogger');
const ErrorLogger = require('./services/ErrorLogger');
const OracleService = require('./services/OracleService');
const DioService = require('./services/DioService');
const DiceRoller = require('./services/DiceRoller');
const { handleGroupJoin } = require('./services/WelcomeService');
const { connectDatabase } = require('./services/database');
const StatsCounter = require('./services/StatsCounter');
const { getSenderId } = require('./services/messageUtils');
const LlamaResponder = require('./services/LlamaResponder');
const ForcaGame = require('./services/games/forca');
const XadrezGame = require('./services/games/xadrez');
const LetrecoGame = require('./services/games/letreco');
const PokemonGame = require('./services/games/pokemon');
const BlockedCommands = require('./services/BlockedCommands');
const VersionAnnouncer = require('./services/VersionAnnouncer');
const BotStatus = require('./services/BotStatus');
const AgeService = require('./services/AgeService');

const isDev = (process.env.APP_ENV || '').toLowerCase() === 'development';
const devGroupId = (process.env.DEV_GROUP_ID || '').trim();
// O pin de versão vale só para o carregamento inicial: com sessão ativa o
// WhatsApp Web se auto-atualiza para a build mais nova em seguida. A
// compatibilidade com as builds 2.3000.1043xxx (renomeação `_serialized`→`$1`)
// vem do fork do whatsapp-web.js com o PR wwebjs#201840; quando a correção
// sair no npm, voltar a dependência para a versão oficial no package.json.
const webVersion = (process.env.WWEB_VERSION || '2.3000.1043287716').trim();
const ingestPort = Number(process.env.HTTP_INGEST_PORT) || 5000;
const ingestKey = (process.env.HTTP_INGEST_KEY || '').trim();
const ingestGroupId = (process.env.HTTP_INGEST_GROUP_ID || '').trim();
const puppeteerProtocolTimeoutMs = Number(process.env.PUPPETEER_PROTOCOL_TIMEOUT_MS) || 300000;
let seenGroupIdsInDev = null;
let isClientReady = false;
let botReadyAt = null;

// `queue` (padrão): a análise roda no processo bootwhats-analyzer e o bot só
// enfileira. `inline`: volta ao comportamento antigo, analisando dentro do bot —
// serve como escape em produção sem precisar de redeploy.
const analysisMode = (process.env.IMAGE_ANALYSIS_MODE || 'queue').toLowerCase();
let mediaIngest;
let verdictDispatcher;
const auditLogger = new AuditLogger();
const errorLogger = new ErrorLogger();
const oracleService = new OracleService(auditLogger, errorLogger);
const dioService = new DioService(auditLogger, errorLogger);
const versionAnnouncer = new VersionAnnouncer(auditLogger);
const botStatus = new BotStatus({ process: 'bot' });
const diceRoller = new DiceRoller();

onWwebjsCallbackError((err, callbackName) => {
    console.error(`❌ Callback ${callbackName} do whatsapp-web.js falhou:`, err?.message || err);
    errorLogger.logError(err, { process: 'bot', context: `wwebjs.${callbackName}` });
});

const messageFilter = new MessageFilter(['ofensa1', 'spamlink'], auditLogger);
const forcaGame = new ForcaGame({ errorLogger });
const xadrezGame = new XadrezGame();
const letrecoGame = new LetrecoGame();
const pokemonGame = new PokemonGame({ errorLogger });
const blockedCommands = new BlockedCommands();
const ageService = new AgeService({ auditLogger });
const commandHandler = new CommandHandler(auditLogger, oracleService, diceRoller, forcaGame, blockedCommands, xadrezGame, letrecoGame, errorLogger, dioService, pokemonGame, ageService);
commandHandler.setBotReadyAt(() => botReadyAt);
let statsCounter;
const llamaResponder = new LlamaResponder({ auditLogger });

const MAX_INIT_ATTEMPTS = 10;
const WATCHDOG_INTERVAL_MS = Number(process.env.WATCHDOG_INTERVAL_MS) || 3 * 60_000;
const DESTROY_TIMEOUT_MS = Number(process.env.CLIENT_DESTROY_TIMEOUT_MS) || 30_000;
const READY_TIMEOUT_MS = Number(process.env.CLIENT_READY_TIMEOUT_MS) || 10 * 60_000;
let watchdogTimer = null;
let reconnectPromise = null;
// `initialize()` resolver não garante `ready`: o evento só sai do callback de
// sync da página, e se esse callback falhar ninguém tenta de novo. Estes três
// marcam a espera para o timeout de ready (ver reconnectIfReadyOverdue).
let clientStarting = false;
let waitingReadySince = null;
let readyTimer = null;
// QR na tela / sessão encerrada: a espera é por um humano, não um travamento.
let awaitingAuth = false;
// Os QRs se renovam a cada ~20 s; só o primeiro de cada rodada vira evento.
let qrEventLogged = false;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// `client.destroy()` chama browser.close(), que trava para sempre quando o
// Chromium não responde — e é justamente aí que a reconexão é acionada. Sem o
// timeout + SIGKILL abaixo, cada reconexão deixava um Chromium vivo queimando CPU
// até o fim dos tempos.
async function destroyClient() {
    try {
        await Promise.race([
            client.destroy(),
            sleep(DESTROY_TIMEOUT_MS).then(() => {
                throw new Error(`destroy não respondeu em ${DESTROY_TIMEOUT_MS}ms`);
            })
        ]);
    } catch (err) {
        console.warn('⚠️ Falha ao encerrar o cliente:', err?.message || err);
    }

    killBrowserProcess();
}

function killBrowserProcess() {
    let proc;
    try {
        proc = client.pupBrowser?.process?.();
    } catch (_) {
        proc = null;
    }
    if (!proc || proc.killed || proc.exitCode !== null) return;

    console.warn(`🔪 Chromium (pid ${proc.pid}) sobreviveu ao destroy — matando.`);
    try {
        proc.kill('SIGKILL');
    } catch (err) {
        console.warn('⚠️ Não consegui matar o Chromium:', err?.message || err);
    }
}

// Laço em vez de setTimeout recursivo: cada tentativa fracassada pode ter deixado
// um browser meio aberto, então destruímos antes de tentar de novo.
async function startClientWithRetry() {
    clientStarting = true;
    try {
        return await initializeWithRetry();
    } finally {
        clientStarting = false;
        // Vale também quando as tentativas se esgotam: o timeout de ready vira
        // uma nova rodada de tentativas em vez de "intervenção manual".
        armReadyTimeout();
    }
}

async function initializeWithRetry() {
    for (let attempt = 1; attempt <= MAX_INIT_ATTEMPTS; attempt++) {
        try {
            await client.initialize();
            return true;
        } catch (err) {
            const delayMs = Math.min(30000, 2000 * attempt);
            console.error(
                `❌ Falha ao inicializar o WhatsApp Web (tentativa ${attempt}/${MAX_INIT_ATTEMPTS}).`,
                err?.message || err
            );
            await destroyClient();
            if (attempt === MAX_INIT_ATTEMPTS) break;
            console.error(`🔁 Tentando novamente em ${Math.round(delayMs / 1000)}s...`);
            await sleep(delayMs);
        }
    }

    console.error(`❌ ${MAX_INIT_ATTEMPTS} tentativas esgotadas. Intervenção manual necessária.`);
    errorLogger.logError(new Error(`${MAX_INIT_ATTEMPTS} tentativas esgotadas ao inicializar o WhatsApp Web`), {
        process: 'bot',
        context: 'startClientWithRetry.exhausted'
    });
    botStatus.update({ state: 'disconnected' });
    botStatus.event('init_exhausted', `${MAX_INIT_ATTEMPTS} tentativas esgotadas`);
    return false;
}

// O watchdog e o evento 'disconnected' podem disparar juntos. Sem esta trava,
// duas reconexões simultâneas abriam dois Chromium.
// `source` só alimenta o histórico de conexão do painel.
function triggerClientReconnect(source = 'desconhecida') {
    if (reconnectPromise) {
        console.log('⏳ Reconexão já em andamento — ignorando pedido duplicado.');
        return reconnectPromise;
    }

    qrEventLogged = false;
    botStatus.update({ state: 'reconnecting', reconnects: (botStatus.row.reconnects || 0) + 1 });
    botStatus.event('reconnecting', `origem: ${source}`);
    reconnectPromise = (async () => {
        isClientReady = false;
        await destroyClient();
        return startClientWithRetry();
    })().finally(() => {
        reconnectPromise = null;
    });

    return reconnectPromise;
}

function armReadyTimeout() {
    clearTimeout(readyTimer);
    readyTimer = null;
    // O `ready` pode chegar antes de `initialize()` resolver.
    if (isClientReady) return;
    waitingReadySince = Date.now();
    readyTimer = setTimeout(() => {
        reconnectIfReadyOverdue('timer').catch((err) =>
            console.error('Timeout de ready: erro inesperado:', err?.message || err)
        );
    }, READY_TIMEOUT_MS);
    readyTimer.unref?.();
}

// Em 04/12/2026 a reconexão por mídia travada subiu um Chromium saudável
// (CONNECTED, sincronizado), mas o callback de sync da lib falhou antes de
// plugar os listeners e de emitir `ready`. Sem isto o bot ficou horas surdo:
// `initialize()` já tinha resolvido e o watchdog ignora cliente não-pronto.
async function reconnectIfReadyOverdue(source) {
    if (isClientReady || awaitingAuth || clientStarting || reconnectPromise || !waitingReadySince) return;
    const waitedMs = Date.now() - waitingReadySince;
    if (waitedMs < READY_TIMEOUT_MS - 1000) return;

    const minutes = Math.round(waitedMs / 60_000);
    console.warn(`⚠️ WhatsApp Web sem 'ready' há ${minutes} min (${source}). Reconectando...`);
    errorLogger.logError(
        new Error(`Cliente sem evento ready há ${minutes} min depois do initialize (detectado por: ${source})`),
        { process: 'bot', context: 'client.ready_timeout' }
    );
    waitingReadySince = null;
    botStatus.event('ready_timeout', `sem ready há ${minutes} min (${source})`);
    await triggerClientReconnect('ready_timeout');
}

async function checkClientHealth() {
    if (!isClientReady) {
        await reconnectIfReadyOverdue('watchdog');
        return;
    }
    try {
        const state = await Promise.race([
            client.getState(),
            new Promise((_, reject) =>
                setTimeout(() => reject(new Error('watchdog-timeout')), 30_000)
            )
        ]);
        botStatus.update({ waState: state || null });
        if (state !== 'CONNECTED') {
            console.warn(`⚠️ Watchdog: estado "${state}" inesperado. Reconectando...`);
            await triggerClientReconnect(`watchdog: estado ${state}`);
        }
    } catch (err) {
        console.warn('⚠️ Watchdog: cliente sem resposta —', err.message, '— Reconectando...');
        await triggerClientReconnect(`watchdog: ${err.message}`);
    }
}

function startWatchdog() {
    if (watchdogTimer) return;
    watchdogTimer = setInterval(() => {
        checkClientHealth().catch((err) =>
            console.error('Watchdog: erro inesperado:', err?.message || err)
        );
    }, WATCHDOG_INTERVAL_MS);
    watchdogTimer.unref?.();
}




// Função para carregar o modelo de forma assíncrona antes de tudo
async function init() {
    try {
        await connectDatabase();
    } catch (e) {
        // `connectDatabase` já imprime uma mensagem amigável em produção.
        // Aqui evitamos printar o objeto inteiro (que vira um stack enorme).
        const msg = (e && typeof e === 'object' && 'message' in e) ? e.message : String(e);
        console.error(`❌ ${msg}`);
        // Sem banco o próprio errorLogger não teria onde escrever — melhor esforço, não bloqueia.
        errorLogger.logError(e, { process: 'bot', context: 'init.connectDatabase' });
        // Mesmo sem banco, não inicializamos o bot, pois ele depende fortemente do Prisma.
        return;
    }

    statsCounter = new StatsCounter({
        flushIntervalMs: Number(process.env.STATS_FLUSH_INTERVAL_MS) || undefined,
        maxBuffer: Number(process.env.STATS_MAX_BUFFER) || undefined
    });

    await forcaGame.loadActiveGames();
    await xadrezGame.loadActiveGames();
    await letrecoGame.loadActiveGames();
    await pokemonGame.loadActiveGames();
    await blockedCommands.load();

    mediaIngest = new MediaIngest({
        auditLogger,
        blockedCommands,
        evidenceDir: process.env.NSFW_EVIDENCE_DIR,
        inlineAnalyzer: analysisMode === 'inline' ? await loadInlineAnalyzer() : null
    });

    if (analysisMode === 'inline') {
        console.warn('⚠️ IMAGE_ANALYSIS_MODE=inline: analisando dentro do processo do bot.');
    } else {
        verdictDispatcher = new VerdictDispatcher({ client, auditLogger, mediaIngest });
        console.log('🖼️ Análise de imagens delegada ao worker (fila no banco).');
    }

    botStatus.update({ state: 'starting', startedAt: new Date() });
    botStatus.event('boot', `pid ${process.pid}`);
    botStatus.pruneEvents();
    botStatus.onCommand('reconnect', async () => {
        const ok = await triggerClientReconnect('painel');
        return ok === false ? 'reconexão falhou (tentativas esgotadas)' : 'reconexão concluída';
    });
    botStatus.start({ pollCommands: true });

    // Antes do primeiro `ready`, para cobrir também um boot que nunca fica pronto.
    startWatchdog();
    await startClientWithRetry();
}

// Só usado no modo inline. Em `queue` o bot nunca carrega tfjs-node — é o que
// mantém o event loop livre para o Puppeteer.
async function loadInlineAnalyzer() {
    try {
        const nsfw = require('nsfwjs');
        const ImageAnalyzer = require('./services/ImageAnalyzer');
        const VisionClient = require('./services/analyzer/VisionClient');
        const model = await nsfw.load('file://./models/inception_v3/', {
            type: 'inception_v3',
            size: 299
        });
        console.log('✅ Modelo de IA carregado e pronto!');
        return new ImageAnalyzer(model, { inputSize: 299, visionClient: new VisionClient() });
    } catch (e) {
        // Sem modelo o bot segue funcionando, só sem moderação de imagem.
        console.error('❌ Erro ao carregar o modelo de IA:', e);
        return null;
    }
}

const client = new Client({
    authStrategy: new LocalAuth(),
    webVersion,
    webVersionCache: {
        type: 'local',
        path: './.wwebjs_cache',
        strict: false
    },
    puppeteer: {
        protocolTimeout: puppeteerProtocolTimeoutMs,
        args: [
        '--no-sandbox',
        '--disable-setuid-sandbox',
        '--disable-dev-shm-usage',
        '--no-zygote',
        '--disable-gpu'
    ],
        headless: true
    }
});
// O sendSeen do WhatsApp Web atual trava o envio de texto e imagem. Message.reply
// e chat.sendMessage passam por client.sendMessage, então este wrapper cobre tudo.
const originalSendMessage = client.sendMessage.bind(client);
client.sendMessage = (chatId, content, options) => {
    const sending = originalSendMessage(chatId, content, { ...(options || {}), sendSeen: false });
    const hasMedia = content instanceof MessageMedia || options?.media instanceof MessageMedia;
    return hasMedia ? withMediaTimeout(sending, 'send') : sending;
};

// Três timeouts de mídia seguidos: o pipeline de mídia do WhatsApp Web travou
// (texto segue funcionando, getState() segue CONNECTED). Só recriar o Chromium
// resolve — o mesmo que o restart manual fazia.
onMediaStall(async ({ label, threshold, timeoutMs }) => {
    if (!isClientReady) return;
    const diagnostics = await collectMediaStallDiagnostics();
    console.warn(`⚠️ Mídia travada (${threshold} timeouts seguidos). Reconectando...`, diagnostics);
    errorLogger.logError(
        new Error(`Pipeline de mídia travado: ${threshold} timeouts de ${timeoutMs}ms (último: ${label}) | ${JSON.stringify(diagnostics)}`),
        { process: 'bot', context: 'media.stalled' }
    );
    botStatus.event('media_stalled', `${threshold} timeouts de ${timeoutMs}ms (último: ${label})`);
    await triggerClientReconnect('mídia travada');
});

// Retrato da página no momento do travamento, para achar a causa depois no
// painel de erros. Melhor esforço: a página pode nem responder.
async function collectMediaStallDiagnostics() {
    const base = {
        uptimeMin: botReadyAt ? Math.round((Date.now() - botReadyAt) / 60_000) : null
    };
    try {
        const page = await Promise.race([
            client.pupPage.evaluate(() => {
                const safe = (fn) => { try { return fn(); } catch (e) { return `erro: ${e.message}`; } };
                return {
                    onLine: navigator.onLine,
                    visibility: document.visibilityState,
                    wwebVersion: safe(() => window.Debug.VERSION),
                    socketState: safe(() => window.require('WAWebSocketModel').Socket.state),
                    socketStream: safe(() => window.require('WAWebSocketModel').Socket.stream),
                    heapMB: safe(() => Math.round(performance.memory.usedJSHeapSize / 1e6))
                };
            }),
            sleep(10_000).then(() => ({ page: 'sem resposta em 10s' }))
        ]);
        return { ...base, ...page };
    } catch (err) {
        return { ...base, page: `erro: ${err?.message || err}` };
    }
}

commandHandler.setClient(client);
forcaGame.setClient(client);
xadrezGame.setClient(client);
letrecoGame.setClient(client);
pokemonGame.setClient(client);
versionAnnouncer.setClient(client);
ageService.setClient(client);

// O WhatsApp Web é um PWA: com sessão existente, o service worker serve a
// página do próprio cache e a versão fixada em `webVersion` é ignorada.
// O bypass abaixo força a requisição de rede, permitindo que a lib
// intercepte e sirva o HTML fixado do .wwebjs_cache.
const origInitWebVersionCache = client.initWebVersionCache.bind(client);
client.initWebVersionCache = async () => {
    try {
        const cdp = await client.pupPage.createCDPSession();
        await cdp.send('Network.setBypassServiceWorker', { bypass: true });
    } catch (err) {
        console.warn('⚠️ Falha ao ativar bypass do service worker:', err?.message || err);
    }
    return origInitWebVersionCache();
};

startIngestServer();

client.on('qr', (qr) => {
    awaitingAuth = true;
    qrcode.generate(qr, {small: true});
    // O painel (?route=connection) desenha o QR a partir daqui.
    botStatus.update({ state: 'qr', qr, qrAt: new Date() });
    if (!qrEventLogged) {
        qrEventLogged = true;
        botStatus.event('qr', 'aguardando pareamento');
    }
});

client.on('authenticated', () => {
    qrEventLogged = false;
    botStatus.update({ state: 'authenticated', qr: null, qrAt: null });
    botStatus.event('authenticated');
});

client.on('ready',  async() => {
    isClientReady = true;
    botReadyAt = Date.now();
    awaitingAuth = false;
    waitingReadySince = null;
    clearTimeout(readyTimer);
    readyTimer = null;
    console.log('🚀 Monitor de grupos ATIVADO!');
    botStatus.update({ state: 'ready', readyAt: new Date(), qr: null, qrAt: null, waState: 'CONNECTED' });
    botStatus.event('ready');
    try {
        const wwebVersion = await client.getWWebVersion();
        console.log('📱 Versão do WhatsApp Web carregada:', wwebVersion);
        botStatus.update({ wwebVersion });
    } catch (_) {}
    startWatchdog();
    verdictDispatcher?.start();
    ageService.start({ isReady: () => isClientReady });
    if (isDev && devGroupId) {
        console.log(`🔧 Modo desenvolvimento: apenas o grupo ${devGroupId} será processado.`);
    }
    // O aviso de versão não depende do BOOT_NUMBER: dispara antes, para que um
    // .env incompleto ou um getNumberId travado não o segure.
    versionAnnouncer.announcePending({ isDev, devGroupId }).catch((err) => {
        console.error('Erro ao processar aviso de versão pendente:', err.message);
    });

    const myNumber = (process.env.BOOT_NUMBER || '').trim();
    if (!myNumber) {
        console.warn('⚠️ BOOT_NUMBER não definido. Ignorando setBotId.');
        return;
    }
    // Retry com delay: o evento 'ready' pode disparar antes do layer de comms
    // interno do WhatsApp Web (startComms) estar pronto, causando sendIq errors.
    const numberId = await (async () => {
        for (let attempt = 1; attempt <= 3; attempt++) {
            await new Promise(r => setTimeout(r, 3000));
            try {
                return await client.getNumberId(myNumber);
            } catch (err) {
                console.warn(`⚠️ getNumberId falhou (tentativa ${attempt}/3):`, err.message);
            }
        }
        return null;
    })();
    if (numberId?._serialized) {
        llamaResponder.setBotId(numberId._serialized);
    } else {
        console.warn('⚠️ Não foi possível resolver o BOOT_NUMBER com getNumberId.');
    }
});

client.on('disconnected', async (reason) => {
    console.warn(`⚠️ WhatsApp desconectado. Motivo: ${reason}`);
    isClientReady = false;
    botStatus.update({
        state: reason === 'LOGOUT' ? 'logout' : 'disconnected',
        lastDisconnectAt: new Date(),
        lastDisconnectReason: String(reason).slice(0, 191)
    });
    botStatus.event('disconnected', `motivo: ${reason}`);
    if (reason === 'LOGOUT') {
        awaitingAuth = true;
        console.error('🔒 Sessão encerrada pelo WhatsApp (LOGOUT). Escaneie o QR novamente.');
        errorLogger.logError(new Error('Sessão encerrada pelo WhatsApp (LOGOUT)'), {
            process: 'bot',
            context: 'client.disconnected.logout'
        });
        return;
    }
    console.log('🔁 Reconectando em 10s...');
    setTimeout(() => triggerClientReconnect(`disconnected: ${reason}`), 10_000);
});

client.on('auth_failure', (message) => {
    console.error(`❌ Falha de autenticação: ${message}. Escaneie o QR novamente.`);
    errorLogger.logError(new Error(message), { process: 'bot', context: 'client.auth_failure' });
    isClientReady = false;
    awaitingAuth = true;
    botStatus.update({ state: 'logout', qr: null, qrAt: null });
    botStatus.event('auth_failure', message);
});

client.on('change_state', (state) => {
    console.log(`📶 Estado: ${state}`);
    botStatus.update({ waState: state || null });
    if (state !== 'CONNECTED') botStatus.event('change_state', state);
});

client.on('message', async (msg) => {
    if (typeof msg.from === 'string' && msg.from.endsWith('@newsletter')) {
        return; // Ignora mensagens de canais para evitar bug no ChatFactory
    }
    botStatus.touchMessage();



    let chat;
    try {
        chat = await msg.getChat();
    } catch (e) {
        console.error(
            'Erro ao obter chat da mensagem:',
            e?.message || e,
            '| from:', msg.from,
            '| author:', msg.author || '-',
            '| type:', msg.type,
            '| body:', String(msg.body || '').slice(0, 40)
        );
        return;
    }

    if (!chat?.isGroup) return;

    const chatId = chat?.id?._serialized || chat?.id?.user || '';
    // Em desenvolvimento: processar apenas o grupo definido em DEV_GROUP_ID
    if (isDev && devGroupId) {
        if (chatId !== devGroupId) return;
    } else{
        if (chatId === devGroupId) return;
    }
    const body = String(msg.body || '');
    const isCommand = body.trim().startsWith('/');
    const authorId = getSenderId(msg);
    // getFromNumber resolve @lid -> telefone e grava msg._authorPhone, que o
    // resto do pipeline (MediaIngest, LlamaResponder) reaproveita.
    let authorPhone = null;
    try {
        authorPhone = await commandHandler.getFromNumber(msg);
    } catch (e) {
        authorPhone = null;
    }
    statsCounter?.trackMessage({
        chatId,
        authorId,
        phone: authorPhone,
        isCommand
    });

    // await messageFilter.handle(msg, chat);
    await mediaIngest?.handle(msg, chat);
    await commandHandler.handle(msg, chat);
    if (!isCommand) {
        await forcaGame.handleMessage(msg, chat);
        await xadrezGame.handleMessage(msg, chat);
        await letrecoGame.handleMessage(msg, chat);
        await pokemonGame.handleMessage(msg, chat);
    }
    await llamaResponder.handleMessage(msg, chat);
});

client.on('group_join', async (notification) => {
    let chat;
    try {
        chat = await notification.getChat();
    } catch (e) {
        console.error('Erro ao obter chat do group_join:', e);
        return;
    }

    if (!chat?.isGroup) return;

    const chatId = chat?.id?._serialized || chat?.id?.user || '';

    // Em desenvolvimento: processar apenas o grupo definido em DEV_GROUP_ID
    if (isDev && devGroupId) {
        if (chatId !== devGroupId) return;
    } else  {
        if (chatId === devGroupId) return;
    }

    await handleGroupJoin(notification, chat, { auditLogger });
});

function respondAsClosedPort(res) {
    return res.status(404).type('text/plain').send('');
}

function isValidIngestPayload(payload) {
    if (!payload || Array.isArray(payload) || typeof payload !== 'object') return false;
    const keys = Object.keys(payload);
    if (keys.length !== 2 || !keys.includes('message') || !keys.includes('key')) return false;
    if (typeof payload.message !== 'string' || !payload.message.trim()) return false;
    if (typeof payload.key !== 'string') return false;
    return true;
}

function startIngestServer() {
    const app = express();
    app.disable('x-powered-by');
    app.use(express.json({ strict: true, limit: '8kb', type: 'application/json' }));

    app.post('/', async (req, res) => {
        if (!ingestKey || !ingestGroupId) {
            return respondAsClosedPort(res);
        }

        if (!isValidIngestPayload(req.body) || req.body.key !== ingestKey) {
            return respondAsClosedPort(res);
        }

        if (!isClientReady) {
            return res.status(503).json({ error: 'client_not_ready' });
        }

        try {

            msg= "Esta é uma mensagem teste enviada pela API: " + req.body.message.trim();
            await client.sendMessage(ingestGroupId, msg);
            return res.status(202).json({ ok: true });
        } catch (e) {
            console.error('Erro ao enviar mensagem da API HTTP:', e);
            return res.status(500).json({ error: 'send_failed' });
        }
    });

    app.use((err, req, res, next) => {
        return respondAsClosedPort(res);
    });

    app.use((req, res) => {
        return respondAsClosedPort(res);
    });

    app.listen(ingestPort, () => {
        console.log(`🌐 API HTTP ativa na porta ${ingestPort}`);
    });
}

// Sem isto, um `pm2 restart` mata o Node e o Chromium fica órfão, segurando CPU
// e memória até alguém reparar.
let shuttingDown = false;
for (const signal of ['SIGINT', 'SIGTERM']) {
    process.on(signal, async () => {
        if (shuttingDown) return;
        shuttingDown = true;
        console.log(`\n👋 ${signal} recebido, encerrando o bot...`);
        verdictDispatcher?.stop();
        ageService.stop();
        botStatus.stop();
        await Promise.race([botStatus.update({ state: 'stopped', qr: null, qrAt: null }), sleep(2000)]);
        await destroyClient();
        process.exit(0);
    });
}
process.on('exit', () => killBrowserProcess());

// Rede de segurança: sem isto, um erro fora de qualquer try/catch derrubava o
// processo sem deixar rastro além do stderr cru do pm2. O estado pode estar
// corrompido depois de um desses, então persistimos e saímos — o pm2 reinicia
// (autorestart em ecosystem.config.js).
process.on('uncaughtException', (err) => {
    console.error('❌ uncaughtException:', err);
    errorLogger.logError(err, { process: 'bot', context: 'uncaughtException' })
        .finally(() => process.exit(1));
});
process.on('unhandledRejection', (reason) => {
    const err = reason instanceof Error ? reason : new Error(String(reason));
    console.error('❌ unhandledRejection:', err);
    errorLogger.logError(err, { process: 'bot', context: 'unhandledRejection' })
        .finally(() => process.exit(1));
});

init(); // Inicia o carregamento da IA e depois o bot
