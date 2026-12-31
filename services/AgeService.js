const crypto = require('node:crypto');
const { prisma } = require('./database');

const TOKEN_TTL_MS = 2 * 60 * 60_000;
const POLL_MS = 5_000;
const BATCH_SIZE = 10;
const MAX_ATTEMPTS = 3;
const DEFAULT_SITE_URL = 'https://diogenes.ia.br';

const dateFormatter = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Sao_Paulo',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
});

// O registro guarda a idade no dia do jogo; a cada aniversário do registro soma 1.
function currentAge(age, registeredAt, now = new Date()) {
    const [y0, m0, d0] = dateFormatter.format(registeredAt).split('-').map(Number);
    const [y1, m1, d1] = dateFormatter.format(now).split('-').map(Number);
    const beforeAnniversary = m1 < m0 || (m1 === m0 && d1 < d0);
    return age + Math.max(0, y1 - y0 - (beforeAnniversary ? 1 : 0));
}

const hashToken = (token) => crypto.createHash('sha256').update(token).digest('hex');
const years = (age) => `${age} ${age === 1 ? 'ano' : 'anos'}`;
const mentionOf = (id) => `@${String(id).split('@')[0]}`;

// /minhaidade: entrega o link pessoal do /sua-idade e anuncia no grupo a idade que a
// página registrou. Bot e página só conversam pelo banco (age_tokens e user_ages).
class AgeService {
    constructor({ auditLogger } = {}) {
        this.auditLogger = auditLogger;
        this.client = null;
        this.isReady = () => true;
        this.timer = null;
        this.running = false;
        this.failing = false;
        this.attempts = new Map(); // user_ages.id -> falhas de envio
    }

    setClient(client) {
        this.client = client;
    }

    async handleCommand(msg, chat, { authorId, lid, phone, pn }) {
        // A mesma pessoa chega ora como @lid, ora como telefone: basta uma bater.
        const identities = [{ authorId }];
        if (lid) identities.push({ lid });
        if (phone) identities.push({ phone });

        const registered = await prisma.userAge.findFirst({ where: { OR: identities } });
        if (registered) {
            const age = currentAge(registered.age, registered.registeredAt);
            await msg.reply(`🏺 Você tem *${years(age)}*. Já fiz essa conta e o Diógenes não volta atrás.`);
            return;
        }

        const token = crypto.randomBytes(32).toString('base64url');
        const now = new Date();
        // Só o link mais recente vale; aproveita para varrer os vencidos.
        await prisma.ageToken.deleteMany({ where: { OR: [...identities, { expiresAt: { lt: now } }] } });
        await prisma.ageToken.create({
            data: {
                tokenHash: hashToken(token),
                authorId,
                lid: lid || null,
                phone: phone || null,
                chatId: chat.id._serialized,
                expiresAt: new Date(now.getTime() + TOKEN_TTL_MS)
            }
        });

        await msg.reply('🏺 Vou te chamar no privado com um link só seu. Responda 5 perguntas sobre a sua infância e eu conto aqui no grupo quantos anos você tem.');

        const siteUrl = (process.env.SITE_URL || DEFAULT_SITE_URL).trim().replace(/\/+$/, '');
        const text = [
            '🏺 *Quantos anos você tem?*',
            '',
            'Responda 5 perguntas sobre a sua infância e eu adivinho:',
            `${siteUrl}/sua-idade?t=${token}`,
            '',
            '⏳ O link é só seu, vale por 2 horas e só registra uma vez. O resultado vai para o grupo.',
            '',
            '_Se o link não abrir ao tocar, me salve nos contatos ou copie e cole no navegador._'
        ].join('\n');

        if (!(await this.sendPrivate([authorId, pn, lid], text))) {
            await msg.reply('❌ Não consegui te chamar no privado. Me mande um "oi" por lá e digite /minhaidade de novo.');
        }
    }

    // A lib devolve undefined, sem lançar, quando não acha a conversa.
    async sendPrivate(ids, text) {
        for (const id of new Set(ids.filter(Boolean))) {
            try {
                if (await this.client.sendMessage(id, text, { linkPreview: false })) return true;
                console.warn(`/minhaidade: envio no privado sem confirmação para ${id}`);
            } catch (err) {
                console.warn(`/minhaidade: falha no privado para ${id}:`, err?.message || err);
            }
        }
        return false;
    }

    start({ isReady } = {}) {
        if (isReady) this.isReady = isReady;
        if (this.timer) return;
        this.timer = setInterval(() => this.tick(), POLL_MS);
        this.timer.unref?.();
    }

    stop() {
        clearInterval(this.timer);
        this.timer = null;
    }

    async tick() {
        if (this.running || !this.client || !this.isReady()) return;
        this.running = true;
        try {
            const pending = await prisma.userAge.findMany({
                where: { announcedAt: null },
                orderBy: { id: 'asc' },
                take: BATCH_SIZE
            });
            for (const row of pending) {
                await this.announce(row);
            }
            this.failing = false;
        } catch (err) {
            // Com o banco fora isto falharia a cada 5 s: avisa uma vez só.
            if (!this.failing) console.error('Erro ao buscar idades para anunciar:', err?.message || err);
            this.failing = true;
        } finally {
            this.running = false;
        }
    }

    async announce(row) {
        const text = [
            `🎂 Fiz as contas: ${mentionOf(row.authorId)} tem *${years(currentAge(row.age, row.registeredAt))}*!`,
            '',
            `🏺 ${row.comment}`
        ].join('\n');

        try {
            await this.client.sendMessage(row.chatId, text, { mentions: [row.authorId] });
        } catch (err) {
            // Queda durante o envio não gasta tentativa: anuncia quando reconectar.
            if (!this.isReady()) return;
            const attempts = (this.attempts.get(row.id) || 0) + 1;
            this.attempts.set(row.id, attempts);
            console.warn(`Falha ao anunciar idade ${row.id} (${attempts}/${MAX_ATTEMPTS}):`, err?.message || err);
            if (attempts < MAX_ATTEMPTS) return;
            await this.auditLogger?.log('AGE_ANNOUNCE_FAILED', {
                chatId: row.chatId,
                phone: row.phone,
                authorId: row.authorId,
                details: { reason: err?.message || String(err), userAgeId: row.id }
            });
        }

        this.attempts.delete(row.id);
        await prisma.userAge.update({ where: { id: row.id }, data: { announcedAt: new Date() } });
    }
}

module.exports = AgeService;
module.exports.currentAge = currentAge;
module.exports.hashToken = hashToken;
