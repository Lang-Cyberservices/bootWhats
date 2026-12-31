const { getSenderId } = require('./messageUtils');
const { siglaToFlagEmoji, extractSiglaFromFlagEmoji } = require('./countryUtils');
const { KNOWN_COMMANDS, resolveCommandName, normalizeCommandText } = require('./commandRegistry');
const sharp = require('sharp');
const { MessageMedia } = require('whatsapp-web.js');
const { prisma } = require('./database');
const FolhasSync = require('./FolhasSync');
const MediaDownloader = require('./MediaDownloader');
const megaSena = require('./megaSena');
const { buildSoundSticker, uploadStickerAudio, decryptStickerAudio, probeSummary } = require('./soundSticker');
const { saveEvidence } = require('./mediaUtils');
const { withMediaTimeout } = require('./mediaHealth');
const os = require('node:os');
const path = require('node:path');
const fs = require('node:fs/promises');
const { setTimeout: sleep } = require('node:timers/promises');

// Controle simples de flood por usuário (em memória)
const COMMAND_WINDOW_MS = 2 * 60_000;
const COTACAO_COOLDOWN_MS = 3 * 60 * 1000;
const DEFAULT_MAX_COMMANDS_PER_MINUTE = 3;
const MAX_COMMANDS_PER_MINUTE = (() => {
    const raw = process.env.MAX_COMMANDS_PER_MINUTE;
    const n = raw ? Number(raw) : NaN;
    return Number.isFinite(n) && n > 0 ? n : DEFAULT_MAX_COMMANDS_PER_MINUTE;
})();
const commandHistoryByUser = new Map(); // key: authorId, value: number[]
// Números fora do limite diário do /dio, em dígitos. Celular BR de 13 dígitos
// entra também sem o nono dígito: o WhatsApp ainda reporta contas antigas assim.
const DIO_UNLIMITED_NUMBERS = (() => {
    const numbers = new Set();
    for (const raw of String(process.env.DIO_UNLIMITED_NUMBERS || '').split(',')) {
        const digits = raw.replace(/\D/g, '');
        if (!digits) continue;
        numbers.add(digits);
        if (digits.length === 13 && digits.startsWith('55') && digits[4] === '9') {
            numbers.add(digits.slice(0, 4) + digits.slice(5));
        }
    }
    return numbers;
})();
// Ranking do /livros desligado: o publishnews.com.br passou a responder 403 (desafio da
// Cloudflare). Religar quando fetchWeeklyBooksFromPublishNews apontar para outra fonte.
const BOOKS_RANKING_ENABLED = false;
const NEWS_COOLDOWN_MS = 14 * 60_000;
const lastNewsRequestByUser = new Map(); // key: authorId, value: timestamp
let lastCotacaoRequestAt = 0;

const COTACAO_LABEL_BY_CODE = {
    USD: 'Dollar',
    CAD: 'Dollar Canadense',
    JPY: 'Yen',
    EUR: 'Euro',
    GBP: 'Libra',
    CNY: 'Yuan (Renminbi)',
    BTC: 'Bitcoin'
};

const COTACAO_EMOJI_BY_CODE = {
    USD: '🇺🇸',
    CAD: '🇨🇦',
    JPY: '🇯🇵',
    EUR: '🇪🇺',
    GBP: '🇬🇧',
    CNY: '🇨🇳',
    BTC: '💾'
};

const COTACAO_ALIASES = {
    dollar: 'USD',
    'dollar canadense': 'CAD',
    yen: 'JPY',
    euro: 'EUR',
    libra: 'GBP',
    yuan: 'CNY',
    renminbi: 'CNY',
    bitcoin: 'BTC'
};

const COTACAO_ALL_CODES = ['USD', 'CAD', 'JPY', 'EUR', 'GBP', 'CNY', 'BTC'];
const HOROSCOPE_SIGN_MAP = {
    aries: { slug: 'aries', label: 'Áries', emoji: '♈' },
    touro: { slug: 'touro', label: 'Touro', emoji: '♉' },
    gemeos: { slug: 'gemeos', label: 'Gêmeos', emoji: '♊' },
    cancer: { slug: 'cancer', label: 'Câncer', emoji: '♋' },
    leao: { slug: 'leao', label: 'Leão', emoji: '♌' },
    virgem: { slug: 'virgem', label: 'Virgem', emoji: '♍' },
    libra: { slug: 'libra', label: 'Libra', emoji: '♎' },
    escorpiao: { slug: 'escorpiao', label: 'Escorpião', emoji: '♏' },
    sagitario: { slug: 'sagitario', label: 'Sagitário', emoji: '♐' },
    capricornio: { slug: 'capricornio', label: 'Capricórnio', emoji: '♑' },
    aquario: { slug: 'aquario', label: 'Aquário', emoji: '♒' },
    peixes: { slug: 'peixes', label: 'Peixes', emoji: '♓' }
};

function isRateLimited(authorId) {
    if (!authorId) return false;

    const now = Date.now();
    const windowStart = now - COMMAND_WINDOW_MS;

    const history = commandHistoryByUser.get(authorId) || [];
    const recent = history.filter((ts) => ts >= windowStart);
    recent.push(now);
    commandHistoryByUser.set(authorId, recent);

    return recent.length > MAX_COMMANDS_PER_MINUTE;
}

class CommandHandler {
    constructor(auditLogger, oracleService, diceRoller = null, forcaGame = null, blockedCommands = null, xadrezGame = null, letrecoGame = null, errorLogger = null, dioService = null, pokemonGame = null, ageService = null) {
        this.auditLogger = auditLogger;
        this.errorLogger = errorLogger;
        this.oracleService = oracleService;
        this.diceRoller = diceRoller;
        this.forcaGame = forcaGame;
        this.blockedCommands = blockedCommands;
        this.xadrezGame = xadrezGame;
        this.letrecoGame = letrecoGame;
        this.pokemonGame = pokemonGame;
        this.dioService = dioService;
        this.ageService = ageService;
        this.client = null;
        this.getBotReadyAt = null;
        this.userIdsCache = new Map();
    }

    setClient(client) {
        this.client = client;
    }

    setBotReadyAt(fn) {
        this.getBotReadyAt = fn;
    }

    isProtocolTimeoutError(err) {
        const message = String(err?.message || err || '');
        return err?.name === 'ProtocolError' && message.includes('timed out');
    }

    decodeMediaBuffer(media) {
        const rawData = typeof media?.data === 'string' ? media.data.trim() : '';
        if (!rawData) return null;

        try {
            const buffer = Buffer.from(rawData, 'base64');
            return buffer.length ? buffer : null;
        } catch (_) {
            return null;
        }
    }

    isUnsupportedImageError(err) {
        const message = String(err?.message || err || '').toLowerCase();
        return message.includes('unsupported image format');
    }

    async safeReply(msg, text) {
        try {
            await msg.reply(text);
            return true;
        } catch (replyErr) {
            console.error('Falha ao enviar resposta de fallback:', replyErr);
            return false;
        }
    }

    serializeWhatsAppId(value) {
        if (!value) return null;
        if (typeof value === 'string') return value;
        if (typeof value === 'object') {
            if (typeof value._serialized === 'string') return value._serialized;
            if (typeof value.id === 'string') return value.id;
            if (typeof value.user === 'string' && typeof value.server === 'string') {
                return `${value.user}@${value.server}`;
            }
        }
        return null;
    }

    // contact.number de um contato @lid traz os digitos do LID, nao o telefone
    // (desde a versao do WA Web de jul/2026), entao so vale para @c.us.
    contactPhoneDigits(contact) {
        if (!contact || contact?.id?.server === 'lid') return '';
        return String(contact.number || '').replace(/\D/g, '');
    }

    // Resolve um ID (@c.us ou @lid) para as duas identidades do usuario.
    // Grupos migrados para LID listam participantes como NNNN@lid, entao
    // comparar so o telefone deixou de funcionar.
    async resolveUserIds(userId) {
        const serialized = this.serializeWhatsAppId(userId);
        if (!serialized) return null;

        if (this.userIdsCache.has(serialized)) {
            return this.userIdsCache.get(serialized);
        }

        try {
            if (this.client) {
                const [entry] = await this.client.getContactLidAndPhone([serialized]);
                if (entry?.lid || entry?.pn) {
                    const result = { lid: entry.lid || null, pn: entry.pn || null };
                    this.userIdsCache.set(serialized, result);
                    return result;
                }
            }
        } catch (err) {
            // Nao cacheia falha: pode ser transitoria (pagina ainda carregando).
            console.warn('Falha ao resolver LID/telefone de', serialized, '-', err?.message || err);
        }

        return null;
    }

    findParticipantIdByDigits(chat, digits) {
        if (!digits) return null;

        const participants = Array.isArray(chat?.participants) ? chat.participants : [];
        const normalize = (value) => String(value || '').replace(/\D/g, '');
        const found = participants.find((participant) => {
            const participantId = this.serializeWhatsAppId(participant?.id) || participant?.id?.user || '';
            const normalized = normalize(participantId);
            return normalized === digits || normalized.endsWith(digits);
        });

        return this.serializeWhatsAppId(found?.id);
    }

    async findParticipantIdByDigitsLidAware(chat, idOrDigits) {
        const raw = String(idOrDigits || '');
        const digits = raw.replace(/\D/g, '');
        if (!digits) return null;

        const direct = this.findParticipantIdByDigits(chat, digits);
        if (direct) return direct;

        // Os digitos podem ser um telefone enquanto o grupo lista LIDs (ou vice-versa).
        const lookupId = raw.includes('@') ? raw : `${digits}@c.us`;
        const ids = await this.resolveUserIds(lookupId);
        for (const candidate of [ids?.lid, ids?.pn]) {
            const candidateDigits = String(candidate || '').replace(/\D/g, '');
            if (!candidateDigits || candidateDigits === digits) continue;
            const found = this.findParticipantIdByDigits(chat, candidateDigits);
            if (found) return found;
        }

        return null;
    }

    async handle(msg, chat) {
        const body = msg.body || '';
        if (!body.startsWith('/')) return;

        const [rawCommand, ...args] = body.trim().split(/\s+/);
        const command = String(rawCommand || '').toLowerCase();
        const diceCommandInfo = this.diceRoller?.extractExpression(body) || null;
        const canonicalCommand = diceCommandInfo?.isDiceCommand ? '/d' : command;
        const canonicalArgs = diceCommandInfo?.isDiceCommand
            ? [diceCommandInfo.expression].filter(Boolean)
            : args;

        const authorId = getSenderId(msg);
        const definition = resolveCommandName(canonicalCommand);
        const isKnown = KNOWN_COMMANDS.includes(canonicalCommand);
        // /fechar e /abrir sao isentos do flood: sao restritos a administradores e
        // fechar varios comandos seguidos estouraria a cota de 3 comandos por 2 minutos.
        // Rolagens de dados (/d, /2d6...) tambem: numa mesa se rola muito em sequencia,
        // e elas nem entram no historico, entao nao consomem a cota dos outros comandos.
        const isFloodExempt = definition?.protected || diceCommandInfo?.isDiceCommand;
        if (isKnown && !isFloodExempt && isRateLimited(authorId)) {
            await msg.reply('⏳ Espere um pouco antes de usar mais comandos para não floodar.');
            return;
        }

        const chatId = chat?.id?._serialized || chat?.id?.user || '';
        if (definition && !definition.protected && this.blockedCommands?.isBlocked(chatId, definition.name)) {
            await msg.reply('❌ Comando desativado.');
            return;
        }

        if (isKnown && command !== '/rank') {
            try {
                const authorPhone = await this.getFromNumber(msg);
                await prisma.commandLog.create({
                    data: {
                        command: canonicalCommand,
                        args: canonicalArgs?.length ? JSON.stringify(canonicalArgs) : null,
                        chatId: chat?.id?._serialized || null,
                        chatName: chat?.name || null,
                        authorId: authorId || null,
                        phone: authorPhone || null,
                        messageId: msg.id?._serialized || msg.id?.id || null
                    }
                });
            } catch (err) {
                console.warn('Falha ao registrar comando:', err?.message || err);
            }
        }

        if (command === '/ban') {
            return this.handleBan(msg, chat);
        }

        if (command === '/fechar' || command === '/abrir') {
            return this.handleToggleCommand(msg, chat, args, command === '/fechar');
        }

        if (command === '/adm') {
            return this.handleAdm(msg, chat);
        }

        if (command === '/oraculo' || command === '/oráculo') {
            return this.handleOraculo(msg, chat);
        }

        if (command === '/dio' || command === '/diogenes') {
            return this.handleDio(msg, chat, args);
        }

        if (diceCommandInfo?.isDiceCommand) {
            return this.handleDice(msg, diceCommandInfo.expression);
        }

        if (command === '/horoscopo' || command === '/horóscopo' || command === '/signo') {
            return this.handleHoroscopo(msg, chat, args);
        }

        if (command === '/status') {
            return this.handleStatus(msg);
        }

        if (command === '/sobre') {
            return this.handleSobre(msg, chat);
        }

        if (command === '/ajuda' || command === '/help') {
            return this.handleAjuda(msg, chat);
        }

        if (command === '/sticker') {
            return this.handleSticker(msg, chat);
        }

        if (command === '/stickerinfo') {
            return this.handleStickerInfo(msg, chatId);
        }

        if (command === '/piada') {
            // return await msg.reply('📚 Antes de buscar o riso do outro, decidi decifrar a anatomia da alegria; pois quem se aventura no palco sem conhecer a alma da comédia, corre o risco de encontrar apenas o silêncio do próprio eco.');

            return this.handlePiada(msg, chat);
        }

        if (command === '/video') {
            return this.handleMediaDownload(msg, chat, args, 'video');
        }

        if (command === '/musica' || command === '/música') {
            return this.handleMediaDownload(msg, chat, args, 'audio');
        }

        if (command === '/proibir') {
            return this.handleProibir(msg, chat);
        }

        if (command === '/rank' ) {
            return this.handleEstatisticas(msg, chat, args);
        }

        if (command === '/cotacao') {
            return this.handleCotacao(msg, args);
        }

        if (command === '/check') {
            return this.handleCheck(msg, chat, args);
        }

        if (command === '/definir') {
            return this.handleDefinir(msg, args);
        }

        if (command === '/noticias' || command === '/news') {
            return this.handleNoticiasCommand(msg, this.client);
        }

        if (command === '/books' || command === '/livros') {
            return this.handleBooks(msg);
        }

        if (command === '/pergunta' || command === '/bola8' || command === '/8ball') {
            return this.handlePergunta(msg, chat, args);
        }

        if (command === '/minhaidade' || command === '/minha-idade' || command === '/idade') {
            return this.handleMinhaIdade(msg, chat);
        }

        if (command === '/sorteio') {
            return this.handleSorteio(msg, chat);
        }

        if (command === '/sena' || command === '/mega' || command === '/megasena' || command === '/mega-sena') {
            return this.handleSena(msg, args);
        }

        if (command === '/filme') {
            return this.handleFilme(msg, chat, args);
        }

        if (command === '/forca') {
            return this.handleForca(msg, chat, args);
        }

        if (command === '/xadrez' || command === '/chess') {
            return this.handleXadrez(msg, chat, args);
        }

        if (command === '/letreco') {
            return this.handleLetreco(msg, chat, args);
        }

        if (command === '/pokemon' || command === '/pkm') {
            return this.handlePokemon(msg, chat, args);
        }

        if (command === '/pais') {
            return this.handlePais(msg, chat, args);
        }

        if (command === '/folhas') {
            return this.handleFolhas(msg, chat, args);
        }

        if (command === '/grupo') {
            return this.handleGrupo(msg, chat);
        }

        return await msg.reply('❌ Por que invocar um comando que nem o próprio bot reconhece? Use /ajuda e ilumine-se antes de tentar de novo.');
    }

    async handleDice(msg, expression) {
        if (!this.diceRoller) {
            await msg.reply('❌ O módulo de rolagem ainda não está disponível.');
            return;
        }

        try {
            const result = this.diceRoller.roll(expression);
            await msg.reply(result);
        } catch (err) {
            if (err?.name === 'DiceRollerError') {
                await msg.reply(err.message || '❌ Não consegui interpretar essa rolagem.');
                return;
            }
            console.error('Erro no /d:', err);
            await msg.reply('❌ Não consegui interpretar essa rolagem.');
        }
    }

    async handleCotacao(msg, args) {
        const hgKey = String(process.env.HG_KEY || '').trim();
        if (!hgKey) {
            console.error('HG_KEY não configurada no ambiente. Serviço /cotacao indisponível.');
            await msg.reply('❌ O serviço de cotação está fora do ar no momento.');
            return;
        }

        const rawParam = String(args?.join(' ') || '').trim().toLowerCase();
        const selectedCode = rawParam ? COTACAO_ALIASES[rawParam] : null;

        if (rawParam && !selectedCode) {
            await msg.reply(
                `❌ Parâmetro inválido para /cotacao.\n\nOpções disponíveis:\n- dollar\n- dollar canadense\n- yen\n- euro\n- libra\n- yuan ou renminbi\n- bitcoin`
            );
            return;
        }

        const now = Date.now();
        const nextAllowedAt = lastCotacaoRequestAt + COTACAO_COOLDOWN_MS;
        if (lastCotacaoRequestAt > 0 && now < nextAllowedAt) {
            const remainingMs = nextAllowedAt - now;
            const remainingSec = Math.ceil(remainingMs / 1000);
            const mm = String(Math.floor(remainingSec / 60)).padStart(2, '0');
            const ss = String(remainingSec % 60).padStart(2, '0');
            await msg.reply(`⏳ Esse comando foi usado recentemente. Espere ${mm}:${ss} para tentar de novo.`);
            return;
        }

        lastCotacaoRequestAt = now;

        try {
            const response = await fetch(`https://api.hgbrasil.com/finance?fields=currencies&key=${encodeURIComponent(hgKey)}`);
            if (!response.ok) {
                throw new Error(`HTTP ${response.status}`);
            }

            const payload = await response.json();
            if (!payload?.valid_key) {
                console.error('HG API retornou valid_key=false para /cotacao.');
                await msg.reply('❌ O serviço de cotação está fora do ar no momento.');
                return;
            }

            const currencies = payload?.results?.currencies;
            if (!currencies || typeof currencies !== 'object') {
                throw new Error('Resposta sem currencies');
            }

            const formatBuy = (value) => {
                const num = Number(value);
                if (!Number.isFinite(num)) return 'indisponível';
                return new Intl.NumberFormat('pt-BR', { style: 'currency', currency: 'BRL' }).format(num);
            };

            const formatVariation = (value) => {
                const num = Number(value);
                if (!Number.isFinite(num)) return 'n/d';
                return `${num > 0 ? '+' : ''}${num.toFixed(3)}%`;
            };

            const codes = selectedCode ? [selectedCode] : COTACAO_ALL_CODES;
            const lines = codes
                .filter((code) => currencies[code])
                .map((code) => {
                    const item = currencies[code];
                    const emoji = COTACAO_EMOJI_BY_CODE[code] || '💱';
                    return `- ${emoji} ${COTACAO_LABEL_BY_CODE[code]}: compra ${formatBuy(item?.buy)} (variação ${formatVariation(item?.variation)})`;
                });

            if (!lines.length) {
                await msg.reply('❌ Não consegui obter as cotações agora. Tente novamente em instantes.');
                return;
            }

            const title = selectedCode ? `💱 Cotação de ${COTACAO_LABEL_BY_CODE[selectedCode]}` : '💱 Cotações disponíveis';
            await msg.reply([title, '', ...lines].join('\n'));
        } catch (err) {
            console.error('Erro no /cotacao:', err?.message || err);
            await msg.reply('❌ O serviço de cotação está fora do ar no momento.');
        }
    }

    async resolveCheckTarget(msg, chat, args) {
        const mentionIds = Array.isArray(msg?.mentionedIds) ? msg.mentionedIds.filter(Boolean) : [];
        if (mentionIds.length > 0) {
            return String(mentionIds[0]);
        }

        const raw = String(args?.join(' ') || '');
        const digits = raw.replace(/\D/g, '');
        if (digits) {
            const participantId = await this.findParticipantIdByDigitsLidAware(chat, digits);
            if (participantId) {
                return participantId;
            }
        }

        if (msg?.hasQuotedMsg) {
            const quoted = await msg.getQuotedMessage();
            const quotedAuthorId = getSenderId(quoted);
            if (quotedAuthorId) {
                return quotedAuthorId;
            }
        }

        return null;
    }

    async resolveBanTarget(msg, chat, args) {
        const mentionIds = Array.isArray(msg?.mentionedIds) ? msg.mentionedIds.filter(Boolean) : [];
        if (mentionIds.length > 0) {
            const mentionedId = this.serializeWhatsAppId(mentionIds[0]);
            if (mentionedId) {
                return mentionedId;
            }
        }

        const raw = String(args?.join(' ') || '');
        const digits = raw.replace(/\D/g, '');
        if (digits) {
            const participantId = await this.findParticipantIdByDigitsLidAware(chat, digits);
            if (participantId) {
                return participantId;
            }
        }

        if (msg?.hasQuotedMsg) {
            const quoted = await msg.getQuotedMessage();
            const quotedAuthorId = this.serializeWhatsAppId(getSenderId(quoted));
            if (quotedAuthorId) {
                return quotedAuthorId;
            }
        }

        return null;
    }

    async handleCheck(msg, chat, args) {
        const chatId = chat?.id?._serialized || null;

        if (!(await this.isAdmin(msg, chat))) {
            await msg.reply('❌ Nem todos que sonham com poder estão prontos para exercê-lo. Apenas administradores podem usar este comando.');
            return;
        }

        if (!chatId) {
            await msg.reply('❌ Não consegui identificar o chat para consultar estatísticas.');
            return;
        }

        const targetAuthorId = await this.resolveCheckTarget(msg, chat, args);
        if (!targetAuthorId) {
            await msg.reply('❓ Use */check @usuario* para eu analisar as estatísticas do membro.');
            return;
        }

        // Os digitos de um alvo @lid nao sao telefone: busca o numero real.
        const targetIds = await this.resolveUserIds(targetAuthorId);
        const targetPhone = String(targetIds?.pn || '').replace(/\D/g, '')
            || (String(targetAuthorId).endsWith('@lid') ? '' : String(targetAuthorId).replace(/\D/g, ''));
        const now = new Date();
        const dayStart = new Date(now);
        dayStart.setHours(0, 0, 0, 0);
        const weekStart = new Date(now);
        const day = weekStart.getDay();
        const diff = day === 0 ? -6 : 1 - day;
        weekStart.setDate(weekStart.getDate() + diff);
        weekStart.setHours(0, 0, 0, 0);
        const monthStart = new Date(now);
        monthStart.setDate(1);
        monthStart.setHours(0, 0, 0, 0);

        const userWhere = targetPhone
            ? { OR: [{ authorId: targetAuthorId }, { phone: targetPhone }] }
            : { authorId: targetAuthorId };

        const [
            totalStats,
            dayBucket,
            weekBucket,
            monthBucket,
            imagesRemovedCount,
            commandsCount,
            topCommandGroup
        ] = await Promise.all([
            prisma.messageStats.findUnique({
                where: {
                    chatId_authorId: {
                        chatId,
                        authorId: targetAuthorId
                    }
                }
            }),
            prisma.messageStatsBucket?.findUnique({
                where: {
                    chatId_authorId_periodType_periodStart: {
                        chatId,
                        authorId: targetAuthorId,
                        periodType: 'day',
                        periodStart: dayStart
                    }
                }
            }),
            prisma.messageStatsBucket?.findUnique({
                where: {
                    chatId_authorId_periodType_periodStart: {
                        chatId,
                        authorId: targetAuthorId,
                        periodType: 'week',
                        periodStart: weekStart
                    }
                }
            }),
            prisma.messageStatsBucket?.findUnique({
                where: {
                    chatId_authorId_periodType_periodStart: {
                        chatId,
                        authorId: targetAuthorId,
                        periodType: 'month',
                        periodStart: monthStart
                    }
                }
            }),
            prisma.log.count({
                where: {
                    action: 'IMAGE_REMOVED',
                    chatId,
                    ...userWhere
                }
            }),
            prisma.commandLog.count({
                where: {
                    chatId,
                    ...userWhere
                }
            }),
            prisma.commandLog.groupBy({
                by: ['command'],
                where: {
                    chatId,
                    ...userWhere
                },
                _count: {
                    command: true
                },
                orderBy: {
                    _count: {
                        command: 'desc'
                    }
                },
                take: 1
            })
        ]);

        let mentionContact = null;
        if (this.client) {
            try {
                mentionContact = await this.client.getContactById(targetAuthorId);
            } catch (_) {}
        }
        const label = mentionContact?.number
            ? `@${mentionContact.number}`
            : targetPhone
                ? `@${targetPhone}`
                : `@${String(targetAuthorId).split('@')[0]}`;

        const topCommand = topCommandGroup?.[0]?.command || '(nenhum)';
        const topCommandCount = topCommandGroup?.[0]?._count?.command || 0;
        const lastMessageAt = totalStats?.updatedAt
            ? new Intl.DateTimeFormat('pt-BR', {
                dateStyle: 'short',
                timeStyle: 'medium'
            }).format(new Date(totalStats.updatedAt))
            : 'sem registro';

        const text = [
            `📊 *Check de usuário*`,
            '',
            `👤 ${label}`,
            '',
            `💬 *Mensagens*`,
            `- Hoje: ${dayBucket?.messagesCount || 0}`,
            `- Semana: ${weekBucket?.messagesCount || 0}`,
            `- Mês: ${monthBucket?.messagesCount || 0}`,
            `- Geral: ${totalStats?.messagesCount || 0}`,
            `- Última mensagem: ${lastMessageAt}`,
            '',
            `🖼️ *Imagens removidas:* ${imagesRemovedCount}`,
            `⚙️ *Comandos usados:* ${commandsCount}`,
            `🏆 *Comando mais usado:* ${topCommand} (${topCommandCount}x)`
        ].join('\n');

        if (mentionContact) {
            await chat.sendMessage(text, { mentions: [targetAuthorId] });
            return;
        }

        await msg.reply(text);
    }

    async handleBan(msg, chat) {
        const authorId = getSenderId(msg);
        const [, ...args] = String(msg.body || '').trim().split(/\s+/);

        if (!(await this.isAdmin(msg, chat))) {
            await msg.reply('❌ Nem todos que sonham com poder estão prontos para exercê-lo. Apenas administradores podem usar este comando.');
            return;
        }

        const userToBan = await this.resolveBanTarget(msg, chat, args);
        if (!userToBan) {
            await msg.reply('❓ Para purificar este antro da tolice, responde à mensagem do alvo ou usa */ban @usuario* para indicar quem deve sair.');
            return;
        }

        try {
            const serializedTarget = this.serializeWhatsAppId(userToBan);
            const targetDigits = String(serializedTarget || userToBan || '').replace(/\D/g, '');
            // Prioriza o id como consta na lista de participantes (o grupo pode
            // usar @lid enquanto o alvo chegou como @c.us, ou o contrario).
            const normalizedTargetId = (await this.findParticipantIdByDigitsLidAware(chat, serializedTarget || targetDigits)) || serializedTarget;
            if (!normalizedTargetId) {
                await msg.reply('❌ Não consegui identificar corretamente o participante para remover.');
                return;
            }

            const banStickerPath = path.join(__dirname, '..', 'storage', 'ban.webp');
            const stickerBuffer = await fs.readFile(banStickerPath);
            const stickerMedia = new MessageMedia('image/webp', stickerBuffer.toString('base64'), 'ban.webp');

            await chat.sendMessage(stickerMedia, {
                sendMediaAsSticker: true,
                stickerName: 'BootWhats',
                stickerAuthor: 'DevTeam'
            });

            // Da um respiro para o WhatsApp propagar a figurinha no grupo
            // antes da remocao do participante.
            await sleep(500);

            await chat.removeParticipants([normalizedTargetId]);
            const fromNumber = await this.getFromNumber(msg);
            await this.auditLogger?.log('BAN_EXECUTED', {
                chatId: chat?.id?._serialized,
                phone: fromNumber,
                authorId,
                targetId: normalizedTargetId,
                messageId: msg.id?._serialized || msg.id?.id,
                content: msg.body
            });
        } catch (err) {
            console.error(err);
            await msg.reply('❌ A lanterna falhou em encontrar o caminho da saída. O estorvo permanece entre nós, como uma mancha que não sai com água. Verificai se tendes o poder para tal ato ou se o destino decidiu que ainda deveis suportar a presença deste bípede sem penas.');
        }
    }

    // /fechar <comando> e /abrir <comando>: liga e desliga comandos por grupo.
    async handleToggleCommand(msg, chat, args, isClosing) {
        const verb = isClosing ? 'fechar' : 'abrir';

        if (!this.blockedCommands || this.blockedCommands.disabled) {
            await msg.reply('❌ O controle de comandos ainda não está disponível.');
            return;
        }

        if (!(await this.isAdmin(msg, chat))) {
            await msg.reply('❌ Nem todos que sonham com poder estão prontos para exercê-lo. Apenas administradores podem usar este comando.');
            return;
        }

        const chatId = chat?.id?._serialized || chat?.id?.user || '';
        const target = String(args?.[0] || '').trim();

        if (!target) {
            const blocked = this.blockedCommands.list(chatId);
            const header = blocked.length
                ? `🔒 Comandos fechados neste grupo: ${blocked.map((name) => `/${name}`).join(', ')}`
                : '✅ Nenhum comando fechado neste grupo.';
            await msg.reply(`${header}\n\nUse: /${verb} <comando>`);
            return;
        }

        const definition = resolveCommandName(target);
        if (!definition) {
            await msg.reply(`❌ Comando desconhecido: ${target}.`);
            return;
        }

        if (definition.protected) {
            await msg.reply(`❌ O comando /${definition.name} não pode ser fechado.`);
            return;
        }

        const otherAliases = definition.aliases.filter((alias) => alias !== `/${definition.name}`);
        const aliasNote = otherAliases.length ? ` (também: ${otherAliases.join(', ')})` : '';

        try {
            const changed = isClosing
                ? await this.blockedCommands.block(chatId, definition.name, {
                    blockedBy: getSenderId(msg),
                    blockedByPhone: await this.getFromNumber(msg)
                })
                : await this.blockedCommands.unblock(chatId, definition.name);

            if (!changed) {
                const state = isClosing ? 'fechado' : 'aberto';
                await msg.reply(`⚠️ O comando /${definition.name} já está ${state} neste grupo.`);
                return;
            }

            await msg.reply(isClosing
                ? `🔒 Comando /${definition.name} fechado neste grupo${aliasNote}.`
                : `🔓 Comando /${definition.name} reaberto neste grupo${aliasNote}.`);

            await this.auditLogger?.log(isClosing ? 'COMMAND_CLOSED' : 'COMMAND_OPENED', {
                chatId,
                phone: await this.getFromNumber(msg),
                authorId: getSenderId(msg),
                messageId: msg.id?._serialized || msg.id?.id,
                content: msg.body,
                details: { command: definition.name }
            });
        } catch (err) {
            console.error(`Erro ao ${verb} comando:`, err?.message || err);
            await msg.reply(`❌ Não consegui ${verb} o comando /${definition.name}. Tente novamente mais tarde.`);
        }
    }

    async handleAdm(msg, chat) {
      await msg.reply('❌ Comando desativado.');
      return;


        const participants = Array.isArray(chat?.participants) ? chat.participants : [];
        if (!participants.length) {
            await msg.reply('❌ Este comando so funciona em grupos onde eu consiga ver os participantes.');
            return;
        }

        const clientId = this.client?.info?.wid?._serialized || null;
        const adminIds = participants
            .filter((participant) => participant?.isAdmin || participant?.isSuperAdmin)
            .map((participant) => participant?.id?._serialized)
            .filter((id) => id && id !== clientId)
            .filter(Boolean);

        if (!adminIds.length) {
            await msg.reply('❌ Nao encontrei administradores neste grupo.');
            return;
        }

        const mentions = adminIds.map((id) => `@${String(id).split('@')[0]}`);
        const text = [
            '🚨 *ATENCAO* 🚨',
            '',
            'Administradores do grupo, sua presenca foi solicitada.',
            mentions.join(' ')
        ].join('\n');

        await msg.reply(text, undefined, { mentions: adminIds });
    }

    // Reune todas as identidades conhecidas do autor (telefone e LID),
    // normalizadas para digitos, ja que o autor pode chegar como @c.us ou @lid.
    async collectAuthorIdentities(msg) {
        const identities = new Set();
        const add = (value) => {
            const digits = String(value || '').replace(/\D/g, '');
            if (digits) identities.add(digits);
        };

        const senderId = getSenderId(msg);
        add(senderId);
        add(msg?.author);

        let contact = null;
        try {
            contact = await msg.getContact();
        } catch (err) {
            console.warn('Falha ao obter contato do autor:', err?.message || err);
        }
        add(contact?.id?._serialized);
        add(contact?.number);

        const ids = await this.resolveUserIds(senderId || contact?.id?._serialized);
        add(ids?.lid);
        add(ids?.pn);

        const phoneDigits = String(ids?.pn || '').replace(/\D/g, '') || this.contactPhoneDigits(contact);
        if (phoneDigits) {
            msg._authorPhone = phoneDigits;
        }

        return identities;
    }

    async isAdmin(msg, chat) {
        const identities = await this.collectAuthorIdentities(msg);
        if (!identities.size) return false;

        const participants = Array.isArray(chat?.participants) ? chat.participants : [];
        return participants.some((participant) => {
            if (!participant?.isAdmin && !participant?.isSuperAdmin) return false;
            const participantKey = String(participant?.id?._serialized || participant?.id?.user || '').replace(/\D/g, '');
            return participantKey && identities.has(participantKey);
        });
    }

    async getFromNumber(msg) {
        if (msg._authorPhone) {
            return msg._authorPhone;
        }

        const senderId = getSenderId(msg);
        const ids = await this.resolveUserIds(senderId);
        let phone = String(ids?.pn || '').replace(/\D/g, '');

        if (!phone) {
            try {
                phone = this.contactPhoneDigits(await msg.getContact());
            } catch (err) {
                console.warn('Falha ao obter contato do autor:', err?.message || err);
            }
        }

        if (phone) {
            msg._authorPhone = phone;
        }
        return phone || null;
    }

    async fetchGNewsArticles() {
        const apiKey = String(process.env.GNEWS_API_KEY || '').trim();
        if (!apiKey) {
            return { error: 'missing_key' };
        }

        const endpoint = `https://gnews.io/api/v4/top-headlines?category=general&lang=pt&country=br&max=5&apikey=${encodeURIComponent(apiKey)}`;
        try {
            const res = await fetch(endpoint, { method: 'GET' });
            if (!res.ok) {
                console.error(res)
                return { error: 'http_error' };
            }
            const data = await res.json();
            const articles = Array.isArray(data?.articles) ? data.articles : [];
            return { articles };
        } catch (err) {
            console.error(err)
            return { error: 'network_error' };
        }
    }

    async fetchMovieResults(query) {
        const apiKey = String(process.env.THEMOVIEDB_API || '').trim();
        if (!apiKey) {
            return { error: 'missing_key' };
        }

        const endpoint = `https://api.themoviedb.org/3/search/movie?api_key=${encodeURIComponent(apiKey)}&language=pt-BR&query=${encodeURIComponent(query)}`;
        try {
            const res = await fetch(endpoint, { method: 'GET' });
            if (!res.ok) {
                console.error('Erro HTTP ao buscar filmes:', res.status);
                return { error: 'http_error' };
            }
            const data = await res.json();
            const results = Array.isArray(data?.results) ? data.results : [];
            return { results };
        } catch (err) {
            console.error('Erro de rede ao buscar filmes:', err);
            return { error: 'network_error' };
        }
    }

    async handleFilme(msg, chat, args) {
        const query = String(args?.join(' ') || '').trim();
        if (!query) {
            await msg.reply('🎬 Use */filme [nome do filme]*. Ex: /filme matrix');
            return;
        }

        try {
            const { results, error } = await this.fetchMovieResults(query);

            if (error === 'missing_key') {
                console.warn('THEMOVIEDB_API não configurada.');
                await msg.reply('❌ Busca de filmes indisponível no momento (configuração ausente).');
                return;
            }

            if (error) {
                await msg.reply('❌ Não consegui buscar filmes agora.');
                return;
            }

            if (!results || results.length === 0) {
                await msg.reply(`🔍 Nenhum filme encontrado para "${query}".`);
                return;
            }

            const topResults = results.slice(0, 3);

            if (results.length > 3) {
                await msg.reply(`🔍 Achei ${results.length} filmes para "${query}"... vou mostrar os 3 primeiros.`);
            }

            for (const movie of topResults) {
                const title = String(movie?.title || movie?.original_title || 'Sem título').trim();
                const originalTitle = String(movie?.original_title || '').trim();
                const year = String(movie?.release_date || '').slice(0, 4);
                const overview = this.sanitizeDescription(movie?.overview, 900) || 'Sem sinopse disponível.';

                const yearPart = /^\d{4}$/.test(year) ? ` (${year})` : '';
                const originalPart = originalTitle && originalTitle !== title ? ` (_${originalTitle}_)` : '';
                const lines = [`🎬 *${title}*${yearPart}${originalPart}`, '', overview];
                const caption = lines.join('\n');

                const imagePath = movie?.backdrop_path || movie?.poster_path;
                let media = null;
                if (imagePath) {
                    const size = movie?.backdrop_path ? 'w780' : 'w500';
                    const imageUrl = `https://image.tmdb.org/t/p/${size}${imagePath}`;
                    try {
                        media = await MessageMedia.fromUrl(imageUrl, { unsafeMime: true });
                    } catch (err) {
                        console.error('Erro ao baixar capa do filme:', err?.message || err);
                        media = null;
                    }
                }

                try {
                    if (media) {
                        await chat.sendMessage(media, { caption });
                    } else {
                        await msg.reply(caption);
                    }
                } catch (err) {
                    console.error('Erro ao enviar resultado de filme:', err?.message || err);
                }
            }
        } catch (err) {
            console.error('Erro no /filme:', err?.message || err);
            await msg.reply('❌ Não consegui buscar filmes agora.');
        }
    }

    // Integracao com o sistema folhas (clube do livro):
    //   /folhas votacao   -> livros e votos da votacao ativa (qualquer membro)
    //   /folhas status    -> previa da sincronizacao de membros (admins)
    //   /folhas atualizar -> grava a sincronizacao (admins)
    async handleFolhas(msg, chat, args) {
        const chatId = chat?.id?._serialized || '';
        const allowedChats = [process.env.FOLHAS_GROUP_ID, process.env.DEV_GROUP_ID].filter(Boolean);
        if (!allowedChats.includes(chatId)) {
            await msg.reply('❌ Este comando só funciona no grupo do clube do livro.');
            return;
        }

        const subcommand = normalizeCommandText(args?.[0]);

        try {
            if (subcommand === 'votacao') {
                const voting = await new FolhasSync().getActiveVoting();
                await msg.reply(voting ? FolhasSync.formatVoting(voting) : 'Não há votação ativa.');
                return;
            }

            if (subcommand !== 'status' && subcommand !== 'atualizar') {
                await msg.reply([
                    '📚 *Comandos do Folhas*',
                    '• /folhas votacao — livros e votos da votação atual',
                    '• /folhas status — prévia da sincronização de membros (admins)',
                    '• /folhas atualizar — grava a sincronização no Folhas (admins)'
                ].join('\n'));
                return;
            }

            if (!(await this.isAdmin(msg, chat))) {
                await msg.reply('❌ Apenas administradores podem sincronizar o Folhas.');
                return;
            }

            const apply = subcommand === 'atualizar';
            const report = await new FolhasSync({ client: this.client }).run({ apply });

            if (apply) {
                await this.auditLogger?.log('FOLHAS_SYNC', {
                    chatId,
                    authorId: getSenderId(msg),
                    messageId: msg.id?._serialized || null,
                    details: {
                        created: report.toCreate.length,
                        restored: report.toRestore.length,
                        deactivated: report.toDeactivate.length,
                        blockedDeactivations: report.blockedDeactivations.length,
                        unresolved: report.unresolved.length
                    }
                });
            }

            await msg.reply(FolhasSync.formatReport(report));
        } catch (err) {
            console.error('Erro no /folhas:', err?.message || err);
            this.errorLogger?.logError(err, { process: 'bot', context: 'command./folhas' });
            await msg.reply(`❌ Não consegui falar com o Folhas: ${err?.message || 'erro desconhecido'}`);
        }
    }

    // Foto do grupo com a descricao como legenda. A descricao mantem as quebras de
    // linha (sanitizeDescription as achataria); sem foto, vai so o texto.
    async handleGrupo(msg, chat) {
        if (!chat?.isGroup) {
            await msg.reply('❌ Este comando só funciona em grupos.');
            return;
        }

        const name = String(chat.name || 'Grupo').trim();
        const description = String(chat.description || '').replace(/\u0000/g, '').trim()
            || '_Este grupo não tem descrição._';
        const caption = `👥 *${name}*\n\n${description}`;

        let media = null;
        try {
            const picUrl = await this.client?.getProfilePicUrl(chat.id._serialized);
            if (picUrl) {
                media = await withMediaTimeout(MessageMedia.fromUrl(picUrl, { unsafeMime: true }), 'grupo.download');
            }
        } catch (err) {
            console.warn('Falha ao baixar a foto do grupo:', err?.message || err);
            media = null;
        }

        try {
            if (media) {
                await withMediaTimeout(
                    chat.sendMessage(media, { caption, quotedMessageId: msg.id?._serialized }),
                    'grupo.send'
                );
            } else {
                await msg.reply(caption);
            }
        } catch (err) {
            console.error('Erro no /grupo:', err?.message || err);
            await this.safeReply(msg, caption);
        }
    }

    async handlePais(msg, chat, args) {
        const query = String(args?.join(' ') || '').trim();
        if (!query) {
            await msg.reply('🌍 Use */pais [nome do país ou bandeira]*. Ex: /pais brasil ou /pais 🇧🇷');
            return;
        }

        try {
            const sigla = extractSiglaFromFlagEmoji(query);

            let country = null;
            if (sigla) {
                country = await prisma.country.findUnique({ where: { sigla } });
            } else {
                const matches = await prisma.country.findMany({
                    where: { name: { contains: query } },
                    orderBy: { name: 'asc' },
                    take: 5
                });
                country = matches.find((c) => c.name.toLowerCase() === query.toLowerCase()) || matches[0] || null;
            }

            if (!country) {
                await msg.reply(`🔍 Não encontrei nenhum país para "${query}".`);
                return;
            }

            const flagEmoji = siglaToFlagEmoji(country.sigla);
            const description = this.sanitizeDescription(country.description, 1000) || 'Sem descrição disponível.';
            const text = `${flagEmoji} *${country.name}* ${flagEmoji}\n\n${description}`;

            await msg.reply(text);
        } catch (err) {
            console.error('Erro no /pais:', err?.message || err);
            await msg.reply('❌ Não consegui buscar o país agora.');
        }
    }

    async handleForca(msg, chat, args) {
        if (!this.forcaGame) {
            await msg.reply('❌ O jogo da forca ainda não está disponível.');
            return;
        }

        try {
            await this.forcaGame.startGame(msg, chat, args);
        } catch (err) {
            console.error('Erro no /forca:', err?.message || err);
            await msg.reply('❌ Não consegui iniciar o jogo da forca agora.');
        }
    }

    async handleXadrez(msg, chat, args) {
        if (!this.xadrezGame) {
            await msg.reply('❌ O jogo de xadrez ainda não está disponível.');
            return;
        }

        try {
            await this.xadrezGame.startGame(msg, chat, args);
        } catch (err) {
            console.error('Erro no /xadrez:', err?.message || err);
            await msg.reply('❌ Não consegui iniciar a partida de xadrez agora.');
        }
    }

    async handleLetreco(msg, chat, args) {
        if (!this.letrecoGame) {
            await msg.reply('❌ O letreco ainda não está disponível.');
            return;
        }

        try {
            await this.letrecoGame.startGame(msg, chat, args);
        } catch (err) {
            console.error('Erro no /letreco:', err?.message || err);
            await msg.reply('❌ Não consegui iniciar o letreco agora.');
        }
    }

    async handlePokemon(msg, chat, args) {
        if (!this.pokemonGame) {
            await msg.reply('❌ O "Quem é esse Pokémon?" ainda não está disponível.');
            return;
        }

        try {
            await this.pokemonGame.startGame(msg, chat, args);
        } catch (err) {
            console.error('Erro no /pokemon:', err?.message || err);
            await msg.reply('❌ Não consegui iniciar o "Quem é esse Pokémon?" agora.');
        }
    }

    sanitizeDescription(text, maxLen = 280) {
        if (!text) return '';
        const clean = String(text)
            .replace(/\s+/g, ' ')
            .replace(/\u0000/g, '')
            .trim();
        if (clean.length <= maxLen) return clean;
        return `${clean.slice(0, maxLen - 1).trimEnd()}…`;
    }

    isValidUrl(value) {
        try {
            const url = new URL(String(value));
            return url.protocol === 'http:' || url.protocol === 'https:';
        } catch (e) {
            return false;
        }
    }

    getLastMondayDate(baseDate = new Date()) {
        const date = new Date(baseDate);
        date.setHours(0, 0, 0, 0);
        const day = date.getDay();
        const diff = day === 0 ? -6 : 1 - day;
        date.setDate(date.getDate() + diff);
        return date;
    }

    formatDateToIso(date) {
        const year = date.getFullYear();
        const month = String(date.getMonth() + 1).padStart(2, '0');
        const day = String(date.getDate()).padStart(2, '0');
        return `${year}-${month}-${day}`;
    }

    decodeHtmlEntities(text) {
        return String(text || '')
            .replace(/&nbsp;/gi, ' ')
            .replace(/&amp;/gi, '&')
            .replace(/&quot;/gi, '"')
            .replace(/&#34;/g, '"')
            .replace(/&#39;/g, "'")
            .replace(/&apos;/gi, "'")
            .replace(/&lt;/gi, '<')
            .replace(/&gt;/gi, '>')
            .replace(/&#(\d+);/g, (_, code) => String.fromCharCode(Number(code)))
            .replace(/&#x([0-9a-f]+);/gi, (_, code) => String.fromCharCode(parseInt(code, 16)));
    }

    normalizeText(text) {
        return String(text || '')
            .replace(/\u00a0/g, ' ')
            .replace(/\s+/g, ' ')
            .trim();
    }

    htmlToCleanLines(html) {
        const text = this.decodeHtmlEntities(
            String(html || '')
                .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, ' ')
                .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, ' ')
                .replace(/<noscript\b[^>]*>[\s\S]*?<\/noscript>/gi, ' ')
                .replace(/<br\s*\/?>/gi, '\n')
                .replace(/<\/(p|div|section|article|li|h1|h2|h3|h4|h5|h6|tr|td)>/gi, '\n')
                .replace(/<[^>]+>/g, '\n')
        );

        return text
            .split('\n')
            .map((line) => this.normalizeText(line))
            .filter(Boolean);
    }

    extractWeeklyBooksFromPublishNews(html, limit = Number.POSITIVE_INFINITY) {
        const matches = String(html || '').match(/<div[^>]*class=["'][^"']*pn-ranking-livro-nome[^"']*["'][^>]*>[\s\S]*?<\/div>/gi) || [];
        const books = [];

        for (const match of matches) {
            const normalizedTitle = this.normalizeText(
                this.decodeHtmlEntities(String(match).replace(/<[^>]+>/g, ' '))
            );
            if (!normalizedTitle) continue;
            if (books.includes(normalizedTitle)) continue;

            books.push(normalizedTitle);
            if (books.length >= limit) break;
        }

        return books;
    }

    async fetchWeeklyBooksFromPublishNews(weekDate) {
        const weekIso = this.formatDateToIso(weekDate);
        const url = `https://www.publishnews.com.br/ranking-nielsen/semanal/0/${weekIso}/0/0`;
        const response = await fetch(url, {
            headers: {
                'user-agent': 'Mozilla/5.0 BootWhats/1.0'
            }
        });

        if (!response.ok) {
            throw new Error(`HTTP ${response.status} ao buscar ranking semanal`);
        }

        const html = await response.text();
        const books = this.extractWeeklyBooksFromPublishNews(html, 3);
        if (!books.length) {
            throw new Error('Nenhum livro foi encontrado no ranking semanal');
        }

        return books;
    }

    async ensureWeeklyBooks(weekDate) {
        const existing = await prisma.bookTopWeek.findMany({
            where: { week: weekDate },
            orderBy: { id: 'asc' }
        });

        if (existing.length > 0) {
            return existing;
        }

        const books = await this.fetchWeeklyBooksFromPublishNews(weekDate);
        await prisma.bookTopWeek.createMany({
            data: books.map((book) => ({
                week: weekDate,
                book
            })),
            skipDuplicates: true
        });

        return prisma.bookTopWeek.findMany({
            where: { week: weekDate },
            orderBy: { id: 'asc' }
        });
    }

    async handleBooks(msg) {
        if (!prisma.bookTopWeek || !prisma.booksDownload || !prisma.bookRecomendation) {
            await msg.reply('❌ O módulo de livros ainda não está disponível. Rode as migrations e regenere o Prisma Client.');
            return;
        }

        try {
            const lastMonday = this.getLastMondayDate();

            // O ranking vem de scrape externo; se falhar, o resto (que vem do banco) ainda vai.
            let weeklyBooks = [];
            let rankingFailed = !BOOKS_RANKING_ENABLED;
            if (BOOKS_RANKING_ENABLED) {
                try {
                    weeklyBooks = await this.ensureWeeklyBooks(lastMonday);
                } catch (err) {
                    rankingFailed = true;
                    console.error('Erro ao buscar ranking do /books:', err?.message || err);
                    this.errorLogger?.logError(err, { process: 'bot', context: 'command./livros' });
                }
            }

            const [downloads, recomendation] = await Promise.all([
                prisma.booksDownload.findMany({
                    where: { active: true },
                    orderBy: { id: 'asc' }
                }),
                prisma.bookRecomendation.findFirst({
                    orderBy: { createdAt: 'desc' }
                })
            ]);

            const lines = [
                `📚 *Livros da semana*`,
                `🗓️ Semana de ${new Intl.DateTimeFormat('pt-BR').format(lastMonday)}`,
                '',
                `📖 *Biblioteca virtual*`
            ];

            if (downloads.length > 0) {
                lines.push(...downloads.map((item) => `- ${this.normalizeText(item.font)}: ${this.normalizeText(item.link)}`));
            } else {
                lines.push('- Nenhuma fonte ativa cadastrada.');
            }

            lines.push('', '🏆 *Top livros da semana*');
            if (rankingFailed) {
                lines.push('- Ranking indisponível no momento.');
            } else if (weeklyBooks.length > 0) {
                lines.push(...weeklyBooks.map((item, index) => `${index + 1}. ${this.normalizeText(item.book)}`));
            } else {
                lines.push('- Nenhum livro encontrado para a semana.');
            }

            lines.push('', '🧠 *Recomendação do Dio*');
            if (recomendation) {
                lines.push(`- ${this.normalizeText(recomendation.book)} | ${this.normalizeText(recomendation.autoctor)}`);
                lines.push(this.normalizeText(recomendation.description));
            } else {
                lines.push('- Nenhuma recomendação cadastrada.');
            }

            await msg.reply(lines.join('\n'));
        } catch (err) {
            console.error('Erro no /books:', err?.message || err);
            await msg.reply('❌ Não consegui montar a lista de livros agora.');
        }
    }

    async handleNoticiasCommand(msg, client) {
        const authorId = getSenderId(msg);
        if (!authorId) {
            await msg.reply('❌ Não foi possível identificar o usuário.');
            return;
        }

        const now = Date.now();
        const lastTs = lastNewsRequestByUser.get(authorId);
        if (lastTs) {
            const elapsed = now - lastTs;
            if (elapsed < NEWS_COOLDOWN_MS) {
                const remainingMs = NEWS_COOLDOWN_MS - elapsed;
                const remainingMin = Math.ceil(remainingMs / 60_000);
                await msg.reply(`⏳ Aguarde ${remainingMin} minutos antes de pedir notícias novamente.`);
                return;
            }
        }

        const { articles, error } = await this.fetchGNewsArticles();
        if (error) {
            await msg.reply('❌ Não foi possível buscar as notícias no momento.');
            return;
        }

        if (!articles || articles.length === 0) {
            await msg.reply('⚠️ Nenhuma notícia encontrada.');
            return;
        }

        lastNewsRequestByUser.set(authorId, now);

        // const firstImage = articles[0]?.image;
        // if (firstImage && this.isValidUrl(firstImage)) {
        //     try {
        //         const media = await MessageMedia.fromUrl(firstImage, { unsafeMime: true });
        //         if (media) {
        //             await msg.reply(media);
        //         }
        //     } catch (e) {
        //         // ignora falha ao enviar imagem
        //     }
        // }

        const header = '🗞️ Principais notícias do dia';
        const lines = [header, ''];
        const max = Math.min(5, articles.length);

        for (let i = 0; i < max; i += 1) {
            const item = articles[i] || {};
            const title = String(item.title || 'Sem título').trim();
            const description = this.sanitizeDescription(item.description, 280);
            const sourceName = String(item?.source?.name || 'Fonte desconhecida').trim();
            const url = this.isValidUrl(item.url) ? item.url : '';

            lines.push(`${i + 1}️⃣ ${title}`);
            if (description) lines.push(`📰 ${description}`);
            lines.push(`🌐 ${sourceName}`);
            if (url) lines.push(`🔗 ${url}`);
            if (i < max - 1) lines.push('');
        }

        await msg.reply(lines.join('\n'));
    }


    async handleProibir(msg, chat) {
        if (!(await this.isAdmin(msg, chat))) {
            await msg.reply('❌ Apenas administradores podem usar este comando.');
            return;
        }

        console.log(msg._authorPhone);

        if (!msg.hasQuotedMsg) {
            await msg.reply('❓ Responda a uma figurinha ou imagem com /proibir para bloquear o conteúdo.');
            return;
        }

        const quotedMsg = await msg.getQuotedMessage();
        if (!quotedMsg?.hasMedia) {
            await msg.reply('❌ A mensagem respondida não tem mídia.');
            return;
        }

        let media;
        try {
            media = await withMediaTimeout(quotedMsg.downloadMedia(), 'proibir.download');
        } catch (err) {
            console.warn('Falha ao baixar mídia do /proibir:', err?.message || err);
            media = null;
        }
        if (!media) {
            await msg.reply('❌ Não consegui baixar a mídia.');
            return;
        }

        const bufferOriginal = this.decodeMediaBuffer(media);
        if (!bufferOriginal) {
            await msg.reply('❌ A mídia recebida veio inválida ou incompleta. Tente novamente com outra imagem ou figurinha.');
            return;
        }
        const md5 = require('node:crypto').createHash('md5').update(bufferOriginal).digest('hex');
        const authorId = getSenderId(msg);

        await prisma.mediaHash.upsert({
            where: { md5 },
            create: { md5, isNsfw: true },
            update: { isNsfw: true }
        });

        try {
            const evidencePath = await saveEvidence(bufferOriginal, {
                messageId: quotedMsg.id?._serialized || quotedMsg.id?.id,
                mimetype: media?.mimetype,
                evidenceDir: process.env.NSFW_EVIDENCE_DIR,
                md5
            });
            await quotedMsg.delete(true);
            const authorPhone = await this.getFromNumber(msg);
            await this.auditLogger?.log('IMAGE_BLOCKED', {
                chatId: chat?.id?._serialized,
                phone: authorPhone,
                authorId,
                messageId: msg.id?._serialized || msg.id?.id,
                content: msg.caption || null,
                details: {
                    evidencePath
                }
            });
        } catch (err) {
            console.warn('Falha ao apagar mídia proibida:', err?.message || err);
        }



        await msg.reply('✅ Conteúdo proibido e registrado.');
    }

    async handleOraculo(msg, chat) {
        if (!this.oracleService) {
            await msg.reply('❌ Queres ouvir o oráculo, mas nem acendeu o fogo do templo.');
            return;
        }

        await this.oracleService.getWeeklyPrediction(msg, chat);
    }

    async handleDio(msg, chat, args) {
        const question = String(args?.join(' ') || '').trim();
        if (!question) {
            await msg.reply('❓ Diga algo ao cínico depois do comando. Ex: /dio o que é a felicidade?');
            return;
        }

        if (!this.dioService) {
            await msg.reply('❌ O barril do Diógenes está fechado por hoje.');
            return;
        }

        if (DIO_UNLIMITED_NUMBERS.size) {
            const identities = await this.collectAuthorIdentities(msg);
            if ([...identities].some((id) => DIO_UNLIMITED_NUMBERS.has(id))) {
                await this.dioService.reply(msg, chat, question);
                return;
            }
        }

        const authorId = getSenderId(msg);
        const startOfDay = new Date();
        startOfDay.setHours(0, 0, 0, 0);

        const usedToday = await prisma.commandLog.count({
            where: {
                command: { in: ['/dio', '/diogenes'] },
                authorId: authorId || undefined,
                createdAt: { gte: startOfDay }
            }
        });

        // handle() já gravou esta própria chamada em commandLog antes do dispatch,
        // então usedToday inclui a chamada atual: >3 cobre a 4ª chamada em diante.
        if (usedToday > 3) {
            await msg.reply(
                'Já gastei saliva demais com você por hoje. Palavras não são moedas para serem jogadas ao vento de ouvidos desatentos.\n\n' +
                'Recolha-se. Leve as verdades indigestas que atirei no seu colo e tente mastigá-las em silêncio. ' +
                'Se não engasgar com elas e a sua mente conseguir digerir alguma coisa útil, retorne amanhã.'
            );
            return;
        }

        await this.dioService.reply(msg, chat, question);
    }

    getHoroscopeDateInfo() {
        const formatter = new Intl.DateTimeFormat('en-CA', {
            timeZone: 'America/Sao_Paulo',
            year: 'numeric',
            month: '2-digit',
            day: '2-digit'
        });
        const parts = formatter.formatToParts(new Date());
        const year = parts.find((part) => part.type === 'year')?.value;
        const month = parts.find((part) => part.type === 'month')?.value;
        const day = parts.find((part) => part.type === 'day')?.value;
        const iso = `${year}-${month}-${day}`;
        const display = new Intl.DateTimeFormat('pt-BR', {
            timeZone: 'America/Sao_Paulo',
            dateStyle: 'full'
        }).format(new Date());

        return { iso, display };
    }

    resolveHoroscopeSign(rawValue) {
        const key = normalizeCommandText(rawValue).replace(/\s+/g, '');
        return HOROSCOPE_SIGN_MAP[key] || null;
    }

    listHoroscopeSigns() {
        return Object.values(HOROSCOPE_SIGN_MAP).map((item) => item.label).join(', ');
    }

    getHoroscopeSignInfo(signSlug) {
        return Object.values(HOROSCOPE_SIGN_MAP).find((item) => item.slug === signSlug) || null;
    }

    async getUserHoroscopeRecord(userId) {
        const rows = await prisma.$queryRaw`
            SELECT id, userId, phone, sign
            FROM user_horoscopes
            WHERE userId = ${userId}
            LIMIT 1
        `;
        return rows?.[0] || null;
    }

    async saveUserHoroscopeRecord({ userId, phone, sign }) {
        await prisma.$executeRaw`
            INSERT INTO user_horoscopes (userId, phone, sign, createdAt, updatedAt)
            VALUES (${userId}, ${phone || null}, ${sign}, NOW(3), NOW(3))
            ON DUPLICATE KEY UPDATE
                phone = VALUES(phone),
                sign = VALUES(sign),
                updatedAt = NOW(3)
        `;
    }

    async getDailyHoroscopeRecord(dateIso, sign) {
        const rows = await prisma.$queryRaw`
            SELECT id, date, sign, horoscope
            FROM daily_horoscopes
            WHERE date = ${dateIso} AND sign = ${sign}
            LIMIT 1
        `;
        return rows?.[0] || null;
    }

    async saveDailyHoroscopeRecord({ dateIso, sign, horoscope }) {
        await prisma.$executeRaw`
            INSERT INTO daily_horoscopes (date, sign, horoscope, createdAt, updatedAt)
            VALUES (${dateIso}, ${sign}, ${horoscope}, NOW(3), NOW(3))
            ON DUPLICATE KEY UPDATE
                horoscope = VALUES(horoscope),
                updatedAt = NOW(3)
        `;
    }

    extractFirstDivByClass(html, className) {
        const source = String(html || '');
        const classPattern = new RegExp(`<div\\b[^>]*class=["'][^"']*\\b${className}\\b[^"']*["'][^>]*>`, 'i');
        const startMatch = classPattern.exec(source);
        if (!startMatch || startMatch.index < 0) return null;

        const startIndex = startMatch.index;
        const openEnd = startIndex + startMatch[0].length;
        const tagPattern = /<\/?div\b[^>]*>/gi;
        tagPattern.lastIndex = openEnd;

        let depth = 1;
        let match;
        while ((match = tagPattern.exec(source))) {
            const token = match[0];
            if (/^<div\b/i.test(token)) {
                depth += 1;
            } else {
                depth -= 1;
                if (depth === 0) {
                    return source.slice(startIndex, tagPattern.lastIndex);
                }
            }
        }

        return null;
    }

    extractParagraphTextFromHtml(html) {
        const paragraphMatch = String(html || '').match(/<p\b[^>]*>([\s\S]*?)<\/p>/i);
        if (!paragraphMatch) return '';

        return this.normalizeText(
            this.decodeHtmlEntities(
                paragraphMatch[1]
                    .replace(/<br\s*\/?>/gi, '\n')
                    .replace(/<[^>]+>/g, ' ')
            )
        );
    }

    async fetchHoroscopeFromUol(signSlug) {
        const url = `https://www.uol.com.br/universa/horoscopo/${signSlug}/horoscopo-do-dia/`;
        const response = await fetch(url, {
            headers: {
                'user-agent': 'Mozilla/5.0 BootWhats/1.0',
                'accept-language': 'pt-BR,pt;q=0.9,en;q=0.8'
            }
        });

        if (!response.ok) {
            throw new Error(`UOL HTTP ${response.status}`);
        }

        const html = await response.text();
        const container = this.extractFirstDivByClass(html, 'horoscope-open-content');
        const horoscope = this.extractParagraphTextFromHtml(container);

        if (!horoscope) {
            throw new Error('Horóscopo não encontrado na página da UOL.');
        }

        return horoscope;
    }

    async getOrCreateDailyHoroscope(signSlug) {
        const { iso } = this.getHoroscopeDateInfo();
        const existing = await this.getDailyHoroscopeRecord(iso, signSlug);
        if (existing?.horoscope) {
            return String(existing.horoscope).trim();
        }

        const fetched = await this.fetchHoroscopeFromUol(signSlug);
        await this.saveDailyHoroscopeRecord({
            dateIso: iso,
            sign: signSlug,
            horoscope: fetched
        });
        return fetched;
    }

    formatHoroscopeMessage(signInfo, horoscope) {
        const { display } = this.getHoroscopeDateInfo();
        return [
            `${signInfo.emoji} *Horóscopo de ${signInfo.label}*`,
            `📅 ${display}`,
            '',
            horoscope,
            '',
            'Fonte: UOL'
        ].join('\n');
    }

    async handleHoroscopo(msg, _chat, args) {
        const userId = getSenderId(msg);
        if (!userId) {
            await msg.reply('❌ Não consegui identificar o usuário para consultar seu horóscopo.');
            return;
        }

        const rawSign = String(args?.join(' ') || '').trim();
        const phone = await this.getFromNumber(msg);

        try {
            let signInfo = null;

            if (rawSign) {
                signInfo = this.resolveHoroscopeSign(rawSign);
                if (!signInfo) {
                    await msg.reply(`❌ Signo inválido. Use um destes em português: ${this.listHoroscopeSigns()}.`);
                    return;
                }

                await this.saveUserHoroscopeRecord({
                    userId,
                    phone,
                    sign: signInfo.slug
                });
            } else {
                const userRecord = await this.getUserHoroscopeRecord(userId);
                if (!userRecord?.sign) {
                    await msg.reply(`❓ Você ainda não cadastrou seu signo. Use */horoscopo [signo]*. Opções: ${this.listHoroscopeSigns()}.`);
                    return;
                }

                signInfo = this.getHoroscopeSignInfo(String(userRecord.sign).trim());
                if (!signInfo) {
                    await msg.reply(`❌ Seu signo cadastrado está inválido. Use */horoscopo [signo]* para atualizar. Opções: ${this.listHoroscopeSigns()}.`);
                    return;
                }

                if (!userRecord.phone && phone) {
                    await this.saveUserHoroscopeRecord({
                        userId,
                        phone,
                        sign: signInfo.slug
                    });
                }
            }

            const horoscope = await this.getOrCreateDailyHoroscope(signInfo.slug);
            await msg.reply(this.formatHoroscopeMessage(signInfo, horoscope));
        } catch (err) {
            console.error('Erro no /horoscopo:', err);
            const errorMessage = String(err?.message || err || '').toLowerCase();
            if (errorMessage.includes('doesn\'t exist') || errorMessage.includes('does not exist') || errorMessage.includes('unknown table')) {
                await msg.reply('❌ O módulo de horóscopo ainda não está disponível. Rode as migrations e tente novamente.');
                return;
            }
            await msg.reply('❌ Não consegui consultar o horóscopo agora.');
        }
    }

    // Le todos os tokens de `/rank`, em qualquer ordem: um filtro de jogo
    // exclusivo (xadrez/letreco/pokemon), um período (diario/semanal/mensal) e uma
    // categoria (fala/uso/jogos). Token não reconhecido é ignorado.
    parseRankArgs(args) {
        const tokens = (args || []).map((a) => String(a || '').toLowerCase().trim()).filter(Boolean);

        let gameMode = null;
        let period = null;
        let category = null;

        for (const token of tokens) {
            if (!gameMode && (token === 'xadrez' || token === 'chess')) gameMode = 'xadrez';
            else if (!gameMode && token === 'letreco') gameMode = 'letreco';
            else if (!gameMode && (token === 'pokemon' || token === 'pokémon' || token === 'pkm')) gameMode = 'pokemon';
            else if (!period && (token === 'diario' || token === 'daily')) period = 'day';
            else if (!period && (token === 'semanal' || token === 'weekly')) period = 'week';
            else if (!period && (token === 'mensal' || token === 'monthly')) period = 'month';
            else if (!category && token === 'fala') category = 'fala';
            else if (!category && (token === 'uso' || token === 'usa')) category = 'uso';
            else if (!category && (token === 'jogos' || token === 'jogo')) category = 'jogos';
        }

        if (gameMode) {
            period = null;
            category = null;
        }

        return { gameMode, period, category };
    }

    // Chave canônica pro rate-limiter: mesma chave não importa a ordem dos
    // tokens em `/rank` (ex: "fala semanal" e "semanal fala" -> "fala_semanal").
    rankAttributeKey({ gameMode, period, category }) {
        if (gameMode) return gameMode;
        const periodKey = period === 'day' ? 'diario'
            : period === 'week' ? 'semanal'
                : period === 'month' ? 'mensal'
                    : null;
        return [category, periodKey].filter(Boolean).join('_') || 'sem_atributo';
    }

    async handleEstatisticas(msg, chat, args) {
        const { gameMode, period: mode, category } = this.parseRankArgs(args);
        const now = new Date();

        // Placar de jogos só separa por ano (game_scores tem uma linha por pessoa,
        // jogo e ano, sem timestamp por partida).
        if (category === 'jogos' && mode) {
            await msg.reply('❌ O placar de jogos é só anual — use /rank jogos, sem diario/semanal/mensal.');
            return;
        }

        const attributeKey = this.rankAttributeKey({ gameMode, period: mode, category });

        if (mode === 'month' && now.getDate() < 25) {
            await msg.reply('❌ O /rank mensal só pode ser usado depois do dia 25.');
            return;
        }

        if (mode === 'day' && now.getHours() < 19) {
            await msg.reply('❌ O /rank diario só pode ser usado depois das 19h.');
            return;
        }

        // "semanal" puro nunca foi throttlado (comportamento antigo preservado);
        // toda combinação nova com categoria é throttlada por padrão.
        if (attributeKey !== 'semanal') {
            const windowStart = new Date(now.getTime() - 30 * 60 * 1000);

            const recentLogs = await prisma.commandLog.findMany({
                where: {
                    command: '/rank',
                    chatId: chat?.id?._serialized || null,
                    createdAt: { gte: windowStart }
                },
                orderBy: { createdAt: 'desc' },
                take: 50
            });

            const parseArgs = (value) => {
                if (!value) return [];
                try {
                    const parsed = JSON.parse(value);
                    return Array.isArray(parsed) ? parsed : [];
                } catch (_) {
                    return [];
                }
            };

            const lastSame = recentLogs.find((log) => this.rankAttributeKey(this.parseRankArgs(parseArgs(log.args))) === attributeKey);
            if (lastSame?.createdAt) {
                const nextAllowed = new Date(new Date(lastSame.createdAt).getTime() + 30 * 60 * 1000);
                const hh = String(nextAllowed.getHours()).padStart(2, '0');
                const mm = String(nextAllowed.getMinutes()).padStart(2, '0');
                await msg.reply(`⏳ O /rank ${attributeKey.replace('_', ' ')} só pode ser usado a cada 30 minutos. Tente novamente às ${hh}:${mm}.`);
                return;
            }
        }

        if (gameMode) {
            await this.logRankCommand(msg, chat, args);
            await this.sendGameRank(msg, chat, gameMode);
            return;
        }

        if (!prisma.messageStatsBucket) {
            await msg.reply('❌ Estatísticas ainda não estão disponíveis. Rode as migrations e tente novamente.');
            return;
        }

        // Nada no /rank passa de 1º de janeiro: o geral soma os buckets mensais do
        // ano (message_stats acumula desde sempre) e o semanal soma os diários,
        // porque o bucket da semana da virada mistura os dois anos.
        const yearStart = new Date(now.getFullYear(), 0, 1);
        let periodType = 'month';
        let periodStart = yearStart;
        if (mode === 'day') {
            periodType = 'day';
            periodStart = new Date(now);
            periodStart.setHours(0, 0, 0, 0);
        } else if (mode === 'week') {
            periodType = 'day';
            const weekStart = new Date(now);
            const day = weekStart.getDay(); // 0=Dom, 1=Seg, ...
            const diff = day === 0 ? -6 : 1 - day; // segunda como início da semana
            weekStart.setDate(weekStart.getDate() + diff);
            weekStart.setHours(0, 0, 0, 0);
            periodStart = weekStart < yearStart ? yearStart : weekStart;
        } else if (mode === 'month') {
            periodStart = new Date(now.getFullYear(), now.getMonth(), 1);
        }

        const topBy = async (countKey, take) => {
            const rows = await prisma.messageStatsBucket.groupBy({
                by: ['authorId'],
                where: { chatId: chat?.id?._serialized, periodType, periodStart: { gte: periodStart } },
                _sum: { [countKey]: true },
                _max: { phone: true },
                orderBy: { _sum: { [countKey]: 'desc' } },
                take
            });
            return rows.map((r) => ({ authorId: r.authorId, phone: r._max.phone, [countKey]: r._sum[countKey] }));
        };

        await this.logRankCommand(msg, chat, args);

        const topN = category ? 10 : 5;
        const needMessages = !category || category === 'fala';
        const needCommands = !category || category === 'uso';

        const [topMessages, topCommands] = await Promise.all([
            needMessages
                ? topBy('messagesCount', topN)
                : Promise.resolve([]),
            needCommands
                ? topBy('commandsCount', topN)
                : Promise.resolve([])
        ]);

        const uniqueIds = new Set([
            ...topMessages.map((s) => s.authorId),
            ...topCommands.map((s) => s.authorId)
        ]);

        const labelById = new Map();
        if (this.client) {
            for (const id of uniqueIds) {
                try {
                    const contact = await this.client.getContactById(id);
                    if (contact) {
                        const label = contact?.pushname || contact?.name || contact?.number || id.split('@')[0];
                        labelById.set(id, label);
                    }
                } catch (e) {
                    // Ignora falhas individuais
                }
            }
        }

        const fmt = (list, countKey) => {
            if (!list.length) return ['(sem dados)'];
            return list.map((s, i) => {
                const label = labelById.get(s.authorId) || s.phone || String(s.authorId).split('@')[0];
                return `${i + 1}. ${label} — ${s[countKey] || 0}`;
            });
        };

        const title = mode === 'day'
            ? `Top ${topN} do dia`
            : mode === 'week'
                ? `Top ${topN} da semana`
                : mode === 'month'
                    ? `Top ${topN} do mês`
                    : `Top ${topN} de ${now.getFullYear()}`;

        const sections = [];
        if (needMessages) sections.push(['🏆 *Quem mais fala:*', ...fmt(topMessages, 'messagesCount')]);
        if (needCommands) sections.push(['⚡ *Quem mais me usa:*', ...fmt(topCommands, 'commandsCount')]);

        if (!mode && (!category || category === 'jogos')) {
            try {
                // Placar único: soma o que a pessoa fez na forca, no xadrez e no letreco.
                const topGameScores = await prisma.gameScore.groupBy({
                    by: ['authorId'],
                    where: { chatId: chat?.id?._serialized, year: now.getFullYear() },
                    _sum: { totalPoints: true, wins: true, draws: true, losses: true },
                    orderBy: { _sum: { totalPoints: 'desc' } },
                    take: topN
                });

                if (topGameScores.length) {
                    const gameLines = ['🎮 *Jogos — pontuação:*'];
                    for (const [i, score] of topGameScores.entries()) {
                        const label = await this.resolveScoreLabel(score.authorId, labelById);
                        gameLines.push(`${i + 1}. ${label} — ${this.formatScoreLine(score._sum)}`);
                    }
                    sections.push(gameLines);
                }
            } catch (err) {
                console.warn('Falha ao buscar pontuação de jogos para /rank:', err?.message || err);
            }
        }

        const lines = [`📊 *${title}*`, ''];
        sections.forEach((section, i) => {
            if (i > 0) lines.push('');
            lines.push(...section);
        });

        await msg.reply(lines.join('\n'));
    }

    async logRankCommand(msg, chat, args) {
        try {
            const authorId = getSenderId(msg);
            const authorPhone = await this.getFromNumber(msg);
            await prisma.commandLog.create({
                data: {
                    command: '/rank',
                    args: args?.length ? JSON.stringify(args) : null,
                    chatId: chat?.id?._serialized || null,
                    chatName: chat?.name || null,
                    authorId: authorId || null,
                    phone: authorPhone || null,
                    messageId: msg.id?._serialized || msg.id?.id || null
                }
            });
        } catch (err) {
            console.warn('Falha ao registrar /rank:', err?.message || err);
        }
    }

    // "120 pontos (5V 1E 2D)" — aceita tanto uma linha de game_scores quanto o
    // objeto `_sum` do groupBy.
    formatScoreLine(score) {
        const points = score?.totalPoints || 0;
        const wins = score?.wins || 0;
        const draws = score?.draws || 0;
        const losses = score?.losses || 0;
        return `${points} pontos (${wins}V ${draws}E ${losses}D)`;
    }

    async resolveScoreLabel(authorId, labelById = null) {
        let label = labelById?.get(authorId) || null;
        if (!label && this.client) {
            try {
                const contact = await this.client.getContactById(authorId);
                label = contact?.pushname || contact?.name || contact?.number || null;
            } catch (_) {}
        }
        return label || String(authorId).split('@')[0];
    }

    async sendGameRank(msg, chat, gameType) {
        const year = new Date().getFullYear();
        const titles = {
            xadrez: `♟️ *Xadrez — pontuação de ${year}*`,
            letreco: `🟩 *Letreco — pontuação de ${year}*`,
            pokemon: `❓ *Quem é esse Pokémon? — pontuação de ${year}*`
        };
        const emptyMessages = {
            xadrez: '♟️ Ninguém pontuou no xadrez neste grupo este ano. Use */xadrez* para abrir uma partida.',
            letreco: '🟩 Ninguém pontuou no letreco neste grupo este ano. Use */letreco* para começar uma partida.',
            pokemon: '❓ Ninguém acertou nenhum Pokémon neste grupo este ano. Use */pokemon* para começar uma partida.'
        };
        const footers = {
            xadrez: '_Vitória vale 30 pontos, empate 15. Partidas com menos de 10 lances não contam._',
            letreco: '_Quem acerta ganha 5 pontos + 3 por tentativa que sobrou; cada palpite válido vale 1 ponto (até 5). Partida jogada por uma pessoa só vale metade._',
            pokemon: '_Quem acerta ganha 10 pontos, menos 2 por dica revelada (uma dica a cada 3 chutes errados)._'
        };

        try {
            const scores = await prisma.gameScore.findMany({
                where: { chatId: chat?.id?._serialized, gameType, year },
                orderBy: { totalPoints: 'desc' },
                take: 5
            });

            if (!scores.length) {
                await msg.reply(emptyMessages[gameType] || `🎮 Ninguém pontuou em ${gameType} neste grupo este ano.`);
                return;
            }

            const lines = [titles[gameType] || `🎮 *${gameType}*`, ''];
            for (const [i, score] of scores.entries()) {
                const label = await this.resolveScoreLabel(score.authorId);
                lines.push(`${i + 1}. ${label} — ${this.formatScoreLine(score)}`);
            }
            if (footers[gameType]) lines.push('', footers[gameType]);

            await msg.reply(lines.join('\n'));
        } catch (err) {
            console.warn('Falha ao montar o rank de jogos:', err?.message || err);
            await msg.reply('❌ Não consegui consultar o ranking agora.');
        }
    }

    async handleSobre(msg, _chat) {
        const text =
`🤖 *Sobre o bot*

Diogenes foi criado por um unico programador, com o orçamento de meio sanduiche de presunto, em um tempo muito curto e esta hospedado num pc do milhão.
Então falhas podem e irão acontecer, ao encotra-las avise que iremos chicotear o programador até ele corrigir ou morrer tentanto,
para mais informacoes contatar lang@cyberservices.com ou 11-94634-2101.
Caso queira ajudar para continuação do projeto, qulquer ajuda é bem vinda:
pix@diogenes.ia.br
_versão: 3.1.0_`;

        await msg.reply(text);
    }

    async handleStatus(msg) {
        const readyAt = this.getBotReadyAt?.();

        let uptimeStr = 'indisponível';
        if (readyAt) {
            const totalSec = Math.floor((Date.now() - readyAt) / 1000);
            const d = Math.floor(totalSec / 86400);
            const h = Math.floor((totalSec % 86400) / 3600);
            const m = Math.floor((totalSec % 3600) / 60);
            const s = totalSec % 60;
            const parts = [];
            if (d) parts.push(`${d}d`);
            if (h) parts.push(`${h}h`);
            if (m) parts.push(`${m}m`);
            parts.push(`${s}s`);
            uptimeStr = parts.join(' ');
        }

        const toMb = (b) => (b / 1024 / 1024).toFixed(0);
        const pct = (used, total) => ((used / total) * 100).toFixed(1);
        const rss = process.memoryUsage().rss;
        const totalRam = os.totalmem();
        const usedRam  = totalRam - os.freemem();

        let diskStr = 'indisponível';
        try {
            const stat = await fs.statfs('/');
            const bs = stat.bsize;
            const toGb = (b) => (b / 1024 / 1024 / 1024).toFixed(1);
            const totalDisk = stat.blocks * bs;
            const freeDisk  = stat.bfree  * bs;
            const usedDisk  = totalDisk - freeDisk;
            diskStr = `(${pct(usedDisk, totalDisk)}%)`;
        } catch (_) {}

        const [l1, l5, l15] = os.loadavg().map(v => v.toFixed(2));

        const text = [
            '🟢 *Status do bot*',
            '',
            `⏱ *Uptime:* ${uptimeStr}`,
            `🧠 *RAM processo:* ${toMb(rss)} MB`,
            `📊 *Uso RAM sistema:* (${pct(usedRam, totalRam)}%)`,
            `💾 *Uso disco:* ${diskStr}`,
            `⚙️ *CPU load:* ${l1} · ${l5} · ${l15} _(1/5/15 min)_`,
        ].join('\n');

        await msg.reply(text);
    }

    async handleAjuda(msg, _chat) {
        const text = '📖 Para ver a lista completa de comandos, acesse: https://www.diogenes.ia.br';
        await msg.reply(text);
    }

    async handlePergunta(msg, chat, args) {
        const question = String(args?.join(' ') || '').trim();

        if (!question) {
            await msg.reply('❓ Você precisa fazer uma pergunta depois do comando.');
            return;
        }

        const draw = Math.floor(Math.random() * 20) + 1;
        const imageName = String(draw).padStart(2, '0') + '.png';
        const imagePath = path.join(__dirname, '..', 'storage', 'bola8', imageName);

        try {
            const imageBuffer = await fs.readFile(imagePath);
            const media = new MessageMedia('image/png', imageBuffer.toString('base64'), imageName);

            await chat.sendMessage(media, {
                quotedMessageId: msg.id?._serialized
            });
        } catch (err) {
            console.error('Erro no /pergunta:', err);
            if (this.isProtocolTimeoutError(err)) {
                console.error('Envio do /pergunta ignorou o fallback porque a sessão do WhatsApp Web ficou sem responder.');
                return;
            }

            await this.safeReply(msg, '❌ Não consegui consultar a bola 8 agora.');
        }
    }

    async handleMinhaIdade(msg, chat) {
        if (!this.ageService) {
            await msg.reply('❌ O Diógenes não está adivinhando idades agora.');
            return;
        }

        const authorId = getSenderId(msg);
        // getFromNumber primeiro: ele resolve e deixa em cache o par LID/telefone.
        const phone = await this.getFromNumber(msg);
        const ids = await this.resolveUserIds(authorId);
        const lid = ids?.lid || (String(authorId).endsWith('@lid') ? authorId : null);

        try {
            await this.ageService.handleCommand(msg, chat, { authorId, lid, phone, pn: ids?.pn || null });
        } catch (err) {
            console.error('Erro no /minhaidade:', err);
            await this.safeReply(msg, '❌ O Diógenes se perdeu nas contas. Tente de novo daqui a pouco.');
        }
    }

    async handleSorteio(msg, chat) {
        try {
            let quotedPoll = null;
            if (msg.hasQuotedMsg) {
                const quoted = await msg.getQuotedMessage();
                if (quoted?.type === 'poll_creation') {
                    quotedPoll = quoted;
                }
            }

            let winnerId = null;
            let header = null;

            if (quotedPoll) {
                const votes = await quotedPoll.getPollVotes();
                const voterIds = [...new Set(
                    (votes || [])
                        .filter((vote) => Array.isArray(vote?.selectedOptions) && vote.selectedOptions.length > 0)
                        .map((vote) => this.serializeWhatsAppId(vote?.voter))
                        .filter(Boolean)
                )];

                if (!voterIds.length) {
                    await msg.reply('🗳️ Ninguém votou nessa enquete ainda. Sem participantes, não há destino a decidir.');
                    return;
                }

                winnerId = voterIds[Math.floor(Math.random() * voterIds.length)];
                const pollName = String(quotedPoll.body || '').trim();
                header = pollName
                    ? `🗳️ *Sorteio da enquete "${pollName}"*`
                    : '🗳️ *Sorteio da enquete*';
            } else {
                const clientId = this.client?.info?.wid?._serialized || null;
                const participantIds = (Array.isArray(chat?.participants) ? chat.participants : [])
                    .map((participant) => this.serializeWhatsAppId(participant?.id))
                    .filter((id) => id && id !== clientId);

                if (!participantIds.length) {
                    await msg.reply('❌ Este comando só funciona em grupos onde eu consiga ver os participantes.');
                    return;
                }

                winnerId = participantIds[Math.floor(Math.random() * participantIds.length)];
                header = '🎲 *Sorteio do grupo*';
            }

            let winnerContact = null;
            if (this.client) {
                try {
                    winnerContact = await this.client.getContactById(winnerId);
                } catch (_) {}
            }
            const label = winnerContact?.pushname
                || winnerContact?.name
                || winnerContact?.number
                || String(winnerId).split('@')[0];

            const text = [
                header,
                '',
                `🎉 O destino escolheu: *${label}*`
            ].join('\n');

            await msg.reply(text);
        } catch (err) {
            console.error('Erro no /sorteio:', err);
            await this.safeReply(msg, '❌ O destino se recusou a escolher alguém agora. Tente novamente.');
        }
    }

    async handleSena(msg, args) {
        const parsed = megaSena.parseArgs(args);
        if (parsed.error) {
            await msg.reply(parsed.error);
            return;
        }

        await msg.reply(megaSena.buildMessage(parsed));
    }

    async handleSticker(msg, chat) {
        if (!msg.hasQuotedMsg) {
            await msg.reply('🖼️ Para criar uma figurinha, responda uma *imagem* ou *GIF/vídeo curto* com o comando */sticker*.');
            return;
        }

        const quotedMsg = await msg.getQuotedMessage();

        if (!quotedMsg?.hasMedia) {
            await msg.reply('❌ Queres figurinha do nada, como quem pede sombra sem sol. Responda uma imagem ou GIF/vídeo curto e use */sticker*.');
            return;
        }

        try {
            const media = await withMediaTimeout(quotedMsg.downloadMedia(), 'sticker.download');
            if (!media) {
                await msg.reply('❌ Até a arte precisa de matéria-prima. Não consegui baixar a mídia para criar a figurinha. Tente novamente.');
                return;
            }

            let stickerMedia = media;
            const mime = (media.mimetype || '').toLowerCase();

            // Vídeo com som vira figurinha com som; sem som audível, ou se qualquer
            // etapa falhar, segue o caminho de sempre (figurinha animada muda).
            if (mime.startsWith('video/') && await this.trySendSoundSticker(chat, media)) {
                return;
            }

            // Para imagens, normaliza para WEBP 512x512 (padrão de sticker)
            if (mime.startsWith('image/')) {
                const inputBuffer = this.decodeMediaBuffer(media);
                if (!inputBuffer) {
                    await msg.reply('❌ A imagem citada veio inválida ou incompleta. Envie novamente e tente criar a figurinha.');
                    return;
                }

                try {
                    await sharp(inputBuffer, { animated: true }).metadata();
                } catch (err) {
                    if (this.isUnsupportedImageError(err)) {
                        await msg.reply('❌ Esse arquivo de imagem não é compatível para virar figurinha. Tente outra mídia.');
                        return;
                    }
                    throw err;
                }

                const webpBuffer = await sharp(inputBuffer, { animated: true })
                    .resize(512, 512, {
                        fit: 'contain',
                        background: { r: 0, g: 0, b: 0, alpha: 0 }
                    })
                    .webp({ quality: 80 })
                    .toBuffer();

                stickerMedia = new MessageMedia('image/webp', webpBuffer.toString('base64'), 'sticker.webp');
            }

            await chat.sendMessage(stickerMedia, {
                sendMediaAsSticker: true,
                stickerName: 'BootWhats',
                stickerAuthor: 'DevTeam'
            });
        } catch (err) {
            console.error('Erro ao gerar sticker:', err);
            await msg.reply('❌ Não consegui gerar a figurinha com essa mídia.');
        }
    }

    async trySendSoundSticker(chat, media) {
        const videoBuffer = this.decodeMediaBuffer(media);
        if (!videoBuffer || !this.client?.pupPage) return false;

        try {
            const built = await buildSoundSticker(videoBuffer, { name: 'BootWhats', author: 'DevTeam' });
            if (!built) return false;

            const stickerAudio = await uploadStickerAudio(this.client, built);
            // Sem stickerName/stickerAuthor: o EXIF (com o sound-sha256) já vem
            // pronto e a lib o sobrescreveria. O `extra` é espalhado na mensagem.
            await chat.sendMessage(
                new MessageMedia('image/webp', built.webpBuffer.toString('base64'), 'sticker.webp'),
                { sendMediaAsSticker: true, extra: { stickerAudio } }
            );
            return true;
        } catch (err) {
            console.warn('Figurinha com som falhou, enviando muda:', err?.message || err);
            return false;
        }
    }

    // Comando oculto de descoberta, só no grupo de desenvolvimento: mostra como uma
    // figurinha citada chega no WhatsApp Web (campos de rawData) e guarda o arquivo
    // em storage/sticker-probe/ para inspecionar com ffprobe. Existe para descobrir o
    // formato das figurinhas com som antes de tentar gerá-las no /sticker.
    async handleStickerInfo(msg, chatId) {
        const devGroupId = process.env.DEV_GROUP_ID;
        if (!devGroupId || chatId !== devGroupId) {
            await msg.reply('🤫 Esse comando não existe por aqui.');
            return;
        }

        if (!msg.hasQuotedMsg) {
            await msg.reply('Responda uma figurinha com */stickerinfo*.');
            return;
        }

        const quotedMsg = await msg.getQuotedMessage();
        const raw = quotedMsg?.rawData || {};
        const FIXED_KEYS = ['type', 'mimetype', 'size', 'duration', 'isAnimated', 'isAvatar', 'width', 'height', 'filehash', 'mediaKey'];
        const INTERESTING = /audio|sound|lottie|sticker|anim|media|mime/i;

        const summarize = (value) => {
            if (value === null || value === undefined) return value;
            if (typeof value === 'string') return value.length > 120 ? `${value.slice(0, 120)}… (${value.length})` : value;
            if (typeof value === 'object') {
                try {
                    const json = JSON.stringify(value);
                    return json.length > 200 ? `${json.slice(0, 200)}… (${json.length})` : value;
                } catch (_) {
                    return '[objeto]';
                }
            }
            return value;
        };

        const fields = {};
        for (const key of Object.keys(raw)) {
            if (key === 'stickerAudio') {
                fields[key] = raw[key];
            } else if (FIXED_KEYS.includes(key) || INTERESTING.test(key)) {
                fields[key] = summarize(raw[key]);
            }
        }

        const rootDir = path.join(__dirname, '..');
        const probeDir = path.join(rootDir, 'storage', 'sticker-probe');
        const fileId = String(quotedMsg.id?.id || quotedMsg.id?._serialized || Date.now()).replace(/[^a-z0-9_-]/gi, '_');
        const report = [];

        if (quotedMsg?.hasMedia) {
            try {
                const media = await withMediaTimeout(quotedMsg.downloadMedia(), 'stickerinfo.download');
                const buffer = this.decodeMediaBuffer(media);
                if (buffer) {
                    const ext = String(media.mimetype || 'bin').split(';')[0].split('/').pop().replace(/[^a-z0-9]/gi, '') || 'bin';
                    await fs.mkdir(probeDir, { recursive: true });
                    const savedPath = path.join(probeDir, `${fileId}.${ext}`);
                    await fs.writeFile(savedPath, buffer);
                    report.push(`arquivo: ${path.relative(rootDir, savedPath)} (${media.mimetype}, ${buffer.length} bytes)`);
                    // ffprobe não lê WebP animado; para vídeo mostra codec e curva de cor (HDR).
                    if (ext !== 'webp') report.push(`ffprobe: ${await probeSummary(savedPath)}`);
                } else {
                    report.push('arquivo: não salvo (download vazio)');
                }
            } catch (err) {
                report.push(`arquivo: não salvo (${err?.message || err})`);
            }
        }

        if (raw.stickerAudio?.mediaKey) {
            try {
                const { plain, checks } = await decryptStickerAudio(raw.stickerAudio);
                report.push(`áudio: ${JSON.stringify(checks)}`);
                if (plain) {
                    await fs.mkdir(probeDir, { recursive: true });
                    const audioPath = path.join(probeDir, `${fileId}.audio`);
                    await fs.writeFile(audioPath, plain);
                    report.push(`áudio salvo: ${path.relative(rootDir, audioPath)}`);
                    report.push(`ffprobe áudio: ${await probeSummary(audioPath)}`);
                }
            } catch (err) {
                report.push(`áudio: falhou (${err?.message || err})`);
            }
        }

        const lines = [
            '🔬 *stickerinfo*',
            `hasMedia: ${Boolean(quotedMsg?.hasMedia)}`,
            '```',
            JSON.stringify(fields, null, 2),
            '```',
            ...report
        ];

        console.log('[stickerinfo]', JSON.stringify({ fields, keys: Object.keys(raw), report }));
        // Sem prévia: o stickerAudio traz uma URL do mmg.whatsapp.net.
        await msg.reply(lines.join('\n'), undefined, { linkPreview: false });
    }

    async handlePiada(msg, _chat) {
        try {
            const jokeModel = prisma?.joke;
            const hasModelApi = jokeModel && typeof jokeModel.count === 'function' && typeof jokeModel.findMany === 'function';

            const total = hasModelApi
                ? await jokeModel.count()
                : Number((await prisma.$queryRaw`SELECT COUNT(*) AS total FROM jokes`)[0]?.total || 0);

            if (!total) {
                await msg.reply('😕 Numa cidade cheia de tolos, faltam-me justamente as piadas. ');
                return;
            }

            const randomIndex = Math.floor(Math.random() * total);
            const joke = hasModelApi
                ? (await jokeModel.findMany({ skip: randomIndex, take: 1 }))[0]
                : (await prisma.$queryRaw`SELECT id, text FROM jokes LIMIT 1 OFFSET ${randomIndex}`)[0];

            if (!joke) {
                await msg.reply('😕 Até o humor, às vezes, foge da praça.');
                return;
            }

            await msg.reply(`😂 *Piada  do tio Dio (#${joke.id})*\n\n${joke.text}`);
        } catch (err) {
            console.error('Erro ao buscar piada:', err);
            await msg.reply('❌ Nem sempre a graça obedece ao clique. Não consegui buscar uma piada agora, tente novamente em alguns instantes.');
        }
    }

    async handleDefinir(msg, args) {
        const word = String(args?.join(' ') || '').trim().toLowerCase();

        if (!word) {
            await msg.reply('❓ Use /definir [palavra] para ver a definição. Ex.: /definir casa');
            return;
        }

        try {
            const entry = await prisma.dictionary.findUnique({ where: { word } });

            if (!entry) {
                await msg.reply(`🔍 Não encontrei *${word}* no dicionário.`);
                return;
            }

            const sections = [
                ['Substantivo', entry.nounMeaning],
                ['Verbo', entry.verbMeaning],
                ['Adjetivo', entry.adjectiveMeaning],
                ['Advérbio', entry.adverbMeaning]
            ]
                .filter(([, meaning]) => meaning)
                .map(([label, meaning]) => `*${label}:* ${meaning}`);

            const text = `📖 *${entry.word}* (${entry.charactersCount} letras)\n\n${sections.join('\n\n')}`;
            await msg.reply(text);
        } catch (err) {
            console.error('Erro no /definir:', err);
            await msg.reply('❌ Não consegui buscar essa palavra agora, tente novamente em instantes.');
        }
    }

    // /video e /musica: baixa com yt-dlp pelo pool de proxies (MediaDownloader)
    // e devolve o arquivo no grupo.
    async handleMediaDownload(msg, chat, args, kind) {
        const isAudio = kind === 'audio';
        const commandName = isAudio ? '/musica' : '/video';
        const url = args[0];

        if (!url) {
            await msg.reply(`❌ Queres ${isAudio ? 'uma música' : 'um vídeo'} sem apontar o caminho. Envie algo como: ${commandName} https://youtu.be/algum_link`);
            return;
        }

        if (!MediaDownloader.isAllowedUrl(url)) {
            await msg.reply('❌ Até Diógenes reconheceria um caminho torto: este não parece ser um link válido.');
            return;
        }

        try {
            await msg.react('⏳');
        } catch (_) {}

        try {
            const file = await MediaDownloader.download(url, kind);
            const expectedExt = MediaDownloader.KINDS[kind].ext;
            const baseName = String(file.title || (isAudio ? 'musica' : 'video'))
                .replace(/[\\/:*?"<>|\u0000-\u001f]/g, ' ')
                .trim()
                .slice(0, 80) || 'arquivo';
            const mimetype = file.ext !== expectedExt
                ? 'application/octet-stream'
                : (isAudio ? 'audio/mpeg' : 'video/mp4');
            const media = new MessageMedia(mimetype, file.buffer.toString('base64'), `${baseName}.${file.ext}`);

            await withMediaTimeout(
                chat.sendMessage(media, {
                    quotedMessageId: msg.id?._serialized,
                    // Formato inesperado nao toca inline no WhatsApp; vai como arquivo.
                    sendMediaAsDocument: file.ext !== expectedExt
                }),
                `${kind}.send`
            );
        } catch (err) {
            const maxMinutes = MediaDownloader.KINDS[kind].maxDurationS / 60;
            const replyByCode = {
                QUEUE_FULL: '⏳ A fila de downloads está cheia. Espere os outros terminarem e tente de novo.',
                TOO_LONG: `📏 Longo demais: ${commandName} aceita até ${maxMinutes} minutos.`,
                TOO_BIG: '📦 O arquivo que trouxeste pesa mais do que esta ágora suporta (16 MB). Tente um link mais curto ou leve.',
                CONTENT: '❌ Este link não está disponível: privado, removido, ao vivo ou de um site que não conheço.',
                NO_PROXIES: '❌ Não tenho nenhum caminho disponível para buscar isso agora. Tente mais tarde.',
                ALL_PROXIES_FAILED: '❌ Bati em dez portas e nenhuma abriu. Não consegui baixar agora; tente de novo em instantes.',
                YTDLP_MISSING: '❌ yt-dlp não está instalado no servidor.'
            };

            if (err?.code === 'YTDLP_MISSING') {
                this.errorLogger?.logError(err, { process: 'bot', context: `command.${commandName}` });
            }
            if (!replyByCode[err?.code]) {
                console.error(`Erro no ${commandName}:`, err);
                if (this.isProtocolTimeoutError(err)) return;
            }

            await this.safeReply(msg, replyByCode[err?.code] || '❌ Até os bytes se rebelam às vezes. Não consegui trazer este arquivo; tente outro link ou tente mais tarde.');
        }
    }
}

module.exports = CommandHandler;
