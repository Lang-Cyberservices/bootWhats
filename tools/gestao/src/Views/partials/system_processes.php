<?php

use Gestao\BotHealth;
use Gestao\Pm2;

/** Cards dos processos; renderizado na pagina e, a cada 10 s, pelo ?format=json. */

/** @var array<string, array{status:string,pid:int,uptimeSec:?int,restarts:int,cpu:float,memory:int}> $processes */
/** @var string|null $error */
/** @var array{running:string,cli:string,bin:string}|null $versionMismatch */
/** @var array<string, mixed>|null $bot */
/** @var array{pending:int,processing:int,oldestPendingAgeSec:?int,failedLastDay:int} $queue */
/** @var string $csrf */

$e = static fn (mixed $v): string => htmlspecialchars((string) ($v ?? ''), ENT_QUOTES, 'UTF-8');
$titles = ['bootwhats' => 'Bot do WhatsApp', 'bootwhats-analyzer' => 'Analisador de imagens'];
$statusLabels = [
    'online' => ['Rodando', 'success'],
    'launching' => ['Iniciando', 'info'],
    'waiting restart' => ['Aguardando reinicio', 'warning'],
    'stopping' => ['Parando', 'warning'],
    'stopped' => ['Parado', 'danger'],
    'errored' => ['Com erro', 'danger'],
    'missing' => ['Nao registrado', 'secondary'],
];
$confirmStop = [
    'bootwhats' => 'Parar o bot? Ele deixa de responder e de moderar os grupos ate ser iniciado de novo.',
    'bootwhats-analyzer' => 'Parar o analisador? As imagens ficam na fila, sem moderacao, ate ele ser iniciado de novo.',
    'both' => 'Parar os dois processos? O bot sai do ar e nenhuma imagem e moderada ate serem iniciados de novo.',
];
$confirmRestart = [
    'bootwhats' => 'Reiniciar o bot? Ele fica fora do ar ate reconectar ao WhatsApp.',
    'bootwhats-analyzer' => 'Reiniciar o analisador? A moderacao de imagens pausa por alguns instantes.',
    'both' => 'Reiniciar os dois processos? O bot fica fora do ar ate reconectar ao WhatsApp.',
];
$button = static function (string $action, string $target, string $label, string $color, ?string $confirm = null) use ($csrf, $e): string {
    return '<form method="post" action="/?route=system"' . ($confirm !== null ? ' data-confirm="' . $e($confirm) . '"' : '') . '>'
        . '<input type="hidden" name="csrf" value="' . $e($csrf) . '">'
        . '<input type="hidden" name="action" value="' . $e($action) . '">'
        . '<input type="hidden" name="target" value="' . $e($target) . '">'
        . '<button class="btn btn-sm btn-' . $color . '" type="submit">' . $e($label) . '</button></form>';
};
$running = array_filter($processes, static fn (array $p): bool => Pm2::isRunning($p['status']));
?>
<?php if ($error !== null): ?>
    <div class="alert alert-danger pm2-message" role="alert">Nao foi possivel ler o status do PM2. <?= $e($error) ?></div>
<?php endif; ?>
<?php if ($versionMismatch !== null): ?>
    <div class="alert alert-warning" role="alert">
        O painel usa o PM2 <?= $e($versionMismatch['cli']) ?> (<?= $e($versionMismatch['bin']) ?>), mas o que esta em
        execucao e o <?= $e($versionMismatch['running']) ?>. Aponte PM2_BIN, no .env, para o executavel dessa versao.
    </div>
<?php endif; ?>
<?php if ($processes): ?>
    <div class="d-flex flex-wrap gap-2 mb-4">
        <?php if (count($running) < count($processes)): ?>
            <?= $button('start', 'both', $running ? 'Iniciar o que falta' : 'Iniciar os dois', 'primary') ?>
        <?php endif; ?>
        <?php if (count($running) === count($processes)): ?>
            <?= $button('restart', 'both', 'Reiniciar os dois', 'warning', $confirmRestart['both']) ?>
            <?= $button('stop', 'both', 'Parar os dois', 'danger', $confirmStop['both']) ?>
        <?php endif; ?>
    </div>
    <div class="row g-4">
        <?php foreach ($processes as $name => $proc): ?>
            <?php
            [$text, $color] = $statusLabels[$proc['status']] ?? [$proc['status'], 'secondary'];
            $isRunning = isset($running[$name]);
            ?>
            <div class="col-12 col-lg-6">
                <div class="card border-0 shadow-sm h-100">
                    <div class="card-body p-4 d-flex flex-column">
                        <div class="d-flex align-items-start justify-content-between gap-2">
                            <h2 class="h5 mb-0"><?= $e($titles[$name] ?? $name) ?></h2>
                            <span class="badge text-bg-<?= $color ?>"><?= $e($text) ?></span>
                        </div>
                        <p class="text-secondary mb-3"><?= $e($name) ?></p>
                        <dl class="row mb-3">
                            <dt class="col-6">No ar ha</dt>
                            <dd class="col-6"><?= $e(BotHealth::duration($proc['uptimeSec'])) ?></dd>
                            <dt class="col-6">CPU</dt>
                            <dd class="col-6"><?= $isRunning ? $e(number_format($proc['cpu'], 1, ',', '.')) . '%' : '-' ?></dd>
                            <dt class="col-6">Memoria</dt>
                            <dd class="col-6"><?= $isRunning ? $e(number_format($proc['memory'] / 1048576, 0, ',', '.')) . ' MB' : '-' ?></dd>
                            <dt class="col-6">PID</dt>
                            <dd class="col-6"><?= $proc['pid'] > 0 ? $proc['pid'] : '-' ?></dd>
                            <dt class="col-6">Reinicios</dt>
                            <dd class="col-6"><?= $proc['restarts'] ?></dd>
                            <?php if ($name === 'bootwhats'): ?>
                                <dt class="col-6">WhatsApp</dt>
                                <dd class="col-6"><a href="/?route=connection"><?= $e(BotHealth::label(BotHealth::effectiveState($bot))[0]) ?></a></dd>
                            <?php else: ?>
                                <dt class="col-6">Imagens na fila</dt>
                                <dd class="col-6"><?= $queue['pending'] + $queue['processing'] ?></dd>
                                <dt class="col-6">Falhas em 24 h</dt>
                                <dd class="col-6"><?= $queue['failedLastDay'] ?></dd>
                            <?php endif; ?>
                        </dl>
                        <?php if ($name === 'bootwhats-analyzer'): ?>
                            <p class="text-secondary small">Ele reinicia sozinho de tempos em tempos para liberar memoria; o contador subir e normal.</p>
                        <?php endif; ?>
                        <div class="d-flex flex-wrap gap-2 mt-auto">
                            <?php if ($isRunning): ?>
                                <?= $button('restart', $name, 'Reiniciar', 'warning', $confirmRestart[$name] ?? null) ?>
                                <?= $button('stop', $name, 'Parar', 'danger', $confirmStop[$name] ?? null) ?>
                            <?php else: ?>
                                <?= $button('start', $name, 'Iniciar', 'primary') ?>
                            <?php endif; ?>
                            <?php if ($proc['status'] !== 'missing'): ?>
                                <a class="btn btn-sm btn-secondary" href="/?route=system&amp;log=<?= $e($name) ?>#logs">Ver logs</a>
                                <?php if ($proc['restarts'] > 0): ?>
                                    <?= $button('reset', $name, 'Zerar contador', 'secondary') ?>
                                <?php endif; ?>
                            <?php endif; ?>
                        </div>
                    </div>
                </div>
            </div>
        <?php endforeach; ?>
    </div>
<?php endif; ?>
