<?php

use Gestao\BotHealth;

/** @var array<string, mixed>|null $bot */
/** @var array<string, mixed>|null $analyzer */
/** @var string $state */
/** @var string|null $qr */
/** @var string $analyzerState */
/** @var array<int, array{id:int,event:string,detail:?string,createdAt:string}> $events */
/** @var array<string, mixed>|null $lastCommand */
/** @var string|null $flash */

$stateLabels = [
    'ready' => ['Conectado', 'success'],
    'qr' => ['Aguardando leitura do QR', 'warning'],
    'authenticated' => ['Autenticado, sincronizando', 'info'],
    'starting' => ['Iniciando', 'info'],
    'reconnecting' => ['Reconectando', 'info'],
    'disconnected' => ['Desconectado', 'danger'],
    'logout' => ['Sessao encerrada', 'danger'],
    'stopped' => ['Parado', 'danger'],
    'offline' => ['Processo fora do ar', 'danger'],
    'unknown' => ['Sem dados', 'secondary'],
];
$label = static fn (string $s): array => $stateLabels[$s] ?? [$s, 'secondary'];
$e = static fn (mixed $v): string => htmlspecialchars((string) ($v ?? ''), ENT_QUOTES, 'UTF-8');
[$stateText, $stateColor] = $label($state);
[$analyzerText, $analyzerColor] = $label($analyzerState);
$int = static fn (mixed $v): ?int => $v === null ? null : (int) $v;
?>
<!doctype html>
<html lang="pt-br">
<head>
    <meta charset="utf-8">
    <title>Conexao - Gestao</title>
    <meta name="viewport" content="width=device-width, initial-scale=1">
    <link href="https://cdn.jsdelivr.net/npm/bootstrap@5.3.3/dist/css/bootstrap.min.css" rel="stylesheet">
    <link rel="preconnect" href="https://fonts.googleapis.com">
    <link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
    <link href="https://fonts.googleapis.com/css2?family=Press+Start+2P&family=VT323&display=swap" rel="stylesheet">
    <link href="/css/crt.css" rel="stylesheet">
    <script src="https://cdnjs.cloudflare.com/ajax/libs/qrcode-generator/1.4.4/qrcode.min.js"></script>
    <style>
        #qr-box svg { width: 100%; max-width: 320px; height: auto; background: #fff; }
        .event-detail { word-break: break-word; }
    </style>
</head>
<body>
<?php $activeRoute = 'connection'; require __DIR__ . '/partials/nav.php'; ?>
<main class="container py-5">
    <h1 class="h3 mb-3">Conexao do WhatsApp</h1>
    <?php if ($flash): ?>
        <div class="alert alert-info" role="alert"><?= $e($flash) ?></div>
    <?php endif; ?>
    <?php if ($state === 'offline' || $state === 'unknown'): ?>
        <div class="alert alert-danger" role="alert">
            O bot nao da sinal de vida ha <?= $e(BotHealth::duration($int($bot['heartbeatAgeSec'] ?? null))) ?>.
            O processo provavelmente caiu: reinicie pelo <a href="/?route=system" class="alert-link">Sistema</a>.
        </div>
    <?php endif; ?>

    <div class="row g-4">
        <div class="col-12 col-lg-5">
            <div class="card border-0 shadow-sm mb-4">
                <div class="card-body p-4">
                    <div class="d-flex align-items-center justify-content-between mb-3">
                        <h2 class="h5 mb-0">Bot</h2>
                        <span class="badge text-bg-<?= $stateColor ?>" id="state-badge"><?= $e($stateText) ?></span>
                    </div>
                    <dl class="row mb-0 small">
                        <dt class="col-6">Ultimo sinal</dt>
                        <dd class="col-6">ha <span id="heartbeat-age"><?= $e(BotHealth::duration($int($bot['heartbeatAgeSec'] ?? null))) ?></span></dd>
                        <dt class="col-6">Conectado ha</dt>
                        <dd class="col-6"><?= ($bot['state'] ?? null) === 'ready' ? $e(BotHealth::duration($int($bot['readyAgeSec']))) : '-' ?></dd>
                        <dt class="col-6">Ultima mensagem recebida</dt>
                        <dd class="col-6"><?= isset($bot['lastMessageAgeSec']) ? 'ha ' . $e(BotHealth::duration($int($bot['lastMessageAgeSec']))) : '-' ?></dd>
                        <dt class="col-6">Estado do socket</dt>
                        <dd class="col-6"><?= $e($bot['waState'] ?? '-') ?></dd>
                        <dt class="col-6">Reconexoes desde o boot</dt>
                        <dd class="col-6"><?= (int) ($bot['reconnects'] ?? 0) ?></dd>
                        <dt class="col-6">Processo iniciado</dt>
                        <dd class="col-6"><?= $e(BotHealth::local($bot['startedAt'] ?? null)) ?></dd>
                        <dt class="col-6">Ultima queda</dt>
                        <dd class="col-6">
                            <?= $e(BotHealth::local($bot['lastDisconnectAt'] ?? null)) ?>
                            <?php if (!empty($bot['lastDisconnectReason'])): ?>
                                <br><span class="text-secondary"><?= $e($bot['lastDisconnectReason']) ?></span>
                            <?php endif; ?>
                        </dd>
                        <dt class="col-6">WhatsApp Web</dt>
                        <dd class="col-6"><?= $e($bot['wwebVersion'] ?? '-') ?></dd>
                        <dt class="col-6">Worker de imagens</dt>
                        <dd class="col-6"><span class="badge text-bg-<?= $analyzerColor ?>"><?= $e($analyzerText) ?></span></dd>
                    </dl>
                </div>
            </div>

            <div class="card border-0 shadow-sm">
                <div class="card-body p-4">
                    <h2 class="h5 mb-2">Forcar reconexao</h2>
                    <p class="text-secondary small">
                        Recria o Chromium do WhatsApp sem reiniciar o processo — o mesmo que o watchdog faz.
                        A sessao e mantida: nao precisa escanear o QR de novo.
                    </p>
                    <form method="post" action="/?route=connection">
                        <input type="hidden" name="action" value="reconnect">
                        <button class="btn btn-warning" type="submit"<?= $state === 'offline' ? ' disabled' : '' ?>>Reconectar</button>
                    </form>
                    <?php if ($lastCommand): ?>
                        <div class="small text-secondary mt-3">
                            Ultimo pedido: <?= $e(BotHealth::local($lastCommand['createdAt'])) ?>
                            por <?= $e($lastCommand['requestedBy'] ?? '-') ?> —
                            <strong id="command-status"><?= $e($lastCommand['status']) ?></strong>
                            <?php if (!empty($lastCommand['result'])): ?>
                                (<?= $e($lastCommand['result']) ?>)
                            <?php endif; ?>
                        </div>
                    <?php endif; ?>
                </div>
            </div>
        </div>

        <div class="col-12 col-lg-7">
            <div class="card border-0 shadow-sm mb-4" id="qr-card"<?= $qr === null ? ' hidden' : '' ?>>
                <div class="card-body p-4 text-center">
                    <h2 class="h5 mb-3">Escaneie para conectar</h2>
                    <div id="qr-box" class="mb-3"></div>
                    <p class="small text-secondary mb-0">
                        No celular do bot: WhatsApp &rsaquo; Aparelhos conectados &rsaquo; Conectar um aparelho.
                        O codigo se renova sozinho a cada ~20 s.
                    </p>
                </div>
            </div>

            <div class="card border-0 shadow-sm">
                <div class="card-body p-4">
                    <h2 class="h5 mb-3">Historico de conexao</h2>
                    <?php if (!$events): ?>
                        <p class="text-secondary mb-0">Nenhum evento registrado ainda.</p>
                    <?php else: ?>
                        <div class="table-responsive">
                            <table class="table table-sm align-middle table-hover bg-white mb-0">
                                <thead>
                                <tr><th>Quando</th><th>Evento</th><th>Detalhe</th></tr>
                                </thead>
                                <tbody>
                                <?php foreach ($events as $event): ?>
                                    <tr>
                                        <td class="text-nowrap small"><?= $e(BotHealth::local($event['createdAt'])) ?></td>
                                        <td><code><?= $e($event['event']) ?></code></td>
                                        <td class="small event-detail"><?= $e($event['detail']) ?></td>
                                    </tr>
                                <?php endforeach; ?>
                                </tbody>
                            </table>
                        </div>
                    <?php endif; ?>
                </div>
            </div>
        </div>
    </div>
</main>
<script>
(() => {
    const initialState = <?= json_encode($state) ?>;
    const initialCommandStatus = <?= json_encode($lastCommand['status'] ?? null) ?>;
    const qrCard = document.getElementById('qr-card');
    const qrBox = document.getElementById('qr-box');
    let currentQr = null;

    function renderQr(text) {
        if (text === currentQr) return;
        currentQr = text;
        qrCard.hidden = !text;
        if (!text) {
            qrBox.innerHTML = '';
            return;
        }
        const qr = qrcode(0, 'L');
        qr.addData(text);
        qr.make();
        qrBox.innerHTML = qr.createSvgTag({ cellSize: 6, margin: 4, scalable: true });
    }

    renderQr(<?= json_encode($qr) ?>);

    // Troca o QR no lugar; qualquer outra mudanca (conectou, caiu, pedido atendido)
    // recarrega a pagina para atualizar o card e o historico.
    async function poll() {
        try {
            const res = await fetch('/?route=connection&format=json', { cache: 'no-store' });
            if (res.redirected || !res.ok) return;
            const data = await res.json();
            if (data.state !== initialState || data.commandStatus !== initialCommandStatus) {
                location.reload();
                return;
            }
            renderQr(data.qr);
        } catch (_) {
            // Painel sem rede ou sessao expirada: tenta de novo no proximo ciclo.
        }
    }

    setInterval(poll, 3000);
})();
</script>
</body>
</html>
