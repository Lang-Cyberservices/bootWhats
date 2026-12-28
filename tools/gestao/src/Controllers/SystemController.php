<?php

declare(strict_types=1);

namespace Gestao\Controllers;

use Gestao\Pm2;
use Gestao\Repositories\BotStatusRepository;

/** ?route=system — status, controle e logs dos processos do PM2. */
final class SystemController
{
    private const ACTION_DONE = [
        'start' => 'Iniciado',
        'stop' => 'Parado',
        'restart' => 'Reiniciado',
        'reset' => 'Contador de reinicios zerado',
    ];

    public function __construct(private Pm2 $pm2, private BotStatusRepository $status)
    {
    }

    public function index(): void
    {
        if ($_SERVER['REQUEST_METHOD'] === 'POST') {
            $this->handleAction();
            return;
        }

        $csrf = $_SESSION['system_csrf'] ??= bin2hex(random_bytes(32));
        $flash = $_SESSION['system_flash'] ?? null;
        unset($_SESSION['system_flash']);
        // O PM2 leva ate segundos para responder; sem isto a sessao travaria as outras abas.
        session_write_close();

        $error = null;
        $processes = [];
        try {
            $processes = $this->pm2->list();
        } catch (\RuntimeException $e) {
            $error = $e->getMessage();
        }
        $versionMismatch = $this->pm2->versionMismatch();
        $bot = $this->status->find('bot');
        $queue = $this->status->queueStats();

        if (($_GET['format'] ?? '') === 'json') {
            ob_start();
            require __DIR__ . '/../Views/partials/system_processes.php';
            $html = (string) ob_get_clean();
            header('Content-Type: application/json; charset=utf-8');
            header('Cache-Control: no-store');
            echo json_encode(['html' => $html], JSON_UNESCAPED_SLASHES | JSON_INVALID_UTF8_SUBSTITUTE);
            return;
        }

        $logProcess = in_array($_GET['log'] ?? null, Pm2::PROCESSES, true) ? $_GET['log'] : null;
        $logStream = ($_GET['stream'] ?? '') === 'err' ? 'err' : 'out';
        $logText = '';
        $logError = null;
        if ($logProcess !== null) {
            try {
                $logText = $this->pm2->tailLog($logProcess, $logStream);
            } catch (\RuntimeException $e) {
                $logError = $e->getMessage();
            }
        }

        require __DIR__ . '/../Views/system.php';
    }

    /** Sempre termina em redirect, para que F5 nao repita a acao. */
    private function handleAction(): void
    {
        $token = $_POST['csrf'] ?? null;
        $expected = $_SESSION['system_csrf'] ?? null;
        $action = $_POST['action'] ?? null;
        $target = $_POST['target'] ?? null;
        session_write_close();

        $targets = $target === 'both' ? Pm2::PROCESSES : [$target];
        if (!is_string($token) || !is_string($expected) || !hash_equals($expected, $token)) {
            $flash = ['type' => 'danger', 'text' => 'Sessao expirada. Tente de novo.'];
        } elseif (!in_array($action, Pm2::ACTIONS, true) || array_diff($targets, Pm2::PROCESSES) !== []) {
            $flash = ['type' => 'danger', 'text' => 'Acao ou processo invalido.'];
        } else {
            try {
                $this->pm2->run($action, $targets);
                $flash = ['type' => 'success', 'text' => self::ACTION_DONE[$action] . ': ' . implode(' e ', $targets) . '.'];
            } catch (\RuntimeException $e) {
                $flash = ['type' => 'danger', 'text' => 'O PM2 recusou o pedido: ' . $e->getMessage()];
            }
        }

        session_start();
        $_SESSION['system_flash'] = $flash;
        header('Location: /?route=system');
        exit;
    }
}
