// /sena — palpites de Mega-Sena. Puro: sem WhatsApp, sem Prisma.
const { randomInt } = require('node:crypto');

const POOL_SIZE = 60;
const DRAW_SIZE = 6;
const MAX_GAMES = 13;
const MIN_NUMBERS = 6;
const MAX_NUMBERS = 20; // limite de dezenas por aposta na Mega-Sena
const NUMBERS_PER_LINE = 10;

const USAGE = '❓ Use */sena* (1 jogo), */sena 5* (5 jogos) ou */sena 3 10* (3 jogos de 10 dezenas). '
    + `Máx.: ${MAX_GAMES} jogos, ${MAX_NUMBERS} dezenas.`;

const CLOSING_LINES = [
    '🙏 Jogue com responsabilidade! Mas se ganhar, não esquece de mim, hein? 😏💸',
    '🎰 Aposte só o que pode perder. E se a sorte bater, lembra quem te deu os números 😉💰',
    '🍀 Loteria é diversão, não investimento. Mas se acertar, meu Pix tá aberto 🤑',
    '🥩 Jogue com moderação — e se ganhar, o churrasco é por sua conta 🍻',
    '🧘 Diógenes vivia num barril e era feliz. Jogue com juízo; se ficar milionário, me manda um barril novo 🛢️✨'
];

function binomial(n, k) {
    if (k < 0 || k > n) return 0;
    let result = 1;
    for (let i = 1; i <= k; i++) {
        result = (result * (n - k + i)) / i;
    }
    return Math.round(result);
}

const TOTAL_COMBOS = binomial(POOL_SIZE, DRAW_SIZE); // 50.063.860

// Fisher–Yates parcial sobre 1..60; crypto.randomInt evita o vies de Math.random.
function drawGame(size = DRAW_SIZE) {
    const pool = Array.from({ length: POOL_SIZE }, (_, i) => i + 1);
    for (let i = 0; i < size; i++) {
        const j = randomInt(i, POOL_SIZE);
        [pool[i], pool[j]] = [pool[j], pool[i]];
    }
    return pool.slice(0, size).sort((a, b) => a - b);
}

// Jogos repetidos nao aumentam a chance, entao sao descartados.
function drawGames(count, size = DRAW_SIZE) {
    const seen = new Set();
    const games = [];
    while (games.length < count) {
        const game = drawGame(size);
        const key = game.join(',');
        if (seen.has(key)) continue;
        seen.add(key);
        games.push(game);
    }
    return games;
}

function parseIntStrict(value) {
    return /^\d+$/.test(String(value)) ? Number(value) : NaN;
}

// Aceita "", "5", "3 10" e "3x10". Acima do maximo ajusta com aviso; o resto vira erro de uso.
function parseArgs(args = []) {
    const parts = (Array.isArray(args) ? args : []).map((arg) => String(arg).trim()).filter(Boolean);
    let countRaw = parts[0];
    let sizeRaw = parts[1];

    const compact = /^(\d+)x(\d+)$/i.exec(parts[0] || '');
    if (compact) {
        if (parts.length > 1) return { error: USAGE };
        [, countRaw, sizeRaw] = compact;
    } else if (parts.length > 2) {
        return { error: USAGE };
    }

    let count = countRaw === undefined ? 1 : parseIntStrict(countRaw);
    let size = sizeRaw === undefined ? DRAW_SIZE : parseIntStrict(sizeRaw);
    if (!Number.isInteger(count) || count < 1) return { error: USAGE };
    if (!Number.isInteger(size) || size < MIN_NUMBERS) return { error: USAGE };

    const notices = [];
    if (count > MAX_GAMES) {
        count = MAX_GAMES;
        notices.push(`📏 Máximo de ${MAX_GAMES} jogos por vez.`);
    }
    if (size > MAX_NUMBERS) {
        size = MAX_NUMBERS;
        notices.push(`📏 Máximo de ${MAX_NUMBERS} dezenas por jogo.`);
    }

    return { count, size, notices };
}

// Combinacoes de 6 distintas cobertas pelos jogos juntos, por inclusao-exclusao:
// |A1 ∪ ... ∪ An| = Σ (-1)^(|S|+1) · C(|∩ S|, 6). Uma intersecao com menos de 6
// dezenas zera todos os superconjuntos dela, entao a busca e podada ali.
function coveredCombos(games) {
    const sets = games.map((game) => new Set(game));
    let total = 0;

    const visit = (start, intersection, depth) => {
        for (let i = start; i < sets.length; i++) {
            const next = intersection
                ? new Set([...intersection].filter((n) => sets[i].has(n)))
                : sets[i];
            if (next.size < DRAW_SIZE) continue;
            const sign = depth % 2 === 0 ? 1 : -1;
            total += sign * binomial(next.size, DRAW_SIZE);
            visit(i + 1, next, depth + 1);
        }
    };

    visit(0, null, 0);
    return total;
}

const numberFormat = new Intl.NumberFormat('pt-BR');

function formatGame(index, game) {
    const numbers = game.map((n) => String(n).padStart(2, '0'));
    const lines = [];
    for (let i = 0; i < numbers.length; i += NUMBERS_PER_LINE) {
        lines.push(numbers.slice(i, i + NUMBERS_PER_LINE).join(' · '));
    }
    const prefix = `*${index})* `;
    const indent = ' '.repeat(prefix.replace(/\*/g, '').length + 1);
    return prefix + lines.join(`\n${indent}`);
}

function buildMessage({ count = 1, size = DRAW_SIZE, notices = [] } = {}, games = drawGames(count, size)) {
    const gamesLabel = count === 1 ? '1 jogo' : `${count} jogos`;
    const odds = Math.round(TOTAL_COMBOS / coveredCombos(games));
    const target = count === 1 ? 'com esse jogo' : 'com esses jogos';

    const lines = [
        ...notices,
        ...(notices.length ? [''] : []),
        `🍀 *Mega-Sena do Diógenes* — ${gamesLabel} de ${size} dezenas`,
        '',
        ...games.map((game, i) => formatGame(i + 1, game)),
        '',
        `🎯 Chance de acertar a sena ${target}: *1 em ${numberFormat.format(odds)}*`
    ];

    if (size > DRAW_SIZE) {
        lines.push(`_(cada jogo de ${size} dezenas vale ${numberFormat.format(binomial(size, DRAW_SIZE))} apostas simples)_`);
    }

    lines.push('', CLOSING_LINES[randomInt(CLOSING_LINES.length)]);
    return lines.join('\n');
}

module.exports = {
    MAX_GAMES,
    MIN_NUMBERS,
    MAX_NUMBERS,
    TOTAL_COMBOS,
    USAGE,
    binomial,
    drawGame,
    drawGames,
    parseArgs,
    coveredCombos,
    buildMessage
};
