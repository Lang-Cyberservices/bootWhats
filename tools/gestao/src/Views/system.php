<?php
/** @var array{type:string,text:string}|null $flash */
/** @var string|null $logProcess */
/** @var string $logStream */
/** @var string $logText */
/** @var string|null $logError */
/* As variaveis dos cards estao documentadas em partials/system_processes.php. */

$h = static fn (mixed $v): string => htmlspecialchars((string) ($v ?? ''), ENT_QUOTES | ENT_SUBSTITUTE, 'UTF-8');
?>
<!doctype html>
<html lang="pt-br">
<head>
    <meta charset="utf-8">
    <title>Sistema - Gestao</title>
    <meta name="viewport" content="width=device-width, initial-scale=1">
    <link href="https://cdn.jsdelivr.net/npm/bootstrap@5.3.3/dist/css/bootstrap.min.css" rel="stylesheet">
    <link rel="preconnect" href="https://fonts.googleapis.com">
    <link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
    <link href="https://fonts.googleapis.com/css2?family=Press+Start+2P&family=VT323&display=swap" rel="stylesheet">
    <link href="/css/crt.css" rel="stylesheet">
    <style>
        .pm2-message { white-space: pre-line; overflow-wrap: anywhere; }
        .log-box { max-height: 60vh; overflow: auto; white-space: pre-wrap; overflow-wrap: anywhere; }
    </style>
</head>
<body>
<?php $activeRoute = 'system'; require __DIR__ . '/partials/nav.php'; ?>
<main class="container py-5">
    <h1 class="h3 mb-3">Sistema</h1>
    <?php if ($flash): ?>
        <div class="alert alert-<?= $h($flash['type']) ?> pm2-message" role="alert"><?= $h($flash['text']) ?></div>
    <?php endif; ?>

    <div id="processes"><?php require __DIR__ . '/partials/system_processes.php'; ?></div>

    <?php if ($logProcess !== null): ?>
        <div class="card border-0 shadow-sm mt-4" id="logs">
            <div class="card-body p-4">
                <h2 class="h5 mb-1">Logs</h2>
                <p class="text-secondary"><?= $h($logProcess) ?>, ultimas 200 linhas</p>
                <div class="d-flex flex-wrap gap-2 mb-3">
                    <?php foreach (['out' => 'Saida', 'err' => 'Erros'] as $stream => $streamLabel): ?>
                        <a class="btn btn-sm btn-<?= $stream === $logStream ? 'primary' : 'secondary' ?>"<?= $stream === $logStream ? ' aria-current="true"' : '' ?>
                           href="/?route=system&amp;log=<?= $h($logProcess) ?>&amp;stream=<?= $stream ?>#logs"><?= $streamLabel ?></a>
                    <?php endforeach; ?>
                    <button class="btn btn-sm btn-secondary" type="button" id="log-refresh">Atualizar</button>
                    <a class="btn btn-sm btn-secondary" href="/?route=system">Fechar</a>
                </div>
                <?php if ($logError !== null): ?>
                    <div class="alert alert-danger pm2-message mb-0" role="alert"><?= $h($logError) ?></div>
                <?php elseif ($logText === ''): ?>
                    <p class="text-secondary mb-0">Nada registrado neste log.</p>
                <?php else: ?>
                    <pre class="log-box mb-0" id="log-box" tabindex="0"><?= $h($logText) ?></pre>
                <?php endif; ?>
            </div>
        </div>
    <?php endif; ?>
</main>
<script>
(() => {
    const box = document.getElementById('processes');
    const log = document.getElementById('log-box');
    let submitting = false;

    if (log) log.scrollTop = log.scrollHeight;
    document.getElementById('log-refresh')?.addEventListener('click', () => location.reload());

    box.addEventListener('submit', (event) => {
        const message = event.target.dataset.confirm;
        if (submitting || (message && !confirm(message))) {
            event.preventDefault();
            return;
        }
        submitting = true;
        box.querySelectorAll('button').forEach((b) => { b.disabled = true; });
        event.target.querySelector('button').textContent = 'Aguarde...';
    });
    // Voltar pelo historico pode restaurar a pagina com os botoes travados.
    window.addEventListener('pageshow', (event) => { if (event.persisted) location.reload(); });

    // Cada consulta abre um processo node e o servidor embutido do PHP atende uma requisicao
    // por vez: so com a aba visivel, e a proxima so depois que a anterior termina.
    async function poll() {
        if (!document.hidden && !submitting) {
            try {
                const res = await fetch('/?route=system&format=json', { cache: 'no-store' });
                if (res.ok && !res.redirected) {
                    const data = await res.json();
                    // Nao troca os botoes debaixo de quem esta usando o teclado neles.
                    if (!submitting && !box.contains(document.activeElement)) box.innerHTML = data.html;
                }
            } catch (_) {
                // Sem rede ou sessao expirada: tenta de novo no proximo ciclo.
            }
        }
        setTimeout(poll, 10000);
    }
    setTimeout(poll, 10000);
})();
</script>
</body>
</html>
