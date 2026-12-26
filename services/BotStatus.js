const { prisma } = require('./database');

const toPositiveInt = (value, fallback) => {
    const n = Number(value);
    return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback;
};

const COMMAND_POLL_MS = 5_000;
// Um pedido feito enquanto o bot estava fora não deve disparar sozinho quando ele
// voltar: quem clicou já não está olhando e o boot já é uma reconexão.
const COMMAND_MAX_AGE_MS = 5 * 60_000;
const EVENT_RETENTION_DAYS = 30;

// Estado da conexão em `bot_status`, para o painel (/status e ?route=connection).
// Mesmo contrato do ErrorLogger: nunca lança — um banco fora do ar não pode
// derrubar o bot, que é justamente o que o status existe para vigiar.
class BotStatus {
    constructor({ process: proc = 'bot' } = {}) {
        this.process = proc;
        this.heartbeatMs = toPositiveInt(process.env.BOT_STATUS_HEARTBEAT_MS, 15_000);
        this.row = { state: 'starting', reconnects: 0, pid: process.pid };
        this.lastMessageAt = null;
        this.handlers = new Map();
        this.heartbeatTimer = null;
        this.commandTimer = null;
        this.runningCommand = false;
        // Escritas em fila: um `update` lento não pode ser ultrapassado pelo seguinte
        // e deixar no banco um estado velho.
        this.writeChain = Promise.resolve();
        this.failing = false;
    }

    update(patch) {
        Object.assign(this.row, patch);
        return this.write();
    }

    touchMessage() {
        this.lastMessageAt = new Date();
    }

    async event(name, detail = null) {
        try {
            await prisma.botConnectionEvent.create({
                data: { event: name, detail: detail == null ? null : String(detail).slice(0, 2000) }
            });
            this.recovered();
        } catch (err) {
            this.failed('evento', err);
        }
    }

    onCommand(name, handler) {
        this.handlers.set(name, handler);
    }

    start({ pollCommands = false } = {}) {
        if (!this.heartbeatTimer) {
            this.heartbeatTimer = setInterval(() => this.write(), this.heartbeatMs);
            this.heartbeatTimer.unref?.();
        }
        if (pollCommands && !this.commandTimer) {
            // Um `running` de antes do boot ficou órfão: o processo morreu no meio dele.
            prisma.botCommand.updateMany({
                where: { status: 'running' },
                data: { status: 'failed', result: 'interrompido: o bot reiniciou', processedAt: new Date() }
            }).catch((err) => this.failed('comandos do painel', err));
            this.commandTimer = setInterval(() => this.pollCommands(), COMMAND_POLL_MS);
            this.commandTimer.unref?.();
        }
    }

    stop() {
        clearInterval(this.heartbeatTimer);
        clearInterval(this.commandTimer);
        this.heartbeatTimer = null;
        this.commandTimer = null;
    }

    async pruneEvents() {
        try {
            const cutoff = new Date(Date.now() - EVENT_RETENTION_DAYS * 24 * 60 * 60_000);
            await prisma.botConnectionEvent.deleteMany({ where: { createdAt: { lt: cutoff } } });
        } catch (err) {
            this.failed('poda de eventos', err);
        }
    }

    write() {
        this.writeChain = this.writeChain.then(async () => {
            const data = {
                ...this.row,
                lastHeartbeatAt: new Date(),
                lastMessageAt: this.lastMessageAt
            };
            try {
                await prisma.botStatus.upsert({
                    where: { process: this.process },
                    create: { process: this.process, ...data },
                    update: data
                });
                this.recovered();
            } catch (err) {
                this.failed('heartbeat', err);
            }
        });
        return this.writeChain;
    }

    async pollCommands() {
        if (this.runningCommand) return;
        this.runningCommand = true;
        try {
            const command = await prisma.botCommand.findFirst({
                where: { status: 'pending' },
                orderBy: { id: 'asc' }
            });
            if (!command) return;

            // Condicional no status: dois processos do bot (um órfão, por exemplo)
            // não executam o mesmo pedido.
            const claimed = await prisma.botCommand.updateMany({
                where: { id: command.id, status: 'pending' },
                data: { status: 'running' }
            });
            if (claimed.count === 0) return;

            const handler = this.handlers.get(command.command);
            let status = 'done';
            let result;
            if (Date.now() - command.createdAt.getTime() > COMMAND_MAX_AGE_MS) {
                status = 'failed';
                result = 'expirado: o bot estava fora quando o pedido foi feito';
            } else if (!handler) {
                status = 'failed';
                result = `comando desconhecido: ${command.command}`;
            } else {
                try {
                    result = (await handler(command)) || 'ok';
                } catch (err) {
                    status = 'failed';
                    result = err?.message || String(err);
                }
            }

            await prisma.botCommand.update({
                where: { id: command.id },
                data: { status, result: String(result).slice(0, 2000), processedAt: new Date() }
            });
        } catch (err) {
            this.failed('comandos do painel', err);
        } finally {
            this.runningCommand = false;
        }
    }

    // Com o banco fora, o heartbeat falharia a cada 15 s: avisa uma vez só.
    failed(what, err) {
        if (this.failing) return;
        this.failing = true;
        console.error(`Erro ao gravar status do ${this.process} (${what}):`, err?.message || err);
    }

    recovered() {
        if (!this.failing) return;
        this.failing = false;
        console.log(`✅ Status do ${this.process} voltou a ser gravado.`);
    }
}

module.exports = BotStatus;
