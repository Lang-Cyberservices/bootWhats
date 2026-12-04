// Callbacks que a página do WhatsApp Web chama via `page.exposeFunction`.
// Quando um deles lança, o puppeteer devolve o erro para a página como promise
// rejeitada, e o próprio WA Web engole o `unhandledrejection`: nada chega ao log
// do node. Foi assim em 04/12/2026 — `onAppStateHasSyncedEvent` (que monta
// `client.info`, pluga os listeners de mensagem e emite `ready`) falhou depois
// de uma reconexão e o bot ficou horas surdo sem uma linha de log.
//
// Este módulo envolve os callbacks do ciclo de vida para que a exceção seja
// registrada antes de seguir para a página. Precisa ser carregado ANTES de
// `require('whatsapp-web.js')`: o Client.js desestrutura `exposeFunctionIfAbsent`
// no load, então trocar o export depois não teria efeito.
//
// Só os callbacks de ciclo de vida: os de mensagem disparam a cada evento e um
// erro recorrente ali inundaria o `error_logs`.
const GUARDED_CALLBACKS = new Set([
    'onAppStateHasSyncedEvent',
    'onAuthAppStateChangedEvent',
    'onQRChangedEvent',
    'onLogoutEvent'
]);

let errorHandler = null;
let installed = false;

function setCallbackErrorHandler(fn) {
    errorHandler = fn;
}

function guard(name, fn) {
    return async function guardedCallback(...args) {
        try {
            return await fn.apply(this, args);
        } catch (err) {
            // A lib também lança strings ('ready timeout', 'auth timeout').
            const error = err instanceof Error ? err : new Error(String(err));
            try {
                errorHandler?.(error, name);
            } catch (_) {}
            throw err;
        }
    };
}

try {
    // Caminho interno da lib: se mudar numa atualização, o bot segue sem a
    // proteção em vez de não subir.
    const puppeteerUtil = require('whatsapp-web.js/src/util/Puppeteer');
    const original = puppeteerUtil.exposeFunctionIfAbsent;
    if (typeof original !== 'function') {
        throw new Error('exposeFunctionIfAbsent não encontrado');
    }
    puppeteerUtil.exposeFunctionIfAbsent = (page, name, fn) =>
        original(page, name, GUARDED_CALLBACKS.has(name) ? guard(name, fn) : fn);
    installed = true;
} catch (err) {
    console.warn('⚠️ Guarda dos callbacks do whatsapp-web.js não instalada:', err?.message || err);
}

module.exports = { setCallbackErrorHandler, isInstalled: () => installed };
